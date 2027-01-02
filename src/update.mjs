// Version checks and explicit self-update for the global npm install.
import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_DIR, VERSION } from "./config.mjs";
import { openDb } from "./db.mjs";

export const UPDATE_CHANNELS = Object.freeze(["latest", "dev"]);
export const REGISTRY_PACKAGE_URL = "https://registry.npmjs.org/muse-app";
export const REGISTRY_LATEST_URL = `${REGISTRY_PACKAGE_URL}/latest`;
export const UPDATE_CACHE_KEY = "update_check_v1";
export const UPDATE_TTL_MS = 60 * 60 * 1000;
// Registry round trips from far regions regularly exceed 2s cold (DNS + TLS);
// a short timeout made the dashboard check fail on healthy networks.
export const UPDATE_TIMEOUT_MS = 10_000;
export const UPDATE_RETRY_MS = 60 * 60 * 1000;
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PID_FILE = join(DATA_DIR, "serve.pid");
const OUTPUT_LIMIT = 16_384;
export const UPDATE_RESPONSE_LIMIT = 64 * 1024;
const updateChecksInFlight = new WeakMap();

export class UpdateError extends Error {
  constructor(message, code = "update_failed") {
    super(message);
    this.name = "UpdateError";
    this.code = code;
  }
}

export function parseVersion(value) {
  if (typeof value !== "string") return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/** Semver comparison without a runtime dependency. Returns -1, 0, or 1. */
export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new UpdateError(`Invalid version string: ${!a ? left : right}`, "update_invalid_version");
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  if (!a.prerelease.length && !b.prerelease.length) return 0;
  if (!a.prerelease.length) return 1;
  if (!b.prerelease.length) return -1;
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i];
    const y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y) ? 1 : -1;
    if (nx !== ny) return nx ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

/**
 * Version currently on disk, read fresh on every call. A running gateway
 * keeps the VERSION it loaded at startup, so after an external
 * `npm install -g` this is how it notices the package moved underneath it.
 * Returns null when the manifest is missing or unreadable.
 */
export function readInstalledVersion({ packageRoot = PACKAGE_ROOT } = {}) {
  try {
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
    const version = typeof manifest?.version === "string" ? manifest.version.trim().replace(/^v/, "") : "";
    return parseVersion(version) ? version : null;
  } catch {
    return null;
  }
}

/** Running vs installed version; a mismatch means a restart picks up the new code. */
export function versionRestartStatus({ runningVersion = VERSION, installedVersion = readInstalledVersion() } = {}) {
  const restartRequired = Boolean(
    installedVersion && parseVersion(runningVersion) && compareVersions(installedVersion, runningVersion) !== 0,
  );
  return { runningVersion, installedVersion: installedVersion ?? null, restartRequired };
}

export function normalizeUpdateChannel(value, fallback = "latest") {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const raw = String(value).trim().toLowerCase();
  if (raw === "latest" || raw === "stable") return "latest";
  if (raw === "dev" || raw === "next") return "dev";
  throw new UpdateError(`Unknown update channel ${JSON.stringify(value)}. Use latest or dev.`, "update_invalid_channel");
}

export function resolveUpdateChannel({ current = VERSION, env = process.env, channel = null } = {}) {
  const explicit = channel ?? env?.MUSE_APP_UPDATE_CHANNEL;
  if (explicit !== undefined && explicit !== null && String(explicit).trim() !== "") {
    return normalizeUpdateChannel(explicit);
  }
  const parsed = parseVersion(current);
  if (parsed?.prerelease?.some((part) => part.toLowerCase().startsWith("dev"))) return "dev";
  return "latest";
}

export function registryUrlForChannel(channel = "latest") {
  return `${REGISTRY_PACKAGE_URL}/${normalizeUpdateChannel(channel)}`;
}

async function readLimitedJsonResponse(response, maxBytes = UPDATE_RESPONSE_LIMIT) {
  const declaredLength = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new UpdateError("npm registry response is too large.", "update_check_failed");
  }
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new UpdateError("npm registry response is too large.", "update_check_failed");
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new UpdateError("npm registry returned an unreadable response.", "update_check_failed"); }
  }
  let data;
  try { data = await response.json(); }
  catch { throw new UpdateError("npm registry returned an unreadable response.", "update_check_failed"); }
  if (Buffer.byteLength(JSON.stringify(data)) > maxBytes) {
    throw new UpdateError("npm registry response is too large.", "update_check_failed");
  }
  return data;
}

export async function fetchLatestVersion({ fetchImpl = globalThis.fetch, timeoutMs = UPDATE_TIMEOUT_MS, channel = "latest" } = {}) {
  if (typeof fetchImpl !== "function") throw new UpdateError("Update checks require fetch().", "update_check_failed");
  const resolvedChannel = normalizeUpdateChannel(channel);
  const url = registryUrlForChannel(resolvedChannel);
  let res;
  // One retry: the first attempt pays DNS/TLS setup and can time out cold,
  // the second reuses the warm connection.
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetchImpl(url, {
        headers: { Accept: "application/json" },
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      break;
    } catch {
      if (attempt >= 1) throw new UpdateError("Could not reach the npm registry to check for updates.", "update_check_failed");
    }
  }
  if (!res.ok) throw new UpdateError(`npm registry returned HTTP ${res.status}.`, "update_check_failed");
  const data = await readLimitedJsonResponse(res);
  if (data?.name !== "muse-app") throw new UpdateError("npm registry returned an unexpected package.", "update_check_failed");
  const latest = typeof data?.version === "string" ? data.version.trim().replace(/^v/, "") : "";
  if (!parseVersion(latest)) throw new UpdateError("npm registry did not return a valid version.", "update_check_failed");
  return latest;
}

export async function checkForUpdate({ current = VERSION, fetchImpl, timeoutMs, channel, env = process.env } = {}) {
  const resolvedChannel = resolveUpdateChannel({ current, channel, env });
  const latest = await fetchLatestVersion({ fetchImpl, timeoutMs, channel: resolvedChannel });
  return { current, latest, channel: resolvedChannel, updateAvailable: compareVersions(latest, current) > 0 };
}

function cacheKeyForChannel(channel) {
  return channel === "latest" ? UPDATE_CACHE_KEY : `${UPDATE_CACHE_KEY}:${channel}`;
}

function readUpdateCache(db, channel = "latest") {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(cacheKeyForChannel(channel));
    if (!row?.value) return null;
    const value = JSON.parse(row.value);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return {
      latest: typeof value.latest === "string" && parseVersion(value.latest) ? value.latest : null,
      checkedAt: Number.isFinite(value.checkedAt) ? value.checkedAt : null,
      failedAt: Number.isFinite(value.failedAt) ? value.failedAt : null,
      error: typeof value.error === "string" && value.error ? value.error : null,
    };
  } catch {
    return null;
  }
}

function writeUpdateCache(db, state, channel = "latest") {
  try {
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(cacheKeyForChannel(channel), JSON.stringify(state));
  } catch { /* cache is best effort */ }
}

function updateStatus(current, cache, { disabled = false, error = null, channel = "latest" } = {}) {
  const latest = cache?.latest ?? null;
  const updateAvailable = Boolean(latest && parseVersion(current) && compareVersions(latest, current) > 0);
  return {
    current,
    latest,
    channel,
    status: disabled ? "disabled" : !latest ? "unknown" : updateAvailable ? "available" : "current",
    updateAvailable,
    checkedAt: cache?.checkedAt ? new Date(cache.checkedAt).toISOString() : null,
    disabled,
    error: error ? String(error) : null,
  };
}

/** Cached check used by the dashboard and status command. */
export async function getUpdateStatus({
  current = VERSION,
  db = null,
  now = Date.now(),
  force = false,
  cacheOnly = false,
  ignoreDisabled = false,
  env = process.env,
  fetchImpl,
  timeoutMs,
  channel,
} = {}) {
  const resolvedChannel = resolveUpdateChannel({ current, channel, env });
  const disabled = !ignoreDisabled && ["1", "true", "yes", "on"].includes(String(env.MUSE_APP_NO_UPDATE_CHECK ?? "").trim().toLowerCase());
  if (disabled) return updateStatus(current, null, { disabled: true, channel: resolvedChannel });
  const database = db ?? openDb();
  const cached = readUpdateCache(database, resolvedChannel);
  // Cache-only callers never trigger a registry round trip; they reuse the
  // last known channel version, however old, or report unknown.
  if (cacheOnly && !force) return updateStatus(current, cached, { channel: resolvedChannel, error: cached?.error ?? null });
  if (!force && cached) {
    if (cached.latest && cached.checkedAt && now - cached.checkedAt < UPDATE_TTL_MS) return updateStatus(current, cached, { channel: resolvedChannel });
    if (cached.failedAt && now - cached.failedAt < UPDATE_RETRY_MS) return updateStatus(current, cached, { error: cached.error ?? "npm registry check failed recently.", channel: resolvedChannel });
  }
  let byChannel = updateChecksInFlight.get(database);
  if (!byChannel) {
    byChannel = new Map();
    updateChecksInFlight.set(database, byChannel);
  }
  if (byChannel.has(resolvedChannel)) return byChannel.get(resolvedChannel);
  const check = (async () => {
    try {
      const latest = await fetchLatestVersion({ fetchImpl, timeoutMs, channel: resolvedChannel });
      const fresh = { latest, checkedAt: now, failedAt: null, error: null };
      writeUpdateCache(database, fresh, resolvedChannel);
      return updateStatus(current, fresh, { channel: resolvedChannel });
    } catch (error) {
      const message = error?.message ?? "Could not check for updates.";
      console.error(`[muse-app] update check failed (${resolvedChannel}): ${message}`);
      const failed = { latest: cached?.latest ?? null, checkedAt: cached?.checkedAt ?? null, failedAt: now, error: message };
      writeUpdateCache(database, failed, resolvedChannel);
      return updateStatus(current, failed, { error: error?.message ?? "Could not check for updates.", channel: resolvedChannel });
    }
  })();
  byChannel.set(resolvedChannel, check);
  try { return await check; }
  finally { if (byChannel.get(resolvedChannel) === check) byChannel.delete(resolvedChannel); }
}

export function npmCommand(platform = process.platform) {
  return platform === "win32" ? "npm.cmd" : "npm";
}

function tailAppend(current, chunk) {
  const text = current + String(chunk ?? "");
  return text.length > OUTPUT_LIMIT ? text.slice(text.length - OUTPUT_LIMIT) : text;
}

function spawnCollect(cmd, args, { spawnFn = spawn, env = process.env, shell = false } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({ stdout, stderr, code: null, ...result });
    };
    let child;
    try {
      child = spawnFn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env, shell, windowsHide: true });
    } catch (error) {
      finish({ error });
      return;
    }
    child.stdout?.on("data", (chunk) => { stdout = tailAppend(stdout, chunk); });
    child.stderr?.on("data", (chunk) => { stderr = tailAppend(stderr, chunk); });
    child.on("error", (error) => finish({ error }));
    child.on("close", (code) => finish({ code }));
  });
}

function outputDetail(result) {
  const text = [result.stderr, result.stdout].map((part) => String(part ?? "").trim()).filter(Boolean).join("\n");
  if (!text) return "";
  const lines = text.split(/\r?\n/).slice(-6).join("\n");
  return `\n${lines}`;
}

/** npm root -g tells us whether this package is the installed global copy. */
export async function detectInstallMethod({ packageRoot = PACKAGE_ROOT, spawnFn = spawn, env = process.env, npmCmd = npmCommand(), channel = "latest" } = {}) {
  const resolvedChannel = normalizeUpdateChannel(channel);
  const command = `npm install -g muse-app@${resolvedChannel}`;
  const result = await spawnCollect(npmCmd, ["root", "-g"], { spawnFn, env, shell: process.platform === "win32" });
  const globalRoot = result.code === 0 ? String(result.stdout ?? "").trim() : "";
  const fallback = { method: "unknown", canSelfUpdate: false, command, reason: "Could not determine the global npm directory." };
  if (!globalRoot) return result.error?.code === "ENOENT"
    ? { ...fallback, reason: `npm was not found on PATH. Install the update manually: ${command}` }
    : fallback;
  const expected = resolve(globalRoot, "muse-app");
  let ownResolved = resolve(packageRoot);
  let expectedResolved = expected;
  try { ownResolved = realpathSync(packageRoot); } catch { /* keep resolved path */ }
  try { expectedResolved = realpathSync(expected); } catch { /* keep resolved path */ }
  if (ownResolved === expectedResolved) {
    return { method: "npm-global", canSelfUpdate: true, command };
  }
  return {
    method: "local",
    canSelfUpdate: false,
    command,
    reason: "muse-app is running from a local checkout or linked install. Update the checkout or reinstall from npm.",
  };
}

/** Install the latest package into a global npm install and verify it. */
export async function updatePackage({
  current = VERSION,
  latest,
  spawnFn = spawn,
  env = process.env,
  npmCmd = npmCommand(),
  installMethod,
  verify = true,
  packageRoot = PACKAGE_ROOT,
  channel = "latest",
} = {}) {
  if (!parseVersion(latest)) throw new UpdateError("The update target is not a valid version.", "update_invalid_version");
  const resolvedChannel = normalizeUpdateChannel(channel);
  if (compareVersions(latest, current) <= 0) return { updated: false, upToDate: true, current, latest, channel: resolvedChannel };
  const method = installMethod ?? await detectInstallMethod({ spawnFn, env, npmCmd, channel: resolvedChannel });
  if (!method?.canSelfUpdate) throw new UpdateError(method?.reason ?? "Self-update is not available for this install.", "update_unavailable");
  const result = await spawnCollect(npmCmd, ["install", "-g", `muse-app@${resolvedChannel}`], {
    spawnFn, env, shell: process.platform === "win32",
  });
  if (result.error || result.code !== 0) {
    const reason = result.error?.code === "ENOENT"
      ? "npm was not found on PATH."
      : `npm install failed${result.code == null ? "" : ` (exit ${result.code})`}.`;
    throw new UpdateError(`${reason}${outputDetail(result)}`, result.error?.code === "ENOENT" ? "update_unavailable" : "update_failed");
  }
  if (verify) {
    const check = await spawnCollect(process.execPath, [join(packageRoot, "bin/muse-app.mjs"), "--version"], { spawnFn, env });
    const installed = check.code === 0 ? String(check.stdout ?? "").trim() : "";
    if (!parseVersion(installed) || compareVersions(installed, latest) < 0) {
      throw new UpdateError(`npm finished, but the installed version is ${installed || "unknown"}; expected at least ${latest}.`, "update_verify_failed");
    }
  }
  return { updated: true, current, latest, channel: resolvedChannel, method: method.method, command: method.command };
}

export function isDaemonProcess(pidFile = PID_FILE) {
  try {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    return pid > 0 && pid === process.pid;
  } catch {
    return false;
  }
}

/** Ask a detached copy of the CLI to stop this daemon and start the new version. */
export function scheduleDaemonRestart({ bin = process.argv[1], spawnFn = spawn, env = process.env, delayMs = 800, host = null, port = null } = {}) {
  if (!bin) return false;
  const args = [bin, "restart", "--delay", String(delayMs)];
  if (host !== null && host !== undefined) args.push("--host", String(host));
  if (port !== null && port !== undefined) args.push("--port", String(port));
  try {
    const child = spawnFn(process.execPath, args, {
      detached: true, stdio: "ignore", env, windowsHide: true,
    });
    child?.unref?.();
    return true;
  } catch {
    return false;
  }
}
