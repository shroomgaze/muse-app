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
  hash TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, enabled INTEGER NOT NULL DEFAULT 1, expires_at TEXT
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
  const keyCols = db.prepare("PRAGMA table_info(api_keys)").all().map((c) => c.name);
  if (!keyCols.includes("expires_at")) db.exec("ALTER TABLE api_keys ADD COLUMN expires_at TEXT");
  const sessionCols = db.prepare("PRAGMA table_info(sessions)").all().map((c) => c.name);
  const sessionMigrations = {
    account_id: "ALTER TABLE sessions ADD COLUMN account_id TEXT",
    state: "ALTER TABLE sessions ADD COLUMN state TEXT NOT NULL DEFAULT 'active'",
    last_used_at: "ALTER TABLE sessions ADD COLUMN last_used_at INTEGER",
    delete_attempts: "ALTER TABLE sessions ADD COLUMN delete_attempts INTEGER NOT NULL DEFAULT 0",
    last_error: "ALTER TABLE sessions ADD COLUMN last_error TEXT",
    owner_id: "ALTER TABLE sessions ADD COLUMN owner_id TEXT",
    heartbeat_at: "ALTER TABLE sessions ADD COLUMN heartbeat_at INTEGER",
    claim_token: "ALTER TABLE sessions ADD COLUMN claim_token TEXT",
    claim_expires_at: "ALTER TABLE sessions ADD COLUMN claim_expires_at INTEGER",
    header_key: "ALTER TABLE sessions ADD COLUMN header_key TEXT",
    prefix_hash: "ALTER TABLE sessions ADD COLUMN prefix_hash TEXT",
    messages_count: "ALTER TABLE sessions ADD COLUMN messages_count INTEGER",
    baseline_seq: "ALTER TABLE sessions ADD COLUMN baseline_seq INTEGER",
    session_key_hash: "ALTER TABLE sessions ADD COLUMN session_key_hash TEXT",
    expires_at: "ALTER TABLE sessions ADD COLUMN expires_at INTEGER",
    ttl_ms: "ALTER TABLE sessions ADD COLUMN ttl_ms INTEGER",
    titled_at: "ALTER TABLE sessions ADD COLUMN titled_at INTEGER",
    client_name: "ALTER TABLE sessions ADD COLUMN client_name TEXT",
    client_session_id: "ALTER TABLE sessions ADD COLUMN client_session_id TEXT",
    title: "ALTER TABLE sessions ADD COLUMN title TEXT",
  };
  for (const [col, sql] of Object.entries(sessionMigrations)) if (!sessionCols.includes(col)) db.exec(sql);
  db.exec("UPDATE sessions SET last_used_at = created_at WHERE last_used_at IS NULL");
  try { chmodSync(file, 0o600); } catch { /* ignore */ }
  migrateJson(db, dataDir);
  normalizeLegacyDefaultLabels(db);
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

function normalizeLegacyDefaultLabels(db) {
  const legacy = db.prepare("SELECT id FROM accounts WHERE label = 'Default' ORDER BY created_at").all();
  if (!legacy.length) return;
  let highest = 0;
  for (const row of db.prepare("SELECT label FROM accounts").all()) {
    const match = /^Account (\d+)$/.exec(String(row.label ?? ""));
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  const update = db.prepare("UPDATE accounts SET label = ? WHERE id = ?");
  for (const row of legacy) update.run(`Account ${++highest}`, row.id);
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

export const SETTINGS_SCHEMA = {
  keepThreads: { type: "boolean", default: false },
  threadCache: { type: "boolean", default: true, restart: true },
  persistThreads: { type: "boolean", default: true, restart: true },
  threadCacheMax: { type: "integer", min: 1, max: 256, default: 24, restart: true },
  threadTtlMs: { type: "integer", min: 0, max: 86400000, default: 600000, restart: true },
  replyTimeoutSeconds: { type: "integer", min: 10, max: 3600, default: 240 },
  maxPromptChars: { type: "integer", min: 1000, max: 2000000, default: 1000000 },
  overflowThresholdChars: { type: "integer", min: 0, max: 2000000, default: 900000 },
  overflowKeepRecentChars: { type: "integer", min: 1000, max: 2000000, default: 120000 },
  inlineFileMaxBytes: { type: "integer", min: 0, max: 67108864, default: 9437184 },
  statusDelayMs: { type: "integer", min: 0, max: 60000, default: 2500 },
  oneshotTtlMs: { type: "integer", min: 0, max: 3600000, default: 60000 },
  titleThreads: { type: "boolean", default: true },
  reasoningStatus: { type: "boolean", default: true },
  maxBodyBytes: { type: "integer", min: 1048576, max: 268435456, default: 33554432 },
  modelContextWindow: { type: "integer", min: 8192, max: 1048576, default: 256000, restart: true },
};

/** Validate a settings patch. Null resets a setting to its default. */
export function validateSettingsPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("Settings must be an object.");
  const clean = {};
  for (const [key, value] of Object.entries(patch)) {
    const rule = SETTINGS_SCHEMA[key];
    if (!rule) continue;
    if (value === null) { clean[key] = null; continue; }
    if (rule.type === "boolean") {
      if (typeof value !== "boolean") throw new Error(`${key} must be true or false.`);
    } else if (!Number.isInteger(value) || value < rule.min || value > rule.max) {
      throw new Error(`${key} must be an integer between ${rule.min} and ${rule.max}.`);
    }
    clean[key] = value;
  }
  return clean;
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

/** Next available auto-generated label: Account 1, Account 2, ... */
export function nextAccountLabel(existing = listDbAccounts()) {
  const list = Array.isArray(existing) ? existing : listDbAccounts(existing);
  let highest = 0;
  for (const account of list) {
    const match = /^Account (\d+)$/.exec(String(account?.label ?? ""));
    if (match) highest = Math.max(highest, Number(match[1]));
  }
  return `Account ${highest + 1}`;
}

export function upsertDbAccount({ id, label, cookie, enabled = true, weight = 1 }, db = openDb()) {
  db.prepare(`INSERT INTO accounts (id, label, cookie, enabled, weight, created_at)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET label=excluded.label,
    cookie=excluded.cookie, enabled=excluded.enabled, weight=excluded.weight`)
    .run(id, label, cookie, enabled ? 1 : 0, weight, Date.now());
  return listDbAccounts(db).find((a) => a.id === id);
}

export function updateDbAccount(id, patch = {}, db = openDb()) {
  const current = listDbAccounts(db).find((a) => a.id === String(id));
  if (!current) return null;
  const label = patch.label === undefined ? current.label : String(patch.label).trim().slice(0, 60);
  if (!label) throw new Error("Account label cannot be empty.");
  const enabled = patch.enabled === undefined ? current.enabled : Boolean(patch.enabled);
  const weight = patch.weight === undefined ? current.weight : Number(patch.weight);
  if (!(weight > 0 && weight <= 100)) throw new Error("Account weight must be between 0 and 100.");
  db.prepare("UPDATE accounts SET label = ?, enabled = ?, weight = ? WHERE id = ?").run(label, enabled ? 1 : 0, weight, current.id);
  return listDbAccounts(db).find((a) => a.id === current.id);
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
  const range = [1, 7, 14, 30].includes(Number(days)) ? Number(days) : 14;
  const since = Date.now() - range * 24 * 60 * 60 * 1000;
  const totals = db.prepare(`SELECT COUNT(*) AS requests,
      COALESCE(SUM(prompt_tokens),0) AS promptTokens,
      COALESCE(SUM(completion_tokens),0) AS completionTokens,
      COALESCE(SUM(cached),0) AS cached,
      COALESCE(AVG(ms),0) AS avgMs,
      SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors
    FROM usage WHERE at >= ?`).get(since);
  const latencies = db.prepare("SELECT ms FROM usage WHERE at >= ? AND ms IS NOT NULL ORDER BY ms").all(since).map((r) => r.ms);
  const percentile = (q) => latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))] : 0;
  totals.p50Ms = percentile(0.5);
  totals.p95Ms = percentile(0.95);
  totals.errorRate = totals.requests ? totals.errors / totals.requests : 0;
  totals.cacheRate = totals.requests ? totals.cached / totals.requests : 0;
  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
  const today = db.prepare("SELECT COUNT(*) AS requests, COALESCE(SUM(prompt_tokens+completion_tokens),0) AS tokens FROM usage WHERE at >= ?")
    .get(todayStart.getTime());
  const dailyRows = db.prepare(`SELECT date(at/1000,'unixepoch','localtime') AS day, COUNT(*) AS requests,
      COALESCE(SUM(prompt_tokens+completion_tokens),0) AS tokens
    FROM usage WHERE at >= ? GROUP BY day ORDER BY day`).all(since);
  const byDay = new Map(dailyRows.map((r) => [r.day, r]));
  const daily = [];
  for (let i = range - 1; i >= 0; i--) {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    daily.push(byDay.get(key) ?? { day: key, requests: 0, tokens: 0 });
  }
  const by = (col) => db.prepare(`SELECT COALESCE(${col},'—') AS name, COUNT(*) AS requests,
      COALESCE(SUM(prompt_tokens+completion_tokens),0) AS tokens
    FROM usage WHERE at >= ? GROUP BY name ORDER BY requests DESC LIMIT 8`).all(since);
  return { days: range, totals, today, daily, byModel: by("model"), byAccount: by("account"), byKey: by("api_key") };
}
