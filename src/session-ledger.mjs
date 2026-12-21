// Crash-safe record of Muse side chats this gateway created.
// ThreadCache is in-memory: if the gateway crashes, its side chats would
// be orphaned in the user's Muse chat list. The ledger persists each
// session id before the first message is sent and removes it only after
// deletion succeeds, so a later sweep can clean up leftovers. Entries
// carry the owning pid so another gateway instance never deletes a
// still-active chat.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR } from "./config.mjs";

export class SessionLedger {
  constructor({ file = join(DATA_DIR, "sessions.json"), now = Date.now } = {}) {
    this.file = file;
    this.now = now;
  }
  list() {
    try {
      if (!existsSync(this.file)) return [];
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      const rows = Array.isArray(data?.sessions) ? data.sessions : [];
      return rows.filter((row) => row && typeof row.id === "string" && row.id);
    } catch { return []; }
  }
  #write(rows) {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify({ sessions: rows }, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch { /* best-effort cleanup insurance; never fail a request */ }
  }
  add(id) {
    if (!id) return;
    const rows = this.list();
    if (rows.some((row) => row.id === id)) return;
    rows.push({ id, pid: process.pid, createdAt: this.now() });
    this.#write(rows);
  }
  remove(id) {
    const rows = this.list();
    const next = rows.filter((row) => row.id !== id);
    if (next.length !== rows.length) this.#write(next);
  }
  stale(maxAgeMs) {
    const now = this.now();
    return this.list().filter((row) => {
      const old = now - Number(row.createdAt ?? 0) > maxAgeMs;
      if (!row.pid || row.pid === process.pid) return old;
      try { process.kill(row.pid, 0); return old; } catch { return true; }
    });
  }
}
