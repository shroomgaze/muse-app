// Request orchestration: prompt building, Muse turn execution, repair loop,
// structured output validation and OpenAI-shaped results.
import { createHash, randomUUID } from "node:crypto";
import { attachmentError, DEFAULT_INLINE_ATTACHMENT_BYTES } from "./attachments.mjs";
import { newId } from "./prompt.mjs";
import { isMuseSoftRefusalPrefix, museSoftRefusalText, parseReply, protocolSignal } from "./reply.mjs";
import { sleep, startReplyWait } from "./link.mjs";
import { MuseReplyError } from "./errors.mjs";
import { buildPrompt, DEFAULT_MAX_PROMPT_CHARS, MAX_BATCH, MAX_REPAIRS, normalizeToolChoice, normalizeTools, protocolHeader, repairInstruction, streamableText, stripHatchWidgets, validateStructured } from "./protocol.mjs";

const estimateTokens = (text) => Math.ceil(String(text ?? "").length / 4);
// Bounded automatic retry when Muse returns its canned failure sentence.
// Two attempts cover transient backend errors without turning a genuine
// refusal into an endless loop or extra side-chat churn (same chat is reused).
const MAX_SOFT_RETRIES = 2;
const SOFT_RETRY_DELAY_MS = 1_200;

// Muse does not report token counts, so usage is estimated. Counting base64
// bytes as text wildly overstates media: one screenshot would read as tens of
// thousands of tokens and pin client context meters near 100%. Use flat,
// capped per-attachment estimates instead.
const ATTACHMENT_TOKEN_CAPS = { image: 1600, audio: 8000, video: 16000 };
export function estimateAttachmentTokens(attachment) {
  const mime = String(attachment?.mime_type ?? "");
  const kind = mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" : mime.startsWith("video/") ? "video" : "file";
  const cap = ATTACHMENT_TOKEN_CAPS[kind] ?? 32000;
  return Math.min(Math.ceil((attachment?.data_base64?.length ?? 0) / 4), cap) || cap;
}

// Natural progress line for a tool-result turn, e.g. "Checking the command
// output" or "Inspecting the document (Figcraft MCP)". No step counter:
// agent clients already show each tool call, so the line just names what
// is being reviewed.
const CORE_TOOL_STATUS = {
  bash: "Checking the command output",
  read: "Reading the file",
  edit: "Reviewing the edit",
  write: "Checking the written file",
  grep: "Reviewing the search results",
  find: "Reviewing the search results",
  ls: "Reviewing the listing",
  web_search: "Reviewing the search results",
  fetch_content: "Reading the fetched content",
  source_check: "Reviewing the sources",
  get_search_content: "Reading the search content",
};
const STATUS_VERBS = new Set(("add apply ask build calculate call cancel check choose close compare compile complete compose convert copy count create delete describe download edit export fetch find format generate get import inspect install list load make move open parse plan prepare publish read remove render reply review run save search select send set show start stop store summarize sync test type undo update upload validate verify view wait watch write").split(" "));
const VERB_OVERRIDES = { get: "Checking", fetch: "Checking", find: "Checking", search: "Reviewing", run: "Checking" };
const DOUBLING_VERBS = new Set(["run", "stop", "set", "get", "plan", "drop", "grab"]);
function gerund(verb) {
  if (VERB_OVERRIDES[verb]) return VERB_OVERRIDES[verb];
  let stem = verb;
  if (stem.endsWith("ie")) stem = `${stem.slice(0, -2)}y`;
  else if (stem.endsWith("e") && !stem.endsWith("ee")) stem = stem.slice(0, -1);
  else if (DOUBLING_VERBS.has(stem)) stem += stem.at(-1);
  return `${stem.charAt(0).toUpperCase()}${stem.slice(1)}ing`;
}
const statusWords = (name) => String(name).replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[_-]+/).filter(Boolean).map((w) => w.toLowerCase());
export function toolStatusLine(name) {
  const raw = String(name ?? "tool");
  const mcp = raw.match(/^mcp__(.+?)__(.+)$/);
  const tool = mcp ? mcp[2] : raw;
  const suffix = mcp ? ` (${statusWords(mcp[1]).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ")} MCP)` : "";
  let phrase = CORE_TOOL_STATUS[tool];
  if (!phrase) {
    const words = statusWords(tool);
    if (words.length > 1 && STATUS_VERBS.has(words[0])) {
      const rest = words.slice(1);
      const article = ["for", "to", "with", "from", "in", "on", "at", "by"].includes(rest[0]) ? "" : "the ";
      phrase = `${gerund(words[0])} ${article}${rest.join(" ")}`;
    } else if (words.length === 1 && STATUS_VERBS.has(words[0])) {
      phrase = `${gerund(words[0])} that`;
    } else {
      phrase = `Reviewing the ${words.join(" ") || "result"}`;
    }
  }
  return `${phrase}${suffix}`;
}

/**
 * Execute one chat completion against Muse.
 * options: gateway? | resolveGateway(cacheHit), signal, timeoutMs,
 * sessionId?, threadCache?, sessionKey?,
 * maxPromptChars?, inlineFileMaxBytes?, statusDelayMs?, oneshotTtlMs?,
 * softRetryDelayMs?
 * Returns { text, toolCalls?, finishReason, usage, sessionId, rawReply, structured? }
 */
const sessionGone = (e) => e?.status === 404 || /not found|deleted|unknown session|no such (chat|session)/i.test(String(e?.message ?? e));

export async function completeChat(options) {
  const { signal } = options;
  let gateway = options.gateway ?? null;
  if (!gateway && typeof options.resolveGateway !== "function") throw new Error("completeChat requires a gateway");
  const request = options.request ?? {};
  const rawMessages = request.messages;
  const allTools = normalizeTools(request.tools);
  let toolChoice = normalizeToolChoice(request.tool_choice, allTools);
  let tools = toolChoice === "none" ? [] : allTools;
  if (toolChoice === "none") toolChoice = "auto";
  if (typeof toolChoice === "object") {
    const name = toolChoice.function?.name;
    if (name && !tools.some((t) => t.function.name === name)) {
      throw new MuseReplyError(`tool_choice names unknown tool ${JSON.stringify(name)}`, { code: "invalid_request", status: 400 });
    }
  }
  if (tools.length > 0) {
    const names = new Set(tools.map((t) => t.function.name));
    if (names.size !== tools.length) throw new MuseReplyError("duplicate tool names in request", { code: "invalid_request", status: 400 });
  }
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new MuseReplyError("messages must be a non-empty array", { code: "invalid_request", status: 400 });
  }
  if (request.n !== undefined && request.n !== 1) {
    throw new MuseReplyError("n must be 1; Muse returns one completion per request", { code: "unsupported_parameter", status: 400 });
  }
  const responseFormat = request.response_format === undefined ? undefined : request.response_format;
  if (responseFormat !== undefined && (!responseFormat || typeof responseFormat !== "object" || Array.isArray(responseFormat))) {
    throw new MuseReplyError("response_format must be an object", { code: "invalid_request", status: 400 });
  }
  if (responseFormat && !["json_object", "json_schema", "text"].includes(responseFormat.type)) {
    throw new MuseReplyError(`unsupported response_format type ${JSON.stringify(responseFormat.type)}`, { code: "invalid_request", status: 400 });
  }
  const effectiveFormat = responseFormat && responseFormat.type !== "text" ? responseFormat : undefined;
  if (effectiveFormat?.type === "json_schema" && !(effectiveFormat.json_schema?.schema ?? effectiveFormat.schema)) {
    throw new MuseReplyError("response_format json_schema requires a schema", { code: "invalid_request", status: 400 });
  }
  const parallel = request.parallel_tool_calls !== false;
  const timeoutMs = options.timeoutMs ?? 240_000;
  const headerText = protocolHeader({ tools, toolChoice, responseFormat: effectiveFormat, parallel });
  const headerKey = createHash("sha256").update(headerText).digest("hex");
  let cacheHit = null;
  let pendingEvictions = [];
  let pendingEvictedEntries = [];
  const promptOptions = {
    maxChars: options.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS,
    overflowThresholdChars: options.overflowThresholdChars,
    overflowKeepRecentChars: options.overflowKeepRecentChars,
    overflowPreviewHeadChars: options.overflowPreviewHeadChars,
    overflowPreviewTailChars: options.overflowPreviewTailChars,
  };
  const fullPrompt = buildPrompt({
    messages: rawMessages,
    tools,
    toolChoice,
    responseFormat: effectiveFormat,
    parallel,
    ...promptOptions,
  });
  let staleOverflowEntry = null;
  // Session affinity: pin the main tool conversation to one Muse side chat.
  // No-tool auxiliary calls never pin, so titles/memory/evaluation cannot
  // pollute or collide with the main agent loop even if they share the id.
  // pinWithoutTools is the explicit opt-in for named no-tool conversations
  // (MCP ask_muse with a session name), where each call carries only the
  // next prompt and continuity lives in the pinned side chat itself.
  const pinWithoutTools = Boolean(options.pinWithoutTools && !tools.length);
  const sessionKey = (tools.length || pinWithoutTools) && typeof options.sessionKey === "string" && options.sessionKey ? options.sessionKey : null;
  // Per-turn cache diagnostic, returned as cacheOutcome and reported via
  // onCacheOutcome: why this turn reused, rotated, or replayed into a
  // fresh side chat. Silent misses made per-step chat spawning look like
  // an anomaly instead of a known path.
  let cacheOutcome = options.sessionId ? "explicit-session" : options.threadCache ? "miss:no-entries" : "disabled";
  if (options.threadCache && !options.sessionId) {
    const found = options.threadCache.find(rawMessages, headerKey);
    cacheHit = found.hit;
    pendingEvictions = found.evicted;
    pendingEvictedEntries = found.evictedEntries ?? [];
    cacheOutcome = cacheHit ? "prefix-hit" : `miss:${found.missReason ?? "prefix-mismatch"}`;
    // Session isolation for no-tool calls: a named session must never
    // inherit a side chat by prefix inference (another named session or an
    // unnamed one-shot with an identical prompt), and an unnamed call must
    // never reuse a named session's chat. The pin lookup below is the only
    // way into a named session; a restored entry matches there by hash.
    if (!tools.length && cacheHit && cacheHit.sessionKey !== sessionKey
      && (pinWithoutTools || cacheHit.sessionKey || cacheHit.sessionKeyHash)) {
      cacheHit = null;
      cacheOutcome = "miss:session-isolation";
    }
    // An explicit named no-tool session wins over prefix inference: its
    // callers send only the next prompt, so there is no history prefix
    // to match and continuity is the pinned side chat itself.
    if (sessionKey && (pinWithoutTools ? true : !cacheHit)) {
      const pinned = options.threadCache.findBySessionKey(sessionKey);
      if (pinned && pinWithoutTools) {
        cacheHit = { ...pinned, pinnedDelta: true };
        cacheOutcome = "pinned-delta";
      } else if (pinned && options.threadCache.tailMatches?.(pinned, rawMessages)) {
        // Head mutated (re-injected context) but the tail is intact and the
        // request only appended: reuse the pinned chat with a delta.
        cacheHit = { ...pinned, pinnedDelta: true };
        cacheOutcome = "pinned-delta";
      } else if (pinned) {
        cacheHit = { ...pinned, resync: true };
        cacheOutcome = "pinned-rotate";
      }
    }
  }
  // Overflow prompts carry archived history in attachments, so they cannot
  // be sent as a delta update into an old side chat. Keep the old cached
  // chat until this turn succeeds, then evict and delete it.
  if (fullPrompt.overflowed && cacheHit) {
    staleOverflowEntry = cacheHit;
    cacheHit = null;
    cacheOutcome = "overflow-rotate";
  }
  // Account affinity: a cached side chat lives on one account, so route
  // back to its owner. If that account is unavailable the resolver may
  // return another account; then the hit is unusable and we replay full
  // context into a fresh chat instead of sending a delta into the void.
  if (typeof options.resolveGateway === "function") {
    gateway = await options.resolveGateway(cacheHit);
  }
  if (!gateway) throw new Error("completeChat requires a gateway");
  if (cacheHit?.accountId && gateway.accountId && cacheHit.accountId !== gateway.accountId) {
    cacheHit = null;
    cacheOutcome = "account-mismatch";
  }
  // Self-healing: a cached chat deleted outside muse-app (or restored
  // after its account changed) must not fail the turn or silently lose
  // context. Validate the baseline; on a missing/short history, drop the
  // hit and replay the full conversation into a new side chat.
  if (cacheHit && typeof gateway.history === "function") {
    try {
      const events = await gateway.history(cacheHit.sessionId, 1, signal);
      const maxSeq = (events ?? []).reduce((m, ev) => Math.max(m, Number(ev?.seq ?? 0)), 0);
      if (maxSeq < Number(cacheHit.baselineSeq ?? 0)) {
        options.threadCache?.remove?.(cacheHit.sessionId);
        cacheHit = null;
        cacheOutcome = "session-gone";
      }
    } catch (e) {
      if (e?.name === "AbortError") throw e;
      if (sessionGone(e)) { options.threadCache?.remove?.(cacheHit.sessionId); cacheHit = null; cacheOutcome = "session-gone"; }
    }
  }
  // Resync (compaction/edit/restart) rotates to a fresh side chat instead
  // of replaying into the pinned one: the full context is resent either
  // way, and a fresh chat cannot leak pre-compaction turns back in. The
  // old entry stays cached until remember() below evicts it after a
  // successful turn, so a failed rotation loses nothing.
  const rotating = Boolean(cacheHit?.resync);
  if (rotating) cacheHit = null;
  // A pinned no-tool continuation sends only the next prompt. System and
  // developer messages are set on the first turn of the pinned chat and
  // stripped from continuations, so resending them every call neither
  // duplicates nor silently accumulates instructions; changing them means
  // starting a new session name (or waiting for the pin to expire, which
  // resends the full prompt including system).
  const pinnedDeltaMessages = pinWithoutTools
    ? rawMessages.filter((message) => message?.role !== "system" && message?.role !== "developer")
    : rawMessages;
  const deltaMessages = !fullPrompt.overflowed && cacheHit && !cacheHit.resync && (pinWithoutTools || rawMessages.length > cacheHit.messagesCount)
    ? (pinWithoutTools ? (pinnedDeltaMessages.length ? pinnedDeltaMessages : rawMessages) : rawMessages.slice(cacheHit.messagesCount))
    : null;
  const promptData = deltaMessages
    ? buildPrompt({ messages: deltaMessages, tools, toolChoice, responseFormat: effectiveFormat, parallel, update: true, ...promptOptions })
    : fullPrompt;
  let { prompt, attachments } = promptData;
  const inlineMax = options.inlineFileMaxBytes ?? DEFAULT_INLINE_ATTACHMENT_BYTES;
  const sentAttachments = [];
  for (const attachment of attachments) {
    const data = Buffer.from(attachment.data_base64, "base64");
    if (!data.length) throw attachmentError(`Attachment ${attachment.filename} is empty.`);
    if (data.length <= inlineMax) {
      sentAttachments.push({
        type: attachment.type,
        mime_type: attachment.mime_type,
        data_base64: attachment.data_base64,
        filename: attachment.filename,
      });
      continue;
    }
    if (typeof gateway.uploadFile !== "function") {
      throw attachmentError(`Attachment ${attachment.filename} exceeds the inline limit (${inlineMax} bytes) and file upload is unavailable.`, 413);
    }
    const path = await gateway.uploadFile({
      data, filename: attachment.filename, mimeType: attachment.mime_type, signal,
    });
    sentAttachments.push({
      type: "file_ref",
      mime_type: attachment.mime_type,
      path,
      filename: attachment.filename,
    });
  }

  let sessionId = options.sessionId ?? cacheHit?.sessionId ?? randomUUID();
  // Record before sending so a crash mid-turn still leaves a cleanup trail.
  try { options.onSession?.(sessionId, { accountId: gateway.accountId ?? null }); } catch { /* ignore */ }
  let baseline = rotating ? 0 : options.baseline ?? cacheHit?.baselineSeq ?? 0;
  let rawReply = "";
  let finalParsed;
  let repairs = 0;
  let replySeq = 0;
  const streamPlain = Boolean(options.onTextDelta) && tools.length === 0 && !effectiveFormat;

  // Muse often emits no agent.status during tool turns, which leaves
  // reasoning-rendering clients with no thinking block at all
  // for that step. Synthesize one honest progress line per tool turn,
  // derived from the tool results being reviewed. Upstream Muse activity
  // lines are suppressed during tool turns: they narrate the internal
  // record-queue framing back at the client ("Preparing record",
  // "Converting conversation"), which is protocol leakage, not progress.
  // Locally synthesized lines and retry notices still pass; non-tool turns
  // keep forwarding upstream activity as real progress.
  // Status gate: buffer progress lines for a short threshold so fast turns
  // (a plain hello) finish before any thinking block is created. Lines
  // still buffered at reply time are dropped; after the threshold they
  // flush and stream live. Generic presence/planning lines never pass.
  const statusGate = (() => {
    const seen = new Set();
    const queue = [];
    const statusDelayMs = options.statusDelayMs ?? 2_500;
    let flushed = statusDelayMs <= 0;
    let timer = null;
    const generic = /^(planning next step|thinking|is working|is responding|working|responding)[.…]*$/i;
    const flush = () => { flushed = true; for (const t of queue.splice(0)) options.onStatus?.(t); };
    return {
      emit(line) {
        const text = typeof line === "string" ? stripHatchWidgets(line).trim() : "";
        if (!text || seen.has(text) || !options.onStatus || generic.test(text)) return;
        seen.add(text);
        if (flushed) { options.onStatus(text); return; }
        queue.push(text);
        if (!timer) { timer = setTimeout(flush, statusDelayMs); timer.unref?.(); }
      },
      close() { if (timer) clearTimeout(timer); queue.length = 0; },
    };
  })();
  const emitStatus = statusGate.emit;
  const emitUpstreamStatus = tools.length ? () => {} : emitStatus;
  signal?.addEventListener?.("abort", () => statusGate.close(), { once: true });
  if (tools.length && options.onStatus) {
    const callNames = new Map();
    for (const m of rawMessages ?? []) {
      for (const call of Array.isArray(m?.tool_calls) ? m.tool_calls : []) {
        const name = call?.function?.name ?? call?.name;
        if (call?.id && name) callNames.set(call.id, name);
      }
    }
    const trailing = [];
    for (let i = (rawMessages?.length ?? 0) - 1; i >= 0; i--) {
      const m = rawMessages[i];
      if (m?.role !== "tool" && m?.role !== "function") break;
      trailing.unshift(m.name || callNames.get(m.tool_call_id) || "tool");
    }
    if (trailing.length === 1) emitStatus(toolStatusLine(trailing[0]));
    else if (trailing.length > 1) emitStatus("Checking those results");
    // First step: no synthesized line. A plain answer should not grow a
    // thinking block just because tools were available.
  }

  const sendTurn = async (text, { stream = false } = {}) => {
    let streamed = "";
    const onUpdate = stream
      ? (delta, full) => {
          if (/^\s*\{\s*"type"\s*:/.test(full)) return; // never stream a possible tool envelope
          const clean = streamableText(full);
          // Hold back text that might still be Muse's canned failure sentence,
          // so an auto-retried turn never flashes the apology before recovery.
          // If the text diverges, streamed is still "" and the normal path
          // flushes the whole clean prefix on the next update.
          if (isMuseSoftRefusalPrefix(clean)) return;
          if (!clean.startsWith(streamed)) return;
          const cleanDelta = clean.slice(streamed.length);
          streamed = clean;
          if (cleanDelta) options.onTextDelta(cleanDelta, clean);
        }
      : undefined;
    // Subscribe before sending so no delta/completion can slip between
    // the send ack and the subscription opening.
    const waiter = startReplyWait(gateway, sessionId, baseline, {
      signal, timeoutMs, pollMs: stream ? 250 : 700, onUpdate,
      onStatus: emitUpstreamStatus,
    });
    let sent;
    try {
      await waiter.ready;
      sent = await gateway.sendChat({ text, items: [{ type: "text", text }, ...sentAttachments], sessionId, signal });
      waiter.markSent();
    } catch (e) {
      waiter.cancel();
      throw e;
    }
    const reply = await waiter.wait();
    baseline = reply.seq;
    replySeq = reply.seq;
    return { ...reply, ack: sent };
  };

  const sendFirstTurn = async () => {
    try {
      return await sendTurn(prompt, { stream: streamPlain });
    } catch (e) {
      // Cached chat vanished between validation and send: recreate once
      // with full context rather than failing the user's turn.
      if (!cacheHit || e?.name === "AbortError" || !sessionGone(e)) throw e;
      options.threadCache?.remove?.(cacheHit.sessionId);
      cacheHit = null;
      cacheOutcome = "session-gone-recreate";
      sessionId = randomUUID();
      baseline = 0;
      prompt = fullPrompt.prompt;
      try { options.onSession?.(sessionId, { accountId: gateway.accountId ?? null }); } catch { /* ignore */ }
      return sendTurn(prompt, { stream: streamPlain });
    }
  };

  let turn = await sendFirstTurn();
  rawReply = turn.text;
  let softRetries = 0;
  let lastTurnText = prompt;
  let lastTurnStream = streamPlain;

  for (;;) {
    const refusalText = museSoftRefusalText(rawReply);
    if (refusalText) {
      if (softRetries < MAX_SOFT_RETRIES) {
        softRetries++;
        // Emit only when a retry actually runs; the status gate still drops it
        // for a fast recovery and dedups repeated attempts across the turn.
        emitStatus("Muse returned an error message, retrying");
        await sleep(options.softRetryDelayMs ?? SOFT_RETRY_DELAY_MS, signal);
        turn = await sendTurn(lastTurnText, { stream: lastTurnStream });
        rawReply = turn.text;
        continue;
      }
      // Retries exhausted: return the sentence as final text, as before, so a
      // genuine refusal is still visible; never route it through repair.
      finalParsed = { kind: "final", text: refusalText };
      break;
    }
    const parsed = parseReply(rawReply, {
      tools,
      parallel,
      maxBatch: MAX_BATCH,
      toolChoice,
      requireJson: Boolean(effectiveFormat) && tools.length === 0 && protocolSignal(rawReply) !== undefined,
    });
    let errorList;
    if (parsed.kind === "invalid") {
      errorList = parsed.errors;
    } else if (parsed.kind === "final" && effectiveFormat) {
      const checked = validateStructured(parsed.text, effectiveFormat);
      if (checked.ok) {
        finalParsed = { kind: "final", text: parsed.text, structured: checked.value };
        break;
      }
      errorList = [checked.error];
    } else {
      finalParsed = parsed;
      break;
    }
    if (repairs >= MAX_REPAIRS) {
      const code = tools.length && (toolChoice === "required" || typeof toolChoice === "object")
        ? "tool_call_required"
        : effectiveFormat ? "structured_output_invalid" : "invalid_muse_reply";
      throw new MuseReplyError(
        `Muse reply was not usable after ${repairs} repair attempt(s): ${errorList.join("; ")}`,
        { code, status: 502 },
      );
    }
    repairs++;
    emitStatus("Previous reply was invalid, retrying");
    const fixInstruction = repairInstruction(errorList, effectiveFormat);
    lastTurnText = `[REPAIR ${repairs}/${MAX_REPAIRS}]\n${fixInstruction}`;
    lastTurnStream = false;
    turn = await sendTurn(lastTurnText, { stream: false });
    rawReply = turn.text;
  }

  statusGate.close();
  let toolCalls;
  let finishReason = "stop";
  let text = null;
  if (finalParsed.kind === "tools") {
    toolCalls = finalParsed.calls.map((call) => ({
      id: newId("call"),
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    }));
    finishReason = "tool_calls";
  } else {
    text = effectiveFormat ? finalParsed.text : stripHatchWidgets(finalParsed.text);
  }

  // Structured-output no-tool calls are one-shot auxiliaries (title, memory
  // extraction, evaluation): never cache them, delete the side chat as soon
  // as the reply lands. oneshotTtlMs=0 extends that to every
  // no-tool call. A prefix-cache hit is a real continuation, never ephemeral.
  const oneshotTtlMs = options.oneshotTtlMs ?? 60_000;
  const ephemeral = !tools.length && !pinWithoutTools && !cacheHit && (oneshotTtlMs <= 0 || Boolean(effectiveFormat));
  if (options.threadCache && staleOverflowEntry) {
    options.threadCache.remove?.(staleOverflowEntry.sessionId);
    pendingEvictions = [...pendingEvictions, staleOverflowEntry.sessionId];
    pendingEvictedEntries = [...pendingEvictedEntries, staleOverflowEntry];
  }
  if (options.threadCache && !ephemeral) {
    const remembered = options.threadCache.remember({
      sessionId,
      messages: rawMessages,
      headerKey,
      baselineSeq: replySeq,
      // Tool conversations are the client's main agent loop and stay cached
      // for the full TTL, as do explicitly pinned no-tool sessions whose
      // continuity lives in the side chat. Other no-tool calls are usually
      // one-shot auxiliaries (title generation, memory extraction,
      // evaluation), so their side chats expire quickly instead of
      // lingering in the Muse chat list.
      ttlMs: tools.length || pinWithoutTools ? undefined : oneshotTtlMs,
      sessionKey: sessionKey ?? undefined,
      accountId: gateway.accountId ?? null,
    });
    pendingEvictions = [...pendingEvictions, ...remembered.evicted];
    pendingEvictedEntries = [...pendingEvictedEntries, ...(remembered.evictedEntries ?? [])];
  }

  // Usage counts what this turn actually sent. On a thread-cache hit only
  // the delta goes to Muse; the rest of the context already lives in the
  // side chat, so it is reported as cached_tokens instead of being
  // re-counted in prompt_tokens every turn. Re-counting the full history
  // each turn made clients that sum usage pin their context meter at
  // ~100% after a handful of turns. Native adapters add cached_tokens
  // back when they need the full context size.
  const sentTokens = estimateTokens(prompt) + attachments.reduce((n, a) => n + estimateAttachmentTokens(a), 0);
  // Full context size comes from the uncapped transcript, not the prompt
  // actually sent: the sent prompt is truncated to maxPromptChars, so
  // deriving context size from it pinned the reported size at the cap
  // (~70K with attachments) no matter how long the conversation grew,
  // freezing client context meters and compaction triggers. On the
  // delta path the side chat really does hold the whole history, and on
  // a full replay the client context is still that large, so report the
  // remainder as cached_tokens either way; native adapters add it back.
  const fullTokens = Math.ceil((fullPrompt.contextChars ?? fullPrompt.prompt.length) / 4)
    + (fullPrompt.attachments ?? []).reduce((n, a) => n + estimateAttachmentTokens(a), 0);
  const cachedTokens = Math.max(0, fullTokens - sentTokens);
  const usage = {
    prompt_tokens: sentTokens,
    prompt_tokens_details: { cached_tokens: cachedTokens },
    completion_tokens: estimateTokens(rawReply),
    total_tokens: 0,
  };
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;

  try { options.onCacheOutcome?.(cacheOutcome); } catch { /* diagnostics only */ }
  return {
    text,
    toolCalls,
    finishReason,
    usage,
    sessionId,
    rawReply,
    replySeq,
    repairs,
    cached: Boolean(cacheHit),
    cacheOutcome,
    ephemeral,
    overflowed: Boolean(fullPrompt.overflowed),
    ...(fullPrompt.overflowed ? { overflow: fullPrompt.overflow } : {}),
    evictedSessions: [...new Set(pendingEvictions)],
    evictedEntries: pendingEvictedEntries,
    gateway,
    accountId: gateway.accountId ?? null,
    structured: finalParsed.kind === "final" ? finalParsed.structured : undefined,
  };
}


