// Session manager: owns Muse side-chat lifecycle for every frontend.
// - open/pin/reattach: ThreadCache prefix hits and explicit session keys,
//   with per-key turn serialization so parallel calls cannot race a baseline
// - auxiliary-ephemeral: one-shot results are deleted as soon as they land
// - TTL sweep: expired cache entries, retried deletes, ledger leftovers
//   from crashed processes (active cached chats are never swept)
// Exact-turn restore is the cache entry itself: prefix hash + baselineSeq.

export class SessionManager {
  constructor({ threadCache = null, ledger = null, shouldDelete = () => true, threadTtlMs = 10 * 60 * 1000 } = {}) {
    this.threadCache = threadCache;
    this.ledger = ledger;
    this.shouldDelete = shouldDelete;
    this.threadTtlMs = threadTtlMs;
    this.pendingDeletes = new Map(); // sessionId -> attempts
    this.sessionLocks = new Map(); // sessionKey -> promise chain
    this.timer = null;
    this.lastGateway = null;
  }

  get cache() { return this.threadCache; }
  get size() { return this.threadCache?.size ?? 0; }

  /** Serialize pinned-session turns; unpinned work runs immediately. */
  runPinned(sessionKey, fn) {
    if (!sessionKey) return fn();
    const prior = this.sessionLocks.get(sessionKey) ?? Promise.resolve();
    const run = prior.catch(() => {}).then(fn);
    this.sessionLocks.set(sessionKey, run.catch(() => {}));
    return run;
  }

  /** Record a session before first use so a crash leaves a cleanup trail. */
  onSession(sessionId, meta = {}) {
    if (this.shouldDelete()) this.ledger?.add(sessionId, meta);
  }

  touch(sessionId, meta = {}) {
    try { this.ledger?.touch?.(sessionId, meta); } catch { /* best effort */ }
  }

  async attemptDelete(sessionId, gateway = this.lastGateway) {
    if (!sessionId) return true;
    if (!this.shouldDelete()) { this.ledger?.remove(sessionId); return true; }
    if (!gateway || typeof gateway.deleteSession !== "function") {
      this.pendingDeletes.set(sessionId, (this.pendingDeletes.get(sessionId) ?? 0) + 1);
      try { this.ledger?.markDeleteFailed?.(sessionId, "no gateway available"); } catch { /* ignore */ }
      return false;
    }
    try {
      const ok = await gateway.deleteSession(sessionId);
      if (ok === false) throw new Error("delete rejected");
      this.pendingDeletes.delete(sessionId);
      this.ledger?.remove(sessionId);
      return true;
    } catch (e) {
      this.pendingDeletes.set(sessionId, (this.pendingDeletes.get(sessionId) ?? 0) + 1);
      try { this.ledger?.markDeleteFailed?.(sessionId, e); } catch { /* ignore */ }
      return false;
    }
  }

  deleteSession(sessionId, gateway = this.lastGateway) {
    void this.attemptDelete(sessionId, gateway);
  }

  /**
   * Post-turn cleanup for one completed request: evicted sessions always
   * go; ephemeral auxiliaries (and anything uncached) go immediately.
   */
  finish(result, gateway) {
    if (gateway) this.lastGateway = gateway;
    for (const sessionId of result?.evictedSessions ?? []) this.deleteSession(sessionId, gateway);
    if ((!this.threadCache || result?.ephemeral) && this.shouldDelete() && result?.sessionId) {
      this.deleteSession(result.sessionId, gateway);
    } else if (result?.sessionId) {
      // Cached chats stay alive: record use so staleness means idle.
      this.touch(result.sessionId, { accountId: gateway?.accountId ?? null });
    }
  }

  /** Bounded cleanup sweep; resolveGateway supplies a gateway if none seen yet. */
  async sweep(resolveGateway) {
    if (this.threadCache) {
      for (const sessionId of this.threadCache.prune()) await this.attemptDelete(sessionId);
    }
    for (const sessionId of [...this.pendingDeletes.keys()]) {
      if ((this.pendingDeletes.get(sessionId) ?? 0) < 20) await this.attemptDelete(sessionId);
    }
    if (this.ledger && this.shouldDelete()) {
      const active = this.threadCache?.entries;
      for (const row of this.ledger.stale(this.threadTtlMs)) {
        if (active?.has(row.id) || this.pendingDeletes.has(row.id)) continue;
        const gateway = this.lastGateway ?? (resolveGateway ? await resolveGateway().catch(() => null) : null);
        if (gateway) await this.attemptDelete(row.id, gateway);
      }
    }
  }

  start(resolveGateway, intervalMs = 60_000) {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.sweep(resolveGateway).catch(() => {}); }, intervalMs);
    this.timer?.unref?.();
    if (this.ledger) void this.sweep(resolveGateway).catch(() => {});
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Delete every session this process owns: cached, pending, ledger rows. */
  async dispose() {
    this.stop();
    const ids = new Set([
      ...(this.threadCache ? this.threadCache.clear() : []),
      ...this.pendingDeletes.keys(),
      ...(this.ledger?.list() ?? []).filter((row) => row.pid === process.pid).map((row) => row.id),
    ]);
    await Promise.allSettled([...ids].map((id) => this.attemptDelete(id)));
  }
}
