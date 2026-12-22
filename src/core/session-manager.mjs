// Session manager: owns Muse side-chat lifecycle for every frontend.
// - open/pin/reattach: ThreadCache prefix hits and explicit session keys,
//   with per-key turn serialization so parallel calls cannot race a baseline
// - auxiliary-ephemeral: one-shot results are deleted as soon as they land
// - TTL sweep: expired cache entries, retried deletes, ledger leftovers
//   from crashed processes (active cached chats are never swept)
// Exact-turn restore is the cache entry itself: prefix hash + baselineSeq.

export class SessionManager {
  constructor({ threadCache = null, ledger = null, shouldDelete = () => true, threadTtlMs = 10 * 60 * 1000, resolveAccountGateway = null, persistCache = false } = {}) {
    this.threadCache = threadCache;
    this.ledger = ledger;
    this.shouldDelete = shouldDelete;
    this.threadTtlMs = threadTtlMs;
    this.resolveAccountGateway = resolveAccountGateway;
    this.persistCache = persistCache;
    this.pendingDeletes = new Map(); // sessionId -> attempts
    this.titledSessions = new Map(); // sessionId -> title applied this process
    this.sessionLocks = new Map(); // sessionKey -> promise chain
    this.timer = null;
    this.heartbeatTimer = null;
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

  /**
   * Title a cached Muse side chat from its database session ID, e.g.
   * "OpenBot session: <DB session id>". Record the client identity and
   * title in SQLite first, so dashboard activity and Muse chat names agree.
   * A restart does not rename a chat that is already titled correctly.
   */
  title(result, gateway, { clientName = "Muse App", clientSessionId = null, enabled = true } = {}) {
    if (!enabled || !result?.sessionId || result.ephemeral) return null;
    if (typeof gateway?.renameSession !== "function") return null;
    const clean = (v, max) => typeof v === "string" ? v.replace(/[\r\n\t]+/g, " ").trim().slice(0, max) : "";
    const client = clean(clientName, 40) || "Muse App";
    const externalId = clean(clientSessionId, 200) || null;
    const title = `${client} session: ${result.sessionId}`.slice(0, 240);
    if (this.titledSessions.get(result.sessionId) === title) return title;
    try {
      const recorded = this.ledger?.titleOf?.(result.sessionId);
      if (recorded?.title === title && recorded?.titledAt) {
        this.titledSessions.set(result.sessionId, title);
        return title;
      }
      this.ledger?.recordTitle?.(result.sessionId, { clientName: client, clientSessionId: externalId, title });
    } catch { /* title metadata is best effort */ }
    this.titledSessions.set(result.sessionId, title);
    void gateway.renameSession(result.sessionId, title)
      .then((ok) => {
        if (ok === false) { this.titledSessions.delete(result.sessionId); return; }
        try { this.ledger?.markTitled?.(result.sessionId, { clientName: client, clientSessionId: externalId, title }); } catch { /* ignore */ }
      })
      .catch(() => { this.titledSessions.delete(result.sessionId); });
    return title;
  }

  async gatewayFor(entry, fallback = this.lastGateway) {
    if (entry?.accountId && this.resolveAccountGateway && fallback?.accountId !== entry.accountId) {
      try { return await this.resolveAccountGateway(entry.accountId); } catch { return fallback; }
    }
    return fallback;
  }

  async attemptDelete(sessionId, gateway = this.lastGateway) {
    if (!sessionId) return true;
    if (!this.shouldDelete()) { this.ledger?.remove(sessionId); return true; }
    // Atomic claim: another live process may already be deleting this chat.
    try { if (this.ledger?.claimDelete && !this.ledger.claimDelete(sessionId)) return true; } catch { /* claim is best effort */ }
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
    const evictedEntries = result?.evictedEntries ?? [];
    const covered = new Set(evictedEntries.map((e) => e.sessionId));
    for (const entry of evictedEntries) {
      void this.gatewayFor(entry, gateway).then((gw) => this.deleteSession(entry.sessionId, gw));
    }
    for (const sessionId of result?.evictedSessions ?? []) {
      if (!covered.has(sessionId)) this.deleteSession(sessionId, gateway);
    }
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
      for (const entry of this.threadCache.pruneEntries()) {
        await this.attemptDelete(entry.sessionId, await this.gatewayFor(entry));
      }
    }
    for (const sessionId of [...this.pendingDeletes.keys()]) {
      if ((this.pendingDeletes.get(sessionId) ?? 0) < 20) await this.attemptDelete(sessionId);
    }
    if (this.ledger && this.shouldDelete()) {
      const active = this.threadCache?.entries;
      for (const row of this.ledger.stale(this.threadTtlMs)) {
        if (active?.has(row.id) || this.pendingDeletes.has(row.id)) continue;
        const gateway = await this.gatewayFor(row, this.lastGateway ?? (resolveGateway ? await resolveGateway().catch(() => null) : null));
        if (gateway) await this.attemptDelete(row.id, gateway);
      }
    }
  }

  start(resolveGateway, intervalMs = 60_000) {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.sweep(resolveGateway).catch(() => {}); }, intervalMs);
    this.timer?.unref?.();
    this.ledger?.heartbeat?.();
    this.heartbeatTimer = setInterval(() => this.ledger?.heartbeat?.(), 30_000);
    this.heartbeatTimer?.unref?.();
    if (this.ledger) void this.sweep(resolveGateway).catch(() => {});
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.timer = null;
    this.heartbeatTimer = null;
  }

  /**
   * Shutdown: pending/uncached sessions are deleted. Cached sessions are
   * kept (bounded, TTL'd, persisted) when persistCache is on so the next
   * start restores exact-turn continuity; the next sweep deletes them
   * once expired. Without persistence they are deleted here as before.
   */
  async dispose() {
    this.stop();
    const cached = this.threadCache ? [...this.threadCache.entries.values()] : [];
    const cachedIds = new Set(cached.map((e) => e.sessionId));
    const keep = this.persistCache && this.shouldDelete();
    const ids = new Set([
      ...(keep ? [] : cachedIds),
      ...this.pendingDeletes.keys(),
      ...(this.ledger?.list() ?? [])
        .filter((row) => (row.ownerId ? row.ownerId === this.ledger.instanceId : row.pid === process.pid))
        .filter((row) => !(keep && cachedIds.has(row.id)))
        .map((row) => row.id),
    ]);
    if (!keep) this.threadCache?.clear();
    const byId = new Map(cached.map((e) => [e.sessionId, e]));
    await Promise.allSettled([...ids].map(async (id) =>
      this.attemptDelete(id, await this.gatewayFor(byId.get(id) ?? { accountId: null }))));
  }
}
