// OpenAI-compatible HTTP gateway (zero runtime dependencies).
import http from "node:http";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import {
  DEFAULT_MODEL, modelContextWindow, MODEL_INPUT_MODALITIES, MODEL_MAX_OUTPUT_TOKENS,
  MODEL_NAME, MODEL_REASONING_EFFORTS, reasoningEnabled, shouldDeleteThreads, VERSION, configBool, configNum, coreEnvOptions,
} from "./config.mjs";
import { MuseAuthError, MuseReplyError } from "./core/errors.mjs";
import { completeChat } from "./core/complete-chat.mjs";
import { generateMedia } from "./core/media.mjs";
import {
  createMediaStore, createVideoTaskStore, DEFAULT_MEDIA_TTL_MS, imageResponse, parseAudioSpeechRequest,
  parseImageEditRequest, parseImageGenerationRequest, parseMultipart, parseVideoRequest, videoFilename, videoObject,
} from "./media.mjs";
import { MuseGatewayError } from "./core/link.mjs";
import { MuseHttpError } from "./core/auth.mjs";
import { bearerToken } from "./keystore.mjs";
import { getSettings, listDbAccounts, nextAccountLabel, openDb, recordUsage, removeDbAccount, SETTINGS_SCHEMA, setSettings, updateDbAccount, upsertDbAccount, usageSummary, validateSettingsPatch } from "./db.mjs";
import { parseCookieInput } from "./cookies.mjs";
import { readBrowserCookie } from "./browser-cookies.mjs";
import { accessTokenFor } from "./core/auth.mjs";
import {
  changePassword, clearSessionCookie, cookieToken, ensureDefaultAdmin,
  login as adminLogin, logout as adminLogout, sessionCookie, sessionUser,
} from "./admin-auth.mjs";
import { RequestLog } from "./request-log.mjs";
import { inspectIntegrations, installIntegration, uninstallIntegration, updateIntegration, withIntegrationUpdates } from "./integrations.mjs";
import { compareVersions, detectInstallMethod, getUpdateStatus, isDaemonProcess, readInstalledVersion, scheduleDaemonRestart, updatePackage, versionRestartStatus } from "./update.mjs";
import { changelogEntries, releaseChangelogEntry } from "./changelog.mjs";
import { ThreadCache } from "./core/threads.mjs";
import { SessionManager } from "./core/session-manager.mjs";
import {
  assistantMessageForStore, buildResponsesObject, convertResponsesRequest, ResponsesError,
  ResponseStore, ResponsesStreamer, writeSseEvent,
} from "./responses.mjs";

const maxBodyBytes = () => configNum("maxBodyBytes", 32 * 1024 * 1024);
const CREATED = 1735689600;
const DASHBOARD_HTML = readFileSync(new URL("./dashboard.html", import.meta.url), "utf8");
const safeEqual = (a, b) => timingSafeEqual(createHash("sha256").update(String(a)).digest(), createHash("sha256").update(String(b)).digest());
const isLoopback = (value) => {
  const host = String(value ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/^::ffff:/, "");
  return host === "localhost" || host === "::1" || host.startsWith("127.");
};
const forwardedFor = (req) => String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
const requestIsRemote = (req, bindHost) => !isLoopback(bindHost) || !isLoopback(req.socket?.remoteAddress) || (forwardedFor(req) && !isLoopback(forwardedFor(req)));
const requestIsHttps = (req) => Boolean(req.socket?.encrypted) || String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase() === "https";

function json(res, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function html(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data: 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  });
  res.end(body);
}

function openaiError(res, status, message, { type = "invalid_request_error", code = null, param = null } = {}) {
  json(res, status, { error: { message, type, code, param } });
}

function makeId(prefix) {
  return `${prefix}${randomUUID().replace(/-/g, "")}`;
}

/** Server toggle plus per-request effort: none/minimal/off suppresses status streaming. */
function reasoningSuppressed(body, enabled = reasoningEnabled()) {
  if (!enabled) return true;
  const effort = body?.reasoning_effort ?? body?.reasoning?.effort;
  return ["none", "minimal", "off"].includes(String(effort ?? "").trim().toLowerCase());
}

function modelObject(id, reasoning = reasoningEnabled()) {
  const contextWindow = modelContextWindow();
  const displayName = id === DEFAULT_MODEL ? MODEL_NAME : id;
  // Capability fields are duplicated in the shapes model-list probes read:
  // limit.context/output, context_length,
  // top_provider.max_completion_tokens, modalities.input /
  // architecture.input_modalities, and reasoning.supported_efforts /
  // reasoning_efforts. Clients that probe only those shapes would
  // otherwise store no reasoning efforts, register the model as
  // non-reasoning with a small default context window and text-only
  // input, and never render reasoning_content deltas.
  return {
    id,
    object: "model",
    created: CREATED,
    owned_by: "muse",
    name: displayName,
    display_name: displayName,
    input_modalities: [...MODEL_INPUT_MODALITIES],
    output_modalities: ["text"],
    context_length: contextWindow,
    max_model_len: contextWindow,
    limit: { context: contextWindow, output: MODEL_MAX_OUTPUT_TOKENS },
    top_provider: { context_length: contextWindow, max_completion_tokens: MODEL_MAX_OUTPUT_TOKENS },
    modalities: { input: [...MODEL_INPUT_MODALITIES], output: ["text"] },
    architecture: { input_modalities: [...MODEL_INPUT_MODALITIES], output_modalities: ["text"] },
    reasoning: { supported_efforts: reasoning ? [...MODEL_REASONING_EFFORTS] : [] },
    reasoning_efforts: reasoning ? [...MODEL_REASONING_EFFORTS] : [],
    supported_parameters: [
      "tools", "tool_choice", "parallel_tool_calls", "response_format",
      ...(reasoning ? ["reasoning", "reasoning_effort"] : []), "stream", "stream_options",
    ],
  };
}

async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes()) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(req) {
  const raw = await readRawBody(req);
  if (!raw.length) return {};
  try { return JSON.parse(raw.toString("utf8")); }
  catch { throw Object.assign(new Error("request body is not valid JSON"), { status: 400 }); }
}

const isMultipartRequest = (req) => /^multipart\/form-data\s*(?:;|$)/i.test(String(req.headers["content-type"] ?? ""));

async function readMultipartOrJson(req) {
  if (isMultipartRequest(req)) {
    const raw = await readRawBody(req);
    return { multipart: parseMultipart(raw, req.headers["content-type"]) };
  }
  return { body: await readBody(req) };
}

function decodePathSegment(value) {
  try { return decodeURIComponent(value); } catch { return null; }
}

function chunkText(text, size = 140) {
  const out = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

function sseData(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function writeSse(res, payload) {
  res.write(sseData(payload));
}

function mapError(e) {
  if (e instanceof ResponsesError) return { status: e.status, message: e.message, type: e.type, code: e.code };
  if (e instanceof MuseAuthError || e?.name === "MuseAuthError") {
    return { status: 401, message: e.message, type: "authentication_error", code: "muse_auth" };
  }
  if (e instanceof MuseReplyError) {
    return { status: e.status, message: e.message, type: e.status === 400 ? "invalid_request_error" : "api_error", code: e.code };
  }
  if (e instanceof MuseGatewayError) {
    return { status: e.kind === "timeout" ? 504 : 502, message: e.message, type: "api_error", code: e.kind };
  }
  if (e instanceof MuseHttpError) {
    const code = e.status === 429 ? 429 : e.status >= 400 && e.status < 500 ? 400 : 502;
    return { status: code, message: e.message, type: "api_error", code: "muse_http" };
  }
  if (e?.status && e?.message && (e.status === 400 || e.status === 413)) {
    return { status: e.status, message: e.message, type: "invalid_request_error", code: null };
  }
  return { status: 500, message: e?.message ?? String(e), type: "api_error", code: "internal_error" };
}

/** Explicit client session id for side-chat affinity, if the client sends one. */
function sessionKeyOf(req, body) {
  const candidates = [
    req.headers["x-session-id"], req.headers["x-conversation-id"], req.headers["x-opencode-session-id"],
    body?.metadata?.session_id, body?.metadata?.conversation_id, body?.metadata?.sessionId, body?.metadata?.opencode_session_id,
    body?.session_id, body?.conversation_id,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c.trim().slice(0, 200);
  }
  return null;
}

/** Who is calling, for side-chat titles: explicit client name, key name, tool fingerprints, then User-Agent. */
function clientNameOf(req, body, keyName) {
  const clean = (v) => typeof v === "string" ? v.replace(/[\r\n\t]+/g, " ").trim().slice(0, 40) : "";
  const explicit = clean(req.headers["x-client-name"]) || clean(req.headers["x-app-name"])
    || clean(body?.metadata?.client) || clean(body?.metadata?.client_name) || clean(body?.metadata?.app);
  if (explicit) return explicit;
  if (clean(keyName)) return clean(keyName);
  // Generic MCP fingerprint: mcp__<client>_<hash>__<tool> names the calling app.
  const toolNames = (Array.isArray(body?.tools) ? body.tools : []).map((t) => t?.function?.name ?? t?.name ?? "");
  for (const n of toolNames) {
    const m = /^mcp__([a-z][a-z0-9]*)_[0-9a-f]{6,}__/i.exec(n);
    if (m) return m[1][0].toUpperCase() + m[1].slice(1);
  }
  const ua = clean(req.headers["user-agent"]);
  const product = ua.split(/[\/\s(]/)[0];
  return product && product.toLowerCase() !== "mozilla" ? product : "Muse App";
}

/**
 * startGateway({
 *   host, port, apiKey, apiKeys, adminKey, keyStore,
 *   getGateway: async () => MuseGateway,
 *   accounts?: AccountPool,
 *   threadCache?: ThreadCache | null,
 *   responseStore?: ResponseStore,
 *   requestLog?: RequestLog,
 *   log,
 * })
 */
export function startGateway(options = {}) {
  const host = options.host ?? process.env.MUSE_APP_HOST ?? "127.0.0.1";
  const port = Number(options.port ?? process.env.MUSE_APP_PORT ?? 18765);
  const envApiKey = options.apiKey !== undefined ? options.apiKey : process.env.MUSE_APP_API_KEY ?? "";
  const envApiKeys = (process.env.MUSE_APP_API_KEYS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const explicitKeys = Array.isArray(options.apiKeys) ? options.apiKeys.filter(Boolean) : [];
  const apiKeys = new Set([explicitKeys, envApiKeys, envApiKey ? [envApiKey] : []].flat());
  const keyStore = options.keyStore ?? null;
  let db = options.db ?? null;
  const adminDb = () => { db ??= openDb(); ensureDefaultAdmin(db); return db; };
  const adminKey = options.adminKey !== undefined ? options.adminKey : process.env.MUSE_APP_ADMIN_KEY ?? "";
  const updateStatusFor = options.getUpdateStatus ?? ((opts) => getUpdateStatus({ db: adminDb(), ...opts }));
  const detectUpdateInstall = options.detectInstallMethod ?? ((channel) => detectInstallMethod({ channel }));
  const applyUpdate = options.updatePackage ?? ((opts) => updatePackage(opts));
  const installedVersionFor = options.getInstalledVersion ?? (() => readInstalledVersion());
  const daemonProcess = options.isDaemonProcess ?? (() => isDaemonProcess());
  const restartAfterUpdate = options.scheduleDaemonRestart ?? (() => daemonProcess() && scheduleDaemonRestart({ host, port }));
  // The registry check runs against the version on disk, not the version
  // this process loaded: after an external `npm install -g`, the installed
  // package may already be the registry latest, and what remains is a
  // restart, not another install. `current` stays the running version.
  const loadUpdateStatus = async ({ force = false } = {}) => {
    const restart = versionRestartStatus({ runningVersion: VERSION, installedVersion: installedVersionFor() });
    const status = await updateStatusFor({ force, current: restart.installedVersion ?? VERSION });
    let updateAvailable = Boolean(status.updateAvailable);
    if (status.latest && restart.installedVersion) {
      try { updateAvailable = compareVersions(status.latest, restart.installedVersion) > 0; } catch { /* keep reported flag */ }
    }
    return {
      ...status,
      current: VERSION,
      ...restart,
      updateAvailable,
      status: restart.restartRequired && !updateAvailable ? "restart-required" : status.status,
    };
  };
  const accounts = options.accounts ?? null;
  const getGateway = accounts ? () => accounts.getGateway() : options.getGateway;
  if (typeof getGateway !== "function") throw new Error("startGateway requires getGateway() or accounts");
  const log = options.log ?? (() => {});
  const requestLog = options.requestLog ?? new RequestLog();
  const responseStore = options.responseStore ?? new ResponseStore();
  const mediaStore = options.mediaStore ?? createMediaStore({
    ...(options.mediaTtlMs ? { ttlMs: options.mediaTtlMs } : {}),
    ...(options.mediaMaxEntries ? { maxEntries: options.mediaMaxEntries } : {}),
    ...(options.mediaMaxBytes ? { maxBytes: options.mediaMaxBytes } : {}),
  });
  const videoTasks = options.videoTasks ?? createVideoTaskStore({
    ...(options.mediaTtlMs ? { ttlMs: options.mediaTtlMs } : {}),
  });
  const activeMediaTasks = new Set();
  const abortMediaTasks = () => {
    for (const task of activeMediaTasks) {
      try { task.controller?.abort(); } catch { /* ignore */ }
    }
    for (const task of videoTasks.list()) {
      try { task.controller?.abort(); } catch { /* ignore */ }
    }
  };
  const mediaTimeoutMs = () => options.mediaTimeoutMs ?? Math.max(240_000, coreEnvOptions().timeoutMs);
  const mediaPollMs = options.mediaPollMs;
  const mediaGraceMs = options.mediaGraceMs;
  const threadCache = options.threadCache !== undefined
    ? options.threadCache
    : (configBool("threadCache", true)
      ? new ThreadCache({
          maxEntries: configNum("threadCacheMax", 24),
          ttlMs: configNum("threadTtlMs", 10 * 60 * 1000),
        })
      : null);
  const authRequiredNow = () => apiKeys.size > 0 || Boolean(keyStore && (keyStore.size > 0 || keyStore.configured));
  const startedAt = Date.now();
  const loginFailures = new Map();
  const reasoningOn = () => options.reasoningStatus ?? reasoningEnabled();

  const resolveGateway = async () => {
    const gateway = await getGateway();
    return gateway;
  };

  const sessionLedger = options.sessionLedger ?? null;
  const persistCache = Boolean(threadCache && sessionLedger?.bindCache && configBool("persistThreads", true));
  if (persistCache) { try { sessionLedger.bindCache(threadCache); } catch { /* restore is best effort */ } }
  const sessions = new SessionManager({
    threadCache,
    ledger: sessionLedger,
    shouldDelete: shouldDeleteThreads,
    threadTtlMs: configNum("threadTtlMs", 10 * 60 * 1000),
    resolveAccountGateway: accounts ? (id) => accounts.getGatewayForAccount(id) : null,
    persistCache,
  });
  // Resolve the turn's gateway after the cache lookup so a hit routes
  // back to the account that owns its side chat (multi-account affinity).
  const turnGateway = () => {
    let gateway = null;
    return {
      get gateway() { return gateway; },
      resolve: async (cacheHit) => {
        if (cacheHit?.accountId && accounts) {
          try { gateway = await accounts.getGatewayForAccount(cacheHit.accountId); return gateway; }
          catch { /* owner unavailable: fall through to pool, full replay */ }
        }
        gateway = await resolveGateway();
        return gateway;
      },
    };
  };
  const resolveForSweep = async () => {
    const gateway = await resolveGateway();
    sessions.lastGateway = gateway;
    return gateway;
  };
  const runPinned = (sessionKey, fn) => sessions.runPinned(sessionKey, fn);
  const onSession = (sessionId, meta) => sessions.onSession(sessionId, meta);
  const cleanupSessions = () => sessions.sweep(resolveForSweep);
  sessions.start(resolveForSweep);

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    const adminPath = url.pathname.startsWith("/admin/api/") ? "/admin/" + url.pathname.slice("/admin/api/".length) : url.pathname;
    const isAdminPath = adminPath === "/admin" || adminPath.startsWith("/admin/");
    const isAdminPage = ["/admin", "/admin/", "/admin/setup", "/admin/overview", "/admin/activity", "/admin/accounts", "/admin/connect", "/admin/keys", "/admin/settings"].includes(url.pathname) && String(req.headers.accept ?? "").includes("text/html");
    let status = 200;
    let meta = {};
    let apiKeyName = "";
    // Client disconnect (e.g. a stop button) cancels the Muse turn
    // instead of leaving it running to completion in the background.
    const abort = new AbortController();
    res.on("close", () => { if (!res.writableEnded) abort.abort(); });
    const sendJson = (code, value, headers) => { status = code; json(res, code, value, headers); };
    const sendError = (code, message, opts) => { status = code; openaiError(res, code, message, opts); };
    const publicBase = () => {
      const proto = requestIsHttps(req) ? "https" : "http";
      const rawHost = String(req.headers.host ?? "").trim();
      const headerHost = /^[A-Za-z0-9.\-:\[\]]+$/.test(rawHost) ? rawHost : null;
      if (headerHost) return `${proto}://${headerHost}`;
      const bindHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      return `${proto}://${bindHost}:${actualPort}`;
    };
    try {
      if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/readyz")) {
        return sendJson(200, { ok: true, service: "muse-app", version: VERSION });
      }

      const dashboardAssets = {
        "/admin/assets/pi-logo.svg": ["image/svg+xml; charset=utf-8", "../docs/assets/pi-logo.svg"],
        "/admin/assets/opencode-logo.svg": ["image/svg+xml; charset=utf-8", "../docs/assets/opencode-logo.svg"],
        "/admin/assets/antigravity-logo.png": ["image/png", "../docs/assets/antigravity-logo.png"],
      };
      if (req.method === "GET" && dashboardAssets[url.pathname]) {
        const [contentType, relativePath] = dashboardAssets[url.pathname];
        const body = readFileSync(new URL(relativePath, import.meta.url));
        res.writeHead(200, { "Content-Type": contentType, "Content-Length": body.length, "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" });
        res.end(body);
        return;
      }

      // Browser dashboard shell. It contains no secrets; the admin key is entered in the page
      // and sent as a Bearer header to the JSON admin endpoints below.
      if (req.method === "GET" && (isAdminPage || url.pathname === "/admin" || url.pathname === "/admin/")) {
        return html(res, 200, DASHBOARD_HTML);
      }

      // Admin API: dashboard session cookie (default password "admin",
      // dashboard warns until changed) or the legacy MUSE_APP_ADMIN_KEY.
      if (isAdminPath) {
        meta = { admin: true };
        if (req.method === "POST" && adminPath === "/admin/login") {
          const loginKey = req.socket?.remoteAddress ?? "unknown";
          const now = Date.now();
          const recent = (loginFailures.get(loginKey) ?? []).filter((at) => now - at < 15 * 60 * 1000);
          loginFailures.set(loginKey, recent);
          if (recent.length >= 5) return sendError(429, "Too many failed sign-in attempts. Try again in 15 minutes.", { type: "rate_limit_error", code: "login_rate_limited" });
          let body;
          try { body = await readBody(req); } catch (e) { return sendError(e.status ?? 400, e.message); }
          const result = adminLogin(body?.password, adminDb());
          if (!result) {
            recent.push(now); loginFailures.set(loginKey, recent);
            return sendError(401, "Invalid password.", { type: "authentication_error", code: "invalid_credentials" });
          }
          loginFailures.delete(loginKey);
          const passwordChangeRequired = Boolean(result.mustChangePassword && requestIsRemote(req, host));
          return sendJson(200, { ok: true, username: result.username, mustChangePassword: result.mustChangePassword, passwordChangeRequired }, { "Set-Cookie": sessionCookie(result.token, { secure: requestIsHttps(req) }) });
        }
        const token = cookieToken(req);
        const user = sessionUser(token, adminDb());
        const legacyOk = Boolean(adminKey) && safeEqual(bearerToken(req), adminKey);
        if (!user && !legacyOk) return sendError(401, "Sign in required.", { type: "authentication_error", code: "admin_login_required" });
        if (user && !legacyOk && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
          const origin = req.headers.origin;
          let originOk = true;
          if (origin) { try { originOk = new URL(origin).host === req.headers.host; } catch { originOk = false; } }
          if (!originOk || req.headers["sec-fetch-site"] === "cross-site") {
            return sendError(403, "Cross-site admin requests are not allowed.", { type: "authentication_error", code: "csrf_rejected" });
          }
        }
        const passwordChangeRequired = Boolean(user?.mustChangePassword && requestIsRemote(req, host));
        if (passwordChangeRequired && !["/admin/me", "/admin/change-password", "/admin/logout"].includes(adminPath)) {
          return sendError(403, "Change the default admin password before using the dashboard remotely.", { type: "authentication_error", code: "password_change_required" });
        }
        if (req.method === "POST" && adminPath === "/admin/logout") {
          adminLogout(token, adminDb());
          return sendJson(200, { ok: true }, { "Set-Cookie": clearSessionCookie({ secure: requestIsHttps(req) }) });
        }
        if (req.method === "GET" && adminPath === "/admin/me") {
          return sendJson(200, { username: user?.username ?? "admin-key", mustChangePassword: Boolean(user?.mustChangePassword), passwordChangeRequired, remote: requestIsRemote(req, host) });
        }
        if (req.method === "POST" && adminPath === "/admin/change-password") {
          if (!user) return sendError(400, "Password change requires a dashboard session.", { code: "session_required" });
          let body;
          try { body = await readBody(req); } catch (e) { return sendError(e.status ?? 400, e.message); }
          const result = changePassword(user.username, body?.currentPassword, body?.newPassword, adminDb());
          if (!result.ok) return sendError(400, result.error, { code: "password_change_failed" });
          const relogin = adminLogin(body.newPassword, adminDb());
          return sendJson(200, { ok: true, mustChangePassword: false, passwordChangeRequired: false }, { "Set-Cookie": sessionCookie(relogin.token, { secure: requestIsHttps(req) }) });
        }
        if (req.method === "GET" && adminPath === "/admin/integrations") {
          const integrations = inspectIntegrations();
          const refresh = url.searchParams.get("refresh") === "1";
          // A copy installed as @dev tracks dev even when the gateway is on
          // latest (and vice versa), so fetch that channel's version too.
          // Normal loads reuse the cache only while it is fresh (the update
          // check TTL): a cache-only load presented a 17-hour-old dev
          // version as current, hiding real extension updates until the
          // user happened to click Refresh status. Refresh forces a check.
          const needed = new Set(integrations.map((item) => item.installChannel).filter(Boolean));
          const [status, ...others] = await Promise.all([
            updateStatusFor(refresh ? { force: true } : {}).catch(() => null),
            ...[...needed].map((neededChannel) => updateStatusFor(
              refresh ? { force: true, channel: neededChannel } : { channel: neededChannel },
            ).catch(() => null)),
          ]);
          const versions = {};
          if (status && !status.disabled && status.channel) versions[status.channel] = status.latest ?? null;
          for (const other of others) {
            if (other && !other.disabled && other.channel && !(other.channel in versions)) {
              versions[other.channel] = other.latest ?? null;
            }
          }
          const data = withIntegrationUpdates(integrations, {
            versions,
            channel: status?.channel ?? null,
            currentVersion: VERSION,
          });
          return sendJson(200, { data });
        }
        if (req.method === "GET" && adminPath === "/admin/changelog") {
          const version = url.searchParams.get("version");
          if (version !== null) {
            try {
              const entry = await releaseChangelogEntry(version, {
                ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
                ...(options.changelogTimeoutMs ? { timeoutMs: options.changelogTimeoutMs } : {}),
              });
              return sendJson(200, { ok: true, current: VERSION, version: entry.version, entry });
            } catch (error) {
              const invalid = /^Invalid version/.test(error?.message ?? "");
              return sendError(invalid ? 400 : 502, error?.message ?? "Could not load release notes.", {
                code: invalid ? "changelog_invalid_version" : "changelog_unavailable",
              });
            }
          }
          const since = url.searchParams.get("since");
          try {
            return sendJson(200, { ok: true, current: VERSION, since: since || null, entries: changelogEntries({ since }) });
          } catch {
            return sendError(400, "Invalid since version.", { code: "changelog_invalid_version" });
          }
        }
        if (req.method === "GET" && adminPath === "/admin/update") {
          const local = !requestIsRemote(req, host);
          let status;
          try { status = await loadUpdateStatus({ force: url.searchParams.get("refresh") === "1" }); }
          catch (error) { return sendError(502, error?.message ?? "Could not check for updates.", { code: "update_check_failed" }); }
          let install = null;
          const channel = status.channel === "dev" ? "dev" : "latest";
          const fallbackCommand = `npm install -g muse-app@${channel}`;
          if (status.updateAvailable && local) {
            try {
              const detected = await detectUpdateInstall(channel);
              install = {
                method: detected?.method ?? "unknown",
                canSelfUpdate: Boolean(detected?.canSelfUpdate),
                command: detected?.command ?? fallbackCommand,
                reason: detected?.reason ?? null,
              };
            } catch {
              install = { method: "unknown", canSelfUpdate: false, command: fallbackCommand, reason: "Could not determine how muse-app was installed." };
            }
          }
          const daemon = Boolean(daemonProcess());
          return sendJson(200, { ok: true, ...status, local, daemon, canRestart: Boolean(local && status.restartRequired && daemon), install });
        }
        if (req.method === "POST" && adminPath === "/admin/update") {
          if (requestIsRemote(req, host)) {
            return sendError(403, "Updates are available only from the local machine.", { code: "local_update_required" });
          }
          let status;
          try { status = await loadUpdateStatus({ force: true }); }
          catch (error) { return sendError(502, error?.message ?? "Could not check for updates.", { code: "update_check_failed" }); }
          if (status.disabled) return sendError(400, "Update checks are disabled on this server.", { code: "update_check_disabled" });
          if (!status.latest && !status.restartRequired) return sendError(502, status.error ?? "Could not determine the latest version.", { code: "update_check_failed" });
          if (!status.updateAvailable) {
            return sendJson(200, {
              ok: true, updated: false, upToDate: !status.restartRequired,
              current: status.current, runningVersion: status.runningVersion,
              installedVersion: status.installedVersion, latest: status.latest,
              restartRequired: status.restartRequired,
              canRestart: Boolean(status.restartRequired && daemonProcess()),
            });
          }
          let result;
          try {
            const applyOpts = { current: status.installedVersion ?? status.current, latest: status.latest };
            if (status.channel) applyOpts.channel = status.channel;
            result = await applyUpdate(applyOpts);
          }
          catch (error) {
            const code = error?.code ?? "update_failed";
            console.error(`[muse-app] update install failed: ${error?.message ?? error}`);
            return sendError(code === "update_unavailable" ? 409 : 500, error?.message ?? "Update failed.", { code });
          }
          if (!result?.updated) {
            return sendJson(200, {
              ok: true, updated: false, upToDate: !status.restartRequired,
              current: status.current, runningVersion: status.runningVersion,
              installedVersion: status.installedVersion, latest: status.latest,
              restartRequired: status.restartRequired,
              canRestart: Boolean(status.restartRequired && daemonProcess()),
            });
          }
          let restartScheduled = false;
          try { restartScheduled = Boolean(await restartAfterUpdate()); } catch { restartScheduled = false; }
          return sendJson(200, {
            ok: true, updated: true,
            current: result.current ?? status.current,
            latest: result.latest ?? status.latest,
            restartScheduled,
            restartRequired: !restartScheduled,
          });
        }
        if (req.method === "POST" && adminPath === "/admin/restart") {
          if (requestIsRemote(req, host)) {
            return sendError(403, "Restarting the gateway is available only from the local machine.", { code: "local_restart_required" });
          }
          const restart = versionRestartStatus({ runningVersion: VERSION, installedVersion: installedVersionFor() });
          if (!restart.restartRequired) {
            return sendJson(200, { ok: true, restartScheduled: false, ...restart });
          }
          if (!daemonProcess()) {
            return sendError(409, "This gateway is not running as the background daemon. Restart the gateway process to use the installed version.", { code: "restart_unavailable" });
          }
          let restartScheduled = false;
          try { restartScheduled = Boolean(await restartAfterUpdate()); } catch { restartScheduled = false; }
          if (!restartScheduled) {
            return sendError(500, "Could not schedule the gateway restart. Run muse-app restart on this machine.", { code: "restart_failed" });
          }
          return sendJson(200, { ok: true, restartScheduled: true, ...restart });
        }
        const installMatch = /^\/admin\/integrations\/([a-z]+)\/(install|uninstall|update)$/.exec(adminPath);
        if (req.method === "POST" && installMatch) {
          if (requestIsRemote(req, host)) return sendError(403, "Integration changes are available only from the local machine.", { code: "local_install_required" });
          const id = installMatch[1];
          const action = installMatch[2];
          const integration = inspectIntegrations().find((item) => item.id === id);
          if (!integration?.found || !integration.safe) return sendError(400, `${id} was not found at a safe executable path.`, { code: "integration_not_found" });
          try {
            if (action === "install") {
              await installIntegration(id);
              return sendJson(200, { ok: true, id, message: `${id} integration installed.` });
            }
            if (action === "update") {
              const result = await updateIntegration(id);
              return sendJson(200, { ok: true, id, ...result, message: `${id} integration updated. Restart the agent to load it.` });
            }
            const result = await uninstallIntegration(id);
            return sendJson(200, { ok: true, id, message: result.removed ? `${id} integration uninstalled.` : `${id} integration was not installed.` });
          } catch (error) {
            return sendError(500, error?.message ?? `Could not ${action} ${id}.`, { code: `integration_${action}_failed` });
          }
        }
        if (req.method === "GET" && adminPath === "/admin/settings") {
          return sendJson(200, { settings: getSettings(adminDb()), schema: SETTINGS_SCHEMA });
        }
        if (req.method === "PUT" && adminPath === "/admin/settings") {
          let body;
          try { body = await readBody(req); } catch (e) { return sendError(e.status ?? 400, e.message); }
          let patch;
          try { patch = validateSettingsPatch(body?.settings ?? {}); }
          catch (e) { return sendError(400, e.message, { code: "settings_invalid" }); }
          return sendJson(200, { settings: setSettings(patch, adminDb()), schema: SETTINGS_SCHEMA });
        }
        if (req.method === "GET" && adminPath === "/admin/sessions") {
          return sendJson(200, { object: "list", data: sessionLedger ? sessionLedger.list() : [], cached: threadCache?.size ?? 0 });
        }
        if (req.method === "POST" && adminPath === "/admin/sessions/cleanup") {
          const stale = sessionLedger?.stale ? sessionLedger.stale(configNum("threadTtlMs", 10 * 60 * 1000)) : [];
          let deleted = 0;
          for (const row of stale) {
            try { if (await sessions.attemptDelete(row.id, await resolveGateway())) deleted++; } catch {}
            sessionLedger?.remove(row.id);
          }
          return sendJson(200, { cleaned: stale.length, deleted });
        }
        if (req.method === "DELETE" && adminPath === "/admin/sessions") {
          const rows = sessionLedger?.list() ?? [];
          let deleted = 0;
          for (const row of rows) {
            try { if (await sessions.attemptDelete(row.id, await resolveGateway())) deleted++; } catch {}
            sessionLedger?.remove(row.id);
          }
          return sendJson(200, { cleaned: rows.length, deleted });
        }
        const sessionMatch = /^\/admin\/sessions\/([^/]+)$/.exec(adminPath);
        if (req.method === "DELETE" && sessionMatch) {
          const id = decodeURIComponent(sessionMatch[1]);
          let deleted = false;
          try { deleted = await sessions.attemptDelete(id, await resolveGateway()); } catch { deleted = false; }
          sessionLedger?.remove(id);
          return sendJson(200, { deleted: Boolean(deleted), id });
        }
        if (req.method === "GET" && adminPath === "/admin/status") {
          return sendJson(200, {
            ok: true,
            version: VERSION,
            ...versionRestartStatus({ runningVersion: VERSION, installedVersion: installedVersionFor() }),
            uptimeMs: Date.now() - startedAt,
            authRequired: authRequiredNow(),
            bind: { host, port },
            accounts: accounts ? accounts.describe() : listDbAccounts(adminDb()).map((a) => ({ id: a.id, label: a.label, enabled: a.enabled, quota: null })),
            threadCache: { enabled: Boolean(threadCache), size: threadCache?.size ?? 0 },
            responses: { stored: responseStore.size },
            keys: { fileBacked: Boolean(keyStore), count: keyStore?.size ?? 0, envKeys: apiKeys.size },
            requests: { total: requestLog.total, buffered: requestLog.size },
          });
        }
        if (req.method === "GET" && adminPath === "/admin/diagnostics") {
          const database = adminDb();
          const file = database.prepare("PRAGMA database_list").all().find((r) => r.name === "main")?.file ?? null;
          let dbBytes = null; try { dbBytes = file ? statSync(file).size : null; } catch {}
          return sendJson(200, {
            version: VERSION, ...versionRestartStatus({ runningVersion: VERSION, installedVersion: installedVersionFor() }),
            uptimeMs: Date.now() - startedAt, bind: { host, port }, authRequired: authRequiredNow(),
            database: { file, bytes: dbBytes }, settings: getSettings(database), schema: SETTINGS_SCHEMA,
            counts: {
              accounts: listDbAccounts(database).length,
              keys: keyStore?.size ?? 0,
              sessions: sessionLedger?.list().length ?? 0,
              requestsThisRun: requestLog.total,
            },
          });
        }
        if (req.method === "GET" && adminPath === "/admin/requests") {
          const limit = Number(url.searchParams.get("limit") ?? 50);
          return sendJson(200, { object: "list", total: requestLog.total, data: requestLog.list(limit) });
        }
        if (req.method === "GET" && adminPath === "/admin/accounts") {
          const data = accounts ? accounts.describe()
            : listDbAccounts(adminDb()).map((a) => ({ id: a.id, label: a.label, enabled: a.enabled, quota: null }));
          return sendJson(200, { object: "list", data });
        }
        if (req.method === "POST" && adminPath === "/admin/accounts/quota") {
          if (!accounts) return sendJson(200, { object: "list", data: [] });
          const results = await accounts.refreshQuota();
          return sendJson(200, { object: "list", data: results });
        }
        if (req.method === "POST" && (adminPath === "/admin/accounts" || adminPath === "/admin/accounts/import-browser")) {
          let body = {};
          if (adminPath === "/admin/accounts") {
            try { body = await readBody(req); } catch (e) { return sendError(e.status ?? 400, e.message); }
          }
          let rawCookie = body?.cookie;
          let source = null;
          if (adminPath.endsWith("import-browser")) {
            const found = readBrowserCookie({ refresh: true });
            if (!found) return sendError(404, "No signed-in Muse session found in a local browser. Sign in at muse.ai, then try again — or paste a cookie below.", { code: "browser_login_not_found" });
            rawCookie = found.cookie; source = found.source;
          }
          let cookie;
          try { cookie = parseCookieInput(rawCookie); }
          catch (e) { return sendError(400, e.message, { code: "cookie_invalid" }); }
          try { await accessTokenFor(cookie, { force: true }); }
          catch { return sendError(401, "That cookie was not accepted by Muse. Copy a fresh hatch_sess from a signed-in muse.ai session.", { code: "cookie_rejected" }); }
          const existing = listDbAccounts(adminDb());
          const same = existing.find((a) => a.cookie === cookie);
          const label = String(body?.label || same?.label || nextAccountLabel(existing)).slice(0, 60);
          // First account becomes "default" so CLI login/logout and the
          // no-pool gateway path manage the same row.
          const id = String(body?.id || same?.id || (!existing.length ? "default"
            : label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `account-${Date.now()}`));
          const account = upsertDbAccount({ id, label, cookie }, adminDb());
          accounts?.addAccount(account);
          void accounts?.refreshQuota(id).catch(() => {});
          return sendJson(201, { id: account.id, label: account.label, source });
        }
        const accountActionMatch = /^\/admin\/accounts\/([^/]+)\/revalidate$/.exec(adminPath);
        if (req.method === "POST" && accountActionMatch) {
          const id = decodeURIComponent(accountActionMatch[1]);
          const account = listDbAccounts(adminDb()).find((a) => a.id === id);
          if (!account) return sendError(404, "Account not found.", { code: "not_found" });
          try { await accessTokenFor(account.cookie, { force: true }); }
          catch { return sendError(401, "That account cookie was not accepted by Muse. Re-import it from the browser or paste a fresh cookie.", { code: "cookie_rejected" }); }
          accounts?.markHealthy(id);
          void accounts?.refreshQuota(id).catch(() => {});
          return sendJson(200, { ok: true, id });
        }
        const accountMatch = /^\/admin\/accounts\/([^/]+)$/.exec(adminPath);
        if (req.method === "PATCH" && accountMatch) {
          let body; try { body = await readBody(req); } catch (e) { return sendError(e.status ?? 400, e.message); }
          try {
            const updated = updateDbAccount(decodeURIComponent(accountMatch[1]), body ?? {}, adminDb());
            if (!updated) return sendError(404, "Account not found.", { code: "not_found" });
            accounts?.updateAccount(updated.id, updated);
            const { cookie, ...safe } = updated;
            return sendJson(200, safe);
          } catch (e) { return sendError(400, e.message, { code: "account_invalid" }); }
        }
        if (req.method === "DELETE" && accountMatch) {
          const id = decodeURIComponent(accountMatch[1]);
          const removed = removeDbAccount(id, adminDb());
          accounts?.removeAccount(id);
          if (!removed) return sendError(404, "Account not found.", { code: "not_found" });
          return sendJson(200, { deleted: true, id });
        }
        if (req.method === "GET" && adminPath === "/admin/usage") {
          return sendJson(200, usageSummary(adminDb(), Number(url.searchParams.get("days") ?? 14)));
        }
        if (req.method === "GET" && adminPath === "/admin/keys") {
          return sendJson(200, { object: "list", data: keyStore ? keyStore.list() : [] });
        }
        if (req.method === "POST" && adminPath === "/admin/keys") {
          if (!keyStore) return sendError(400, "Key management is not configured on this server.", { code: "key_store_unavailable" });
          let body;
          try { body = await readBody(req); } catch (e) { return sendError(e.status ?? 400, e.message); }
          const days = Number(body?.expiresInDays ?? 0);
          const expiresAt = days > 0 ? new Date(Date.now() + Math.min(days, 3650) * 86400000).toISOString() : null;
          try { return sendJson(201, keyStore.create(body?.name ?? "", { expiresAt })); }
          catch (e) { return sendError(409, e.message, { code: e.code ?? "key_create_failed" }); }
        }
        const keyRotateMatch = /^\/admin\/keys\/([^/]+)\/rotate$/.exec(adminPath);
        if (req.method === "POST" && keyRotateMatch) {
          if (!keyStore) return sendError(400, "Key management is not configured on this server.", { code: "key_store_unavailable" });
          const rotated = keyStore.rotate(decodeURIComponent(keyRotateMatch[1]));
          if (!rotated) return sendError(404, "Key not found.", { code: "not_found" });
          return sendJson(200, rotated);
        }
        const keyMatch = /^\/admin\/keys\/([^/]+)$/.exec(adminPath);
        if (req.method === "PATCH" && keyMatch) {
          if (!keyStore) return sendError(400, "Key management is not configured on this server.", { code: "key_store_unavailable" });
          let body; try { body = await readBody(req); } catch (e) { return sendError(e.status ?? 400, e.message); }
          const patch = {};
          if ("name" in body) patch.name = body.name;
          if ("enabled" in body) patch.enabled = body.enabled;
          if ("expiresInDays" in body) patch.expiresAt = Number(body.expiresInDays) > 0 ? new Date(Date.now() + Math.min(Number(body.expiresInDays), 3650) * 86400000).toISOString() : null;
          try {
            const updated = keyStore.update(decodeURIComponent(keyMatch[1]), patch);
            if (!updated) return sendError(404, "Key not found.", { code: "not_found" });
            return sendJson(200, updated);
          } catch (e) { return sendError(409, e.message, { code: e.code ?? "key_update_failed" }); }
        }
        if (req.method === "DELETE" && keyMatch) {
          if (!keyStore) return sendError(400, "Key management is not configured on this server.", { code: "key_store_unavailable" });
          const deleted = keyStore.revoke(decodeURIComponent(keyMatch[1]));
          if (!deleted) return sendError(404, "Key not found.", { code: "not_found" });
          return sendJson(200, { deleted: true, id: decodeURIComponent(keyMatch[1]) });
        }
        return sendError(404, `Unknown admin endpoint ${req.method} ${url.pathname}`, { code: "not_found" });
      }

      if (authRequiredNow()) {
        const token = bearerToken(req);
        let ok = apiKeys.has(token);
        if (!ok && keyStore && token) {
          const record = keyStore.verify(token);
          ok = Boolean(record);
          apiKeyName = record?.name ?? "";
        }
        if (!ok) {
          return sendError(401, "Invalid API key.", { type: "authentication_error", code: "invalid_api_key" });
        }
      }
      if (req.method === "GET" && url.pathname === "/v1/models") {
        return sendJson(200, {
          object: "list",
          data: [modelObject(DEFAULT_MODEL, reasoningOn())],
        });
      }
      if (req.method === "GET" && url.pathname.startsWith("/v1/models/")) {
        const id = decodeURIComponent(url.pathname.slice("/v1/models/".length));
        return sendJson(200, modelObject(id, reasoningOn()));
      }

      if (req.method === "POST" && url.pathname === "/v1/images/generations") {
        meta = { endpoint: "images.generations" };
        let body;
        try { body = await readBody(req); }
        catch (e) { return sendError(e.status ?? 400, e.message); }
        const request = parseImageGenerationRequest(body);
        meta.model = request.model ?? DEFAULT_MODEL;
        const turn = turnGateway();
        let gateway = null;
        let result;
        const env = coreEnvOptions();
        try {
          gateway = await turn.resolve(null);
          result = await generateMedia({
            gateway, kind: "image", prompt: request.prompt, references: request.references,
            size: request.size, outputFormat: request.outputFormat,
            inlineFileMaxBytes: env.inlineFileMaxBytes, timeoutMs: mediaTimeoutMs(),
            pollMs: mediaPollMs, graceMs: mediaGraceMs,
            onSession, deleteSession: (id) => sessions.attemptDelete(id, gateway),
            signal: abort.signal, log,
          });
        } catch (e) {
          if (abort.signal.aborted) { status = 499; return; }
          if (gateway?.accountId) accounts?.reportFailure?.(gateway.accountId, e);
          throw e;
        }
        if (gateway?.accountId) accounts?.markHealthy?.(gateway.accountId);
        if (gateway?.accountId) meta.account = gateway.accountId;
        const asset = result.assets.find((item) => item.kind === "image") ?? result.assets[0];
        if (!asset) return sendError(502, "Muse did not return a generated image.", { type: "api_error", code: "media_not_generated" });
        return sendJson(200, imageResponse({ assets: [asset], responseFormat: request.responseFormat, baseUrl: publicBase(), mediaStore }));
      }

      if (req.method === "POST" && url.pathname === "/v1/images/edits") {
        meta = { endpoint: "images.edits" };
        const input = await readMultipartOrJson(req);
        const request = parseImageEditRequest(input);
        meta.model = request.model ?? DEFAULT_MODEL;
        const turn = turnGateway();
        let gateway = null;
        let result;
        const env = coreEnvOptions();
        try {
          gateway = await turn.resolve(null);
          result = await generateMedia({
            gateway, kind: "image", prompt: request.prompt, references: request.references,
            size: request.size, outputFormat: request.outputFormat,
            inlineFileMaxBytes: env.inlineFileMaxBytes, timeoutMs: mediaTimeoutMs(),
            pollMs: mediaPollMs, graceMs: mediaGraceMs,
            onSession, deleteSession: (id) => sessions.attemptDelete(id, gateway),
            signal: abort.signal, log,
          });
        } catch (e) {
          if (abort.signal.aborted) { status = 499; return; }
          if (gateway?.accountId) accounts?.reportFailure?.(gateway.accountId, e);
          throw e;
        }
        if (gateway?.accountId) accounts?.markHealthy?.(gateway.accountId);
        if (gateway?.accountId) meta.account = gateway.accountId;
        const asset = result.assets.find((item) => item.kind === "image") ?? result.assets[0];
        if (!asset) return sendError(502, "Muse did not return a generated image.", { type: "api_error", code: "media_not_generated" });
        return sendJson(200, imageResponse({ assets: [asset], responseFormat: request.responseFormat, baseUrl: publicBase(), mediaStore }));
      }

      if (req.method === "POST" && (url.pathname === "/v1/audio/speech" || url.pathname === "/v1/audio/generations")) {
        meta = { endpoint: url.pathname === "/v1/audio/speech" ? "audio.speech" : "audio.generations" };
        let body;
        try { body = await readBody(req); }
        catch (e) { return sendError(e.status ?? 400, e.message); }
        const request = parseAudioSpeechRequest(body);
        meta.model = request.model ?? DEFAULT_MODEL;
        const turn = turnGateway();
        let gateway = null;
        let result;
        const env = coreEnvOptions();
        try {
          gateway = await turn.resolve(null);
          result = await generateMedia({
            gateway, kind: "audio", prompt: request.prompt, references: request.references,
            outputFormat: request.outputFormat, voice: request.voice,
            instructions: request.instructions, speed: request.speed,
            inlineFileMaxBytes: env.inlineFileMaxBytes, timeoutMs: mediaTimeoutMs(),
            pollMs: mediaPollMs, graceMs: mediaGraceMs,
            onSession, deleteSession: (id) => sessions.attemptDelete(id, gateway),
            signal: abort.signal, log,
          });
        } catch (e) {
          if (abort.signal.aborted) { status = 499; return; }
          if (gateway?.accountId) accounts?.reportFailure?.(gateway.accountId, e);
          throw e;
        }
        if (gateway?.accountId) accounts?.markHealthy?.(gateway.accountId);
        if (gateway?.accountId) meta.account = gateway.accountId;
        const asset = result.assets.find((item) => item.kind === "audio") ?? result.assets[0];
        if (!asset) return sendError(502, "Muse did not return generated audio.", { type: "api_error", code: "media_not_generated" });
        status = 200;
        res.writeHead(200, {
          "Content-Type": asset.mimeType,
          "Content-Length": asset.data.length,
          "Content-Disposition": `inline; filename="${String(asset.filename).replace(/["\\\r\n]/g, "_")}"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(asset.data);
        return;
      }

      const mediaMatch = /^\/v1\/media\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && mediaMatch) {
        meta = { endpoint: "media" };
        const id = decodePathSegment(mediaMatch[1]);
        const entry = id ? mediaStore.get(id) : null;
        if (!entry) return sendError(404, "Media not found or expired.", { code: "media_not_found" });
        status = 200;
        res.writeHead(200, {
          "Content-Type": entry.mimeType,
          "Content-Length": entry.data.length,
          "Content-Disposition": `inline; filename="${String(entry.filename).replace(/["\\\r\n]/g, "_")}"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(entry.data);
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/videos") {
        meta = { endpoint: "videos.create" };
        const input = await readMultipartOrJson(req);
        const request = parseVideoRequest(input);
        meta.model = request.model ?? DEFAULT_MODEL;
        const id = `video_${randomUUID().replace(/-/g, "")}`;
        const controller = new AbortController();
        const task = videoTasks.create({
          id, model: request.model ?? DEFAULT_MODEL, size: request.size, seconds: request.seconds,
          status: "queued", progress: 0, controller, mediaId: null, error: null,
        });
        activeMediaTasks.add(task);
        const env = coreEnvOptions();
        void (async () => {
          let gateway = null;
          try {
            task.status = "in_progress";
            task.progress = 25;
            gateway = await resolveGateway();
            const result = await generateMedia({
              gateway, kind: "video", prompt: request.prompt, references: request.references,
              size: request.size, seconds: request.seconds,
              inlineFileMaxBytes: env.inlineFileMaxBytes, timeoutMs: mediaTimeoutMs(),
              pollMs: mediaPollMs, graceMs: mediaGraceMs,
              onSession, deleteSession: (sessionId) => sessions.attemptDelete(sessionId, gateway),
              signal: controller.signal, log,
            });
            if (videoTasks.get(task.id) !== task) return;
            const asset = result.assets.find((item) => item.kind === "video") ?? result.assets[0];
            if (!asset) throw new MuseReplyError("Muse did not return a generated video.", { status: 502, code: "media_not_generated" });
            const stored = mediaStore.put({
              data: asset.data, mimeType: asset.mimeType, filename: asset.filename, kind: "video",
              width: asset.width, height: asset.height, durationMs: asset.durationMs,
            });
            task.mediaId = stored.id;
            task.mimeType = stored.mimeType;
            task.filename = stored.filename;
            if (asset.durationMs) task.actualSeconds = Math.max(1, Math.round(asset.durationMs / 1000));
            if (asset.width && asset.height) task.actualSize = `${asset.width}x${asset.height}`;
            task.status = "completed";
            task.progress = 100;
            task.completedAt = videoTasks.now();
            task.expiresAt = task.completedAt + (options.mediaTtlMs ?? DEFAULT_MEDIA_TTL_MS);
            if (gateway?.accountId) accounts?.markHealthy?.(gateway.accountId);
          } catch (e) {
            if (!controller.signal.aborted && gateway?.accountId) accounts?.reportFailure?.(gateway.accountId, e);
            if (!controller.signal.aborted && videoTasks.get(task.id) === task) {
              task.status = "failed";
              task.progress = 100;
              task.completedAt = videoTasks.now();
              task.error = { message: e?.message ?? String(e), code: e?.code ?? "video_generation_failed" };
            }
          } finally {
            activeMediaTasks.delete(task);
            task.controller = null;
          }
        })();
        return sendJson(200, videoObject(task));
      }

      if (req.method === "GET" && url.pathname === "/v1/videos") {
        meta = { endpoint: "videos.list" };
        return sendJson(200, { object: "list", data: videoTasks.list().map(videoObject) });
      }

      const videoContentMatch = /^\/v1\/videos\/([^/]+)\/content$/.exec(url.pathname);
      if (req.method === "GET" && videoContentMatch) {
        meta = { endpoint: "videos.content" };
        const id = decodePathSegment(videoContentMatch[1]);
        const task = id ? videoTasks.get(id) : null;
        if (!task) return sendError(404, "Video not found.", { code: "video_not_found" });
        if (task.status === "failed") return sendError(409, task.error?.message ?? "Video generation failed.", { type: "api_error", code: task.error?.code ?? "video_generation_failed" });
        if (task.status !== "completed") return sendError(409, "Video is still generating; poll GET /v1/videos/:id first.", { code: "video_not_ready" });
        const stored = task.mediaId ? mediaStore.get(task.mediaId) : null;
        if (!stored) return sendError(410, "Generated video has expired.", { code: "media_expired" });
        status = 200;
        res.writeHead(200, {
          "Content-Type": stored.mimeType,
          "Content-Length": stored.data.length,
          "Content-Disposition": `inline; filename="${videoFilename(task).replace(/["\\\r\n]/g, "_")}"`,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(stored.data);
        return;
      }

      const videoMatch = /^\/v1\/videos\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && videoMatch) {
        meta = { endpoint: "videos.get" };
        const id = decodePathSegment(videoMatch[1]);
        const task = id ? videoTasks.get(id) : null;
        if (!task) return sendError(404, "Video not found.", { code: "video_not_found" });
        return sendJson(200, videoObject(task));
      }
      if (req.method === "DELETE" && videoMatch) {
        meta = { endpoint: "videos.delete" };
        const id = decodePathSegment(videoMatch[1]);
        const task = id ? videoTasks.get(id) : null;
        if (!task) return sendError(404, "Video not found.", { code: "video_not_found" });
        try { task.controller?.abort(); } catch { /* ignore */ }
        if (task.mediaId) mediaStore.remove(task.mediaId);
        activeMediaTasks.delete(task);
        videoTasks.remove(task.id);
        return sendJson(200, { id: task.id, object: "video.deleted", deleted: true });
      }

      if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
        let body;
        try { body = await readBody(req); }
        catch (e) { return sendError(e.status ?? 400, e.message); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return sendError(400, "Request body must be a JSON object.");
        if (!Array.isArray(body.messages) || !body.messages.length) return sendError(400, "messages must be a non-empty array.");
        const model = typeof body.model === "string" && body.model ? body.model : DEFAULT_MODEL;
        const stream = body.stream === true;
        meta = { endpoint: "chat.completions", model, stream };
        const turn = turnGateway();
        const id = makeId("chatcmpl-");
        const created = Math.floor(Date.now() / 1000);
        const withUsage = stream && body.stream_options && body.stream_options.include_usage === true;
        let sseStarted = false;
        let sentText = "";
        const startStream = () => {
          if (sseStarted) return;
          sseStarted = true;
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "close",
            "X-Accel-Buffering": "no",
          });
          status = 200;
          writeSse(res, {
            id, object: "chat.completion.chunk", created, model,
            choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
          });
        };
        const onTextDelta = stream
          ? (delta) => {
              if (!delta) return;
              startStream();
              sentText += delta;
              writeSse(res, {
                id, object: "chat.completion.chunk", created, model,
                choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
              });
            }
          : undefined;
        const onStatus = stream && !reasoningSuppressed(body, reasoningOn())
          ? (statusText) => {
              if (typeof statusText !== "string" || !statusText.trim()) return;
              startStream();
              writeSse(res, {
                id, object: "chat.completion.chunk", created, model,
                choices: [{ index: 0, delta: { reasoning_content: statusText.trim() + "\n" }, finish_reason: null }],
              });
            }
          : undefined;
        let result;
        const sessionKey = sessionKeyOf(req, body);
        try {
          if (sessionKey) meta.session = true;
          result = await runPinned(Array.isArray(body.tools) && body.tools.length ? sessionKey : null, () => completeChat({
            resolveGateway: turn.resolve, request: { ...body, model }, threadCache, ...coreEnvOptions(), ...(options.coreOptions ?? {}), onTextDelta, onStatus, onSession, signal: abort.signal, sessionKey,
          }));
        } catch (e) {
          if (abort.signal.aborted) { status = 499; return; }
          if (turn.gateway?.accountId) accounts?.reportFailure?.(turn.gateway.accountId, e);
          const mapped = mapError(e);
          if (!sseStarted) return sendError(mapped.status, mapped.message, { type: mapped.type, code: mapped.code });
          writeSse(res, { error: { message: mapped.message, type: mapped.type, code: mapped.code } });
          res.end();
          return;
        }
        if (turn.gateway?.accountId) accounts?.markHealthy?.(turn.gateway.accountId);
        meta.promptTokens = result.usage.prompt_tokens;
        meta.completionTokens = result.usage.completion_tokens;
        meta.cached = Boolean(result.cached);
        if (result.cacheOutcome) meta.cacheOutcome = result.cacheOutcome;
        if (result.accountId) meta.account = result.accountId;
        sessions.finish(result, turn.gateway);
        sessions.title(result, turn.gateway, { clientName: clientNameOf(req, body, apiKeyName), clientSessionId: sessionKey, enabled: configBool("titleThreads", true) });

        if (!stream) {
          const message = { role: "assistant", content: result.text ?? null };
          if (result.toolCalls) message.tool_calls = result.toolCalls;
          return sendJson(200, {
            id, object: "chat.completion", created, model,
            choices: [{ index: 0, message, finish_reason: result.finishReason }],
            usage: result.usage,
          });
        }
        startStream();
        // One final write for content/tool-calls + finish + usage + [DONE]:
        // separate small writes let clients render the reply while the
        // finish chunk lags behind, leaving the thinking header spinning.
        const tail = [];
        if (result.toolCalls) {
          tail.push(sseData({
            id, object: "chat.completion.chunk", created, model,
            choices: [{
              index: 0,
              delta: {
                role: "assistant",
                content: null,
                tool_calls: result.toolCalls.map((call, index) => ({
                  index, id: call.id, type: "function", function: call.function,
                })),
              },
              finish_reason: null,
            }],
          }));
        } else {
          const finalText = result.text ?? "";
          const rest = finalText.startsWith(sentText) ? finalText.slice(sentText.length)
            : sentText ? "" : finalText;
          for (const part of chunkText(rest)) {
            tail.push(sseData({
              id, object: "chat.completion.chunk", created, model,
              choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
            }));
          }
        }
        tail.push(sseData({
          id, object: "chat.completion.chunk", created, model,
          choices: [{ index: 0, delta: {}, finish_reason: result.finishReason }],
        }));
        if (withUsage) {
          tail.push(sseData({ id, object: "chat.completion.chunk", created, model, choices: [], usage: result.usage }));
        }
        tail.push("data: [DONE]\n\n");
        res.end(tail.join(""));
        return;
      }

      if (req.method === "POST" && url.pathname === "/v1/responses") {
        let body;
        try { body = await readBody(req); }
        catch (e) { return sendError(e.status ?? 400, e.message); }
        let converted;
        let previous = null;
        try {
          if (body && typeof body === "object" && !Array.isArray(body) && typeof body.previous_response_id === "string") {
            previous = responseStore.get(body.previous_response_id);
            if (!previous) {
              throw new ResponsesError(`Previous response ${JSON.stringify(body.previous_response_id)} was not found (or expired).`, { code: "previous_response_not_found" });
            }
          }
          converted = convertResponsesRequest(body, { previousChatMessages: previous?.chatMessages });
        } catch (e) {
          const mapped = mapError(e);
          return sendError(mapped.status, mapped.message, { type: mapped.type, code: mapped.code });
        }
        const { model, stream, chatRequest, previousResponseId, store } = converted;
        meta = { endpoint: "responses", model, stream };
        const turn = turnGateway();
        const id = makeId("resp_");
        const createdAt = Math.floor(Date.now() / 1000);
        const streamer = stream
          ? new ResponsesStreamer(res, {
              id, createdAt, model, request: body, previousResponseId, store,
            })
          : null;
        let sseStarted = false;
        const startStream = () => {
          if (sseStarted) return;
          sseStarted = true;
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "close",
            "X-Accel-Buffering": "no",
          });
          status = 200;
          streamer.start();
        };
        const onTextDelta = stream
          ? (delta) => {
              if (!delta) return;
              startStream();
              streamer.textDelta(delta);
            }
          : undefined;
        const onStatus = stream && !reasoningSuppressed(body, reasoningOn())
          ? (statusText) => {
              if (typeof statusText !== "string" || !statusText.trim()) return;
              startStream();
              streamer.reasoningDelta(statusText);
            }
          : undefined;
        let result;
        const sessionKey = sessionKeyOf(req, body);
        try {
          if (sessionKey) meta.session = true;
          result = await runPinned(Array.isArray(chatRequest.tools) && chatRequest.tools.length ? sessionKey : null, () => completeChat({
            resolveGateway: turn.resolve, request: chatRequest, threadCache, ...coreEnvOptions(), ...(options.coreOptions ?? {}), onTextDelta, onStatus, onSession, signal: abort.signal, sessionKey,
          }));
        } catch (e) {
          if (abort.signal.aborted) { status = 499; return; }
          if (turn.gateway?.accountId) accounts?.reportFailure?.(turn.gateway.accountId, e);
          const mapped = mapError(e);
          if (!sseStarted) return sendError(mapped.status, mapped.message, { type: mapped.type, code: mapped.code });
          writeSseEvent(res, "error", {
            sequence_number: 0, code: mapped.code ?? "internal_error", message: mapped.message, param: null,
          });
          res.end();
          return;
        }
        if (turn.gateway?.accountId) accounts?.markHealthy?.(turn.gateway.accountId);
        meta.promptTokens = result.usage.prompt_tokens;
        meta.completionTokens = result.usage.completion_tokens;
        meta.cached = Boolean(result.cached);
        if (result.cacheOutcome) meta.cacheOutcome = result.cacheOutcome;
        if (result.accountId) meta.account = result.accountId;
        sessions.finish(result, turn.gateway);
        sessions.title(result, turn.gateway, { clientName: clientNameOf(req, body, apiKeyName), clientSessionId: sessionKey, enabled: configBool("titleThreads", true) });
        if (store) {
          responseStore.put(id, {
            id,
            model,
            chatMessages: [...chatRequest.messages, assistantMessageForStore(result)],
          });
        }
        if (!stream) {
          return sendJson(200, buildResponsesObject({
            id, createdAt, model, request: body, result, previousResponseId, store,
          }));
        }
        startStream();
        streamer.complete(result);
        res.end();
        return;
      }

      return sendError(404, `Unknown endpoint ${req.method} ${url.pathname}`, { code: "not_found" });
    } catch (e) {
      const mapped = mapError(e);
      if (!res.headersSent) sendError(mapped.status, mapped.message, { type: mapped.type, code: mapped.code });
      else res.end();
    } finally {
      if (!isAdminPath) {
        const entry = { method: req.method, path: url.pathname, status, ms: Date.now() - started, apiKeyName, ...meta };
        requestLog.add(entry);
        if (db && url.pathname.startsWith("/v1/")) recordUsage(entry, db);
      }
      log("http", { method: req.method, path: url.pathname, status, ms: Date.now() - started });
    }
  });
  server.on("clientError", (err, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  server.on("close", () => { sessions.stop(); abortMediaTasks(); });
  const dispose = async () => {
    abortMediaTasks();
    await sessions.dispose();
    responseStore.clear();
    mediaStore.clear();
    videoTasks.clear();
  };
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      resolve({
        server, host, port: actualPort, url: `http://${host}:${actualPort}`,
        threadCache, responseStore, mediaStore, videoTasks, requestLog, accounts, dispose, cleanupSessions, sessionLedger, sessionManager: sessions,
      });
    });
  });
}
