// Bounded prefix cache for Muse side chats. Entries hold hashes and
// counts only (never raw prompts), so they can persist in SQLite and
// restore exact-turn continuity after a restart or crash.
// A cached entry maps "the messages a request started with" to the Muse chat
// session and the sequence baseline after its last known assistant reply.
// A later request may reuse the session only when its messages start with the
// exact stored messages and it appends at least one new message.
import { createHash } from "node:crypto";

const DEFAULT_MAX_ENTRIES = 24;
const DEFAULT_TTL_MS = 10 * 60 * 1000;

const digest = (value) => createHash("sha256").update(value).digest("hex");

function keyFor(messages, headerKey) {
  return digest(`${headerKey}\n${JSON.stringify(messages)}`);
}

export class ThreadCache {
  constructor({ maxEntries = DEFAULT_MAX_ENTRIES, ttlMs = DEFAULT_TTL_MS, now = Date.now, onChange = null } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || DEFAULT_MAX_ENTRIES);
    this.ttlMs = Math.max(1_000, Number(ttlMs) || DEFAULT_TTL_MS);
    this.now = now;
    this.onChange = onChange; // ("upsert"|"remove", entry) persistence hook
    this.entries = new Map(); // sessionId -> entry
  }

  #emit(type, entry) { try { this.onChange?.(type, entry); } catch { /* persistence is best effort */ } }

  /** Restore persisted entries (unexpired only, newest kept within bound). */
  restore(entries = []) {
    const now = this.now();
    const valid = entries.filter((e) => e?.sessionId && e.expiresAt > now)
      .sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0)).slice(0, this.maxEntries);
    for (const e of valid) this.entries.set(e.sessionId, { ...e, restored: true });
    return valid.length;
  }

  remove(sessionId) {
    const entry = this.entries.get(sessionId);
    if (!entry) return null;
    this.entries.delete(sessionId);
    this.#emit("remove", entry);
    return entry;
  }

  #pruneEntries(now = this.now()) {
    const evicted = [];
    for (const [sessionId, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(sessionId);
        evicted.push(entry);
      }
    }
    return evicted;
  }

  #prune(now = this.now()) {
    return this.#pruneEntries(now).map((e) => e.sessionId);
  }

  /**
   * Find the longest cached prefix matching the current messages.
   * Returns { hit, evicted } where hit is the entry or null.
   */
  find(messages, headerKey) {
    const evictedEntries = this.#pruneEntries();
    const evicted = evictedEntries.map((e) => e.sessionId);
    let hit = null;
    for (const entry of this.entries.values()) {
      if (entry.headerKey !== headerKey) continue;
      if (entry.messagesCount >= messages.length) continue; // must append at least one message
      if (hit && entry.messagesCount <= hit.messagesCount) continue;
      const prefix = messages.slice(0, entry.messagesCount);
      if (keyFor(prefix, headerKey) === entry.prefixHash) hit = entry;
    }
    if (hit) {
      hit.lastUsed = this.now();
      hit.expiresAt = this.now() + (hit.ttlMs ?? this.ttlMs);
      this.#emit("upsert", hit);
    }
    return { hit, evicted, evictedEntries };
  }

  /**
   * Record the current request messages as the new reusable prefix for a session.
   * Returns { evicted } session ids that should be deleted.
   */
  /** Entry pinned to an explicit client session id, if still cached. */
  findBySessionKey(sessionKey) {
    if (!sessionKey) return null;
    this.#prune();
    const sessionKeyHash = digest(sessionKey);
    for (const entry of this.entries.values()) {
      if (entry.sessionKey === sessionKey || entry.sessionKeyHash === sessionKeyHash) {
        entry.sessionKey = sessionKey;
        entry.lastUsed = this.now();
        entry.expiresAt = this.now() + (entry.ttlMs ?? this.ttlMs);
        this.#emit("upsert", entry);
        return entry;
      }
    }
    return null;
  }

  remember({ sessionId, messages, headerKey, baselineSeq, ttlMs, sessionKey, accountId = null }) {
    const now = this.now();
    const evictedEntries = this.#pruneEntries(now);
    const evicted = evictedEntries.map((e) => e.sessionId);
    const prefixHash = keyFor(messages, headerKey);
    for (const [id, entry] of this.entries) {
      const samePrefix = entry.headerKey === headerKey && entry.messagesCount === messages.length && entry.prefixHash === prefixHash;
      const sameSession = sessionKey && (entry.sessionKey === sessionKey || entry.sessionKeyHash === digest(sessionKey));
      if (id === sessionId || samePrefix || sameSession) {
        this.entries.delete(id);
        if (id !== sessionId) { evicted.push(id); evictedEntries.push(entry); }
      }
    }
    const entry = {
      sessionId,
      accountId: accountId ?? null,
      sessionKey: sessionKey || undefined,
      sessionKeyHash: sessionKey ? digest(sessionKey) : undefined,
      headerKey,
      messagesCount: messages.length,
      prefixHash,
      baselineSeq: Number(baselineSeq ?? 0),
      createdAt: now,
      lastUsed: now,
      ttlMs: Number(ttlMs) > 0 ? Number(ttlMs) : this.ttlMs,
      expiresAt: now + (Number(ttlMs) > 0 ? Number(ttlMs) : this.ttlMs),
    };
    this.entries.set(sessionId, entry);
    this.#emit("upsert", entry);
    while (this.entries.size > this.maxEntries) {
      let oldestId = null;
      let oldest = Infinity;
      for (const [id, entry] of this.entries) {
        if (entry.lastUsed < oldest) { oldest = entry.lastUsed; oldestId = id; }
      }
      if (!oldestId) break;
      const old = this.entries.get(oldestId);
      this.entries.delete(oldestId);
      evicted.push(oldestId);
      if (old) evictedEntries.push(old);
    }
    return { evicted, evictedEntries, entry };
  }

  prune() {
    return this.#prune();
  }

  pruneEntries() {
    return this.#pruneEntries();
  }

  clear() {
    const ids = [...this.entries.keys()];
    this.entries.clear();
    return ids;
  }

  clearEntries() {
    const entries = [...this.entries.values()];
    this.entries.clear();
    return entries;
  }

  get size() { return this.entries.size; }
}
