// Parse Muse's reply into final text or validated OpenAI-style tool calls.
import { validateSchema } from "./schema.mjs";

const ENVELOPE_TYPES = new Set(["final", "tool_call", "tool_calls"]);
const FENCE = /```|~~~/;
const PREAMBLE_WORDS = /\b(example|examples|e\.g\.|i\.e\.|protocol|json|envelope|format|syntax|quote|quoted|reply|response|looks?\s+like|such\s+as|sample|template)\b/i;

function scanObjects(text) {
  const hits = [];
  let from = 0;
  while (from < text.length) {
    const start = text.indexOf("{", from);
    if (start < 0) break;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) { end = i; break; }
    }
    if (end < 0) { from = start + 1; continue; }
    try {
      hits.push({ value: JSON.parse(text.slice(start, end + 1)), start, end: end + 1 });
      from = end + 1;
    } catch {
      from = start + 1;
    }
  }
  return hits;
}

function envelopeHits(text) {
  return scanObjects(text).filter((h) => h.value && typeof h.value === "object" && !Array.isArray(h.value) && ENVELOPE_TYPES.has(h.value.type));
}

function isShortPreamble(prefix) {
  const p = prefix.trim();
  if (!p) return true;
  if (p.length > 120) return false;
  if (p.split("\n").length > 2) return false;
  if (/[`{}]/.test(p)) return false;
  if (/[:<>]/.test(p)) return false;
  if (PREAMBLE_WORDS.test(p)) return false;
  if (/[.!?]\s*$/.test(p)) return false;
  return true;
}

function salvageFinalHit(text) {
  const trimmed = text.trim();
  const starts = [...trimmed.matchAll(/\{\s*"type"\s*:\s*"final"\s*,\s*"text"\s*:\s*"/g)].map((m) => m.index ?? -1);
  if (starts.length !== 1) return undefined;
  const start = starts[0];
  const body = trimmed.slice(start);
  const match = body.match(/^\{\s*"type"\s*:\s*"final"\s*,\s*"text"\s*:\s*"([\s\S]*)"\s*\}\s*$/);
  if (!match) return undefined;
  const raw = match[1];
  const escaped = raw.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t");
  let value = raw;
  try {
    const decoded = JSON.parse(`"${escaped}"`);
    if (typeof decoded === "string") value = decoded;
  } catch { /* keep raw */ }
  const origin = text.length - text.trimStart().length;
  return { value, start: origin + start, end: origin + start + body.length };
}

function protocolShape(text) {
  const hits = envelopeHits(text);
  if (hits.length > 1) return { kind: "ambiguous", count: hits.length };
  if (hits.length === 1) {
    const hit = hits[0];
    const prefix = text.slice(0, hit.start);
    const suffix = text.slice(hit.end);
    if (suffix.trim() !== "" || FENCE.test(prefix) || FENCE.test(suffix) || !isShortPreamble(prefix)) return { kind: "none" };
    return { kind: "shape", type: hit.value.type, obj: hit.value };
  }
  const salvaged = salvageFinalHit(text);
  if (salvaged) {
    const prefix = text.slice(0, salvaged.start);
    const suffix = text.slice(salvaged.end);
    if (suffix.trim() === "" && !FENCE.test(prefix) && isShortPreamble(prefix)) {
      return { kind: "shape", type: "final", finalText: salvaged.value };
    }
  }
  return { kind: "none" };
}

export function protocolSignal(text) {
  const shape = protocolShape(text);
  if (shape.kind === "shape") return shape.type;
  const m = String(text).match(/\{\s*"type"\s*:\s*"(tool_call|tool_calls|final)"/);
  return m ? m[1] : undefined;
}

// Muse's canned message when its web agent backend fails or declines a turn.
// It arrives as ordinary text, so without classification it ends an agent
// turn with a polite apology and finish_reason "stop". Match only this exact
// sentence (apostrophe/whitespace/case tolerant) so genuine apologies pass.
const SOFT_REFUSAL_TEXT = "sorry, i can't help you with this request right now. is there anything else i can help you with?";
function normalizeSoftRefusal(text) {
  return String(text ?? "")
    .replace(/[\u2018\u2019\u02bc`\u00b4]/g, "'")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
export function isMuseSoftRefusal(text) {
  return normalizeSoftRefusal(text) === SOFT_REFUSAL_TEXT;
}
/** True while partial streamed text could still become the canned message. */
export function isMuseSoftRefusalPrefix(text) {
  const norm = normalizeSoftRefusal(text);
  return norm.length > 0 && SOFT_REFUSAL_TEXT.startsWith(norm);
}
/** The canned message from plain text or a valid ``final`` envelope, else null. */
export function museSoftRefusalText(text) {
  const raw = String(text ?? "");
  if (isMuseSoftRefusal(raw)) return raw.trim();
  const shape = protocolShape(raw);
  if (shape.kind !== "shape" || shape.type !== "final") return null;
  const value = shape.finalText !== undefined ? shape.finalText : shape.obj?.text;
  return typeof value === "string" && isMuseSoftRefusal(value) ? value : null;
}

function singleJsonObject(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value = JSON.parse(trimmed);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

/** Models sometimes collapse the tool envelope to {"type":"<tool>","arguments":{…}}
 *  instead of {"type":"tool_call","name":"<tool>",…}. Accept that shorthand
 *  when type names a declared tool. */
function collapsedToolCall(raw, tools) {
  const obj = singleJsonObject(raw);
  if (!obj || typeof obj.type !== "string" || ENVELOPE_TYPES.has(obj.type)) return null;
  if (typeof obj.name === "string" && obj.name) return null;
  if (!obj.arguments || typeof obj.arguments !== "object" || Array.isArray(obj.arguments)) return null;
  const exists = tools.some((t) => (t?.function?.name ?? t?.name) === obj.type);
  return exists ? { type: "tool_call", name: obj.type, arguments: obj.arguments } : null;
}

/** True for a bare JSON value that is clearly a malformed tool envelope. */
function looksLikeToolEnvelope(raw) {
  const obj = singleJsonObject(raw);
  if (!obj) return false;
  if (Array.isArray(obj.calls)) return true;
  if (obj.arguments && typeof obj.arguments === "object" && !Array.isArray(obj.arguments)) return true;
  return typeof obj.type === "string" && obj.type !== "" && obj.type !== "final";
}

/**
 * Parse a Muse reply.
 * options: tools (OpenAI tool defs), parallel, toolChoice, allowPlainText.
 */
export function parseReply(text, options = {}) {
  const tools = options.tools ?? [];
  const parallel = options.parallel !== false;
  const toolChoice = options.toolChoice ?? "auto";
  const raw = String(text ?? "");
  const shape = protocolShape(raw);
  if (shape.kind === "ambiguous") return { kind: "invalid", errors: [`reply contained ${shape.count} protocol envelopes; send exactly one`] };
  let shapeType = shape.kind === "shape" ? shape.type : undefined;
  let shapeObj = shape.kind === "shape" ? shape.obj : undefined;
  if (shape.kind === "none") {
    const collapsed = collapsedToolCall(raw, tools);
    if (collapsed) {
      shapeType = "tool_call";
      shapeObj = collapsed;
    } else {
      // A reply that starts as a protocol envelope but fails to parse (e.g.
      // a raw newline inside a tool argument string) must go through repair,
      // never leak to the client as final text.
      if (/^\s*\{\s*"type"\s*:\s*"(tool_call|tool_calls|final)"/.test(raw)) {
        return { kind: "invalid", errors: ["reply looked like a protocol envelope but was not valid JSON or had trailing content; send exactly one valid JSON object, escaping newlines and quotes inside strings"] };
      }
      if (tools.length && looksLikeToolEnvelope(raw)) {
        return { kind: "invalid", errors: ["reply looked like a protocol envelope but had an unrecognized shape; use {\"type\":\"final\",\"text\":...}, {\"type\":\"tool_call\",\"name\":...,\"arguments\":{...}}, or {\"type\":\"tool_calls\",\"calls\":[...]}"] };
      }
      // Plain prose is a valid answer when no tool call is forced.
      if (toolChoice === "required" || (toolChoice && typeof toolChoice === "object")) {
        return { kind: "invalid", errors: ["tool_choice requires a tool call, but the reply was plain text"] };
      }
      if (options.requireJson) return { kind: "invalid", errors: ["reply was plain text, not a protocol envelope"] };
      return { kind: "final", text: raw };
    }
  }
  if (shapeType === "final") {
    if (toolChoice === "required" || (toolChoice && typeof toolChoice === "object")) {
      return { kind: "invalid", errors: ["tool_choice requires a tool call, but the assistant answered with final text"] };
    }
    if (shape.finalText !== undefined) return { kind: "final", text: shape.finalText };
    if (typeof shape.obj.text !== "string") return { kind: "invalid", errors: ['"final" needs a string field "text"'] };
    return { kind: "final", text: shape.obj.text };
  }

  if (!tools.length) return { kind: "invalid", errors: ["a tool call was returned, but the request declared no tools"] };
  let entries;
  if (shapeType === "tool_call") entries = [shapeObj];
  else {
    if (!parallel) return { kind: "invalid", errors: ["parallel tool calls are disabled for this request"] };
    if (!Array.isArray(shapeObj.calls)) return { kind: "invalid", errors: ['"calls" must be an array'] };
    if (shapeObj.calls.length === 0) return { kind: "invalid", errors: ['"calls" must not be empty'] };
    const maxBatch = options.maxBatch ?? 8;
    if (shapeObj.calls.length > maxBatch) {
      return { kind: "invalid", errors: [`tool_calls batch has ${shapeObj.calls.length} calls; use at most ${maxBatch}`] };
    }
    entries = shapeObj.calls;
  }
  if (toolChoice && typeof toolChoice === "object") {
    const requiredName = toolChoice.function?.name ?? toolChoice.name;
    if (requiredName && entries.some((e) => e?.name !== requiredName)) {
      return { kind: "invalid", errors: [`tool_choice requires ${requiredName}, but another tool was called`] };
    }
  }
  const errors = [];
  const calls = [];
  entries.forEach((entry, i) => {
    const label = entries.length > 1 ? `calls[${i}]` : "tool_call";
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) { errors.push(`${label}: must be an object`); return; }
    if (typeof entry.name !== "string" || !entry.name) { errors.push(`${label}: "name" must be a non-empty string`); return; }
    const tool = tools.find((t) => (t?.function?.name ?? t?.name) === entry.name);
    if (!tool) { errors.push(`${label}: unknown tool ${JSON.stringify(entry.name)}`); return; }
    if (!entry.arguments || typeof entry.arguments !== "object" || Array.isArray(entry.arguments)) {
      errors.push(`${label}: "arguments" must be a JSON object`); return;
    }
    const schemaErrors = validateSchema(tool.function?.parameters ?? tool.parameters, entry.arguments);
    if (schemaErrors.length) {
      errors.push(...schemaErrors.map((e) => `${label} (${entry.name}): ${e}`));
      return;
    }
    calls.push({ name: entry.name, arguments: entry.arguments });
  });
  if (errors.length) return { kind: "invalid", errors };
  return { kind: "tools", calls };
}
