// Version checks and explicit self-update for the global npm install.
import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_DIR, VERSION } from "./config.mjs";
import { openDb } from "./db.mjs";

export const REGISTRY_LATEST_URL = "https://registry.npmjs.org/muse-app/latest";
export const UPDATE_CACHE_KEY = "update_check_v1";
export const UPDATE_TTL_MS = 24 * 60 * 60 * 1000;
export const UPDATE_RETRY_MS = 6 * 60 * 60 * 1000;
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PID_FILE = join(DATA_DIR, "serve.pid");
const OUTPUT_LIMIT = 16_384;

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

export async function fetchLatestVersion({ fetchImpl = globalThis.fetch, timeoutMs = 2000 } = {}) {
  if (typeof fetchImpl !== "function") throw new UpdateError("Update checks require fetch().", "update_check_failed");
  let res;
  try {
    res = await fetchImpl(REGISTRY_LATEST_URL, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new UpdateError("Could not reach the npm registry to check for updates.", "update_check_failed");
  }
  if (!res.ok) throw new UpdateError(`npm registry returned HTTP ${res.status}.`, "update_check_failed");
  let data;
  try { data = await res.json(); } catch { throw new UpdateError("npm registry returned an unreadable response.", "update_check_failed"); }
  const latest = typeof data?.version === "string" ? data.version.trim().replace(/^v/, "") : "";
  if (!parseVersion(latest)) throw new UpdateError("npm registry did not return a valid version.", "update_check_failed");
  return latest;
}

export async function checkForUpdate({ current = VERSION, fetchImpl, timeoutMs } = {}) {
  const latest = await fetchLatestVersion({ fetchImpl, timeoutMs });
  return { current, latest, updateAvailable: compareVersions(latest, current) > 0 };
}

function readUpdateCache(db) {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(UPDATE_CACHE_KEY);
    if (!row?.value) return null;
    const value = JSON.parse(row.value);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return {
      latest: typeof value.latest === "string" && parseVersion(value.latest) ? value.latest : null,
      checkedAt: Number.isFinite(value.checkedAt) ? value.checkedAt : null,
      failedAt: Number.isFinite(value.failedAt) ? value.failedAt : null,
    };
  } catch {
    return null;
  }
}

function writeUpdateCache(db, state) {
  try {
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(UPDATE_CACHE_KEY, JSON.stringify(state));
  } catch { /* cache is best effort */ }
}

function updateStatus(current, cache, { disabled = false, error = null } = {}) {
  const latest = cache?.latest ?? null;
  return {
    current,
    latest,
    updateAvailable: Boolean(latest && parseVersion(current) && compareVersions(latest, current) > 0),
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
  ignoreDisabled = false,
  env = process.env,
  fetchImpl,
  timeoutMs,
} = {}) {
  const disabled = !ignoreDisabled && ["1", "true", "yes", "on"].includes(String(env.MUSE_APP_NO_UPDATE_CHECK ?? "").trim().toLowerCase());
  if (disabled) return updateStatus(current, null, { disabled: true });
  const database = db ?? openDb();
  const cached = readUpdateCache(database);
  if (!force && cached) {
    if (cached.latest && cached.checkedAt && now - cached.checkedAt < UPDATE_TTL_MS) return updateStatus(current, cached);
    if (cached.failedAt && now - cached.failedAt < UPDATE_RETRY_MS) return updateStatus(current, cached, { error: "npm registry check failed recently." });
  }
  try {
    const latest = await fetchLatestVersion({ fetchImpl, timeoutMs });
    const fresh = { latest, checkedAt: now, failedAt: null };
    writeUpdateCache(database, fresh);
    return updateStatus(current, fresh);
  } catch (error) {
    const failed = { latest: cached?.latest ?? null, checkedAt: cached?.checkedAt ?? null, failedAt: now };
    writeUpdateCache(database, failed);
    return updateStatus(current, failed, { error: error?.message ?? "Could not check for updates." });
  }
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
export async function detectInstallMethod({ packageRoot = PACKAGE_ROOT, spawnFn = spawn, env = process.env, npmCmd = npmCommand() } = {}) {
  const result = await spawnCollect(npmCmd, ["root", "-g"], { spawnFn, env, shell: process.platform === "win32" });
  const globalRoot = result.code === 0 ? String(result.stdout ?? "").trim() : "";
  const fallback = { method: "unknown", canSelfUpdate: false, command: "npm install -g muse-app@latest", reason: "Could not determine the global npm directory." };
  if (!globalRoot) return result.error?.code === "ENOENT"
    ? { ...fallback, reason: "npm was not found on PATH. Install the update manually: npm install -g muse-app@latest" }
    : fallback;
  const expected = resolve(globalRoot, "muse-app");
  let ownResolved = resolve(packageRoot);
  let expectedResolved = expected;
  try { ownResolved = realpathSync(packageRoot); } catch { /* keep resolved path */ }
  try { expectedResolved = realpathSync(expected); } catch { /* keep resolved path */ }
  if (ownResolved === expectedResolved) {
    return { method: "npm-global", canSelfUpdate: true, command: "npm install -g muse-app@latest" };
  }
  return {
    method: "local",
    canSelfUpdate: false,
    command: "npm install -g muse-app@latest",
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
} = {}) {
  if (!parseVersion(latest)) throw new UpdateError("The update target is not a valid version.", "update_invalid_version");
  if (compareVersions(latest, current) <= 0) return { updated: false, upToDate: true, current, latest };
  const method = installMethod ?? await detectInstallMethod({ spawnFn, env, npmCmd });
  if (!method?.canSelfUpdate) throw new UpdateError(method?.reason ?? "Self-update is not available for this install.", "update_unavailable");
  const result = await spawnCollect(npmCmd, ["install", "-g", "muse-app@latest"], {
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
  return { updated: true, current, latest, method: method.method, command: method.command };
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
