// Session ledger backed by SQLite (same interface as the core file
// ledger). Rows are visible and manageable from the admin dashboard;
// multiple processes share one table with WAL + busy_timeout.
//
// A row is more than a cleanup trail: it records which account owns the
// side chat, when it was last used (staleness is idle time, not age),
// and delete state/attempts so a failed cleanup is visible and retryable
// instead of silently orphaning a chat in Muse web.
import { openDb } from "./db.mjs";

const alive = (pid) => {
  if (!pid || pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};

export class DbSessionLedger {
  constructor({ db = openDb(), now = Date.now } = {}) {
    this.db = db;
    this.now = now;
  }

  add(id, { accountId = null } = {}) {
    const now = this.now();
    this.db.prepare(`INSERT INTO sessions (id, pid, created_at, account_id, state, last_used_at)
      VALUES (?, ?, ?, ?, 'active', ?)
      ON CONFLICT(id) DO UPDATE SET
        pid = excluded.pid,
        account_id = COALESCE(excluded.account_id, sessions.account_id),
        state = 'active',
        last_used_at = excluded.last_used_at,
        last_error = NULL`)
      .run(String(id), process.pid, now, accountId, now);
  }

  touch(id, { accountId = null } = {}) {
    this.db.prepare(`UPDATE sessions SET last_used_at = ?, state = 'active',
        account_id = COALESCE(?, account_id) WHERE id = ?`)
      .run(this.now(), accountId, String(id));
  }

  markDeleteFailed(id, error) {
    this.db.prepare(`UPDATE sessions SET state = 'delete_failed',
        delete_attempts = delete_attempts + 1, last_error = ? WHERE id = ?`)
      .run(String(error?.message ?? error ?? "delete failed").slice(0, 300), String(id));
  }

  remove(id) {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(String(id));
  }

  list() {
    return this.db.prepare(`SELECT id, pid, created_at, account_id, state,
        last_used_at, delete_attempts, last_error FROM sessions ORDER BY created_at`)
      .all().map((r) => ({
        id: r.id, pid: r.pid, createdAt: r.created_at,
        accountId: r.account_id ?? null, state: r.state ?? "active",
        lastUsedAt: r.last_used_at ?? r.created_at,
        deleteAttempts: r.delete_attempts ?? 0, lastError: r.last_error ?? null,
      }));
  }

  stale(maxAgeMs) {
    const now = this.now();
    return this.list().filter((row) => {
      // Idle time, not creation age: a long conversation used a minute
      // ago is not stale even if its side chat was created hours ago.
      const idle = now - Number(row.lastUsedAt ?? row.createdAt ?? 0) > maxAgeMs;
      if (!row.pid || row.pid === process.pid) return idle;
      return alive(row.pid) ? idle : true;
    });
  }
}
