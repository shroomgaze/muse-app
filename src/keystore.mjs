// API keys for the gateway, stored in SQLite (legacy JSON file when a
// path is passed explicitly). Only SHA-256 hashes are stored.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR } from "./config.mjs";
import { openDb } from "./db.mjs";

export class KeyStoreError extends Error {
  constructor(message, code = "keys_error") {
    super(message);
    this.code = code;
  }
}

const hashKey = (secret) => createHash("sha256").update(String(secret)).digest("hex");

export class KeyStore {
  constructor({ file = null, db = null, now = Date.now } = {}) {
    this.file = file;
    this.db = file ? null : (db ?? openDb(DATA_DIR));
    this.now = now;
    this.keys = [];
    this.configured = file ? existsSync(file) : true;
    this.#load();
  }

  #load() {
    if (this.db) {
      this.keys = this.db.prepare("SELECT * FROM api_keys ORDER BY created_at").all().map((r) => ({
        id: r.id, name: r.name, prefix: r.prefix, hash: r.hash,
        createdAt: r.created_at, lastUsedAt: r.last_used_at, enabled: r.enabled !== 0,
      }));
      return;
    }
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
    if (this.db) {
      const upsert = this.db.prepare(`INSERT INTO api_keys (id, name, prefix, hash, created_at, last_used_at, enabled)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,
        prefix=excluded.prefix, hash=excluded.hash, last_used_at=excluded.last_used_at, enabled=excluded.enabled`);
      const ids = new Set(this.keys.map((k) => k.id));
      for (const row of this.db.prepare("SELECT id FROM api_keys").all()) {
        if (!ids.has(row.id)) this.db.prepare("DELETE FROM api_keys WHERE id = ?").run(row.id);
      }
      for (const k of this.keys) upsert.run(k.id, k.name, k.prefix, k.hash, k.createdAt, k.lastUsedAt, k.enabled === false ? 0 : 1);
      return;
    }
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
    if (this.db) this.#load();
    return this.keys.map(({ id, name, prefix, createdAt, lastUsedAt, enabled }) => ({
      id, name, prefix, createdAt, lastUsedAt, enabled: enabled !== false,
    }));
  }

  verify(secret) {
    if (this.db) this.#load();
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
