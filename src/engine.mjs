// In-process engine for native frontends (Pi, OpenCode, CLI): one shared
// core, no HTTP server. Owns the account gateway, thread cache, session
// ledger and cleanup so every frontend gets identical session behaviour.
import { join } from "node:path";
import { AccountPool, loadAccounts } from "./accounts.mjs";
import { configBool, configNum, coreEnvOptions, DATA_DIR, shouldDeleteThreads } from "./config.mjs";
import { ensureMuseLogin } from "./cookies.mjs";
import { completeChat } from "./core/complete-chat.mjs";
import { MuseGateway } from "./core/link.mjs";
import { generateMedia as generateCoreMedia } from "./core/media.mjs";
import { migrateLegacyState } from "./migrate.mjs";
import { DbSessionLedger } from "./db-ledger.mjs";
import { closeDb, openDb } from "./db.mjs";
import { SessionManager } from "./core/session-manager.mjs";
import { ThreadCache } from "./core/threads.mjs";

function defaultGatewaySource(log, options = {}) {
  const loaded = typeof options.loadAccounts === "function" ? options.loadAccounts() : loadAccounts();
  if (loaded.accounts.length >= 1) {
    const pool = new AccountPool({ accounts: loaded.accounts, log });
    void pool.refreshQuota().catch(() => {});
    void pool.warmup().catch(() => {});
    return {
      getGateway: () => pool.getGateway(),
      getGatewayForAccount: (id) => pool.getGatewayForAccount(id),
      reportFailure: (id, error) => pool.reportFailure(id, error),
      markHealthy: (id) => pool.markHealthy(id),
      close: (reason) => pool.close(reason),
    };
  }
  let gatewayPromise;
  const resolveLogin = options.resolveLogin ?? ensureMuseLogin;
  const connectGateway = options.connectGateway ?? ((input) => MuseGateway.connect(input));
  const getGateway = async () => {
    if (gatewayPromise) {
      const existing = await gatewayPromise.catch(() => undefined);
      if (existing && !existing.closed) return existing;
      gatewayPromise = undefined;
    }
    // Resolve the cookie only when a turn actually needs Muse. Native hosts
    // load providers before sign-in; a missing login should fail the request,
    // not prevent the plugin or Pi provider from loading. This also imports a
    // local browser login lazily on the first real request.
    gatewayPromise = Promise.resolve()
      .then(async () => {
        const login = await resolveLogin();
        const cookie = typeof login === "string" ? login : login?.cookie;
        return connectGateway({ cookie, log });
      })
      .catch((e) => { gatewayPromise = undefined; throw e; });
    return gatewayPromise;
  };
  return {
    getGateway,
    getGatewayForAccount: null,
    close: async (reason) => {
      const gateway = await gatewayPromise?.catch(() => undefined);
      gateway?.close?.(reason);
    },
  };
}

/**
 * options: getGateway? (injectable, tests), dataDir?, log?
 * Returns { complete, generateMedia, dispose, sessions }.
 * complete(request, { sessionKey, pinWithoutTools, signal, onTextDelta, onStatus })
 * request is OpenAI-shaped: { model, messages, tools, tool_choice,
 * parallel_tool_calls, response_format }.
 */
export function createEngine(options = {}) {
  if (!options.getGateway) migrateLegacyState({ dataDir: options.dataDir });
  const source = options.getGateway
    ? {
        getGateway: options.getGateway,
        getGatewayForAccount: options.getGatewayForAccount ?? null,
        reportFailure: options.reportFailure ?? null,
        markHealthy: options.markHealthy ?? null,
        close: options.close ?? null,
      }
    : defaultGatewaySource(options.log, options);
  const getGateway = source.getGateway;
  const threadCache = configBool("threadCache", true)
    ? new ThreadCache({
        maxEntries: configNum("threadCacheMax", 24),
        ttlMs: configNum("threadTtlMs", 10 * 60 * 1000),
      })
    : null;
  const ledger = new DbSessionLedger({ db: openDb(options.dataDir ?? DATA_DIR) });
  const persistCache = Boolean(threadCache && configBool("persistThreads", true));
  if (persistCache) { try { ledger.bindCache(threadCache); } catch { /* restore is best effort */ } }
  const sessions = new SessionManager({
    threadCache,
    ledger,
    shouldDelete: shouldDeleteThreads,
    threadTtlMs: configNum("threadTtlMs", 10 * 60 * 1000),
    resolveAccountGateway: source.getGatewayForAccount,
    persistCache,
  });
  const resolveForSweep = async () => {
    const gateway = await getGateway();
    sessions.lastGateway = gateway;
    return gateway;
  };
  sessions.start(resolveForSweep);

  async function complete(request, { sessionKey = null, pinWithoutTools = false, clientName = options.clientName ?? "Muse App", clientSessionId = null, signal, onTextDelta, onStatus } = {}) {
    let gateway = null;
    const resolveGateway = async (cacheHit) => {
      if (cacheHit?.accountId && source.getGatewayForAccount) {
        try { gateway = await source.getGatewayForAccount(cacheHit.accountId); return gateway; }
        catch { /* owner unavailable: pool + full replay */ }
      }
      gateway = await getGateway();
      return gateway;
    };
    const pinned = ((Array.isArray(request.tools) && request.tools.length) || pinWithoutTools) ? sessionKey : null;
    let result;
    try {
      result = await sessions.runPinned(pinned, () => completeChat({
        resolveGateway,
        request,
        threadCache,
        ...coreEnvOptions(),
        onTextDelta,
        onStatus,
        onSession: (id, meta) => sessions.onSession(id, meta),
        signal,
        sessionKey,
        pinWithoutTools,
      }));
    } catch (e) {
      if (gateway?.accountId) source.reportFailure?.(gateway.accountId, e);
      throw e;
    }
    if (gateway?.accountId) source.markHealthy?.(gateway.accountId);
    sessions.finish(result, gateway);
    sessions.title(result, gateway, {
      clientName,
      clientSessionId: clientSessionId ?? (sessionKey && !sessionKey.includes("/") ? sessionKey : null),
      enabled: configBool("titleThreads", true),
    });
    return result;
  }

  async function generateMedia(request, { signal, timeoutMs, pollMs, graceMs } = {}) {
    let gateway = null;
    const env = coreEnvOptions();
    let result;
    try {
      gateway = await getGateway(signal);
      sessions.lastGateway = gateway;
      result = await generateCoreMedia({
        gateway,
        kind: request.kind,
        prompt: request.prompt,
        references: request.references ?? [],
        size: request.size,
        aspectRatio: request.aspectRatio,
        seconds: request.seconds,
        outputFormat: request.outputFormat,
        voice: request.voice,
        instructions: request.instructions,
        speed: request.speed,
        inlineFileMaxBytes: env.inlineFileMaxBytes,
        timeoutMs: timeoutMs ?? Math.max(240_000, env.timeoutMs),
        pollMs,
        graceMs,
        onSession: (id, meta) => sessions.onSession(id, meta),
        deleteSession: (id) => sessions.attemptDelete(id, gateway),
        signal,
        log: options.log,
      });
    } catch (e) {
      if (gateway?.accountId && !signal?.aborted) source.reportFailure?.(gateway.accountId, e);
      throw e;
    }
    if (gateway?.accountId) source.markHealthy?.(gateway.accountId);
    return result;
  }

  return {
    complete,
    generateMedia,
    sessions,
    dispose: async () => {
      await sessions.dispose();
      try { await source.close?.("engine disposed"); } catch { /* ignore */ }
      closeDb(options.dataDir ?? DATA_DIR);
    },
  };
}
