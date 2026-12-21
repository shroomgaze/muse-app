// In-process engine for native frontends (Pi, OpenCode, CLI): one shared
// core, no HTTP server. Owns the account gateway, thread cache, session
// ledger and cleanup so every frontend gets identical session behaviour.
import { join } from "node:path";
import { AccountPool, loadAccounts } from "./accounts.mjs";
import { configBool, configNum, coreEnvOptions, DATA_DIR, shouldDeleteThreads } from "./config.mjs";
import { findCookie } from "./cookies.mjs";
import { completeChat } from "./core/complete-chat.mjs";
import { MuseGateway } from "./core/link.mjs";
import { migrateLegacyState } from "./migrate.mjs";
import { DbSessionLedger } from "./db-ledger.mjs";
import { openDb } from "./db.mjs";
import { SessionManager } from "./core/session-manager.mjs";
import { ThreadCache } from "./core/threads.mjs";

function defaultGetGateway(log) {
  const loaded = loadAccounts();
  if (loaded.fromFile || loaded.accounts.length > 1) {
    if (!loaded.accounts.length) throw new Error(`No accounts found in ${loaded.file}`);
    const pool = new AccountPool({ accounts: loaded.accounts, log });
    void pool.refreshQuota().catch(() => {});
    return () => pool.getGateway();
  }
  const cookie = loaded.accounts[0]?.cookie ?? findCookie();
  let gatewayPromise;
  return async () => {
    if (gatewayPromise) {
      const existing = await gatewayPromise.catch(() => undefined);
      if (existing && !existing.closed) return existing;
      gatewayPromise = undefined;
    }
    gatewayPromise = MuseGateway.connect({ cookie, log }).catch((e) => { gatewayPromise = undefined; throw e; });
    return gatewayPromise;
  };
}

/**
 * options: getGateway? (injectable, tests), dataDir?, log?
 * Returns { complete, dispose, sessions }.
 * complete(request, { sessionKey, signal, onTextDelta, onStatus })
 * request is OpenAI-shaped: { model, messages, tools, tool_choice,
 * parallel_tool_calls, response_format }.
 */
export function createEngine(options = {}) {
  if (!options.getGateway) migrateLegacyState({ dataDir: options.dataDir });
  const getGateway = options.getGateway ?? defaultGetGateway(options.log);
  const threadCache = configBool("MUSE_APP_THREAD_CACHE", "threadCache", true)
    ? new ThreadCache({
        maxEntries: configNum("MUSE_APP_THREAD_CACHE_MAX", "threadCacheMax", 24),
        ttlMs: configNum("MUSE_APP_THREAD_TTL_MS", "threadTtlMs", 10 * 60 * 1000),
      })
    : null;
  const ledger = new DbSessionLedger({ db: openDb(options.dataDir ?? DATA_DIR) });
  const sessions = new SessionManager({
    threadCache,
    ledger,
    shouldDelete: shouldDeleteThreads,
    threadTtlMs: configNum("MUSE_APP_THREAD_TTL_MS", "threadTtlMs", 10 * 60 * 1000),
  });
  const resolveForSweep = async () => {
    const gateway = await getGateway();
    sessions.lastGateway = gateway;
    return gateway;
  };
  sessions.start(resolveForSweep);

  async function complete(request, { sessionKey = null, signal, onTextDelta, onStatus } = {}) {
    const gateway = await getGateway();
    const pinned = Array.isArray(request.tools) && request.tools.length ? sessionKey : null;
    const result = await sessions.runPinned(pinned, () => completeChat({
      gateway,
      request,
      threadCache,
      ...coreEnvOptions(),
      onTextDelta,
      onStatus,
      onSession: (id) => sessions.onSession(id),
      signal,
      sessionKey,
    }));
    sessions.finish(result, gateway);
    return result;
  }

  return {
    complete,
    sessions,
    dispose: () => sessions.dispose(),
  };
}
