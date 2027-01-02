// OpenAI Chat Completions adapter over the shared muse-app engine.
// Used by the OpenCode V2 loopback bridge and the V1 custom fetch loader so
// both plugin generations expose the same in-process Muse behavior.

import { randomUUID } from "node:crypto";
import {
  DEFAULT_MODEL, modelContextWindow, MODEL_INPUT_MODALITIES,
  MODEL_MAX_OUTPUT_TOKENS, MODEL_NAME, MODEL_REASONING_EFFORTS,
} from "../../src/config.mjs";
import { MuseAuthError, MuseReplyError } from "../../src/core/errors.mjs";
import { MuseGatewayError } from "../../src/core/link.mjs";
import { MuseHttpError } from "../../src/core/auth.mjs";

const CREATED = 1735689600;

function makeId(prefix) {
  return `${prefix}${randomUUID().replace(/-/g, "")}`;
}

function jsonResponse(status, value, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function errorResponse(error, extraHeaders = {}) {
  const mapped = mapError(error);
  return jsonResponse(mapped.status, {
    error: { message: mapped.message, type: mapped.type, code: mapped.code },
  }, extraHeaders);
}

export function mapError(error) {
  if (error instanceof MuseAuthError || error?.name === "MuseAuthError") {
    return { status: 401, message: error.message, type: "authentication_error", code: "muse_auth" };
  }
  if (error instanceof MuseReplyError) {
    return {
      status: error.status === 400 ? 400 : error.status ?? 502,
      message: error.message,
      type: error.status === 400 ? "invalid_request_error" : "api_error",
      code: error.code,
    };
  }
  if (error instanceof MuseGatewayError) {
    return { status: error.kind === "timeout" ? 504 : 502, message: error.message, type: "api_error", code: error.kind };
  }
  if (error instanceof MuseHttpError) {
    const status = error.status === 429 ? 429 : error.status >= 400 && error.status < 500 ? 400 : 502;
    return { status, message: error.message, type: "api_error", code: "muse_http" };
  }
  if (error?.name === "AbortError") {
    return { status: 499, message: "Request aborted", type: "api_error", code: "aborted" };
  }
  if (error?.status && error?.message && (error.status === 400 || error.status === 413)) {
    return { status: error.status, message: error.message, type: "invalid_request_error", code: null };
  }
  return { status: 500, message: error?.message ?? String(error), type: "api_error", code: "internal_error" };
}

export function sessionKeyOf(headers, body) {
  const read = (name) => {
    if (!headers) return undefined;
    if (typeof headers.get === "function") return headers.get(name);
    const value = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
  };
  const candidates = [
    read("x-session-id"),
    read("x-conversation-id"),
    read("x-opencode-session-id"),
    read("x-opencode-session"),
    body?.metadata?.session_id,
    body?.metadata?.conversation_id,
    body?.metadata?.sessionId,
    body?.metadata?.opencode_session_id,
    body?.session_id,
    body?.conversation_id,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim().slice(0, 200);
  }
  return null;
}

function modelObject(id = DEFAULT_MODEL) {
  const contextWindow = modelContextWindow();
  const displayName = id === DEFAULT_MODEL ? MODEL_NAME : id;
  return {
    id,
    object: "model",
    created: CREATED,
    owned_by: "muse",
    name: displayName,
    display_name: displayName,
    input_modalities: [...MODEL_INPUT_MODALITIES],
    output_modalities: ["text"],
    context_length: contextWindow,
    max_model_len: contextWindow,
    limit: { context: contextWindow, output: MODEL_MAX_OUTPUT_TOKENS },
    top_provider: { context_length: contextWindow, max_completion_tokens: MODEL_MAX_OUTPUT_TOKENS },
    modalities: { input: [...MODEL_INPUT_MODALITIES], output: ["text"] },
    reasoning: { supported_efforts: [...MODEL_REASONING_EFFORTS] },
    reasoning_efforts: [...MODEL_REASONING_EFFORTS],
  };
}

function chunkText(text, size = 140) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function makeSseState() {
  const encoder = new TextEncoder();
  const queue = [];
  let controller = null;
  let closed = false;
  let closeRequested = false;
  let resolveStarted;
  const started = new Promise((resolve) => { resolveStarted = resolve; });
  const write = (payload) => {
    if (closed) return;
    const text = typeof payload === "string" ? payload : `data: ${JSON.stringify(payload)}\n\n`;
    if (controller) {
      try { controller.enqueue(encoder.encode(text)); } catch { closed = true; }
    } else queue.push(text);
  };
  const attach = () => new Response(new ReadableStream({
    start(c) {
      controller = c;
      for (const text of queue.splice(0)) c.enqueue(encoder.encode(text));
      if (closeRequested) {
        closed = true;
        try { c.close(); } catch { /* already closed */ }
      }
    },
    cancel() { closed = true; },
  }), {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
  const close = () => {
    if (closed) return;
    if (controller) {
      closed = true;
      try { controller.close(); } catch { /* already closed */ }
    } else closeRequested = true;
  };
  return { started, resolveStarted, write, attach, close };
}

async function streamChat({ engine, requestBody, model, id, created, signal, sessionKey, clientName }) {
  const sse = makeSseState();
  let sentText = "";
  let roleSent = false;
  const ensureRole = () => {
    if (roleSent) return;
    roleSent = true;
    sse.write({
      id, object: "chat.completion.chunk", created, model,
      choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
    });
  };
  const onTextDelta = (delta) => {
    if (!delta) return;
    ensureRole();
    sentText += delta;
    sse.write({
      id, object: "chat.completion.chunk", created, model,
      choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
    });
    sse.resolveStarted();
  };
  const onStatus = (status) => {
    const text = typeof status === "string" ? status.trim() : "";
    if (!text) return;
    ensureRole();
    sse.write({
      id, object: "chat.completion.chunk", created, model,
      choices: [{ index: 0, delta: { reasoning_content: text + "\n" }, finish_reason: null }],
    });
    sse.resolveStarted();
  };

  const completion = engine.complete({ ...requestBody, model }, {
    sessionKey,
    clientSessionId: sessionKey,
    clientName,
    signal,
    onTextDelta,
    onStatus,
  });

  const first = await Promise.race([
    completion.then((result) => ({ kind: "done", result }), (error) => ({ kind: "error", error })),
    sse.started.then(() => ({ kind: "stream" })),
  ]);

  if (first.kind === "error") {
    return errorResponse(first.error, signal?.aborted ? { "x-should-retry": "false" } : {});
  }

  const writeTail = (result) => {
    ensureRole();
    if (result.toolCalls?.length) {
      sse.write({
        id, object: "chat.completion.chunk", created, model,
        choices: [{
          index: 0,
          delta: {
            role: "assistant",
            content: null,
            tool_calls: result.toolCalls.map((call, index) => ({
              index,
              id: call.id,
              type: "function",
              function: call.function,
            })),
          },
          finish_reason: null,
        }],
      });
    } else {
      const finalText = result.text ?? "";
      const rest = finalText.startsWith(sentText) ? finalText.slice(sentText.length) : sentText ? "" : finalText;
      for (const part of chunkText(rest)) {
        sse.write({
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
        });
      }
    }
    sse.write({
      id, object: "chat.completion.chunk", created, model,
      choices: [{ index: 0, delta: {}, finish_reason: result.finishReason }],
    });
    if (requestBody.stream_options?.include_usage === true) {
      sse.write({
        id, object: "chat.completion.chunk", created, model,
        choices: [], usage: result.usage,
      });
    }
    sse.write("data: [DONE]\n\n");
  };

  if (first.kind === "done") {
    writeTail(first.result);
    sse.close();
    return sse.attach();
  }

  const response = sse.attach();
  completion.then((result) => {
    writeTail(result);
    sse.close();
  }, (error) => {
    if (signal?.aborted) {
      sse.close();
      return;
    }
    const mapped = mapError(error);
    ensureRole();
    sse.write({
      error: { message: mapped.message, type: mapped.type, code: mapped.code },
    });
    sse.write("data: [DONE]\n\n");
    sse.close();
  });
  return response;
}

/**
 * Handle one OpenAI-compatible Request using the shared engine.
 */
export async function handleOpenAiRequest(request, { engine, clientName = "OpenCode" } = {}) {
  if (!engine || typeof engine.complete !== "function") {
    throw new Error("handleOpenAiRequest requires an engine");
  }
  let url;
  try { url = new URL(request.url, "http://127.0.0.1"); }
  catch { return jsonResponse(400, { error: { message: "Invalid request URL", type: "invalid_request_error", code: "invalid_url" } }); }

  if (request.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
    return jsonResponse(200, { object: "list", data: [modelObject()] });
  }
  if (request.method !== "POST" || !(url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")) {
    return jsonResponse(404, { error: { message: `Unsupported endpoint ${request.method} ${url.pathname}`, type: "invalid_request_error", code: "not_found" } });
  }

  let body;
  try {
    const text = await request.text();
    if (!text) return jsonResponse(400, { error: { message: "Request body is empty", type: "invalid_request_error", code: "invalid_json" } });
    body = JSON.parse(text);
  } catch {
    return jsonResponse(400, { error: { message: "Request body is not valid JSON", type: "invalid_request_error", code: "invalid_json" } });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { error: { message: "Request body must be a JSON object", type: "invalid_request_error", code: "invalid_request" } });
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return jsonResponse(400, { error: { message: "messages must be a non-empty array", type: "invalid_request_error", code: "invalid_request" } });
  }

  const model = typeof body.model === "string" && body.model ? body.model : DEFAULT_MODEL;
  const stream = body.stream === true;
  const id = makeId("chatcmpl-");
  const created = Math.floor(Date.now() / 1000);
  const sessionKey = sessionKeyOf(request.headers, body);
  const signal = request.signal;

  if (stream) {
    return streamChat({
      engine, requestBody: body, model, id, created, signal, sessionKey, clientName,
    });
  }

  let result;
  try {
    result = await engine.complete({ ...body, model }, {
      sessionKey,
      clientSessionId: sessionKey,
      clientName,
      signal,
    });
  } catch (error) {
    return errorResponse(error, signal?.aborted ? { "x-should-retry": "false" } : {});
  }
  const message = { role: "assistant", content: result.text ?? null };
  if (result.toolCalls) message.tool_calls = result.toolCalls;
  return jsonResponse(200, {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: result.finishReason }],
    usage: result.usage,
  });
}

/** Fetch-compatible adapter for OpenCode V1's auth loader and test use. */
export function createOpenAiFetch({ engine, clientName = "OpenCode" } = {}) {
  return async function museOpenAiFetch(input, init) {
    try {
      const request = init === undefined && input instanceof Request
        ? input
        : new Request(input, init);
      return await handleOpenAiRequest(request, { engine, clientName });
    } catch (error) {
      return errorResponse(error);
    }
  };
}

