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
        createdAt: r.created_at, lastUsedAt: r.last_used_at, enabled: r.enabled !== 0, expiresAt: r.expires_at ?? null,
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
      const upsert = this.db.prepare(`INSERT INTO api_keys (id, name, prefix, hash, created_at, last_used_at, enabled, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,
        prefix=excluded.prefix, hash=excluded.hash, last_used_at=excluded.last_used_at, enabled=excluded.enabled, expires_at=excluded.expires_at`);
      const ids = new Set(this.keys.map((k) => k.id));
      for (const row of this.db.prepare("SELECT id FROM api_keys").all()) {
        if (!ids.has(row.id)) this.db.prepare("DELETE FROM api_keys WHERE id = ?").run(row.id);
      }
      for (const k of this.keys) upsert.run(k.id, k.name, k.prefix, k.hash, k.createdAt, k.lastUsedAt, k.enabled === false ? 0 : 1, k.expiresAt ?? null);
      return;
    }
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ keys: this.keys }, null, 2) + "\n", { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
    renameSync(tmp, this.file);
  }

  create(name = "", { expiresAt = null } = {}) {
    const cleanName = String(name || "").trim().slice(0, 80);
    if (cleanName && this.keys.some((k) => k.name.toLowerCase() === cleanName.toLowerCase())) {
      throw new KeyStoreError(`An API key named "${cleanName}" already exists.`, "key_name_taken");
    }
    const id = `key_${randomBytes(6).toString("hex")}`;
    const secret = `muse_sk_${randomBytes(24).toString("hex")}`;
    const record = {
      id,
      name: cleanName,
      prefix: secret.slice(0, 14),
      hash: hashKey(secret),
      createdAt: new Date(this.now()).toISOString(),
      lastUsedAt: null,
      enabled: true,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    };
    this.keys.push(record);
    this.configured = true;
    this.#save();
    return { id, name: record.name, key: secret, prefix: record.prefix, createdAt: record.createdAt, expiresAt: record.expiresAt };
  }

  list() {
    if (this.db) this.#load();
    return this.keys.map(({ id, name, prefix, createdAt, lastUsedAt, enabled, expiresAt }) => ({
      id, name, prefix, createdAt, lastUsedAt, enabled: enabled !== false, expiresAt: expiresAt ?? null,
      expired: Boolean(expiresAt && Date.parse(expiresAt) <= this.now()),
    }));
  }

  verify(secret) {
    if (this.db) this.#load();
    if (!secret || typeof secret !== "string") return undefined;
    const digest = Buffer.from(hashKey(secret), "hex");
    for (const record of this.keys) {
      if (record.enabled === false) continue;
      if (record.expiresAt && Date.parse(record.expiresAt) <= this.now()) continue;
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

  update(id, patch = {}) {
    if (this.db) this.#load();
    const record = this.keys.find((k) => k.id === id);
    if (!record) return null;
    if (patch.name !== undefined) {
      const name = String(patch.name).trim().slice(0, 80);
      if (name && this.keys.some((k) => k.id !== id && k.name.toLowerCase() === name.toLowerCase())) throw new KeyStoreError(`An API key named "${name}" already exists.`, "key_name_taken");
      record.name = name;
    }
    if (patch.enabled !== undefined) record.enabled = Boolean(patch.enabled);
    if (patch.expiresAt !== undefined) record.expiresAt = patch.expiresAt ? new Date(patch.expiresAt).toISOString() : null;
    this.configured = true; this.#save();
    return this.list().find((k) => k.id === id);
  }

  rotate(id) {
    if (this.db) this.#load();
    const record = this.keys.find((k) => k.id === id);
    if (!record) return null;
    const secret = `muse_sk_${randomBytes(24).toString("hex")}`;
    record.prefix = secret.slice(0, 14);
    record.hash = hashKey(secret);
    record.lastUsedAt = null;
    record.enabled = true;
    this.configured = true; this.#save();
    return { id: record.id, name: record.name, key: secret, prefix: record.prefix, createdAt: record.createdAt, expiresAt: record.expiresAt ?? null };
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
