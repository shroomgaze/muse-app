// OpenAI messages / tools -> Muse prompt text and inline attachments.
import { randomUUID } from "node:crypto";

const DEFAULT_TOOL_RESULT_CAP = 60_000;

export function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p && (p.type === "text" || p.type === "input_text") && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

function parseDataUrl(url) {
  const match = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(url);
  if (!match || !/base64/i.test(url.slice(0, url.indexOf(",")))) return undefined;
  return { mime: match[1] || "application/octet-stream", data: match[2] };
}

export function extractContentParts(content, attachments) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const lines = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if ((part.type === "text" || part.type === "input_text") && typeof part.text === "string") {
      lines.push(part.text);
    } else if (part.type === "image_url" || part.type === "input_image") {
      const raw = part.image_url ?? part.url ?? part.image;
      const url = typeof raw === "string" ? raw : raw?.url;
      if (typeof url !== "string") { lines.push("[image omitted: invalid image reference]"); continue; }
      if (url.startsWith("data:")) {
        const parsed = parseDataUrl(url);
        if (parsed) {
          const ext = parsed.mime.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "img";
          const filename = `image-${attachments.length + 1}.${ext}`;
          attachments.push({ type: "image", mime_type: parsed.mime, data_base64: parsed.data, filename });
          lines.push(`[image attached: ${filename}]`);
        } else {
          lines.push("[image omitted: invalid data URL]");
        }
      } else {
        lines.push("[image URL omitted by muse-app; send a data URL or base64 image]");
      }
    } else if (part.type === "file" || part.type === "input_file") {
      lines.push(`[file omitted: ${part.filename ?? "file"}; pass text inline]`);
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

/**
 * Serialize OpenAI chat messages into a single Muse prompt transcript.
 * Returns the transcript text and any inline images to attach to the chat message.
 */
export function serializeMessages(messages, { toolResultCap = DEFAULT_TOOL_RESULT_CAP } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) throw new Error("messages must be a non-empty array");
  const attachments = [];
  const callNames = new Map();
  const blocks = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const role = message.role;
    if (role === "system" || role === "developer") {
      const text = contentText(message.content) || extractContentParts(message.content, []);
      if (text) blocks.push(`[SYSTEM INSTRUCTIONS]\n${text}`);
    } else if (role === "user") {
      const text = extractContentParts(message.content, attachments);
      blocks.push(`[USER]\n${text}`);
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
      if (pieces.length) blocks.push(`[ASSISTANT]\n${pieces.join("\n")}`);
    } else if (role === "tool" || role === "function") {
      const name = message.name || callNames.get(message.tool_call_id) || message.tool_call_id || "tool";
      const text = typeof message.content === "string" ? message.content : extractContentParts(message.content, attachments);
      blocks.push(`[TOOL_RESULT ${name}]\n${clip(text, toolResultCap)}`);
    }
  }
  if (!blocks.length) throw new Error("messages contained no supported content");
  return { transcript: blocks.join("\n\n"), attachments };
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
