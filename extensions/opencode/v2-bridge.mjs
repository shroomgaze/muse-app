// Authenticated loopback bridge used by the OpenCode V2 plugin. OpenCode's
// built-in openai-compatible provider talks to this local server; requests are
// served by the shared muse-app engine in the plugin process, never by the
// separate muse-app HTTP gateway.

import crypto from "node:crypto";
import http from "node:http";
import { handleOpenAiRequest } from "./openai-fetch.mjs";

export const BRIDGE_TOKEN_HEADER = "x-muse-app-bridge-token";
export const MAX_BRIDGE_BODY_BYTES = 64 * 1024 * 1024;

function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function writeJsonError(req, res, status, message, code) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify({
    error: {
      message,
      type: status === 401 ? "authentication_error" : status >= 500 ? "server_error" : "invalid_request_error",
      code,
    },
  });
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...(req.complete ? {} : { connection: "close" }),
  });
  res.end(body);
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      reject(error);
    };
    const onData = (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.pause();
        fail(Object.assign(new Error("Request body too large"), { status: 413, code: "payload_too_large" }));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    };
    const onError = (error) => fail(error);
    const onAborted = () => fail(Object.assign(new Error("Client aborted request"), { status: 499, code: "client_aborted" }));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function requestHeaders(nodeHeaders) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(nodeHeaders)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(", "));
  }
  return headers;
}

async function writeDrain(res) {
  await new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
  });
}

export async function startMuseV2Bridge({
  engine,
  clientName = "OpenCode",
  maxBodyBytes = MAX_BRIDGE_BODY_BYTES,
} = {}) {
  if (!engine || typeof engine.complete !== "function") throw new Error("startMuseV2Bridge requires an engine");
  const token = crypto.randomBytes(32).toString("hex");
  const activeControllers = new Set();
  let server;

  server = http.createServer(async (req, res) => {
    const providedToken = typeof req.headers[BRIDGE_TOKEN_HEADER] === "string"
      ? req.headers[BRIDGE_TOKEN_HEADER]
      : "";
    if (!timingSafeEqualString(providedToken, token)) {
      writeJsonError(req, res, 401, "Missing or invalid bridge token", "bridge_unauthorized");
      return;
    }

    const abort = new AbortController();
    activeControllers.add(abort);
    const onDisconnect = () => {
      if (!res.writableEnded) abort.abort(new Error("OpenCode client disconnected"));
    };
    req.on("aborted", onDisconnect);
    res.on("close", onDisconnect);

    try {
      let url;
      try { url = new URL(req.url || "/", "http://127.0.0.1"); }
      catch {
        writeJsonError(req, res, 400, "Invalid request URL", "invalid_url");
        return;
      }
      if (!(url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions" || url.pathname === "/v1/models")) {
        writeJsonError(req, res, 404, "Unsupported bridge endpoint", "not_found");
        return;
      }

      let body;
      if (req.method === "POST") {
        const declaredLength = Number(req.headers["content-length"]);
        if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
          writeJsonError(req, res, 413, "Request body too large", "payload_too_large");
          return;
        }
        body = await readBody(req, maxBodyBytes);
      }

      let request;
      try {
        request = new Request(`http://127.0.0.1${url.pathname}${url.search}`, {
          method: req.method,
          headers: requestHeaders(req.headers),
          ...(body && body.length > 0 ? { body } : {}),
          signal: abort.signal,
        });
      } catch (error) {
        writeJsonError(req, res, 400, error?.message || "Invalid bridge request", "invalid_request");
        return;
      }

      const response = await handleOpenAiRequest(request, { engine, clientName });
      if (res.writableEnded || res.destroyed || abort.signal.aborted) {
        await response.body?.cancel?.().catch(() => {});
        return;
      }

      const headers = {};
      for (const [name, value] of response.headers.entries()) {
        const lower = name.toLowerCase();
        if (lower === "content-length" || lower === "transfer-encoding") continue;
        headers[name] = value;
      }
      res.writeHead(response.status, headers);
      res.flushHeaders?.();

      if (!response.body) {
        res.end();
        return;
      }
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (res.writableEnded || res.destroyed || abort.signal.aborted) {
            await reader.cancel().catch(() => {});
            break;
          }
          if (!res.write(Buffer.from(value))) {
            await writeDrain(res);
          }
        }
      } finally {
        reader.releaseLock();
      }
      if (!res.writableEnded && !res.destroyed) res.end();
    } catch (error) {
      if (!res.headersSent) {
        const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
        writeJsonError(req, res, status, error?.message || "Bridge request failed", error?.code || "bridge_error");
      } else if (!res.writableEnded) {
        try { res.destroy(error instanceof Error ? error : new Error(String(error || "Bridge stream error"))); } catch { /* ignore */ }
      }
    } finally {
      activeControllers.delete(abort);
      req.off("aborted", onDisconnect);
      res.off("close", onDisconnect);
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
  server.unref?.();

  const address = server.address();
  if (!address || typeof address === "string" || !Number.isInteger(address.port)) {
    server.close();
    throw new Error("Failed to bind OpenCode V2 loopback bridge port");
  }

  let closePromise = null;
  return {
    token,
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close() {
      if (closePromise) return closePromise;
      closePromise = (async () => {
        for (const controller of [...activeControllers]) {
          try { controller.abort(new Error("OpenCode V2 bridge closing")); } catch { /* ignore */ }
        }
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(() => resolve()));
      })();
      return closePromise;
    },
  };
}
