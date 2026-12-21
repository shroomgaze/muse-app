// Minimal RFC 6455 binary WebSocket client over Node's HTTPS upgrade.
// Node's built-in WebSocket does not let us choose the exact upgrade headers
// Muse's edge expects, so we speak the framing ourselves.
import { createHash, randomBytes } from "node:crypto";
import https from "node:https";

const PING_MS = 20_000;

export class WsConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.closed = false;
    this.pinger = undefined;
    this.onmessage = undefined;
    this.onclose = undefined;
    this.#attach();
  }

  static connect(url, headers = {}, timeoutMs = 20_000) {
    const target = new URL(url);
    const key = randomBytes(16).toString("base64");
    return new Promise((resolve, reject) => {
      let settled = false;
      const finishReject = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const req = https.request({
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        timeout: timeoutMs,
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": key,
          ...headers,
        },
      });
      req.on("upgrade", (res, socket, head) => {
        const expected = createHash("sha1")
          .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
          .digest("base64");
        if (res.headers["sec-websocket-accept"] !== expected) {
          socket.destroy();
          return finishReject(Object.assign(new Error("WebSocket handshake failed: bad Sec-WebSocket-Accept"), { status: res.statusCode }));
        }
        if (settled) { socket.destroy(); return; }
        settled = true;
        const ws = new WsConnection(socket);
        if (head?.length) ws.#ingest(head);
        resolve(ws);
      });
      req.on("response", (res) => {
        res.resume();
        finishReject(Object.assign(
          new Error(`Muse gateway refused the WebSocket connection: HTTP ${res.statusCode}`),
          { status: res.statusCode },
        ));
      });
      req.on("timeout", () => req.destroy(new Error("Muse gateway connection timed out")));
      req.on("error", (err) => finishReject(new Error(`Muse gateway connection failed: ${err.message}`)));
      req.end();
    });
  }

  #attach() {
    this.socket.setNoDelay(true);
    this.socket.unref?.();
    this.socket.on("data", (chunk) => this.#ingest(chunk));
    this.socket.on("close", () => this.#finish("connection closed"));
    this.socket.on("error", (err) => this.#finish(`connection error: ${err.message}`));
    this.pinger = setInterval(() => {
      try { this.#write(0x9, Buffer.alloc(0)); } catch { /* close handler takes over */ }
    }, PING_MS);
    this.pinger.unref?.();
  }

  send(data) {
    this.#write(0x2, Buffer.from(data));
  }

  close(reason = "closed", code = 1000) {
    if (this.closed) return;
    try {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      this.#write(0x8, payload);
    } catch { /* ignore */ }
    this.#finish(reason);
    this.socket?.end();
  }

  #finish(reason) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pinger);
    this.onclose?.(reason);
  }

  #write(opcode, payload) {
    if (this.closed) throw new Error("WebSocket is closed");
    const len = payload.length;
    const head = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    if (len < 126) {
      head[1] = 0x80 | len;
    } else if (len < 65536) {
      head[1] = 0x80 | 126;
      head.writeUInt16BE(len, 2);
    } else {
      head[1] = 0x80 | 127;
      head.writeBigUInt64BE(BigInt(len), 2);
    }
    const mask = randomBytes(4);
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([head, mask, masked]));
  }

  #ingest(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      if (this.buffer.length < 2) return;
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        len = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let mask;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + len) return;
      let payload = this.buffer.subarray(offset, offset + len);
      this.buffer = this.buffer.subarray(offset + len);
      if (mask) payload = Buffer.from(payload.map((byte, i) => byte ^ mask[i & 3]));

      if (opcode === 0x8) { this.close("closed by Muse"); return; }
      if (opcode === 0x9) { this.#write(0xa, payload); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x0 || opcode === 0x1 || opcode === 0x2) {
        this.fragments.push(Buffer.from(payload));
        if (fin) {
          const message = Buffer.concat(this.fragments);
          this.fragments = [];
          this.onmessage?.(message);
        }
      }
    }
  }
}
