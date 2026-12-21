// Bounded in-memory prefix cache for Muse side chats.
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
  constructor({ maxEntries = DEFAULT_MAX_ENTRIES, ttlMs = DEFAULT_TTL_MS, now = Date.now } = {}) {
    this.maxEntries = Math.max(1, Number(maxEntries) || DEFAULT_MAX_ENTRIES);
    this.ttlMs = Math.max(1_000, Number(ttlMs) || DEFAULT_TTL_MS);
    this.now = now;
    this.entries = new Map(); // sessionId -> entry
  }

  #prune(now = this.now()) {
    const evicted = [];
    for (const [sessionId, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(sessionId);
        evicted.push(sessionId);
      }
    }
    return evicted;
  }

  /**
   * Find the longest cached prefix matching the current messages.
   * Returns { hit, evicted } where hit is the entry or null.
   */
  find(messages, headerKey) {
    const evicted = this.#prune();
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
    }
    return { hit, evicted };
  }

  /**
   * Record the current request messages as the new reusable prefix for a session.
   * Returns { evicted } session ids that should be deleted.
   */
  /** Entry pinned to an explicit client session id, if still cached. */
  findBySessionKey(sessionKey) {
    if (!sessionKey) return null;
    this.#prune();
    for (const entry of this.entries.values()) {
      if (entry.sessionKey === sessionKey) {
        entry.lastUsed = this.now();
        entry.expiresAt = this.now() + (entry.ttlMs ?? this.ttlMs);
        return entry;
      }
    }
    return null;
  }

  remember({ sessionId, messages, headerKey, baselineSeq, ttlMs, sessionKey }) {
    const now = this.now();
    const evicted = this.#prune(now);
    const prefixHash = keyFor(messages, headerKey);
    for (const [id, entry] of this.entries) {
      const samePrefix = entry.headerKey === headerKey && entry.messagesCount === messages.length && entry.prefixHash === prefixHash;
      const sameSession = sessionKey && entry.sessionKey === sessionKey;
      if (id === sessionId || samePrefix || sameSession) {
        this.entries.delete(id);
        if (id !== sessionId) evicted.push(id);
      }
    }
    this.entries.set(sessionId, {
      sessionId,
      sessionKey: sessionKey || undefined,
      headerKey,
      messagesCount: messages.length,
      prefixHash,
      baselineSeq: Number(baselineSeq ?? 0),
      createdAt: now,
      lastUsed: now,
      ttlMs: Number(ttlMs) > 0 ? Number(ttlMs) : this.ttlMs,
      expiresAt: now + (Number(ttlMs) > 0 ? Number(ttlMs) : this.ttlMs),
    });
    while (this.entries.size > this.maxEntries) {
      let oldestId = null;
      let oldest = Infinity;
      for (const [id, entry] of this.entries) {
        if (entry.lastUsed < oldest) { oldest = entry.lastUsed; oldestId = id; }
      }
      if (!oldestId) break;
      this.entries.delete(oldestId);
      evicted.push(oldestId);
    }
    return { evicted };
  }

  prune() {
    return this.#prune();
  }

  clear() {
    const ids = [...this.entries.keys()];
    this.entries.clear();
    return ids;
  }

  get size() { return this.entries.size; }
}
