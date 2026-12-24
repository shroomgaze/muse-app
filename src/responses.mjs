// OpenAI Responses API <-> Chat Completions adapter.
import { randomUUID } from "node:crypto";
import { DEFAULT_MODEL } from "./config.mjs";

const CREATED_FALLBACK = 1735689600;
const msgId = () => `msg_${randomUUID().replace(/-/g, "")}`;
const fcId = () => `fc_${randomUUID().replace(/-/g, "")}`;

export class ResponsesError extends Error {
  constructor(message, { status = 400, code = "invalid_request_error", type = "invalid_request_error" } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.type = type;
  }
}

function textFromParts(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part.text === "string") return part.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function convertMessageContent(content, role) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  if (role === "assistant" || role === "system" || role === "developer") {
    return textFromParts(content);
  }
  const parts = [];
  for (const part of content) {
    if (typeof part === "string") { parts.push({ type: "text", text: part }); continue; }
    if (!part || typeof part !== "object") continue;
    if (part.type === "input_text" || part.type === "output_text" || part.type === "text") {
      if (typeof part.text === "string") parts.push({ type: "text", text: part.text });
    } else if (part.type === "input_image") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      if (url) parts.push({ type: "image_url", image_url: { url } });
      else if (part.file_id) parts.push({ type: "image_url", image_url: { url: `file_id:${part.file_id}` } });
    } else if (part.type === "input_file") {
      const file = part.file && typeof part.file === "object" ? part.file : {};
      const filename = part.filename ?? file.filename;
      const fileData = part.file_data ?? file.file_data ?? part.data ?? file.data;
      const fileUrl = part.file_url ?? file.file_url ?? part.url ?? file.url;
      const mimeType = part.mime_type ?? file.mime_type ?? part.mimeType ?? file.mimeType;
      const fileId = part.file_id ?? file.file_id;
      const out = {};
      if (filename) out.filename = filename;
      if (fileData !== undefined) out.file_data = fileData;
      if (fileUrl !== undefined) out.file_url = fileUrl;
      if (mimeType) out.mime_type = mimeType;
      if (fileId) out.file_id = fileId;
      parts.push({ type: "file", file: out });
    } else if (part.type === "input_audio" || part.type === "audio") {
      const audio = part.input_audio && typeof part.input_audio === "object" ? part.input_audio
        : part.audio && typeof part.audio === "object" ? part.audio : {};
      const data = audio.data ?? part.data ?? (typeof part.input_audio === "string" ? part.input_audio : undefined);
      const format = audio.format ?? part.format;
      const rawUrl = audio.url ?? audio.file_url ?? part.url ?? part.file_url;
      const out = {};
      if (data !== undefined) out.data = data;
      if (format !== undefined) out.format = format;
      if (rawUrl !== undefined) out.url = rawUrl;
      if (part.filename) out.filename = part.filename;
      if (part.mime_type) out.mime_type = part.mime_type;
      parts.push({ type: "input_audio", input_audio: out });
    } else if (part.type === "video_url" || part.type === "input_video") {
      const raw = part.video_url ?? part.input_video ?? part.url ?? part.data;
      const url = typeof raw === "string" ? raw : raw?.url ?? raw?.data ?? raw?.file_data;
      if (url) {
        parts.push({
          type: "video_url",
          video_url: { url },
          ...(part.filename ? { filename: part.filename } : {}),
          ...(part.mime_type ? { mime_type: part.mime_type } : {}),
        });
      }
    } else if (part.type === "refusal" && typeof part.refusal === "string") {
      parts.push({ type: "text", text: part.refusal });
    }
  }
  if (parts.length === 1 && parts[0].type === "text") return parts[0].text;
  if (parts.length === 0) return "";
  return parts;
}

/** Convert a Responses `input` value into Chat Completions messages. */
export function responsesInputToMessages(input) {
  if (typeof input === "string") return [{ role: "user", content: input }];
  if (!Array.isArray(input)) throw new ResponsesError("input must be a string or an array of items.");
  const messages = [];
  const callNames = new Map();
  let pendingCalls = [];
  const flushCalls = () => {
    if (!pendingCalls.length) return;
    messages.push({ role: "assistant", content: null, tool_calls: pendingCalls });
    pendingCalls = [];
  };
  for (const item of input) {
    if (typeof item === "string") {
      flushCalls();
      messages.push({ role: "user", content: item });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const type = item.type;
    if (type === "function_call" || (item.call_id && item.name && type === undefined)) {
      flushCalls();
      const name = item.name ?? "unknown";
      const callId = item.call_id ?? item.id ?? `call_${messages.length}`;
      callNames.set(callId, name);
      pendingCalls.push({
        id: callId,
        type: "function",
        function: { name, arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {}) },
      });
      continue;
    }
    if (type === "function_call_output") {
      flushCalls();
      const callId = item.call_id ?? item.id ?? "";
      const output = typeof item.output === "string" ? item.output : item.output !== undefined ? JSON.stringify(item.output) : textFromParts(item.content);
      const name = item.name ?? callNames.get(callId) ?? callId ?? "tool";
      messages.push({ role: "tool", tool_call_id: callId, name, content: output });
      continue;
    }
    if (type === "reasoning" || type === "item_reference" || type === "web_search_call" || type === "computer_call") {
      continue;
    }
    if (type === "message" || type === "text" || typeof item.role === "string") {
      flushCalls();
      const role = item.role ?? "user";
      if (!["system", "developer", "user", "assistant"].includes(role)) {
        throw new ResponsesError(`Unsupported message role ${JSON.stringify(role)}.`);
      }
      messages.push({ role, content: convertMessageContent(item.content, role) });
      continue;
    }
    if (type === "input_text") {
      flushCalls();
      messages.push({ role: "user", content: String(item.text ?? "") });
      continue;
    }
    if (["input_image", "input_file", "input_audio", "audio", "input_video", "video_url"].includes(type)) {
      flushCalls();
      const content = convertMessageContent([item], "user");
      if (Array.isArray(content) && content.length) messages.push({ role: "user", content });
      else if (typeof content === "string" && content) messages.push({ role: "user", content });
      continue;
    }
    // Unknown item types are ignored so future Responses metadata items do not break requests.
  }
  flushCalls();
  return messages;
}

export function convertResponsesTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.type === "function") {
      if (tool.function && tool.function.name) {
        out.push({ type: "function", function: tool.function });
      } else if (tool.name) {
        out.push({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description ?? "",
            parameters: tool.parameters ?? { type: "object", properties: {} },
            ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
          },
        });
      }
    }
  }
  return out;
}

export function convertResponsesToolChoice(choice) {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === "string") return choice;
  if (typeof choice === "object") {
    const name = choice.name ?? choice.function?.name;
    if (choice.type === "function" && name) return { type: "function", function: { name } };
  }
  return undefined;
}

export function convertResponsesTextFormat(text) {
  const format = text && typeof text === "object" ? text.format : undefined;
  if (!format || typeof format !== "object") return undefined;
  if (format.type === "json_object") return { type: "json_object" };
  if (format.type === "json_schema") {
    const schema = format.schema ?? format.json_schema?.schema;
    if (!schema) throw new ResponsesError("text.format json_schema requires a schema.", { code: "invalid_request_error" });
    return {
      type: "json_schema",
      json_schema: {
        name: format.name ?? format.json_schema?.name ?? "response",
        schema,
        ...(format.strict !== undefined ? { strict: format.strict } : {}),
      },
    };
  }
  if (format.type === "text") return undefined;
  throw new ResponsesError(`Unsupported text.format.type ${JSON.stringify(format.type)}.`);
}

/**
 * Convert a Responses request body into a Chat Completions request plus
 * metadata needed to produce the Responses object.
 */
export function convertResponsesRequest(body, { previousChatMessages } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ResponsesError("Request body must be a JSON object.");
  if (body.input === undefined || body.input === null) throw new ResponsesError("input is required.");
  const inputMessages = responsesInputToMessages(body.input);
  if (!inputMessages.length) throw new ResponsesError("input must contain at least one message or item.");
  const messages = [];
  if (previousChatMessages?.length) messages.push(...previousChatMessages);
  if (typeof body.instructions === "string" && body.instructions.trim()) {
    messages.push({ role: "system", content: body.instructions });
  }
  messages.push(...inputMessages);
  const tools = convertResponsesTools(body.tools);
  const toolChoice = convertResponsesToolChoice(body.tool_choice);
  const responseFormat = convertResponsesTextFormat(body.text);
  const chatRequest = { messages };
  if (typeof body.model === "string" && body.model) chatRequest.model = body.model;
  if (tools.length) {
    chatRequest.tools = tools;
    if (toolChoice !== undefined) chatRequest.tool_choice = toolChoice;
    if (body.parallel_tool_calls !== undefined) chatRequest.parallel_tool_calls = body.parallel_tool_calls;
  }
  if (responseFormat) chatRequest.response_format = responseFormat;
  return {
    model: typeof body.model === "string" && body.model ? body.model : DEFAULT_MODEL,
    stream: body.stream === true,
    instructions: typeof body.instructions === "string" ? body.instructions : null,
    previousResponseId: typeof body.previous_response_id === "string" ? body.previous_response_id : null,
    store: body.store !== false,
    request: body,
    chatRequest,
  };
}

export class ResponseStore {
  constructor({ max = 100, ttlMs = 60 * 60 * 1000, now = Date.now } = {}) {
    this.max = max;
    this.ttlMs = ttlMs;
    this.now = now;
    this.entries = new Map();
  }

  get(id) {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(id);
      return undefined;
    }
    return entry;
  }

  put(id, value) {
    const now = this.now();
    this.entries.set(id, { ...value, createdAt: now, expiresAt: now + this.ttlMs });
    while (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
  }

  clear() { this.entries.clear(); }
  get size() { return this.entries.size; }
}

function responseBase({ id, createdAt, model, request, previousResponseId, store, status = "completed", output = [], usage }) {
  return {
    id,
    object: "response",
    created_at: createdAt,
    status,
    error: null,
    incomplete_details: null,
    instructions: typeof request.instructions === "string" ? request.instructions : null,
    max_output_tokens: request.max_output_tokens ?? null,
    model,
    output,
    parallel_tool_calls: request.parallel_tool_calls !== false,
    previous_response_id: previousResponseId ?? null,
    reasoning: { effort: request.reasoning?.effort ?? null, summary: null },
    store: store !== false,
    temperature: 1,
    text: request.text && typeof request.text === "object" ? request.text : { format: { type: "text" } },
    tool_choice: request.tool_choice ?? "auto",
    tools: Array.isArray(request.tools) ? request.tools : [],
    top_p: 1,
    truncation: "disabled",
    usage: usage ?? null,
    user: request.user ?? null,
    metadata: request.metadata && typeof request.metadata === "object" ? request.metadata : {},
  };
}

export function buildOutputItems(result) {
  if (result.toolCalls?.length) {
    return result.toolCalls.map((call) => ({
      id: fcId(),
      type: "function_call",
      status: "completed",
      call_id: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
    }));
  }
  return [{
    id: msgId(),
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: result.text ?? "", annotations: [] }],
  }];
}

export function buildResponsesUsage(usage = {}) {
  const input = usage.prompt_tokens ?? 0;
  const output = usage.completion_tokens ?? 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: usage.total_tokens ?? input + output,
  };
}

export function buildResponsesObject({ id, createdAt, model, request, result, previousResponseId, store }) {
  const output = buildOutputItems(result);
  return responseBase({
    id, createdAt, model, request, previousResponseId, store, status: "completed",
    output, usage: buildResponsesUsage(result.usage),
  });
}

export function sseEventData(type, data) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

export function writeSseEvent(res, type, data) {
  res.write(sseEventData(type, data));
}

/** Streams Responses SSE events for a completed result (or live text deltas in plain mode). */
export class ResponsesStreamer {
  constructor(res, { id, createdAt, model, request, previousResponseId, store }) {
    this.res = res;
    this.id = id;
    this.createdAt = createdAt;
    this.model = model;
    this.request = request;
    this.previousResponseId = previousResponseId;
    this.store = store;
    this.seq = 0;
    this.started = false;
    this.textItem = null;
    this.text = "";
    this.textStarted = false;
    this.textIndex = 0;
    this.reasoningItem = null;
    this.reasoningText = "";
    this.reasoningIndex = -1;
    this.nextIndex = 0;
    this.buffer = null;
  }

  #event(type, data) {
    const chunk = sseEventData(type, { sequence_number: this.seq++, ...data });
    if (this.buffer) this.buffer.push(chunk);
    else this.res.write(chunk);
  }

  start() {
    if (this.started) return;
    this.started = true;
    const response = responseBase({
      id: this.id, createdAt: this.createdAt, model: this.model, request: this.request,
      previousResponseId: this.previousResponseId, store: this.store, status: "in_progress", output: [], usage: null,
    });
    this.#event("response.created", { response });
    this.#event("response.in_progress", { response });
  }

  /** Muse activity / synthesized progress as a reasoning summary item. */
  reasoningDelta(line) {
    const text = typeof line === "string" ? line.trim() : "";
    if (!text) return;
    this.start();
    if (!this.reasoningItem) {
      this.reasoningIndex = this.nextIndex++;
      this.reasoningItem = { id: `rs_${randomUUID().replace(/-/g, "")}`, type: "reasoning", summary: [] };
      this.#event("response.output_item.added", { output_index: this.reasoningIndex, item: this.reasoningItem });
      this.#event("response.reasoning_summary_part.added", {
        item_id: this.reasoningItem.id, output_index: this.reasoningIndex, summary_index: 0,
        part: { type: "summary_text", text: "" },
      });
    }
    const delta = (this.reasoningText ? "\n" : "") + text;
    this.reasoningText += delta;
    this.#event("response.reasoning_summary_text.delta", {
      item_id: this.reasoningItem.id, output_index: this.reasoningIndex, summary_index: 0, delta,
    });
  }

  #closeReasoning() {
    if (!this.reasoningItem) return null;
    const item = {
      ...this.reasoningItem,
      summary: [{ type: "summary_text", text: this.reasoningText }],
    };
    this.#event("response.reasoning_summary_text.done", {
      item_id: item.id, output_index: this.reasoningIndex, summary_index: 0, text: this.reasoningText,
    });
    this.#event("response.reasoning_summary_part.done", {
      item_id: item.id, output_index: this.reasoningIndex, summary_index: 0,
      part: { type: "summary_text", text: this.reasoningText },
    });
    this.#event("response.output_item.done", { output_index: this.reasoningIndex, item });
    this.reasoningItem = null;
    return { index: this.reasoningIndex, item };
  }

  ensureTextItem() {
    this.start();
    if (this.textStarted) return;
    this.textStarted = true;
    this.textIndex = this.nextIndex++;
    this.textItem = { id: msgId(), type: "message", status: "in_progress", role: "assistant", content: [] };
    this.#event("response.output_item.added", { output_index: this.textIndex, item: this.textItem });
    this.#event("response.content_part.added", {
      item_id: this.textItem.id, output_index: this.textIndex, content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
  }

  textDelta(delta) {
    if (!delta) return;
    this.ensureTextItem();
    this.text += delta;
    this.#event("response.output_text.delta", {
      item_id: this.textItem.id, output_index: this.textIndex, content_index: 0, delta,
    });
  }

  /** Emit final item events and response.completed. */
  complete(result) {
    // One write for the whole completion burst: separate small writes let
    // clients render the reply while response.completed lags behind,
    // leaving the thinking header spinning.
    this.buffer = [];
    try {
      this.#completeNow(result);
    } finally {
      const out = this.buffer.join("");
      this.buffer = null;
      if (out) this.res.write(out);
    }
  }

  #completeNow(result) {
    this.start();
    const reasoning = this.#closeReasoning();
    let finalItems;
    if (result.toolCalls?.length) {
      const toolItems = buildOutputItems(result);
      const base = this.nextIndex;
      toolItems.forEach((item, i) => {
        const index = base + i;
        this.#event("response.output_item.added", {
          output_index: index,
          item: { ...item, status: "in_progress", arguments: "" },
        });
        if (item.arguments) {
          this.#event("response.function_call_arguments.delta", {
            item_id: item.id, output_index: index, delta: item.arguments,
          });
        }
        this.#event("response.function_call_arguments.done", {
          item_id: item.id, output_index: index, arguments: item.arguments,
        });
        this.#event("response.output_item.done", { output_index: index, item });
      });
      finalItems = [...(reasoning ? [reasoning.item] : []), ...toolItems];
    } else {
      const fullText = result.text ?? "";
      const hadStarted = this.textStarted;
      this.ensureTextItem();
      if (!hadStarted) {
        if (fullText) {
          this.text += fullText;
          this.#event("response.output_text.delta", {
            item_id: this.textItem.id, output_index: this.textIndex, content_index: 0, delta: fullText,
          });
        }
      } else if (fullText.length > this.text.length && fullText.startsWith(this.text)) {
        const rest = fullText.slice(this.text.length);
        this.text += rest;
        this.#event("response.output_text.delta", {
          item_id: this.textItem.id, output_index: this.textIndex, content_index: 0, delta: rest,
        });
      }
      const finalItem = {
        id: this.textItem.id,
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: fullText, annotations: [] }],
      };
      finalItems = reasoning && reasoning.index < this.textIndex
        ? [reasoning.item, finalItem]
        : [finalItem, ...(reasoning ? [reasoning.item] : [])];
      this.#event("response.output_text.done", {
        item_id: this.textItem.id, output_index: this.textIndex, content_index: 0, text: fullText,
      });
      this.#event("response.content_part.done", {
        item_id: this.textItem.id, output_index: this.textIndex, content_index: 0,
        part: { type: "output_text", text: fullText, annotations: [] },
      });
      this.#event("response.output_item.done", { output_index: this.textIndex, item: finalItem });
    }
    const response = responseBase({
      id: this.id, createdAt: this.createdAt, model: this.model, request: this.request,
      previousResponseId: this.previousResponseId, store: this.store, status: "completed",
      output: finalItems, usage: buildResponsesUsage(result.usage),
    });
    this.#event("response.completed", { response });
  }
}

export function assistantMessageForStore(result) {
  if (result.toolCalls?.length) return { role: "assistant", content: null, tool_calls: result.toolCalls };
  return { role: "assistant", content: result.text ?? "" };
}

export { CREATED_FALLBACK };
