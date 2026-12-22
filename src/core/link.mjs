// Muse gateway transport over Noise XX + WebSocket, using the header bearer
// upgrade path and direct daemon routes (no /link-control registration).
import { randomUUID } from "node:crypto";
import { accessTokenFor, fetchVms, MuseHttpError, wakeVm } from "./auth.mjs";
import { NOISE_HOST, VERSION } from "./constants.mjs";
import { MuseAuthError } from "./errors.mjs";
import { NoiseChannel, NoiseXXInitiator } from "./noise.mjs";
import { WsConnection } from "./ws.mjs";

const HANDSHAKE_TIMEOUT = 20_000;
const CONNECT_TIMEOUT_MS = 90_000;
const WAKE_POLL_MS = 1_500;
const REQUEST_TIMEOUT_MS = 90_000;
const MAX_INLINE_REQUEST = 64 * 1024;
const REQUEST_CHUNK = 16 * 1024;
const FS_CHUNK = 512 * 1024;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const APP_ID = "musegadget";
const USER_AGENT = `MuseApp/${VERSION}`;

export class MuseGatewayError extends Error {
  constructor(message, kind = "muse") {
    super(message);
    this.kind = kind;
  }
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class MuseGateway {
  constructor({ ws, channel, vmId, deviceId }) {
    this.ws = ws;
    this.channel = channel;
    this.vmId = vmId;
    this.deviceId = deviceId ?? randomUUID();
    this.streams = new Map();
    this.closedError = undefined;
    ws.onmessage = (data) => this.#onMessage(data);
    ws.onclose = (reason) => this._fail(new MuseGatewayError(`Muse connection closed: ${reason}`));
  }

  static async connect({ cookie, deviceId, signal, log } = {}) {
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    const access = await accessTokenFor(cookie, { signal });
    let wakeCount = 0;
    let lastError;
    for (;;) {
      if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      let vms = null;
      try {
        vms = await fetchVms(access, { signal });
      } catch (e) {
        if (e?.name === "MuseAuthError" || e?.status === 401 || e?.status === 403) throw e;
        lastError = e;
      }
      if (vms && !vms.length) {
        throw new MuseGatewayError("This Muse account has no VM yet. Open muse.ai once, then retry.", "auth");
      }
      const vm = vms ? (vms.find((v) => v.isDefault) ?? vms[0]) : null;
      if (vm && vm.state !== "SUSPENDED") {
        try {
          const { ws, channel } = await MuseGateway.#openTransport(vm, { signal });
          log?.("link-open", { vmId: vm.vmId });
          return new MuseGateway({ ws, channel, vmId: vm.vmId, deviceId });
        } catch (e) {
          if (e?.name === "AbortError") throw e;
          if (e?.status === 401 || e?.status === 403) throw new MuseAuthError("Muse rejected this computer's VM token.");
          lastError = e;
          if (e?.status !== 502 && e?.status !== 503 && e?.status !== 504 && !/HTTP 50[234]/.test(e?.message ?? "")) {
            if (Date.now() + WAKE_POLL_MS >= deadline) throw new MuseGatewayError(`Could not connect to Muse: ${e?.message ?? e}`);
          }
        }
      } else if (vm) {
        lastError = new MuseGatewayError("Muse VM is suspended.");
      }
      if (vm) {
        try { await wakeVm(cookie, access, vm.vmId, wakeCount++, { signal }); log?.("wake", { vmId: vm.vmId, wakeCount }); }
        catch (e) { if (e?.name === "AbortError" || e?.status === 401 || e?.status === 403) throw e; log?.("wake-failed", e?.message); }
      }
      if (Date.now() + WAKE_POLL_MS >= deadline) {
        throw new MuseGatewayError(`Muse is not reachable right now${lastError ? ` (${lastError.message})` : ""}. Try again in a moment.`);
      }
      await sleep(WAKE_POLL_MS, signal);
    }
  }

  static async #openTransport(vm, { signal } = {}) {
    const url = `wss://${NOISE_HOST}/v1/noise?vm_id=${encodeURIComponent(vm.vmId || vm.vmName)}`;
    const ws = await WsConnection.connect(url, {
      Authorization: `Bearer ${vm.vmToken}`,
      "User-Agent": USER_AGENT,
    }, HANDSHAKE_TIMEOUT);
    const channel = await new Promise((resolve, reject) => {
      const initiator = new NoiseXXInitiator();
      let settled = false;
      let channel;
      const timer = setTimeout(() => fail(new Error("Muse connection handshake timed out")), HANDSHAKE_TIMEOUT);
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
        ws.close("handshake failed");
      };
      const onAbort = () => fail(Object.assign(new Error("aborted"), { name: "AbortError" }));
      signal?.addEventListener("abort", onAbort, { once: true });
      ws.onclose = (reason) => fail(new Error(`Muse connection ended during handshake: ${reason}`));
      ws.onmessage = (data) => {
        if (settled) return;
        try {
          initiator.readMessage2(data);
          ws.send(initiator.writeMessage3());
          const [sendCipher, recvCipher] = initiator.split();
          channel = new NoiseChannel(sendCipher, recvCipher);
          settled = true;
          cleanup();
          resolve(channel);
        } catch (e) {
          fail(e);
        }
      };
      ws.send(initiator.writeMessage1());
    });
    return { ws, channel };
  }

  #onMessage(data) {
    try {
      const frame = this.channel.decryptFrame(data);
      if (frame) this._dispatch(frame);
    } catch (e) {
      this._fail(new MuseGatewayError(`Muse channel error: ${e?.message ?? e}`));
    }
  }

  _dispatch(frame) {
    const entry = this.streams.get(frame.streamId);
    if (entry) entry.handler(frame);
  }

  _fail(error) {
    if (this.closedError) return;
    this.closedError = error;
    for (const [id, entry] of [...this.streams]) {
      this.streams.delete(id);
      clearTimeout(entry.timer);
      entry.reject?.(error);
    }
  }

  get closed() { return Boolean(this.closedError); }

  close(reason = "closed") {
    if (this.closedError) return;
    this.closedError = new MuseGatewayError(reason);
    for (const [id, entry] of [...this.streams]) {
      this.streams.delete(id);
      clearTimeout(entry.timer);
      entry.reject?.(this.closedError);
    }
    try { this.ws.close(reason); } catch { /* ignore */ }
  }

  #sendFrames(frames) {
    if (this.closedError) throw this.closedError;
    for (const frame of frames) this.ws.send(frame);
  }

  #open(verb, path, body, headers, entry) {
    const allHeaders = [
      ...headers,
      { key: "x-request-id", value: randomUUID() },
      { key: "x-app-id", value: APP_ID },
    ];
    const inline = body.length <= MAX_INLINE_REQUEST;
    const { streamId, frames } = this.channel.request(verb, path, inline ? body : Buffer.alloc(0), allHeaders, inline);
    this.streams.set(streamId, entry);
    this.#sendFrames(frames);
    if (!inline) {
      for (let offset = 0; offset < body.length; offset += REQUEST_CHUNK) {
        const end = offset + REQUEST_CHUNK >= body.length;
        this.#sendFrames(this.channel.bodyChunk(streamId, body.subarray(offset, offset + REQUEST_CHUNK), end));
      }
    }
    return streamId;
  }

  request(verb, path, json, signal, timeoutMs = REQUEST_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (this.closedError) return reject(this.closedError);
      let streamId = 0;
      let status = 0;
      const chunks = [];
      let finished = false;
      const entry = { handler: undefined, timer: undefined, reject: undefined };
      const finish = (err, value) => {
        if (finished) return;
        finished = true;
        clearTimeout(entry.timer);
        signal?.removeEventListener("abort", onAbort);
        if (streamId) this.streams.delete(streamId);
        if (err) reject(err); else resolve(value);
      };
      entry.reject = (err) => finish(err);
      entry.handler = (frame) => {
        if (frame.kind === "reset") return finish(new MuseGatewayError(`Muse ${path} stream reset: ${frame.reason}`));
        if (frame.kind === "response") status = frame.status;
        if (frame.data?.length) chunks.push(Buffer.from(frame.data));
        if (frame.end) finish(null, { status, body: Buffer.concat(chunks) });
      };
      const onAbort = () => {
        if (streamId && !this.closedError) {
          try { this.#sendFrames(this.channel.reset(streamId, "cancelled")); } catch { /* ignore */ }
        }
        finish(Object.assign(new Error("aborted"), { name: "AbortError" }));
      };
      entry.timer = setTimeout(() => {
        if (streamId && !this.closedError) {
          try { this.#sendFrames(this.channel.reset(streamId, "timeout")); } catch { /* ignore */ }
        }
        finish(new MuseGatewayError(`Muse ${path} timed out`));
      }, timeoutMs);
      const headers = json === undefined ? [] : [{ key: "Content-Type", value: "application/json" }];
      const body = json === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(json), "utf8");
      try {
        streamId = this.#open(verb, path, body, headers, entry);
      } catch (e) {
        return finish(e);
      }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async requestJson(verb, path, json, signal, timeoutMs) {
    const res = await this.request(verb, path, json, signal, timeoutMs);
    const text = res.body.toString("utf8");
    if (res.status < 200 || res.status >= 300) {
      throw new MuseHttpError(res.status, `Muse ${path} failed: HTTP ${res.status}${text ? ` (${text.slice(0, 160)})` : ""}`);
    }
    if (!text) return {};
    try { return JSON.parse(text); } catch { throw new MuseGatewayError(`Muse ${path} returned non-JSON: ${text.slice(0, 120)}`); }
  }

  async sendChat({ text, items, sessionId, deviceId, signal }) {
    const body = {
      items: items ?? [{ type: "text", text }],
      output_modality: "text",
      device_id: deviceId ?? this.deviceId,
      session_id: sessionId,
    };
    const raw = await this.requestJson("POST", "/chat/stream", body, signal);
    const ack = raw?.response ?? raw;
    if (!ack?.message_id) throw new MuseGatewayError(`Muse did not acknowledge the message: ${JSON.stringify(raw).slice(0, 160)}`);
    return { messageId: ack.message_id, sessionId: ack.session_id ?? sessionId };
  }

  /** Upload a local file into the Muse VM workspace and return its workspace path. */
  async uploadFile({ data, filename = "file", signal } = {}) {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
    if (!buffer.length) throw new Error("Cannot upload an empty file.");
    if (buffer.length > MAX_UPLOAD_BYTES) throw new Error(`${filename} is larger than 100 MB.`);
    const safe = String(filename).split(/[\\/]/).pop()?.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "file";
    const dest = `workspace/user/files/${Date.now().toString(36)}_${randomUUID().slice(0, 8)}_${safe}`;
    const chunks = Math.max(1, Math.ceil(buffer.length / FS_CHUNK));
    const parent = "workspace/user/files/";
    const staging = `${parent}.upload-${randomUUID().slice(0, 8)}.part`;
    const target = chunks > 1 ? staging : dest;
    for (let i = 0; i < chunks; i++) {
      const slice = buffer.subarray(i * FS_CHUNK, (i + 1) * FS_CHUNK);
      try {
        await this.requestJson("POST", "/fs/write", {
          method: "/fs/write", path: target, data_base64: slice.toString("base64"),
          overwrite: i === 0, append: i !== 0, create_parent: i === 0,
        }, signal);
      } catch (e) {
        if (chunks > 1 && i > 0) {
          try { await this.requestJson("POST", "/fs/delete", { method: "/fs/delete", path: staging }, signal); } catch { /* ignore */ }
        }
        throw e;
      }
    }
    if (chunks > 1) {
      await this.requestJson("POST", "/fs/rename", {
        method: "/fs/rename", source: staging, destination: dest, create_parent: true, overwrite: true,
      }, signal);
    }
    return dest;
  }

  /**
   * Subscribe to a side chat's NDJSON event stream. Resolves once Muse accepts
   * the subscription; onEvent receives the envelope for each `type: "event"` line.
   */
  subscribe(sessionId, onEvent, { signal } = {}) {
    return new Promise((resolve, reject) => {
      if (this.closedError) return reject(this.closedError);
      let streamId = 0;
      let accepted = false;
      let finished = false;
      let buf = "";
      let endResolve;
      const ended = new Promise((r) => { endResolve = r; });
      const cleanup = () => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", onAbort);
        if (streamId) this.streams.delete(streamId);
        endResolve?.();
      };
      const fail = (err) => {
        const wasAccepted = accepted;
        cleanup();
        if (!wasAccepted) reject(err);
      };
      const onAbort = () => {
        if (streamId && !this.closedError) {
          try { this.#sendFrames(this.channel.reset(streamId, "cancelled")); } catch { /* ignore */ }
        }
        fail(Object.assign(new Error("aborted"), { name: "AbortError" }));
      };
      const entry = { handler: null, timer: undefined, reject: fail };
      entry.handler = (frame) => {
        if (finished) return;
        if (frame.kind === "reset") return fail(new MuseGatewayError(`Muse /chat/subscribe reset: ${frame.reason}`));
        if (frame.kind === "response") {
          if (frame.status < 200 || frame.status >= 300) {
            return fail(new MuseHttpError(frame.status, `Muse /chat/subscribe failed: HTTP ${frame.status}`));
          }
          if (!accepted) {
            accepted = true;
            resolve({
              close: () => {
                if (finished) return;
                if (streamId && !this.closedError) {
                  try { this.#sendFrames(this.channel.reset(streamId, "cancelled")); } catch { /* ignore */ }
                }
                cleanup();
              },
              ended,
            });
          }
        }
        if (frame.data?.length) {
          buf += frame.data.toString("utf8");
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const ev = JSON.parse(line);
              if (ev?.type === "event") onEvent?.(ev);
            } catch { /* ignore malformed NDJSON line */ }
          }
        }
        if (frame.end) fail(new MuseGatewayError("Muse /chat/subscribe ended"));
      };
      const body = Buffer.from(JSON.stringify({ session_id: sessionId }), "utf8");
      const headers = [
        { key: "Content-Type", value: "application/json" },
        { key: "Accept", value: "application/x-ndjson" },
      ];
      try { streamId = this.#open("POST", "/chat/subscribe", body, headers, entry); }
      catch (e) { return fail(e); }
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async history(sessionId, limit = 20, signal) {
    const q = `limit=${limit}` + (sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : "");
    const raw = await this.requestJson("GET", `/chat/history?${q}`, undefined, signal);
    const data = raw?.result ?? raw;
    return Array.isArray(data?.chat_events) ? data.chat_events : [];
  }

  async maxSeq(sessionId, signal) {
    const events = await this.history(sessionId, 1, signal);
    return events.reduce((max, ev) => Math.max(max, Number(ev?.seq ?? 0)), 0);
  }

  async renameSession(sessionId, title, signal) {
    if (!sessionId || !title) return false;
    try {
      const res = await this.request("POST", "/api/session/rename", { method: "/api/session/rename", session_id: sessionId, title }, signal, 30_000);
      return res.status >= 200 && res.status < 300;
    } catch {
      return false;
    }
  }

  async deleteSession(sessionId, signal) {
    if (!sessionId) return false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const res = await this.request("POST", "/api/session/delete", { method: "/api/session/delete", session_id: sessionId }, signal, 30_000);
        if (res.status >= 200 && res.status < 300) return true;
        if (res.status === 409) { await sleep(1_500, signal); continue; }
        return false;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function eventText(ev) {
  const p = ev?.payload && typeof ev.payload === "object" ? ev.payload : {};
  const text = ev?.display_text || p.display_text || (typeof p.content === "string" ? p.content : "") || (typeof ev?.content === "string" ? ev.content : "");
  return typeof text === "string" ? text : "";
}

/** Assistant message event that belongs to the current reply (including partial display_text). */
export function isAssistantMessage(ev, baseline) {
  if (ev?.event_name !== "message.assistant") return false;
  if (Number(ev?.seq ?? 0) <= baseline) return false;
  const p = ev?.payload && typeof ev.payload === "object" ? ev.payload : {};
  const meta = p.metadata && typeof p.metadata === "object" ? p.metadata : {};
  if (meta.message_kind === "commentary" || meta.recipient === "commentary") return false;
  const target = ev?.reply_to_message_id || p.reply_to_message_id || null;
  const mid = p.message_id || ev?.message_id;
  if (target && target === mid) return false; // self-referential proactive push
  return Boolean(p.display_text || p.content);
}

export function isGenuineReply(ev, baseline) {
  if (!isAssistantMessage(ev, baseline)) return false;
  const p = ev?.payload && typeof ev.payload === "object" ? ev.payload : {};
  if (!p.status || p.status === "failed") return false; // reply still being written or failed
  return true;
}

async function findCompletedReply(gateway, sessionId, baseline, signal) {
  try {
    const events = await gateway.history(sessionId, 20, signal);
    const replies = events
      .filter((ev) => isGenuineReply(ev, baseline))
      .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
    if (!replies.length) return null;
    const last = replies[replies.length - 1];
    return { text: eventText(last), event: last, seq: Number(last.seq ?? 0) };
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    if (!(e instanceof MuseHttpError)) throw e;
    if (e.status !== 404 && e.status !== 409) throw e;
    return null;
  }
}

async function pollForReply(gateway, sessionId, baseline, { signal, timeoutMs = 240_000, pollMs = 800, onUpdate } = {}) {
  const started = Date.now();
  let shown = "";
  for (;;) {
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    try {
      const events = await gateway.history(sessionId, 20, signal);
      const candidates = events
        .filter((ev) => isAssistantMessage(ev, baseline))
        .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
      if (candidates.length) {
        const last = candidates[candidates.length - 1];
        const text = eventText(last);
        if (onUpdate && text && text.length > shown.length && text.startsWith(shown)) {
          onUpdate(text.slice(shown.length), text);
          shown = text;
        }
        if (isGenuineReply(last, baseline)) {
          if (onUpdate && text && text.length > shown.length && text.startsWith(shown)) {
            onUpdate(text.slice(shown.length), text);
            shown = text;
          }
          return { text, event: last, seq: Number(last.seq ?? 0) };
        }
      }
    } catch (e) {
      if (e?.name === "AbortError") throw e;
      if (!(e instanceof MuseHttpError)) throw e;
      if (e.status !== 404 && e.status !== 409) throw e;
    }
    if (Date.now() - started > timeoutMs) {
      throw new MuseGatewayError(`Timed out waiting for Muse reply after ${Math.round(timeoutMs / 1000)}s.`, "timeout");
    }
    await sleep(pollMs, signal);
  }
}

async function waitViaSubscription(gateway, sessionId, baseline, { signal, timeoutMs = 240_000, pollMs = 800, onUpdate, onStatus, onSubscribed, gate } = {}) {
  const started = Date.now();
  let subscription;
  let done;
  let wake;
  const woke = new Promise((resolve) => { wake = resolve; });
  const messages = new Map();
  const commentaryText = new Map();
  let lastStatus = "";
  const emitStatus = (text) => {
    const line = typeof text === "string" ? text.trim() : "";
    if (!line || line === lastStatus) return;
    lastStatus = line;
    onStatus?.(line);
  };
  const onEvent = (ev) => {
    const name = ev?.event;
    const p = ev?.payload && typeof ev.payload === "object" ? ev.payload : {};
    if (name === "agent.status") {
      // Flush immediately: activity_text is progress for the turn in flight,
      // and its message_id does not reliably match the assistant reply id,
      // so buffering it until message_done silently drops most lines.
      // Only presence codes are noise; a missing activity_code is fine.
      const text = typeof p.activity_text === "string" ? p.activity_text : "";
      const code = String(p.activity_code ?? "");
      if (!["is working", "is responding"].includes(text) && !["online", "idle"].includes(code)) {
        emitStatus(text);
      }
      return;
    }
    const id = p.message_id;
    const meta = p.metadata && typeof p.metadata === "object" ? p.metadata : {};
    const commentary = meta.message_kind === "commentary" || meta.recipient === "commentary";
    if (name === "delta.message_start") {
      if (id) messages.set(id, { text: "", skipped: commentary || p.role === "user" });
      return;
    }
    if (name === "delta.text_append") {
      if (!id) return;
      if (commentary) {
        // Commentary is Muse's progress narration: surface it as status,
        // never as answer text.
        if (typeof p.text === "string" && p.text) {
          commentaryText.set(id, (commentaryText.get(id) ?? "") + p.text);
        }
        return;
      }
      const rec = messages.get(id) ?? { text: "", skipped: commentary };
      if (rec.skipped) return;
      if (typeof p.text === "string" && p.text) {
        rec.text += p.text;
        messages.set(id, rec);
        const shown = rec.shown ?? 0;
        if (onUpdate && rec.text.length > shown) {
          const delta = rec.text.slice(shown);
          rec.shown = rec.text.length;
          if (!/^\s*\{\s*"type"\s*:/.test(rec.text)) onUpdate(delta, rec.text);
        }
      }
      return;
    }
    if (name === "delta.message_done" || name === "message.assistant") {
      if (!id || commentary) {
        if (id && commentary) {
          emitStatus(commentaryText.get(id) ?? p.display_text ?? p.content ?? "");
          commentaryText.delete(id);
          messages.set(id, { ...(messages.get(id) ?? { text: "" }), skipped: true });
        }
        return;
      }
      const text = p.display_text || p.content || messages.get(id)?.text || "";
      messages.set(id, { ...(messages.get(id) ?? {}), text, skipped: false, done: true });
      const shown = messages.get(id).shown ?? 0;
      if (onUpdate && text.length > shown && text.startsWith(messages.get(id).text.slice(0, shown))) {
        const delta = text.slice(shown);
        messages.get(id).shown = text.length;
        if (!/^\s*\{\s*"type"\s*:/.test(text)) onUpdate(delta, text);
      }
      done = { id, text };
      wake?.();
    }
  };
  let timer;
  let ended = false;
  const onAbort = () => wake?.();
  try {
    subscription = await gateway.subscribe(sessionId, onEvent, { signal });
    onSubscribed?.(true);
    subscription.ended?.then(() => { ended = true; wake?.(); });
    timer = setTimeout(() => wake?.(), Math.max(1, timeoutMs - (Date.now() - started)));
    signal?.addEventListener("abort", onAbort, { once: true });
    while (!done) {
      if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      await woke;
      break; // done, timeout, abort or subscription ended: fall through to lookup/polling
    }
    if (done) {
      if (gate) await gate; // never resolve from pre-send history/events
      // Fetch the canonical completed event so seq/text match the history baseline.
      const until = Date.now() + 3000;
      for (;;) {
        const reply = await findCompletedReply(gateway, sessionId, baseline, signal);
        if (reply) return reply;
        if (Date.now() >= until) break;
        await sleep(120, signal);
      }
      const reply = await findCompletedReply(gateway, sessionId, baseline, signal);
      if (reply) return reply;
    }
  } catch (e) {
    onSubscribed?.(false);
    if (e?.name === "AbortError") throw e;
    // Subscription unavailable on this chat; fall back to history polling.
    if (Date.now() - started > timeoutMs) {
      throw new MuseGatewayError(`Timed out waiting for Muse reply after ${Math.round(timeoutMs / 1000)}s.`, "timeout");
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    try { subscription?.close(); } catch { /* ignore */ }
  }
  if (gate) await gate;
  return pollForReply(gateway, sessionId, baseline, { signal, timeoutMs: Math.max(1000, timeoutMs - (Date.now() - started)), pollMs, onUpdate });
}

export async function waitForReply(gateway, sessionId, baseline, options = {}) {
  if (typeof gateway.subscribe === "function") {
    return waitViaSubscription(gateway, sessionId, baseline, options);
  }
  return pollForReply(gateway, sessionId, baseline, options);
}

/**
 * Start listening for a reply before the turn is sent, so no delta or
 * completion event can slip between send and subscribe. Await `ready`
 * (subscription accepted, or polling fallback armed), then send, then
 * await `wait()`. `cancel()` tears the waiter down when sending fails.
 */
export function startReplyWait(gateway, sessionId, baseline, options = {}) {
  const controller = new AbortController();
  const signal = options.signal;
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener?.("abort", onAbort, { once: true });
  let readyResolve;
  const ready = new Promise((resolve) => { readyResolve = resolve; });
  // Never let a slow subscription block the send for long; the gate still
  // prevents resolving from pre-send events, and polling is the fallback.
  const readyTimer = setTimeout(() => readyResolve(false), 3_000);
  readyTimer.unref?.();
  void ready.then(() => clearTimeout(readyTimer));
  let sentResolve;
  const gate = new Promise((resolve) => { sentResolve = resolve; });
  const promise = typeof gateway.subscribe === "function"
    ? waitForReply(gateway, sessionId, baseline, {
        ...options, signal: controller.signal, gate,
        onSubscribed: (ok) => readyResolve(ok),
      })
    : gate.then(() => waitForReply(gateway, sessionId, baseline, { ...options, signal: controller.signal }));
  if (typeof gateway.subscribe !== "function") readyResolve(false);
  promise.catch(() => {}); // caller observes via wait(); avoid unhandled if cancelled
  return {
    ready,
    wait: () => promise.finally(() => signal?.removeEventListener?.("abort", onAbort)),
    markSent: () => sentResolve(),
    cancel: () => { sentResolve(); controller.abort(); signal?.removeEventListener?.("abort", onAbort); },
  };
}
