// File-backed API keys for the gateway. Only SHA-256 hashes are stored.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR } from "./config.mjs";

export class KeyStoreError extends Error {
  constructor(message, code = "keys_error") {
    super(message);
    this.code = code;
  }
}

const hashKey = (secret) => createHash("sha256").update(String(secret)).digest("hex");

export class KeyStore {
  constructor({ file = join(DATA_DIR, "keys.json"), now = Date.now } = {}) {
    this.file = file;
    this.now = now;
    this.keys = [];
    this.configured = existsSync(file);
    this.#load();
  }

  #load() {
    if (!existsSync(this.file)) return;
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      const list = Array.isArray(data) ? data : data?.keys;
      if (Array.isArray(list)) this.keys = list.filter((k) => k && k.id && k.hash);
    } catch {
      this.keys = [];
    }
  }

  #save() {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ keys: this.keys }, null, 2) + "\n", { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
    renameSync(tmp, this.file);
  }

  create(name = "") {
    const id = `key_${randomBytes(6).toString("hex")}`;
    const secret = `muse_sk_${randomBytes(24).toString("hex")}`;
    const record = {
      id,
      name: String(name || "").slice(0, 80),
      prefix: secret.slice(0, 14),
      hash: hashKey(secret),
      createdAt: new Date(this.now()).toISOString(),
      lastUsedAt: null,
      enabled: true,
    };
    this.keys.push(record);
    this.configured = true;
    this.#save();
    return { id, name: record.name, key: secret, prefix: record.prefix, createdAt: record.createdAt };
  }

  list() {
    return this.keys.map(({ id, name, prefix, createdAt, lastUsedAt, enabled }) => ({
      id, name, prefix, createdAt, lastUsedAt, enabled: enabled !== false,
    }));
  }

  verify(secret) {
    if (!secret || typeof secret !== "string") return undefined;
    const digest = Buffer.from(hashKey(secret), "hex");
    for (const record of this.keys) {
      if (record.enabled === false) continue;
      const expected = Buffer.from(record.hash, "hex");
      if (expected.length !== digest.length) continue;
      if (timingSafeEqual(expected, digest)) {
        const now = this.now();
        const previous = record.lastUsedAt ? Date.parse(record.lastUsedAt) : 0;
        record.lastUsedAt = new Date(now).toISOString();
        if (!previous || now - previous > 60_000) this.#save();
        return { id: record.id, name: record.name };
      }
    }
    return undefined;
  }

  revoke(id) {
    const index = this.keys.findIndex((k) => k.id === id);
    if (index < 0) return false;
    this.keys.splice(index, 1);
    this.configured = true;
    this.#save();
    return true;
  }

  get size() { return this.keys.length; }
}

export function bearerToken(req) {
  const auth = req.headers.authorization ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  return match ? match[1].trim() : "";
}
