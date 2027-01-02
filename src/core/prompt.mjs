// OpenAI messages / tools -> Muse prompt text and inline attachments.
import { randomUUID } from "node:crypto";
import {
  attachmentError, attachmentLabel, attachmentTypeForMime, audioMimeForFormat,
  canonicalBase64, extForMime, MAX_ATTACHMENTS, mimeForFilename, normalizeMime,
  parseDataUrl, sanitizeFilename,
} from "./attachments.mjs";

const DEFAULT_TOOL_RESULT_CAP = 60_000;
export const DEFAULT_OVERFLOW_THRESHOLD_CHARS = 900_000;
export const DEFAULT_OVERFLOW_KEEP_RECENT_CHARS = 120_000;
export const DEFAULT_OVERFLOW_PREVIEW_HEAD_CHARS = 4_000;
export const DEFAULT_OVERFLOW_PREVIEW_TAIL_CHARS = 8_000;

export function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p && (p.type === "text" || p.type === "input_text") && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

function addAttachment(attachments, { mime, data, filename, fallbackPrefix = "file", requireImage = false }) {
  const normalized = normalizeMime(mime) || mimeForFilename(filename);
  if (requireImage && !normalized.startsWith("image/")) {
    throw attachmentError(`image parts must use an image MIME type (got ${normalized}).`);
  }
  const name = sanitizeFilename(filename, normalized, { prefix: fallbackPrefix, index: attachments.length + 1 });
  const { base64 } = canonicalBase64(data, { what: `attachment ${name}` });
  const attachment = {
    type: attachmentTypeForMime(normalized),
    mime_type: normalized,
    data_base64: base64,
    filename: name,
  };
  attachments.push(attachment);
  return attachment;
}

function isRemoteUrl(value) {
  return /^https?:\/\//i.test(String(value ?? ""));
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.length) return value;
  }
  return undefined;
}

export function extractContentParts(content, attachments) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const lines = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
      lines.push(part.text);
    } else if (part.type === "image_url" || part.type === "input_image") {
      const raw = part.image_url ?? part.url ?? part.image;
      const url = typeof raw === "string" ? raw : raw?.url ?? raw?.data;
      if (typeof url !== "string" || !url) { lines.push("[image omitted: invalid image reference]"); continue; }
      if (url.startsWith("data:")) {
        const parsed = parseDataUrl(url);
        const attachment = addAttachment(attachments, {
          mime: parsed.mime, data: parsed.data, filename: firstString(part.filename, raw?.filename),
          fallbackPrefix: "image", requireImage: true,
        });
        lines.push(attachmentLabel(attachment.mime_type, attachment.filename));
      } else if (isRemoteUrl(url)) {
        lines.push("[image URL omitted by muse-app; send a data URL or base64 image]");
      } else {
        lines.push("[image omitted: invalid image reference]");
      }
    } else if (part.type === "file" || part.type === "input_file") {
      const fileObject = part.file && typeof part.file === "object" ? part.file : {};
      const filename = firstString(fileObject.filename, part.filename, fileObject.name, part.name);
      const declaredMime = firstString(fileObject.mime_type, fileObject.mimeType, part.mime_type, part.mimeType);
      if (part.file_id ?? fileObject.file_id) {
        lines.push("[file omitted: file_id references are not supported; send inline data]");
        continue;
      }
      const rawData = firstString(
        fileObject.file_data, fileObject.data, part.file_data, part.data,
        typeof part.file === "string" ? part.file : undefined,
      );
      const rawUrl = firstString(fileObject.file_url, fileObject.url, part.file_url, part.url);
      const source = rawData ?? rawUrl;
      if (!source) { lines.push(`[file omitted: ${filename ?? "file"}; missing file data]`); continue; }
      if (source.startsWith("data:")) {
        const parsed = parseDataUrl(source);
        const attachment = addAttachment(attachments, {
          mime: parsed.mime || normalizeMime(declaredMime) || mimeForFilename(filename),
          data: parsed.data, filename: filename ?? undefined, fallbackPrefix: "file",
        });
        lines.push(attachmentLabel(attachment.mime_type, attachment.filename));
      } else if (isRemoteUrl(source)) {
        lines.push("[file URL omitted by muse-app; send a data URL or base64 file]");
      } else {
        const mime = normalizeMime(declaredMime) || mimeForFilename(filename);
        if (mime === "application/octet-stream" && !filename) {
          throw attachmentError("File attachment needs a filename, mime_type, or data URL MIME type.");
        }
        const attachment = addAttachment(attachments, {
          mime, data: source, filename: filename ?? undefined, fallbackPrefix: "file",
        });
        lines.push(attachmentLabel(attachment.mime_type, attachment.filename));
      }
    } else if (part.type === "input_audio" || part.type === "audio") {
      const candidate = typeof part.input_audio === "object" && part.input_audio ? part.input_audio
        : typeof part.audio === "object" && part.audio ? part.audio : part;
      const raw = firstString(
        candidate.data, candidate.file_data, part.data, part.file_data,
        typeof part.input_audio === "string" ? part.input_audio : undefined,
        typeof part.audio === "string" ? part.audio : undefined,
      );
      const rawUrl = firstString(candidate.url, candidate.file_url, part.url, part.file_url);
      const format = firstString(candidate.format, part.format)?.toLowerCase().replace(/^\./, "");
      const declaredMime = firstString(candidate.mime_type, part.mime_type, candidate.mimeType, part.mimeType);
      const filename = firstString(candidate.filename, part.filename);
      const source = raw ?? rawUrl;
      if (!source) { lines.push("[audio omitted: missing audio data]"); continue; }
      if (isRemoteUrl(source)) { lines.push("[audio URL omitted by muse-app; send a data URL or base64 audio]"); continue; }
      let mime;
      let data;
      if (source.startsWith("data:")) {
        const parsed = parseDataUrl(source);
        mime = normalizeMime(declaredMime) || parsed.mime || audioMimeForFormat(format);
        data = parsed.data;
      } else {
        mime = normalizeMime(declaredMime) || audioMimeForFormat(format);
        data = source;
      }
      const fallbackName = filename ?? `audio-${attachments.length + 1}.${format || extForMime(mime) || "wav"}`;
      const attachment = addAttachment(attachments, {
        mime, data, filename: fallbackName, fallbackPrefix: "audio",
      });
      lines.push(attachmentLabel(attachment.mime_type, attachment.filename));
    } else if (part.type === "video_url" || part.type === "input_video") {
      const raw = part.video_url ?? part.input_video ?? part.url ?? part.data;
      const url = typeof raw === "string" ? raw : raw?.url ?? raw?.data ?? raw?.file_data;
      const declaredMime = firstString(part.mime_type, part.mimeType);
      const filename = firstString(part.filename, raw?.filename);
      if (typeof url !== "string" || !url) { lines.push("[video omitted: missing video data]"); continue; }
      if (isRemoteUrl(url)) { lines.push("[video URL omitted by muse-app; send a data URL or base64 video]"); continue; }
      if (!url.startsWith("data:")) { lines.push("[video omitted: send a data URL or base64 video]"); continue; }
      const parsed = parseDataUrl(url);
      const attachment = addAttachment(attachments, {
        mime: normalizeMime(declaredMime) || parsed.mime || "video/mp4",
        data: parsed.data, filename: filename ?? undefined, fallbackPrefix: "video",
      });
      lines.push(attachmentLabel(attachment.mime_type, attachment.filename));
    }
  }
  return lines.join("\n");
}

function clip(text, cap) {
  if (text.length <= cap) return text;
  const keep = Math.max(0, cap - 90);
  const head = keep - Math.floor(keep * 0.4);
  const tail = keep - head;
  return `${text.slice(0, head)}\n[truncated: showing ${head} of ${text.length} chars at start, plus last ${tail} chars — send less or split the request]\n${text.slice(text.length - tail)}`;
}

function renderBlock(block) {
  return block.label ? `${block.label}\n${block.body}` : block.body;
}

function addTextAttachment(attachments, filename, text) {
  const data = Buffer.from(String(text ?? ""), "utf8").toString("base64");
  addAttachment(attachments, { mime: "text/plain", data, filename });
  return attachments[attachments.length - 1];
}

/**
 * Serialize OpenAI chat messages into structured transcript blocks and
 * inline attachments. The blocks keep their role boundaries so long-history
 * overflow can archive older blocks without re-parsing the transcript.
 */
export function serializeMessageBlocks(messages, { toolResultCap = DEFAULT_TOOL_RESULT_CAP } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) throw new Error("messages must be a non-empty array");
  const attachments = [];
  const callNames = new Map();
  const blocks = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const role = message.role;
    if (role === "system" || role === "developer") {
      const text = contentText(message.content) || extractContentParts(message.content, []);
      if (text) blocks.push({ role: "system", label: "[SYSTEM INSTRUCTIONS]", body: text });
    } else if (role === "user") {
      const text = extractContentParts(message.content, attachments);
      blocks.push({ role: "user", label: "[USER]", body: text });
    } else if (role === "assistant") {
      const text = typeof message.content === "string" ? message.content : contentText(message.content);
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      for (const call of calls) {
        const fn = call?.function ?? call;
        if (fn?.name) callNames.set(call.id ?? fn.name, fn.name);
      }
      const pieces = [];
      if (text) pieces.push(text);
      if (calls.length) {
        const normalized = calls.map((call) => {
          const fn = call?.function ?? call;
          let args = fn?.arguments ?? {};
          if (typeof args === "string") { try { args = JSON.parse(args); } catch { /* keep raw */ } }
          return { name: fn?.name ?? "unknown", arguments: args };
        });
        const envelope = normalized.length === 1
          ? { type: "tool_call", ...normalized[0] }
          : { type: "tool_calls", calls: normalized };
        pieces.push(JSON.stringify(envelope));
      }
      if (pieces.length) blocks.push({ role: "assistant", label: "[ASSISTANT]", body: pieces.join("\n") });
    } else if (role === "tool" || role === "function") {
      const name = message.name || callNames.get(message.tool_call_id) || message.tool_call_id || "tool";
      const text = typeof message.content === "string" ? message.content : extractContentParts(message.content, attachments);
      blocks.push({ role: "tool", label: `[TOOL_RESULT ${name}]`, body: clip(text, toolResultCap) });
    }
  }
  if (!blocks.length) throw new Error("messages contained no supported content");
  // History replays every attachment ever sent (e.g. each screenshot a tool
  // returned), so a long session would eventually exceed the per-request cap
  // and fail forever. Keep only the most recent attachments instead.
  let kept = attachments;
  if (attachments.length > MAX_ATTACHMENTS) {
    kept = attachments.slice(-MAX_ATTACHMENTS);
    blocks.unshift({
      role: "system", label: "",
      body: `[muse-app: ${attachments.length - MAX_ATTACHMENTS} older attachment(s) omitted; only the most recent ${MAX_ATTACHMENTS} are attached]`,
    });
  }
  return { blocks, attachments: kept };
}

/**
 * Serialize OpenAI chat messages into a single Muse prompt transcript.
 * Returns the transcript text and any inline images to attach to the chat message.
 */
export function serializeMessages(messages, options = {}) {
  const { blocks, attachments } = serializeMessageBlocks(messages, options);
  return { transcript: blocks.map(renderBlock).join("\n\n"), attachments };
}

function previewBlock(block, filename, headChars, tailChars) {
  const body = String(block.body ?? "");
  const head = body.slice(0, headChars);
  const tail = tailChars > 0 ? body.slice(-tailChars) : "";
  const omitted = Math.max(0, body.length - head.length - tail.length);
  return {
    ...block,
    body: `[Full content attached to this message as \`${filename}\` (${body.length} chars). Read the attachment for the complete text; it is not a file in the workspace, so do not look for it on the filesystem.]\n\n[PREVIEW START]\n${head}\n[... ${omitted} chars omitted; see the attached ${filename} ...]\n${tail}\n[PREVIEW END]`,
  };
}

/**
 * Offload older turns (or an oversized latest turn) to plain-text attachments
 * when the prompt exceeds the configured threshold. Pure function: returns the
 * shortened inline transcript plus the attachments and metadata.
 */
export function applyOverflow({
  blocks = [],
  attachments = [],
  headerLength = 0,
  threshold = DEFAULT_OVERFLOW_THRESHOLD_CHARS,
  keepRecentChars = DEFAULT_OVERFLOW_KEEP_RECENT_CHARS,
  previewHeadChars = DEFAULT_OVERFLOW_PREVIEW_HEAD_CHARS,
  previewTailChars = DEFAULT_OVERFLOW_PREVIEW_TAIL_CHARS,
} = {}) {
  const originalTranscript = blocks.map(renderBlock).join("\n\n");
  const base = {
    overflowed: false,
    transcript: originalTranscript,
    attachments,
    originalChars: originalTranscript.length,
    inlineChars: originalTranscript.length,
    archivedChars: 0,
    attachmentNames: [],
  };
  if (!(threshold > 0) || !blocks.length) return base;
  if (headerLength + 1 + originalTranscript.length <= threshold) return base;
  const systemBlocks = blocks.filter((block) => block.role === "system");
  const restBlocks = blocks.filter((block) => block.role !== "system");
  if (!restBlocks.length) return base;

  const systemText = systemBlocks.map(renderBlock).join("\n\n");
  let keepBudget = Math.max(1, Math.min(keepRecentChars, Math.floor(threshold / 2)));
  const overhead = headerLength + systemText.length;
  if (overhead + keepBudget > threshold) keepBudget = Math.max(1, threshold - overhead);
  const perTurnCap = Math.max(1, keepBudget);

  const lastBlock = restBlocks[restBlocks.length - 1];
  let lastInline = lastBlock;
  let lastAttachmentName = null;
  if (renderBlock(lastBlock).length > perTurnCap
    && lastBlock.body.length > previewHeadChars + previewTailChars) {
    lastAttachmentName = restBlocks.length === 1 ? "prompt_context.txt" : "latest_turn.txt";
    lastInline = previewBlock(lastBlock, lastAttachmentName, previewHeadChars, previewTailChars);
  }

  let splitIndex = restBlocks.length - 1;
  let keptChars = renderBlock(lastInline).length;
  while (splitIndex > 0) {
    const candidate = restBlocks[splitIndex - 1];
    const candidateLen = renderBlock(candidate).length;
    if (candidateLen > perTurnCap || keptChars + candidateLen > keepBudget) break;
    splitIndex--;
    keptChars += candidateLen;
  }
  const older = restBlocks.slice(0, splitIndex);
  const recent = [...restBlocks.slice(splitIndex, -1), lastInline];
  if (!older.length && !lastAttachmentName) return base;

  const overflowAttachments = [];
  let historyChars = 0;
  if (older.length) {
    const historyText = older.map(renderBlock).join("\n\n");
    historyChars = historyText.length;
    addTextAttachment(overflowAttachments, "conversation_history.txt", historyText);
  }
  if (lastAttachmentName) {
    addTextAttachment(overflowAttachments, lastAttachmentName, renderBlock(lastBlock));
  }

  let combined = [...overflowAttachments, ...attachments];
  let omittedNote = "";
  if (combined.length > MAX_ATTACHMENTS) {
    const room = Math.max(0, MAX_ATTACHMENTS - overflowAttachments.length);
    const keptExisting = room > 0 ? attachments.slice(-room) : [];
    const omitted = attachments.length - keptExisting.length;
    if (omitted > 0) {
      omittedNote = `[muse-app: ${omitted} older attachment(s) omitted; only the most recent ${MAX_ATTACHMENTS} are attached]`;
    }
    combined = [...overflowAttachments, ...keptExisting];
  }

  const notes = [];
  if (older.length) {
    notes.push(`[Earlier conversation attached to this message as \`conversation_history.txt\` (${older.length} earlier message(s), ~${Math.max(1, Math.round(historyChars / 1024))} KB). Older history was moved out of the chat input; read the attached \`conversation_history.txt\` whenever you need earlier facts, paths, decisions, or tool results. It is not a file in the workspace, so do not look for it on the filesystem.]`);
  }
  if (lastAttachmentName) {
    notes.push(`[Latest turn attached to this message as \`${lastAttachmentName}\`. Read the attached \`${lastAttachmentName}\` whenever you need the complete text; the inline copy is only a preview. It is not a file in the workspace, so do not look for it on the filesystem.]`);
  }
  if (omittedNote) notes.push(omittedNote);

  const inlineTranscript = [
    ...systemBlocks.map(renderBlock),
    notes.join("\n"),
    ...recent.map(renderBlock),
  ].filter(Boolean).join("\n\n");

  return {
    overflowed: true,
    transcript: inlineTranscript,
    attachments: combined,
    originalChars: originalTranscript.length,
    inlineChars: inlineTranscript.length,
    archivedChars: historyChars + (lastAttachmentName ? renderBlock(lastBlock).length : 0),
    attachmentNames: overflowAttachments.map((attachment) => attachment.filename),
  };
}

export function fitPrompt(transcript, cap) {
  if (transcript.length <= cap) return transcript;
  const note = `\n[... muse-app: prompt truncated, showing {kept} of ${transcript.length} chars — reduce messages or tool output ...]\n`;
  const keep = Math.max(1000, cap - note.length);
  const headLen = Math.floor(keep * 0.35);
  const tailLen = keep - headLen;
  const marker = note.replace("{kept}", String(headLen + tailLen));
  return transcript.slice(0, headLen) + marker + transcript.slice(transcript.length - tailLen);
}

/** Extract a JSON value from a model reply that may be wrapped in a code fence. */
export function parseJsonOutput(text) {
  if (typeof text !== "string") return undefined;
  let trimmed = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fence) trimmed = fence[1].trim();
  try { return JSON.parse(trimmed); } catch { /* fall through */ }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try { return JSON.parse(trimmed.slice(first, last + 1)); } catch { /* ignore */ }
  }
  return undefined;
}

export function toolDefinitionsForPrompt(tools) {
  return tools.map((tool) => {
    const fn = tool?.function ?? tool;
    const parameters = fn?.parameters ?? { type: "object", properties: {} };
    return {
      name: fn?.name,
      description: fn?.description ?? "",
      parameters,
    };
  }).filter((t) => t.name);
}

export function newId(prefix = "call") {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
}
