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

/** A preamble on its own line(s) before an envelope that starts a new
 *  block: "Checking those results\n{...}", "Here is the next step:\n{...}".
 *  Colon/sentence endings and length do not make it quoted prose; wording
 *  that talks about the envelope itself (example, format, json, ...) does,
 *  so quoted examples stay plain text. */
function isBlockPreamble(prefix) {
  const p = prefix.trim();
  if (!p) return true;
  if (!/\n[ \t]*$/.test(prefix)) return false;
  if (/[`{}<>]/.test(p)) return false;
  if (PREAMBLE_WORDS.test(p)) return false;
  return true;
}

function isAcceptablePreamble(prefix) {
  return isShortPreamble(prefix) || isBlockPreamble(prefix);
}

function stripTrailingLanguageLabel(prefix) {
  const trimmed = String(prefix ?? "").replace(/\s+$/, "");
  const match = /(?:^|\n)[ \t]*(?:json|jsonc|xml)[ \t]*$/i.exec(trimmed);
  if (!match) return prefix;
  return trimmed.slice(0, match.index);
}

function extractFence(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return null;
  const match = /^([\s\S]*?)(`{3,}|~{3,})[ \t]*(?:json|jsonc|xml)?[ \t]*\r?\n([\s\S]*?)\r?\n?\2[ \t]*$/i.exec(trimmed);
  if (!match) return null;
  if (/```|~~~/.test(match[1])) return null;
  const prefix = stripTrailingLanguageLabel(match[1]);
  if (prefix.trim() && !isAcceptablePreamble(prefix)) return null;
  const content = match[3].trim();
  return content ? { content } : null;
}

function parseXmlToolCalls(text) {
  const trimmed = String(text ?? "").trim();
  if (!/^<\s*(?:tool_calls?|tool-call)\b/i.test(trimmed)) return null;
  const re = /<\s*(tool_calls?|tool-call)\b[^>]*>([\s\S]*?)<\s*\/\s*(tool_calls?|tool-call)\s*>/gi;
  const entries = [];
  let blocks = 0;
  let pos = 0;
  let match;
  const invalid = (error) => ({ kind: "invalid", error });
  while ((match = re.exec(trimmed))) {
    if (trimmed.slice(pos, match.index).trim()) {
      return invalid("reply looked like a tool-call block but had content between blocks; send exactly one valid JSON envelope");
    }
    const open = match[1].toLowerCase().replace(/-/g, "_");
    const close = match[3].toLowerCase().replace(/-/g, "_");
    if (open !== close) return invalid("reply looked like a tool-call block but its tags did not match; send exactly one valid JSON envelope");
    pos = re.lastIndex;
    blocks++;
    let value;
    try {
      value = JSON.parse(match[2].trim());
    } catch {
      return invalid("reply looked like a protocol envelope but was not valid JSON; send exactly one valid JSON object");
    }
    if (Array.isArray(value)) entries.push(...value);
    else if (value && typeof value === "object" && Array.isArray(value.calls)) entries.push(...value.calls);
    else if (value && typeof value === "object") entries.push(value);
    else return invalid("reply looked like a tool-call block but did not contain a JSON object");
  }
  if (!blocks) return invalid("reply looked like a tool-call block but was malformed; send exactly one valid JSON envelope");
  if (trimmed.slice(pos).trim()) {
    return invalid("reply looked like a tool-call block but had trailing content; send exactly one valid JSON envelope");
  }
  if (!entries.length) return { kind: "invalid", error: '"calls" must not be empty' };
  if (entries.length === 1) {
    const entry = entries[0];
    if (entry && typeof entry === "object" && !Array.isArray(entry) && entry.type === "final") {
      return { kind: "shape", type: "final", obj: entry };
    }
    return { kind: "shape", type: "tool_call", obj: entry };
  }
  return { kind: "shape", type: "tool_calls", obj: { type: "tool_calls", calls: entries } };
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
  const xml = parseXmlToolCalls(text);
  if (xml) return xml;
  const hits = envelopeHits(text);
  if (hits.length > 1) return { kind: "ambiguous", count: hits.length };
  if (hits.length === 1) {
    const hit = hits[0];
    const prefix = text.slice(0, hit.start);
    const suffix = text.slice(hit.end);
    if (suffix.trim() === "" && !FENCE.test(prefix) && !FENCE.test(suffix) && isAcceptablePreamble(prefix)) {
      return { kind: "shape", type: hit.value.type, obj: hit.value };
    }
  }
  const salvaged = salvageFinalHit(text);
  if (salvaged) {
    const prefix = text.slice(0, salvaged.start);
    const suffix = text.slice(salvaged.end);
    if (suffix.trim() === "" && !FENCE.test(prefix) && isAcceptablePreamble(prefix)) {
      return { kind: "shape", type: "final", finalText: salvaged.value };
    }
  }
  const fence = extractFence(text);
  if (fence) {
    const inner = protocolShape(fence.content);
    if (inner.kind !== "none") return inner;
    if (/^\s*\{\s*"type"\s*:\s*"(tool_call|tool_calls|final)"/.test(fence.content)) {
      return { kind: "invalid", error: "reply looked like a protocol envelope but was not valid JSON or had trailing content; send exactly one valid JSON object, escaping newlines and quotes inside strings" };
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
// turn with a polite apology and finish_reason "stop". Match only these exact
// sentences (apostrophe/whitespace/case tolerant) so genuine apologies pass.
// Both wordings occur in the wild: "right now" and "at the moment".
const SOFT_REFUSAL_TEXTS = [
  "sorry, i can't help you with this request right now. is there anything else i can help you with?",
  "sorry, i can't help you with this request at the moment. is there anything else i can help you with?",
];
function normalizeSoftRefusal(text) {
  return String(text ?? "")
    .replace(/[\u2018\u2019\u02bc`\u00b4]/g, "'")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
export function isMuseSoftRefusal(text) {
  return SOFT_REFUSAL_TEXTS.includes(normalizeSoftRefusal(text));
}
/** True while partial streamed text could still become the canned message. */
export function isMuseSoftRefusalPrefix(text) {
  const norm = normalizeSoftRefusal(text);
  return norm.length > 0 && SOFT_REFUSAL_TEXTS.some((canned) => canned.startsWith(norm));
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

const hasArgumentsField = (obj) => obj && typeof obj === "object" && ("arguments" in obj || "parameters" in obj)
  && (typeof (obj.arguments ?? obj.parameters) === "string"
    || ((obj.arguments ?? obj.parameters) && typeof (obj.arguments ?? obj.parameters) === "object" && !Array.isArray(obj.arguments ?? obj.parameters)));

/** Accept untyped/bare tool payloads that are the whole reply: collapsed
 *  {"type":"<tool>","arguments":{…}}, {"name":"<tool>","arguments":…}, an
 *  entry array, or {"calls":[…]} with no type field. Fenced payloads use the
 *  same path; schema validation still runs for every call. */
function toolPayloadShape(value, tools) {
  if (!tools.length) return null;
  if (Array.isArray(value)) {
    if (!value.length || !value.every((entry) => entry && typeof entry === "object" && !Array.isArray(entry)
      && typeof entry.name === "string" && entry.name && ("arguments" in entry || "parameters" in entry))) return null;
    return { kind: "shape", type: "tool_calls", obj: { type: "tool_calls", calls: value } };
  }
  if (!value || typeof value !== "object" || ENVELOPE_TYPES.has(value.type)) return null;
  const callList = Array.isArray(value.calls) ? value.calls : Array.isArray(value.tool_calls) ? value.tool_calls : null;
  if (callList) {
    return { kind: "shape", type: "tool_calls", obj: { type: "tool_calls", calls: callList } };
  }
  if (typeof value.name === "string" && value.name && ("arguments" in value || "parameters" in value)) {
    return { kind: "shape", type: "tool_call", obj: value };
  }
  if (typeof value.type === "string" && hasArgumentsField(value)) {
    const exists = tools.some((t) => (t?.function?.name ?? t?.name) === value.type);
    if (exists) return { kind: "shape", type: "tool_call", obj: { type: "tool_call", name: value.type, arguments: value.arguments } };
  }
  return null;
}

function embeddedToolPayloadCall(raw, tools) {
  if (!tools.length) return null;
  const text = String(raw ?? "");
  if (!text.includes('"tool_calls"')) return null;
  const start = text.indexOf("{");
  const close = text.lastIndexOf("}");
  if (start < 0 || close <= start) return null;
  const wrapper = `${text.slice(0, start)} ${text.slice(close + 1)}`;
  if (!/^[\s`]*(?:json|xml)?[\s`]*$/i.test(wrapper)) return null;
  let value;
  try { value = JSON.parse(text.slice(start, close + 1)); } catch { return null; }
  return toolPayloadShape(value, tools);
}

function toolPayloadCall(raw, tools) {
  if (!tools.length) return null;
  const sources = [String(raw ?? "").trim()];
  const fence = extractFence(raw);
  if (fence) sources.push(fence.content);
  if (/^\s*<\s*(?:tool_calls?|tool-call)\b/i.test(sources[0])) return null;
  for (const source of sources) {
    if (!source || (!source.startsWith("{") && !source.startsWith("["))) continue;
    let value;
    try { value = JSON.parse(source); } catch { continue; }
    const shape = toolPayloadShape(value, tools);
    if (shape) return shape;
  }
  return embeddedToolPayloadCall(raw, tools);
}

const DISPATCHER_NAME_RE = /^(?:tool[_-]?call|tool[_-]?calls|tool[_-]?dispatcher|dispatcher|call[_-]?tool|invoke[_-]?tool|execute[_-]?tool|mcp[_-]?call)$/i;

function toolFunction(tool) {
  return tool?.function ?? tool;
}

/** Exactly one declared dispatcher-like tool, if any. Multiple candidates are
 *  ambiguous and must not be guessed. */
function dispatcherTool(tools) {
  const candidates = tools.filter((tool) => DISPATCHER_NAME_RE.test(String(toolFunction(tool)?.name ?? "")));
  return candidates.length === 1 ? candidates[0] : null;
}

/** Wrap an unlisted/deferred tool call in the declared dispatcher schema.
 *  Returns null when the dispatcher cannot accept that shape; callers then
 *  keep the existing unknown-tool validation error. */
function wrapDeferredCall(dispatcher, name, args) {
  const fn = toolFunction(dispatcher);
  const schema = fn?.parameters;
  if (!schema || typeof schema !== "object") return null;
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  let wrapped;
  if (Object.prototype.hasOwnProperty.call(props, "calls")) {
    wrapped = { calls: [{ name, arguments: args }] };
  } else if (Object.prototype.hasOwnProperty.call(props, "tool_calls")) {
    wrapped = { tool_calls: [{ name, arguments: args }] };
  } else if (Object.prototype.hasOwnProperty.call(props, "name") && Object.prototype.hasOwnProperty.call(props, "arguments")) {
    wrapped = { name, arguments: args };
  } else {
    return null;
  }
  return validateSchema(schema, wrapped).length === 0 ? wrapped : null;
}

function normalizeToolArguments(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return { error: '"arguments" must be a JSON object' };
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { error: '"arguments" must be a JSON object' };
      return { value: parsed };
    } catch {
      return { error: '"arguments" must be a JSON object or a valid JSON object string' };
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: '"arguments" must be a JSON object' };
  return { value };
}

/** True for a bare JSON value that is clearly a malformed tool envelope. */
function looksLikeToolEnvelope(raw) {
  const obj = singleJsonObject(raw);
  if (!obj) return false;
  if (Array.isArray(obj.calls)) return true;
  if (obj.arguments && typeof obj.arguments === "object" && !Array.isArray(obj.arguments)) return true;
  return typeof obj.type === "string" && obj.type !== "" && obj.type !== "final";
}

/** True when `pattern` (an envelope or bare tool-call opening) starts the
 *  reply or its own block after an acceptable preamble, optionally inside
 *  an unclosed fence. A malformed/truncated record in that position must
 *  go through repair, never leak to the client as final text; the same
 *  opening quoted inside prose (same line, or after example/format wording)
 *  stays plain text. */
function startsAfterAcceptablePreamble(raw, pattern) {
  const match = raw.match(pattern);
  if (!match) return false;
  const brace = match.index + match[0].indexOf("{");
  const prefix = raw.slice(0, brace)
    .replace(/(?:```|~~~)[ \t]*(?:json|jsonc|xml)?[ \t]*\r?\n?[ \t]*$/i, "");
  return isAcceptablePreamble(prefix);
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
  let shape = protocolShape(raw);
  if (shape.kind === "invalid") return { kind: "invalid", errors: [shape.error] };
  if (shape.kind === "ambiguous") return { kind: "invalid", errors: [`reply contained ${shape.count} protocol envelopes; send exactly one`] };
  if (shape.kind === "none") {
    const payload = toolPayloadCall(raw, tools);
    if (payload) shape = payload;
  }
  let shapeType = shape.kind === "shape" ? shape.type : undefined;
  let shapeObj = shape.kind === "shape" ? shape.obj : undefined;
  if (shape.kind === "none") {
    // A reply that starts as a protocol envelope but fails to parse (e.g.
    // a raw newline inside a tool argument string, or a truncated record
    // after a status line) must go through repair, never leak to the
    // client as final text.
    if (startsAfterAcceptablePreamble(raw, /(?:^|\n)[ \t]*\{\s*"type"\s*:\s*"(?:tool_call|tool_calls|final)(?:"|\s*$)/)) {
      return { kind: "invalid", errors: ["reply looked like a protocol envelope but was not valid JSON or had trailing content; send exactly one valid JSON object, escaping newlines and quotes inside strings"] };
    }
    if (tools.length && looksLikeToolEnvelope(raw)) {
      return { kind: "invalid", errors: ["reply looked like a protocol envelope but had an unrecognized shape; use {\"type\":\"final\",\"text\":...}, {\"type\":\"tool_call\",\"name\":...,\"arguments\":{...}}, or {\"type\":\"tool_calls\",\"calls\":[...]}"] };
    }
    if (tools.length && startsAfterAcceptablePreamble(raw, /(?:^|\n)[ \t]*\{\s*"name"\s*:/)) {
      return { kind: "invalid", errors: ["reply looked like a tool call but was not valid JSON or had trailing content; send exactly one valid JSON object with name and arguments"] };
    }
    // Plain prose is a valid answer when no tool call is forced.
    if (toolChoice === "required" || (toolChoice && typeof toolChoice === "object")) {
      return { kind: "invalid", errors: ["tool_choice requires a tool call, but the reply was plain text"] };
    }
    if (options.requireJson) return { kind: "invalid", errors: ["reply was plain text, not a protocol envelope"] };
    return { kind: "final", text: raw };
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
  const dispatcher = dispatcherTool(tools);
  const dispatcherName = dispatcher ? String(toolFunction(dispatcher)?.name ?? "") : null;
  if (toolChoice && typeof toolChoice === "object") {
    const requiredName = toolChoice.function?.name ?? toolChoice.name;
    if (requiredName && entries.some((e) => e?.name !== requiredName)) {
      const singleDeferred = entries.length === 1 ? entries[0] : null;
      const deferredToRequired = Boolean(dispatcher && dispatcherName === requiredName && singleDeferred
        && typeof singleDeferred.name === "string" && singleDeferred.name
        && !tools.some((t) => (t?.function?.name ?? t?.name) === singleDeferred.name));
      if (!deferredToRequired) {
        return { kind: "invalid", errors: [`tool_choice requires ${requiredName}, but another tool was called`] };
      }
    }
  }
  const errors = [];
  const calls = [];
  entries.forEach((entry, i) => {
    const label = entries.length > 1 ? `calls[${i}]` : "tool_call";
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) { errors.push(`${label}: must be an object`); return; }
    if (typeof entry.name !== "string" || !entry.name) { errors.push(`${label}: "name" must be a non-empty string`); return; }
    const tool = tools.find((t) => (t?.function?.name ?? t?.name) === entry.name);
    if (!tool) {
      // A single unlisted (deferred) function may route through the client's
      // dispatcher. Unknown calls stay barriers: batches never wrap, and an
      // incompatible dispatcher schema falls back to the unknown-tool error.
      if (dispatcher && entries.length === 1) {
        const args = normalizeToolArguments(entry.arguments ?? entry.parameters);
        if (args.error) { errors.push(`${label}: ${args.error}`); return; }
        const wrapped = wrapDeferredCall(dispatcher, entry.name, args.value);
        if (wrapped) { calls.push({ name: dispatcherName, arguments: wrapped }); return; }
      }
      errors.push(`${label}: unknown tool ${JSON.stringify(entry.name)}`);
      return;
    }
    const args = normalizeToolArguments(entry.arguments ?? entry.parameters);
    if (args.error) { errors.push(`${label}: ${args.error}`); return; }
    const schemaErrors = validateSchema(tool.function?.parameters ?? tool.parameters, args.value);
    if (schemaErrors.length) {
      errors.push(...schemaErrors.map((e) => `${label} (${entry.name}): ${e}`));
      return;
    }
    calls.push({ name: entry.name, arguments: args.value });
  });
  if (errors.length) return { kind: "invalid", errors };
  return { kind: "tools", calls };
}
