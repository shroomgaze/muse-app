// Request orchestration: prompt building, Muse turn execution, repair loop,
// structured output validation and OpenAI-shaped results.
import { createHash, randomUUID } from "node:crypto";
import { boolEnv, numEnv } from "./config.mjs";
import { attachmentError, DEFAULT_INLINE_ATTACHMENT_BYTES } from "./core/attachments.mjs";
import { newId } from "./core/prompt.mjs";
import { parseReply, protocolSignal } from "./core/reply.mjs";
import { waitForReply } from "./core/link.mjs";
import { MuseReplyError } from "./core/errors.mjs";
import { buildPrompt, MAX_BATCH, MAX_REPAIRS, normalizeToolChoice, normalizeTools, protocolHeader, repairInstruction, validateStructured } from "./core/protocol.mjs";

const estimateTokens = (text) => Math.ceil(String(text ?? "").length / 4);

/**
 * Execute one chat completion against Muse.
 * options: gateway, signal, keepThreads, timeoutMs, sessionId? (for tests/callers)
 * Returns { text, toolCalls?, finishReason, usage, sessionId, rawReply, structured? }
 */
export async function completeChat(options) {
  const { gateway, signal } = options;
  if (!gateway) throw new Error("completeChat requires a gateway");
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
  const responseFormat = request.response_format && typeof request.response_format === "object" ? request.response_format : undefined;
  if (responseFormat && !["json_object", "json_schema", "text"].includes(responseFormat.type)) {
    throw new MuseReplyError(`unsupported response_format type ${JSON.stringify(responseFormat.type)}`, { code: "invalid_request", status: 400 });
  }
  const effectiveFormat = responseFormat && responseFormat.type !== "text" ? responseFormat : undefined;
  if (effectiveFormat?.type === "json_schema" && !(effectiveFormat.json_schema?.schema ?? effectiveFormat.schema)) {
    throw new MuseReplyError("response_format json_schema requires a schema", { code: "invalid_request", status: 400 });
  }
  const parallel = request.parallel_tool_calls !== false;
  const timeoutMs = options.timeoutMs ?? numEnv("MUSE_APP_REPLY_TIMEOUT", 240) * 1000;
  const headerText = protocolHeader({ tools, toolChoice, responseFormat: effectiveFormat, parallel });
  const headerKey = createHash("sha256").update(headerText).digest("hex");
  let cacheHit = null;
  let pendingEvictions = [];
  // Explicit client session affinity (x-session-id / metadata.session_id),
  // Session affinity: pin the main tool conversation to one Muse side chat.
  // No-tool auxiliary calls never pin, so titles/memory/evaluation cannot
  // pollute or collide with the main agent loop even if they share the id.
  const sessionKey = tools.length && typeof options.sessionKey === "string" && options.sessionKey ? options.sessionKey : null;
  if (options.threadCache && !options.sessionId) {
    const found = options.threadCache.find(rawMessages, headerKey);
    cacheHit = found.hit;
    pendingEvictions = found.evicted;
    if (!cacheHit && sessionKey) {
      const pinned = options.threadCache.findBySessionKey(sessionKey);
      if (pinned) cacheHit = { ...pinned, resync: true };
    }
  }
  const fullPrompt = buildPrompt({ messages: rawMessages, tools, toolChoice, responseFormat: effectiveFormat, parallel, resync: Boolean(cacheHit?.resync), maxChars: numEnv("MUSE_APP_MAX_PROMPT_CHARS", 180_000) });
  const deltaMessages = cacheHit && !cacheHit.resync && rawMessages.length > cacheHit.messagesCount ? rawMessages.slice(cacheHit.messagesCount) : null;
  const promptData = deltaMessages
    ? buildPrompt({ messages: deltaMessages, tools, toolChoice, responseFormat: effectiveFormat, parallel, update: true, maxChars: numEnv("MUSE_APP_MAX_PROMPT_CHARS", 180_000) })
    : fullPrompt;
  const { prompt, attachments } = promptData;
  const inlineMax = numEnv("MUSE_APP_INLINE_FILE_MAX_BYTES", DEFAULT_INLINE_ATTACHMENT_BYTES);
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

  const sessionId = options.sessionId ?? cacheHit?.sessionId ?? randomUUID();
  // Record before sending so a crash mid-turn still leaves a cleanup trail.
  try { options.onSession?.(sessionId); } catch { /* ignore */ }
  let baseline = options.baseline ?? cacheHit?.baselineSeq ?? 0;
  let rawReply = "";
  let finalParsed;
  let repairs = 0;
  let replySeq = 0;
  const streamPlain = Boolean(options.onTextDelta) && tools.length === 0 && !effectiveFormat;

  // Muse often emits no agent.status during tool turns, which leaves
  // reasoning-rendering clients with no thinking block at all
  // for that step. Synthesize one honest progress line per tool turn,
  // derived from the tool results being reviewed; real Muse activity
  // lines still stream in after it via onStatus.
  // Status gate: buffer progress lines for a short threshold so fast turns
  // (a plain hello) finish before any thinking block is created. Lines
  // still buffered at reply time are dropped; after the threshold they
  // flush and stream live. Generic presence/planning lines never pass.
  const statusGate = (() => {
    const seen = new Set();
    const queue = [];
    let flushed = numEnv("MUSE_APP_STATUS_DELAY_MS", 2_500) <= 0;
    let timer = null;
    const generic = /^(planning next step|thinking|is working|is responding|working|responding)[.…]*$/i;
    const flush = () => { flushed = true; for (const t of queue.splice(0)) options.onStatus?.(t); };
    return {
      emit(line) {
        const text = typeof line === "string" ? line.trim() : "";
        if (!text || seen.has(text) || !options.onStatus || generic.test(text)) return;
        seen.add(text);
        if (flushed) { options.onStatus(text); return; }
        queue.push(text);
        if (!timer) { timer = setTimeout(flush, numEnv("MUSE_APP_STATUS_DELAY_MS", 2_500)); timer.unref?.(); }
      },
      close() { if (timer) clearTimeout(timer); queue.length = 0; },
    };
  })();
  const emitStatus = statusGate.emit;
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
    // Include the step ordinal: repeated calls to the same tool otherwise
    // produce byte-identical thinking blocks every step, and clients that
    // dedupe/group identical thinking stop showing the
    // multistep collapsible for them.
    const step = (rawMessages ?? []).filter((m) => m?.role === "tool" || m?.role === "function").length;
    if (trailing.length === 1) emitStatus(`Reviewing ${trailing[0]} result (step ${step}), planning next step`);
    else if (trailing.length > 1) emitStatus(`Reviewing ${trailing.length} tool results (${trailing.join(", ")}) at step ${step}, planning next step`);
    // First step: no synthesized line. A plain answer should not grow a
    // thinking block just because tools were available.
  }

  const sendTurn = async (text, { stream = false } = {}) => {
    const sent = await gateway.sendChat({ text, items: [{ type: "text", text }, ...sentAttachments], sessionId, signal });
    const onUpdate = stream
      ? (delta, full) => {
          if (/^\s*\{\s*"type"\s*:/.test(full)) return; // never stream a possible tool envelope
          options.onTextDelta(delta, full);
        }
      : undefined;
    const reply = await waitForReply(gateway, sessionId, baseline, {
      signal, timeoutMs, pollMs: stream ? 250 : 700, onUpdate,
      onStatus: emitStatus,
    });
    baseline = reply.seq;
    replySeq = reply.seq;
    return { ...reply, ack: sent };
  };

  let turn = await sendTurn(prompt, { stream: streamPlain });
  rawReply = turn.text;

  for (;;) {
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
    turn = await sendTurn(`[REPAIR ${repairs}/${MAX_REPAIRS}]\n${fixInstruction}`, { stream: false });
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
    text = finalParsed.text;
  }

  // Structured-output no-tool calls are one-shot auxiliaries (title, memory
  // extraction, evaluation): never cache them, delete the side chat as soon
  // as the reply lands. MUSE_APP_ONESHOT_TTL_MS=0 extends that to every
  // no-tool call. A prefix-cache hit is a real continuation, never ephemeral.
  const oneshotTtlMs = numEnv("MUSE_APP_ONESHOT_TTL_MS", 60_000);
  const ephemeral = !tools.length && !cacheHit && (oneshotTtlMs <= 0 || Boolean(effectiveFormat));
  if (options.threadCache && !ephemeral) {
    const remembered = options.threadCache.remember({
      sessionId,
      messages: rawMessages,
      headerKey,
      baselineSeq: replySeq,
      // Tool conversations are the client's main agent loop and stay cached
      // for the full TTL. No-tool calls are usually one-shot auxiliaries
      // (title generation, memory extraction, evaluation), so their side
      // chats expire quickly instead of lingering in the Muse chat list.
      ttlMs: tools.length ? undefined : oneshotTtlMs,
      sessionKey: sessionKey ?? undefined,
    });
    pendingEvictions = [...pendingEvictions, ...remembered.evicted];
  }

  const usage = {
    prompt_tokens: estimateTokens(fullPrompt.prompt) + attachments.reduce((n, a) => n + Math.ceil((a.data_base64?.length ?? 0) / 4), 0),
    completion_tokens: estimateTokens(rawReply),
    total_tokens: 0,
  };
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;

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
    ephemeral,
    evictedSessions: [...new Set(pendingEvictions)],
    structured: finalParsed.kind === "final" ? finalParsed.structured : undefined,
  };
}

export function shouldDeleteThreads() {
  return !boolEnv("MUSE_APP_KEEP_THREADS", false);
}

