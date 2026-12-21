// OpenAI-compatible HTTP gateway (zero runtime dependencies).
import http from "node:http";
import { randomUUID } from "node:crypto";
import { boolEnv, DATA_DIR, DEFAULT_MODEL, MODEL_ALIASES, numEnv, VERSION } from "./config.mjs";
import { MuseAuthError } from "./cookies.mjs";
import { completeChat, MuseReplyError, shouldDeleteThreads } from "./core.mjs";
import { MuseGateway, MuseGatewayError } from "./link.mjs";
import { MuseHttpError } from "./auth.mjs";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const CREATED = 1735689600;

function json(res, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function openaiError(res, status, message, { type = "invalid_request_error", code = null, param = null } = {}) {
  json(res, status, { error: { message, type, code, param } });
}

function makeId(prefix) {
  return `${prefix}${randomUUID().replace(/-/g, "")}`;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("request body is not valid JSON"), { status: 400 }); }
}

function chunkText(text, size = 140) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function writeSse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

/**
 * startGateway({
 *   host, port, apiKey, getGateway: async () => MuseGateway, cookie,
 * })
 */
export function startGateway(options = {}) {
  const host = options.host ?? process.env.MUSE_APP_HOST ?? "127.0.0.1";
  const port = Number(options.port ?? process.env.MUSE_APP_PORT ?? 18765);
  const apiKey = options.apiKey ?? process.env.MUSE_APP_API_KEY ?? "";
  const getGateway = options.getGateway;
  if (typeof getGateway !== "function") throw new Error("startGateway requires getGateway()");
  const log = options.log ?? (() => {});

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    let status = 200;
    const sendJson = (code, value, headers) => { status = code; json(res, code, value, headers); };
    const sendError = (code, message, opts) => { status = code; openaiError(res, code, message, opts); };
    try {
      if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/readyz")) {
        return sendJson(200, { ok: true, service: "muse-app", version: VERSION });
      }
      if (apiKey) {
        const auth = req.headers.authorization ?? "";
        if (auth !== `Bearer ${apiKey}`) {
          return sendError(401, "Invalid API key.", { type: "authentication_error", code: "invalid_api_key" });
        }
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        const models = [...new Set([DEFAULT_MODEL, ...MODEL_ALIASES])].map((id) => ({
          id, object: "model", created: CREATED, owned_by: "muse",
        }));
        return sendJson(200, { object: "list", data: models });
      }
      if (req.method === "GET" && url.pathname.startsWith("/v1/models/")) {
        const id = decodeURIComponent(url.pathname.slice("/v1/models/".length));
        return sendJson(200, { id, object: "model", created: CREATED, owned_by: "muse" });
      }
      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        let body;
        try { body = await readBody(req); }
        catch (e) { return sendError(e.status ?? 400, e.message); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return sendError(400, "Request body must be a JSON object.");
        if (!Array.isArray(body.messages) || !body.messages.length) return sendError(400, "messages must be a non-empty array.");
        const model = typeof body.model === "string" && body.model ? body.model : DEFAULT_MODEL;
        const stream = body.stream === true;
        const gateway = await getGateway();
        let result;
        try {
          result = await completeChat({ gateway, request: { ...body, model } });
        } catch (e) {
          if (e instanceof MuseAuthError || e?.name === "MuseAuthError") {
            return sendError(401, e.message, { type: "authentication_error", code: "muse_auth" });
          }
          if (e instanceof MuseReplyError) {
            return sendError(e.status, e.message, { type: "api_error", code: e.code });
          }
          if (e instanceof MuseGatewayError) {
            return sendError(e.kind === "timeout" ? 504 : 502, e.message, { type: "api_error", code: e.kind });
          }
          if (e instanceof MuseHttpError) {
            const code = e.status === 429 ? 429 : e.status >= 400 && e.status < 500 ? 400 : 502;
            return sendError(code, e.message, { type: "api_error", code: "muse_http" });
          }
          return sendError(500, e?.message ?? String(e), { type: "api_error", code: "internal_error" });
        }
        if (shouldDeleteThreads() && result.sessionId) {
          void gateway.deleteSession(result.sessionId).catch(() => {});
        }
        const id = makeId("chatcmpl-");
        const created = Math.floor(Date.now() / 1000);
        const withUsage = stream && body.stream_options && body.stream_options.include_usage === true;
        if (!stream) {
          const message = { role: "assistant", content: result.text ?? null };
          if (result.toolCalls) message.tool_calls = result.toolCalls;
          return sendJson(200, {
            id, object: "chat.completion", created, model,
            choices: [{ index: 0, message, finish_reason: result.finishReason }],
            usage: result.usage,
          });
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        status = 200;
        writeSse(res, {
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
        });
        if (result.toolCalls) {
          writeSse(res, {
            id, object: "chat.completion.chunk", created, model,
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                content: null,
                tool_calls: result.toolCalls.map((call, index) => ({
                  index, id: call.id, type: "function", function: call.function,
                })),
              },
              finish_reason: null,
            }],
          });
        } else {
          for (const part of chunkText(result.text ?? "")) {
            writeSse(res, {
              id, object: "chat.completion.chunk", created, model,
              choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
            });
          }
        }
        writeSse(res, {
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta: {}, finish_reason: result.finishReason }],
        });
        if (withUsage) {
          writeSse(res, { id, object: "chat.completion.chunk", created, model, choices: [], usage: result.usage });
        }
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/responses") {
        return sendError(501, "The /v1/responses endpoint is not implemented yet. Use /v1/chat/completions.", { type: "api_error", code: "not_implemented" });
      }
      return sendError(404, `Unknown endpoint ${req.method} ${url.pathname}`, { code: "not_found" });
    } catch (e) {
      if (!res.headersSent) sendError(500, e?.message ?? String(e), { type: "api_error", code: "internal_error" });
      else res.end();
    } finally {
      log("http", { method: req.method, path: url.pathname, status, ms: Date.now() - started });
    }
  });
  server.on("clientError", (err, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      resolve({ server, host, port: actualPort, url: `http://${host}:${actualPort}` });
    });
  });
}
