// Session ledger backed by SQLite (same interface as the core file
// ledger). Rows are visible and manageable from the admin dashboard;
// multiple processes share one table with WAL + busy_timeout.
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

  add(id) {
    this.db.prepare("INSERT OR IGNORE INTO sessions (id, pid, created_at) VALUES (?, ?, ?)")
      .run(String(id), process.pid, this.now());
  }

  remove(id) {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(String(id));
  }

  list() {
    return this.db.prepare("SELECT id, pid, created_at FROM sessions ORDER BY created_at")
      .all().map((r) => ({ id: r.id, pid: r.pid, createdAt: r.created_at }));
  }

  stale(maxAgeMs) {
    const now = this.now();
    return this.list().filter((row) => {
      const old = now - Number(row.createdAt ?? 0) > maxAgeMs;
      if (!row.pid || row.pid === process.pid) return old;
      return alive(row.pid) ? old : true;
    });
  }
}
