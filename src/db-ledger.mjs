// Session ledger backed by SQLite (same interface as the core file
// ledger). Rows are visible and manageable from the admin dashboard;
// multiple processes share one table with WAL + busy_timeout.
//
// A row records which account owns the side chat, when it was last used
// (staleness is idle time, not age), delete state/attempts, an owner
// lease (instance id + heartbeat, stronger than PID liveness), an atomic
// delete claim so two processes never delete the same chat, and the
// thread-cache metadata (hashes/counts only, never raw prompts) needed
// to restore exact-turn continuity after a restart or crash.
import { randomUUID } from "node:crypto";
import { openDb } from "./db.mjs";

const alive = (pid) => {
  if (!pid || pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};
const LEASE_MS = 90_000;

export class DbSessionLedger {
  constructor({ db = openDb(), now = Date.now, instanceId = randomUUID() } = {}) {
    this.db = db;
    this.now = now;
    this.instanceId = instanceId;
  }

  heartbeat() {
    try {
      this.db.prepare("UPDATE sessions SET heartbeat_at = ? WHERE owner_id = ?")
        .run(this.now(), this.instanceId);
    } catch { /* best effort */ }
  }

  add(id, { accountId = null } = {}) {
    const now = this.now();
    this.db.prepare(`INSERT INTO sessions (id, pid, created_at, account_id, state, last_used_at, owner_id, heartbeat_at)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        pid = excluded.pid,
        account_id = COALESCE(excluded.account_id, sessions.account_id),
        state = 'active',
        last_used_at = excluded.last_used_at,
        owner_id = excluded.owner_id,
        heartbeat_at = excluded.heartbeat_at,
        claim_token = NULL, claim_expires_at = NULL,
        last_error = NULL`)
      .run(String(id), process.pid, now, accountId, now, this.instanceId, now);
  }

  touch(id, { accountId = null } = {}) {
    this.db.prepare(`UPDATE sessions SET last_used_at = ?, state = 'active', heartbeat_at = ?,
        account_id = COALESCE(?, account_id) WHERE id = ?`)
      .run(this.now(), this.now(), accountId, String(id));
  }

  /** Atomically claim a row for deletion; false means another process owns it. */
  claimDelete(id) {
    const now = this.now();
    const token = `${this.instanceId}:${randomUUID()}`;
    const res = this.db.prepare(`UPDATE sessions SET claim_token = ?, claim_expires_at = ?, state = 'deleting'
      WHERE id = ? AND (claim_token IS NULL OR claim_expires_at IS NULL OR claim_expires_at <= ? OR owner_id = ?)`)
      .run(token, now + 60_000, String(id), now, this.instanceId);
    return res.changes > 0;
  }

  markDeleteFailed(id, error) {
    this.db.prepare(`UPDATE sessions SET state = 'delete_failed', claim_token = NULL, claim_expires_at = NULL,
        delete_attempts = delete_attempts + 1, last_error = ? WHERE id = ?`)
      .run(String(error?.message ?? error ?? "delete failed").slice(0, 300), String(id));
  }

  remove(id) {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(String(id));
  }

  isTitled(id) {
    const row = this.db.prepare("SELECT titled_at FROM sessions WHERE id = ?").get(String(id));
    return Boolean(row?.titled_at);
  }

  /** Title metadata for one session row, if recorded. */
  titleOf(id) {
    const row = this.db.prepare(`SELECT client_name, client_session_id, title, titled_at
      FROM sessions WHERE id = ?`).get(String(id));
    if (!row) return null;
    return {
      clientName: row.client_name ?? null,
      clientSessionId: row.client_session_id ?? null,
      title: row.title ?? null,
      titledAt: row.titled_at ?? null,
    };
  }

  /** Record the intended Muse chat title in DB activity before renaming. */
  recordTitle(id, { clientName = null, clientSessionId = null, title = null } = {}) {
    const now = this.now();
    this.db.prepare(`INSERT INTO sessions (id, pid, created_at, state, last_used_at, owner_id, heartbeat_at,
        client_name, client_session_id, title)
      VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        client_name = COALESCE(excluded.client_name, sessions.client_name),
        client_session_id = COALESCE(excluded.client_session_id, sessions.client_session_id),
        title = COALESCE(excluded.title, sessions.title),
        titled_at = CASE WHEN excluded.title IS NOT NULL AND excluded.title <> sessions.title
          THEN NULL ELSE sessions.titled_at END`)
      .run(String(id), process.pid, now, now, this.instanceId, now, clientName, clientSessionId, title);
  }

  markTitled(id, meta = {}) {
    if (meta.title || meta.clientName || meta.clientSessionId) this.recordTitle(id, meta);
    this.db.prepare("UPDATE sessions SET titled_at = ? WHERE id = ?").run(this.now(), String(id));
  }

  /** Persist one thread-cache entry (hashes/counts only). */
  saveCacheEntry(entry) {
    if (!entry?.sessionId) return;
    const now = this.now();
    this.db.prepare(`INSERT INTO sessions (id, pid, created_at, account_id, state, last_used_at, owner_id, heartbeat_at,
        header_key, prefix_hash, messages_count, baseline_seq, session_key_hash, expires_at, ttl_ms)
      VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        account_id = COALESCE(excluded.account_id, sessions.account_id),
        state = 'active', last_used_at = excluded.last_used_at,
        owner_id = excluded.owner_id, heartbeat_at = excluded.heartbeat_at,
        header_key = excluded.header_key, prefix_hash = excluded.prefix_hash,
        messages_count = excluded.messages_count, baseline_seq = excluded.baseline_seq,
        session_key_hash = excluded.session_key_hash, expires_at = excluded.expires_at,
        ttl_ms = excluded.ttl_ms, claim_token = NULL, claim_expires_at = NULL`)
      .run(entry.sessionId, process.pid, entry.createdAt ?? now, entry.accountId ?? null,
        entry.lastUsed ?? now, this.instanceId, now, entry.headerKey ?? null,
        entry.prefixHash ?? null, entry.messagesCount ?? null, entry.baselineSeq ?? 0,
        entry.sessionKeyHash ?? null, entry.expiresAt ?? null, entry.ttlMs ?? null);
  }

  clearCacheEntry(id) {
    this.db.prepare(`UPDATE sessions SET header_key = NULL, prefix_hash = NULL, messages_count = NULL,
      session_key_hash = NULL, expires_at = NULL WHERE id = ?`).run(String(id));
  }

  loadCacheEntries() {
    return this.db.prepare(`SELECT * FROM sessions WHERE prefix_hash IS NOT NULL AND expires_at > ?
      ORDER BY last_used_at DESC`).all(this.now()).map((r) => ({
      sessionId: r.id, accountId: r.account_id ?? null, headerKey: r.header_key,
      prefixHash: r.prefix_hash, messagesCount: r.messages_count,
      baselineSeq: r.baseline_seq ?? 0, sessionKeyHash: r.session_key_hash ?? undefined,
      createdAt: r.created_at, lastUsed: r.last_used_at ?? r.created_at,
      ttlMs: r.ttl_ms ?? undefined, expiresAt: r.expires_at,
    }));
  }

  /** Restore persisted cache entries and keep the DB in sync from now on. */
  bindCache(cache) {
    if (!cache) return 0;
    const restored = cache.restore(this.loadCacheEntries());
    const prior = cache.onChange;
    cache.onChange = (type, entry) => {
      prior?.(type, entry);
      if (type === "upsert") this.saveCacheEntry(entry);
      else if (type === "remove") this.clearCacheEntry(entry.sessionId);
    };
    return restored;
  }

  list() {
    return this.db.prepare(`SELECT id, pid, created_at, account_id, state,
        last_used_at, delete_attempts, last_error, owner_id, heartbeat_at,
        expires_at, titled_at, client_name, client_session_id, title
        FROM sessions ORDER BY created_at`)
      .all().map((r) => ({
        id: r.id, pid: r.pid, createdAt: r.created_at,
        accountId: r.account_id ?? null, state: r.state ?? "active",
        lastUsedAt: r.last_used_at ?? r.created_at,
        deleteAttempts: r.delete_attempts ?? 0, lastError: r.last_error ?? null,
        ownerId: r.owner_id ?? null, heartbeatAt: r.heartbeat_at ?? null,
        expiresAt: r.expires_at ?? null, titledAt: r.titled_at ?? null,
        clientName: r.client_name ?? null, clientSessionId: r.client_session_id ?? null,
        title: r.title ?? null,
      }));
  }

  stale(maxAgeMs) {
    const now = this.now();
    return this.list().filter((row) => {
      const idle = now - Number(row.lastUsedAt ?? row.createdAt ?? 0) > maxAgeMs;
      const expired = row.expiresAt != null && row.expiresAt <= now;
      if (row.ownerId === this.instanceId) return idle || expired;
      // Another instance with a fresh heartbeat owns cleanup; never race it.
      if (row.heartbeatAt && now - row.heartbeatAt <= LEASE_MS) return false;
      if (row.ownerId || row.heartbeatAt) return true; // lease expired: owner crashed or stopped
      if (!row.pid || row.pid === process.pid) return idle || expired;
      return alive(row.pid) ? idle || expired : true;
    });
  }
}
