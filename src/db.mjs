// SQLite state store (node:sqlite, zero dependencies). One database in
// DATA_DIR holds settings, the session ledger, API keys, and admin
// users/sessions, shared by gateway, CLI, and native frontends.
// Environment variables stay for bootstrap secrets (cookie, bind
// address, legacy admin key); everything manageable lives here and is
// editable from the admin dashboard.
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const defaultDataDir = () => process.env.MUSE_APP_DATA_DIR?.trim()
  ? process.env.MUSE_APP_DATA_DIR.trim().replace(/^~/, homedir())
  : join(homedir(), ".config", "muse-app");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, pid INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', prefix TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS admin_users (
  username TEXT PRIMARY KEY, password_hash TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, label TEXT NOT NULL, cookie TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, weight REAL NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, method TEXT, path TEXT,
  status INTEGER, ms INTEGER, model TEXT, account TEXT, api_key TEXT,
  prompt_tokens INTEGER, completion_tokens INTEGER, cached INTEGER
);
CREATE INDEX IF NOT EXISTS usage_at ON usage(at);
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY, username TEXT NOT NULL, expires_at INTEGER NOT NULL
);
`;

const cache = new Map();

/** Open (once per path) the state database, migrating legacy JSON files. */
export function openDb(dataDir = defaultDataDir()) {
  const file = join(dataDir, "muse-app.db");
  if (cache.has(file)) return cache.get(file);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
  migrateJson(db, dataDir);
  cache.set(file, db);
  return db;
}

/** Close and forget a cached database (tests, engine dispose; Windows
 * cannot delete an open SQLite file). */
export function closeDb(dataDir = defaultDataDir()) {
  const file = join(dataDir, "muse-app.db");
  const db = cache.get(file);
  if (!db) return;
  cache.delete(file);
  try { db.close(); } catch { /* already closed */ }
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

/** One-time import of config.json / sessions.json / keys.json. */
function migrateJson(db, dataDir) {
  const done = db.prepare("SELECT value FROM meta WHERE key = 'json_migrated_v1'").get();
  if (done) return;
  const config = readJson(join(dataDir, "config.json"));
  if (config && typeof config === "object" && !Array.isArray(config)) {
    const insert = db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)");
    for (const [key, value] of Object.entries(config)) insert.run(key, JSON.stringify(value));
  }
  const sessions = readJson(join(dataDir, "sessions.json"));
  const rows = Array.isArray(sessions) ? sessions : sessions?.sessions;
  if (Array.isArray(rows)) {
    const insert = db.prepare("INSERT OR IGNORE INTO sessions (id, pid, created_at) VALUES (?, ?, ?)");
    for (const row of rows) {
      if (row?.id) insert.run(String(row.id), row.pid ?? null, Number(row.createdAt) || Date.now());
    }
  }
  const keys = readJson(join(dataDir, "keys.json"));
  const keyRows = Array.isArray(keys) ? keys : keys?.keys;
  if (Array.isArray(keyRows)) {
    const insert = db.prepare(
      "INSERT OR IGNORE INTO api_keys (id, name, prefix, hash, created_at, last_used_at, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const k of keyRows) {
      if (k?.id && k?.hash) {
        insert.run(k.id, k.name ?? "", k.prefix ?? "", k.hash, k.createdAt ?? new Date().toISOString(), k.lastUsedAt ?? null, k.enabled === false ? 0 : 1);
      }
    }
  }
  const accounts = readJson(join(dataDir, "accounts.json"));
  const accountRows = Array.isArray(accounts) ? accounts : accounts?.accounts;
  if (Array.isArray(accountRows)) {
    const insert = db.prepare("INSERT OR IGNORE INTO accounts (id, label, cookie, enabled, weight, created_at) VALUES (?, ?, ?, ?, ?, ?)");
    accountRows.forEach((a, i) => {
      if (a?.cookie) insert.run(String(a.id || `account-${i + 1}`), String(a.label || a.name || a.id || `Account ${i + 1}`),
        String(a.cookie), a.enabled === false ? 0 : 1, Number(a.weight) > 0 ? Number(a.weight) : 1, Date.now());
    });
  }
  db.prepare("INSERT INTO meta (key, value) VALUES ('json_migrated_v1', ?)")
    .run(new Date().toISOString());
}

/** All settings as a plain object (values JSON-decoded). */
export function getSettings(db = openDb()) {
  const out = {};
  for (const row of db.prepare("SELECT key, value FROM settings").all()) {
    try { out[row.key] = JSON.parse(row.value); } catch { out[row.key] = row.value; }
  }
  return out;
}

export function setSettings(patch, db = openDb()) {
  const upsert = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const remove = db.prepare("DELETE FROM settings WHERE key = ?");
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null || value === undefined) remove.run(key);
    else upsert.run(key, JSON.stringify(value));
  }
  return getSettings(db);
}

export const dbFileExists = (dataDir = defaultDataDir()) => existsSync(join(dataDir, "muse-app.db"));

/** Muse accounts stored in the database (cookies included; internal use). */
export function listDbAccounts(db = openDb()) {
  return db.prepare("SELECT * FROM accounts ORDER BY created_at").all().map((r) => ({
    id: r.id, label: r.label, cookie: r.cookie, enabled: r.enabled !== 0,
    weight: r.weight, createdAt: r.created_at,
  }));
}

export function upsertDbAccount({ id, label, cookie, enabled = true, weight = 1 }, db = openDb()) {
  db.prepare(`INSERT INTO accounts (id, label, cookie, enabled, weight, created_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET label=excluded.label,
    cookie=excluded.cookie, enabled=excluded.enabled, weight=excluded.weight`)
    .run(id, label, cookie, enabled ? 1 : 0, weight, Date.now());
  return listDbAccounts(db).find((a) => a.id === id);
}

export function removeDbAccount(id, db = openDb()) {
  return db.prepare("DELETE FROM accounts WHERE id = ?").run(String(id)).changes > 0;
}

export function recordUsage(entry, db = openDb()) {
  try {
    db.prepare(`INSERT INTO usage (at, method, path, status, ms, model, account, api_key, prompt_tokens, completion_tokens, cached)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(Date.now(), entry.method ?? null, entry.path ?? null, entry.status ?? null, entry.ms ?? null,
        entry.model ?? null, entry.account ?? null, entry.apiKeyName || null,
        entry.promptTokens ?? null, entry.completionTokens ?? null, entry.cached ? 1 : 0);
  } catch { /* usage is best-effort */ }
}

/** Aggregated usage for the dashboard: totals, daily series, breakdowns. */
export function usageSummary(db = openDb(), days = 14) {
  const since = Date.now() - days * 24 * 60 * 60 * 1000;
  const totals = db.prepare(`SELECT COUNT(*) AS requests,
      COALESCE(SUM(prompt_tokens),0) AS promptTokens,
      COALESCE(SUM(completion_tokens),0) AS completionTokens,
      COALESCE(SUM(cached),0) AS cached,
      COALESCE(AVG(ms),0) AS avgMs,
      SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors
    FROM usage WHERE at >= ?`).get(since);
  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
  const today = db.prepare("SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens+completion_tokens),0) AS tokens FROM usage WHERE at >= ?")
    .get(todayStart.getTime());
  const daily = db.prepare(`SELECT date(at/1000,'unixepoch','localtime') AS day, COUNT(*) AS requests,
      COALESCE(SUM(prompt_tokens+completion_tokens),0) AS tokens
    FROM usage WHERE at >= ? GROUP BY day ORDER BY day`).all(since);
  const by = (col) => db.prepare(`SELECT COALESCE(${col},'—') AS name, COUNT(*) AS requests,
      COALESCE(SUM(prompt_tokens+completion_tokens),0) AS tokens
    FROM usage WHERE at >= ? GROUP BY name ORDER BY requests DESC LIMIT 8`).all(since);
  return { days, totals, today, daily, byModel: by("model"), byAccount: by("account"), byKey: by("api_key") };
}
