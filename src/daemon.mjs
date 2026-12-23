// Background server management: detached spawn, pid file, log file.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, DEFAULT_MODEL, VERSION } from "./config.mjs";
import { sleep } from "./core/link.mjs";
import { done, step } from "./progress.mjs";
import { getUpdateStatus } from "./update.mjs";

export const PID_FILE = join(DATA_DIR, "serve.pid");
export const LOG_FILE = join(DATA_DIR, "serve.log");

export function readPid() {
  try {
    const pid = Number(readFileSync(PID_FILE, "utf8").trim());
    return pid > 0 ? pid : null;
  } catch { return null; }
}

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const hostOf = (flags) => flags.host ?? process.env.MUSE_APP_HOST ?? "127.0.0.1";
const portOf = (flags) => flags.port ?? process.env.MUSE_APP_PORT ?? 18765;
const dashboardUrl = (flags) => `http://${hostOf(flags)}:${portOf(flags)}/admin`;

/** Open a local URL without shell interpolation; failure is non-fatal. */
export function openDashboard(url = "http://127.0.0.1:18765/admin", spawnFn = spawn) {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawnFn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on?.("error", () => {});
    child.unref?.();
    return true;
  } catch { return false; }
}

export async function serveBackground(flags = {}, { quiet = false, args: spawnArgs = null } = {}) {
  const url = `http://${hostOf(flags)}:${portOf(flags)}`;
  const existing = readPid();
  if (pidAlive(existing)) {
    if (!quiet) process.stdout.write(
      `muse-app is already running in the background (pid ${existing}).\n` +
      `  Gateway    ${url}/v1\n  Dashboard  ${url}/admin\n  Stop it with: muse-app stop\n`);
    if (flags.openDashboard && !quiet) openDashboard(dashboardUrl(flags));
    return;
  }
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const logFd = openSync(LOG_FILE, "a", 0o600);
  const args = spawnArgs ? [...spawnArgs] : process.argv.slice(2).filter((a) => a !== "--background" && a !== "--daemon" && a !== "-d");
  if (!args.length) args.push("serve");
  else if (args[0] === "restart" || args[0] === "update") args[0] = "serve";
  const child = spawn(process.execPath, [process.argv[1], ...args], {
    detached: true, stdio: ["ignore", logFd, logFd], env: process.env,
  });
  closeSync(logFd);
  writeFileSync(PID_FILE, `${child.pid}\n`, { mode: 0o600 });
  child.unref();
  const up = await step("Starting gateway", async () => {
    for (let i = 0; i < 50; i++) {
      if (!pidAlive(child.pid)) return false;
      try {
        const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(500) });
        if (res.ok) return true;
      } catch { /* not up yet */ }
      await sleep(200);
    }
    return false;
  }, { quiet });
  if (up) {
    if (!quiet) process.stdout.write([
      `muse-app ${VERSION} running in the background (pid ${child.pid})`,
      "",
      `  Gateway    ${url}/v1  (OpenAI-compatible, model ${DEFAULT_MODEL})`,
      `  Dashboard  ${url}/admin  (password: admin until changed in Settings)`,
      "  Setup      Connect your Muse account, then select a harness integration.",
      `  Logs       ${LOG_FILE}  (muse-app logs)`,
      "",
      "  Stop: muse-app stop   Restart: muse-app restart   Status: muse-app status",
      "",
    ].join("\n"));
    if (flags.openDashboard && !quiet) openDashboard(dashboardUrl(flags));
    return;
  }
  try { unlinkSync(PID_FILE); } catch { /* ignore */ }
  throw new Error(`Background server did not come up. Check the log: muse-app logs (${LOG_FILE})`);
}

export async function daemonRestart(flags = {}, { quiet = false, args = null } = {}) {
  await daemonStop({ quiet });
  await serveBackground(flags, { quiet, args });
}

export async function daemonStatus() {
  const pid = readPid();
  if (pidAlive(pid)) {
    done(`muse-app is running in the background (pid ${pid})`); process.stdout.write(`  Logs  ${LOG_FILE}\n  Stop  muse-app stop\n`);
  } else {
    process.stdout.write("muse-app is not running in the background. Start it with: muse-app serve --background\n");
  }
  try {
    const update = await getUpdateStatus({});
    if (update.updateAvailable) {
      process.stdout.write(`  Update  v${update.latest} available (current v${update.current}) — run: muse-app update\n`);
    }
  } catch { /* update check is non-fatal */ }
}

export async function daemonStop({ quiet = false } = {}) {
  const pid = readPid();
  if (!pidAlive(pid)) { if (!quiet) process.stdout.write("No background server is running.\n"); return; }
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 50 && pidAlive(pid); i++) await sleep(100);
  try { unlinkSync(PID_FILE); } catch { /* ignore */ }
  if (pidAlive(pid)) { if (!quiet) process.stdout.write(`Sent SIGTERM to pid ${pid}; still shutting down.\n`); }
  else if (!quiet) done(`Stopped muse-app (pid ${pid})`);
}

export function daemonLogs(flags) {
  if (!existsSync(LOG_FILE)) {
    process.stdout.write("No log yet. Start the background server: muse-app serve --background\n");
    return;
  }
  const lines = readFileSync(LOG_FILE, "utf8").split("\n");
  const n = Number(flags.lines ?? 50) || 50;
  process.stdout.write(lines.slice(-n).join("\n"));
  if (lines.at(-1)) process.stdout.write("\n");
}
