// Credential file loader and quota-aware account pool.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.mjs";
import { fetchQuota } from "./core/quota.mjs";
import { accessTokenFor } from "./core/auth.mjs";
import { parseCookieInput, findCookie } from "./cookies.mjs";
import { MuseGateway } from "./core/link.mjs";
import { listDbAccounts, nextAccountLabel, openDb, upsertDbAccount } from "./db.mjs";

/**
 * Load Muse accounts from SQLite (DATA_DIR/muse-app.db). Legacy
 * accounts.json is imported once; when the table is empty the
 * saved/detected browser cookie is seeded as the "default" account so
 * the dashboard always shows the account in use.
 */
export function loadAccounts(options = {}) {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? DATA_DIR;
  const file = join(dataDir, "accounts.json");
  const db = options.db ?? openDb(dataDir);
  let list = listDbAccounts(db);
  if (!list.length && existsSync(file)) {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const entries = Array.isArray(raw) ? raw : Array.isArray(raw?.accounts) ? raw.accounts : [];
    entries.forEach((entry, index) => {
      const cookie = parseCookieInput(entry.cookie);
      if (cookie) upsertDbAccount({
        id: String(entry.id || `account-${index + 1}`),
        label: String(entry.label || entry.name || entry.id || `Account ${index + 1}`),
        cookie, enabled: entry.enabled !== false,
        weight: Number(entry.weight) > 0 ? Number(entry.weight) : 1,
      }, db);
    });
    list = listDbAccounts(db);
  }
  if (!list.length) {
    let cookie;
    try { cookie = findCookie(); } catch { cookie = undefined; }
    if (cookie) {
      upsertDbAccount({ id: "default", label: nextAccountLabel(db), cookie }, db);
      list = listDbAccounts(db);
    }
  }
  return { accounts: list, file, fromFile: list.length > 1, db };
}

function quotaRemainingPercent(quota) {
  if (!quota) return null;
  const value = quota.remainingPercent ?? quota.percentRemaining ?? quota.usage?.remaining_percent;
  return typeof value === "number" ? value : null;
}

/** Additional (top-up) tokens keep an account usable past its weekly cap. */
function hasAdditionalTokens(quota) {
  const balance = quota?.topupBalance ?? quota?.topup_balance;
  return typeof balance === "number" && balance > 0;
}

/**
 * Pool of one or more Muse accounts. connect() and getQuota() are injectable for tests.
 */
export class AccountPool {
  constructor({ accounts = [], connect = MuseGateway.connect, getQuota = defaultGetQuota, log, quotaTtlMs = 5 * 60 * 1000, cooldownMs = 30_000, now = Date.now } = {}) {
    this.now = now;
    this.connect = connect;
    this.getQuota = getQuota;
    this.log = log;
    this.quotaTtlMs = quotaTtlMs;
    this.cooldownMs = cooldownMs;
    this.states = accounts.map((account) => ({
      id: account.id,
      label: account.label ?? account.id,
      cookie: account.cookie,
      enabled: account.enabled !== false,
      weight: account.weight ?? 1,
      gateway: null,
      connecting: null,
      lastUsed: 0,
      useCount: 0,
      error: null,
      cooldownUntil: 0,
      quota: account.quota ?? null,
      quotaAt: account.quotaAt ?? 0,
    }));
    if (!this.states.length) throw new Error("AccountPool requires at least one account");
  }

  #pick(exclude) {
    const now = this.now();
    const candidates = this.states.filter((s) => s.enabled && !exclude.has(s.id) && s.cooldownUntil <= now);
    if (!candidates.length) return null;
    const remaining = (s) => quotaRemainingPercent(s.quota);
    candidates.sort((a, b) => {
      const ra = remaining(a);
      const rb = remaining(b);
      const aLow = ra !== null && ra <= 0 && !hasAdditionalTokens(a.quota) ? 1 : 0;
      const bLow = rb !== null && rb <= 0 && !hasAdditionalTokens(b.quota) ? 1 : 0;
      if (aLow !== bLow) return aLow - bLow; // exhausted accounts last
      const aTight = ra !== null && ra < 5 && !hasAdditionalTokens(a.quota) ? 1 : 0;
      const bTight = rb !== null && rb < 5 && !hasAdditionalTokens(b.quota) ? 1 : 0;
      if (aTight !== bTight) return aTight - bTight; // low-quota accounts later
      // least recently used, then lowest use count, then weight
      if (a.lastUsed !== b.lastUsed) return a.lastUsed - b.lastUsed;
      if (a.useCount !== b.useCount) return a.useCount - b.useCount;
      return b.weight - a.weight;
    });
    return candidates[0];
  }

  async #connectState(state) {
    if (state.gateway?.closed) state.gateway = null;
    if (!state.gateway) {
      if (!state.connecting) {
        // Singleflight connect is shared by concurrent requests, so it
        // must not inherit one caller's abort signal: that client
        // disconnecting would otherwise cancel everyone else's connect.
        state.connecting = Promise.resolve()
          .then(() => this.connect({ cookie: state.cookie, log: this.log }))
          .then((gateway) => {
            state.gateway = gateway;
            state.error = null;
            try { gateway.accountId = state.id; gateway.accountLabel = state.label; } catch { /* ignore */ }
            return gateway;
          })
          .finally(() => { state.connecting = null; });
      }
      await state.connecting;
    }
    if (state.gateway?.closed) { state.gateway = null; return this.#connectState(state); }
    state.lastUsed = this.now();
    state.useCount++;
    state.error = null;
    return state.gateway;
  }

  /** Gateway for one specific account (thread-cache affinity). Throws when
   * the account is unknown, disabled, cooling down, or fails to connect. */
  async getGatewayForAccount(id) {
    const state = this.states.find((s) => s.id === id);
    if (!state) throw new Error(`Unknown Muse account: ${id}`);
    if (!state.enabled) throw new Error(`Muse account is disabled: ${state.label}`);
    try {
      return await this.#connectState(state);
    } catch (e) {
      state.error = e?.message ?? String(e);
      state.cooldownUntil = this.now() + this.cooldownMs;
      state.gateway = null;
      throw e;
    }
  }

  async getGateway(signal) {
    const exclude = new Set();
    let lastError;
    for (;;) {
      const state = this.#pick(exclude);
      if (!state) {
        if (lastError) throw lastError;
        throw new Error("No enabled Muse accounts are available.");
      }
      exclude.add(state.id);
      try {
        return await this.#connectState(state);
      } catch (e) {
        lastError = e;
        state.error = e?.message ?? String(e);
        state.cooldownUntil = this.now() + this.cooldownMs;
        state.gateway = null;
        this.log?.("account-failed", { id: state.id, error: state.error });
        // Auth failures on one account should not block other accounts; try the next one.
      }
    }
  }

  /** Pre-connect enabled accounts so the first request does not pay
   * token + VM wake + WebSocket + Noise handshake latency. Best effort:
   * failures land in state.error/cooldown exactly like a lazy connect. */
  async warmup() {
    const enabled = this.states.filter((s) => s.enabled);
    await Promise.allSettled(enabled.map(async (state) => {
      try { await this.#connectState(state); }
      catch (e) { state.error = e?.message ?? String(e); state.cooldownUntil = this.now() + this.cooldownMs; state.gateway = null; }
    }));
  }

  async refreshQuota(id) {
    const states = id ? this.states.filter((s) => s.id === id) : this.states;
    const results = [];
    for (const state of states) {
      try {
        const quota = await this.getQuota({ account: state, cookie: state.cookie });
        state.quota = quota;
        state.quotaAt = this.now();
        results.push({ id: state.id, ok: true, quota });
      } catch (e) {
        results.push({ id: state.id, ok: false, error: e?.message ?? String(e) });
      }
    }
    return results;
  }

  addAccount(account) {
    const existing = this.states.find((s) => s.id === account.id);
    if (existing) { existing.label = account.label ?? existing.label; existing.cookie = account.cookie; return existing; }
    const state = {
      id: account.id, label: account.label ?? account.id, cookie: account.cookie,
      enabled: account.enabled !== false, weight: account.weight ?? 1,
      gateway: null, connecting: null, lastUsed: 0, useCount: 0,
      error: null, cooldownUntil: 0, quota: null, quotaAt: 0,
    };
    this.states.push(state);
    return state;
  }

  updateAccount(id, patch = {}) {
    const state = this.states.find((s) => s.id === id);
    if (!state) return false;
    if (patch.label !== undefined) state.label = patch.label;
    if (patch.enabled !== undefined) {
      state.enabled = Boolean(patch.enabled);
      if (!state.enabled) { state.gateway?.close?.("account-disabled"); state.gateway = null; }
    }
    if (patch.weight !== undefined) state.weight = patch.weight;
    return true;
  }

  markHealthy(id) {
    const state = this.states.find((s) => s.id === id);
    if (state) { state.error = null; state.cooldownUntil = 0; }
  }

  removeAccount(id) {
    const index = this.states.findIndex((s) => s.id === id);
    if (index < 0) return false;
    this.states[index].gateway?.close?.("account-removed");
    this.states.splice(index, 1);
    return true;
  }

  describe() {
    const now = this.now();
    return this.states.map((s) => {
      const remaining = quotaRemainingPercent(s.quota);
      return {
        id: s.id,
        label: s.label,
        enabled: s.enabled,
        weight: s.weight,
        connected: Boolean(s.gateway && !s.gateway.closed),
        lastUsed: s.lastUsed ? new Date(s.lastUsed).toISOString() : null,
        useCount: s.useCount,
        error: s.error,
        coolingDown: s.cooldownUntil > now,
        quota: s.quota ? {
          remainingPercent: remaining,
          usedPercent: s.quota.usedPercent ?? s.quota.usage?.percent_used ?? null,
          plan: s.quota.tierName || s.quota.planLabel || s.quota.plan || s.quota.tier || null,
          resetsAt: s.quota.resetsAt ?? null,
          isPaid: s.quota.isPaid ?? null,
          additionalTokens: typeof s.quota.topupTokensLeft === "number" ? s.quota.topupTokensLeft : typeof s.quota.topupBalance === "number" ? s.quota.topupBalance : null,
          additionalTokensTotal: typeof s.quota.topupTotal === "number" ? s.quota.topupTotal : null,
          additionalTokensUsedPercent: typeof s.quota.topupPercentUsed === "number" ? s.quota.topupPercentUsed : null,
          additionalTokensLabel: s.quota.topupValueLabel || null,
          checkedAt: s.quotaAt ? new Date(s.quotaAt).toISOString() : null,
        } : null,
      };
    });
  }

  close(reason = "closed") {
    for (const state of this.states) {
      try { state.gateway?.close(reason); } catch { /* ignore */ }
      state.gateway = null;
    }
  }
}

async function defaultGetQuota({ cookie }) {
  const access = await accessTokenFor(cookie);
  return fetchQuota(access);
}
