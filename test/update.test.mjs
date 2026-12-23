import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { startGateway } from "../src/gateway.mjs";
import { closeDb, openDb } from "../src/db.mjs";
import {
  checkForUpdate, compareVersions, detectInstallMethod, getUpdateStatus,
  scheduleDaemonRestart, UPDATE_RETRY_MS, UPDATE_TTL_MS, updatePackage,
} from "../src/update.mjs";

const fakeGateway = () => ({
  closed: false,
  async sendChat() { return { sessionId: "s1", messageId: "m1" }; },
  async history() { return []; },
  async deleteSession() { return true; },
  close() {},
});

const response = (value, ok = true, status = 200) => ({
  ok, status, json: async () => value,
});

function fakeSpawn(handler) {
  const calls = [];
  const spawnFn = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.unref = () => {};
    queueMicrotask(() => handler({ cmd, args, options, child }, calls.length));
    return child;
  };
  return { spawnFn, calls };
}

test("compareVersions handles numeric and prerelease ordering", () => {
  assert.equal(compareVersions("0.15.14", "0.15.13"), 1);
  assert.equal(compareVersions("v0.16.0", "0.15.99"), 1);
  assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  assert.equal(compareVersions("1.0.0-beta.1", "1.0.0"), -1);
  assert.equal(compareVersions("1.0.0-beta.2", "1.0.0-beta.10"), -1);
  assert.throws(() => compareVersions("latest", "1.0.0"), /Invalid version/);
});

test("checkForUpdate fetches and validates the latest npm version", async () => {
  let seen;
  const check = await checkForUpdate({
    current: "0.15.14",
    fetchImpl: async (url, init) => { seen = { url, init }; return response({ version: "0.15.15" }); },
  });
  assert.equal(seen.url, "https://registry.npmjs.org/muse-app/latest");
  assert.deepEqual(check, { current: "0.15.14", latest: "0.15.15", updateAvailable: true });
  await assert.rejects(() => checkForUpdate({ current: "1.0.0", fetchImpl: async () => response({ version: "bad" }) }), /valid version/);
  await assert.rejects(() => checkForUpdate({ current: "1.0.0", fetchImpl: async () => response({}, false, 503) }), /HTTP 503/);
});

test("getUpdateStatus caches success and failure per database and honors the opt-out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-update-"));
  const db = openDb(dir);
  try {
    let calls = 0;
    let failures = 0;
    let now = 1_000_000;
    const fetchOk = async () => { calls++; return response({ version: "9.9.9" }); };
    const fetchOffline = async () => { failures++; throw new Error("offline"); };
    const first = await getUpdateStatus({ current: "1.0.0", db, now, fetchImpl: fetchOk, env: {} });
    assert.equal(first.updateAvailable, true);
    assert.equal(first.latest, "9.9.9");
    assert.equal(first.checkedAt, new Date(now).toISOString());
    const cached = await getUpdateStatus({ current: "1.0.0", db, now: now + 1000, fetchImpl: fetchOffline, env: {} });
    assert.equal(cached.updateAvailable, true);
    assert.equal(calls, 1, "fresh cache avoids another registry request");
    assert.equal(failures, 0);

    now += UPDATE_TTL_MS + 1;
    const failed = await getUpdateStatus({ current: "1.0.0", db, now, fetchImpl: fetchOffline, env: {} });
    assert.equal(failed.latest, "9.9.9", "old latest survives a transient failure");
    assert.match(failed.error, /npm registry/);
    assert.equal(failures, 1);
    const retryCached = await getUpdateStatus({ current: "1.0.0", db, now: now + UPDATE_RETRY_MS - 1, fetchImpl: fetchOk, env: {} });
    assert.equal(calls, 1, "failed refresh is backed off");
    assert.equal(failures, 1);
    assert.equal(retryCached.latest, "9.9.9");

    const disabled = await getUpdateStatus({ current: "1.0.0", db, fetchImpl: fetchOk, env: { MUSE_APP_NO_UPDATE_CHECK: "1" } });
    assert.equal(disabled.disabled, true);
    assert.equal(disabled.latest, null);
    assert.equal(calls, 1, "disabled checks do not call the registry");
  } finally {
    closeDb(dir);
  }
});

test("detectInstallMethod distinguishes global npm from a source checkout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-update-"));
  const globalRoot = join(dir, "node_modules");
  const globalPackage = join(globalRoot, "muse-app");
  mkdirSync(globalPackage, { recursive: true });
  const npmRoot = fakeSpawn(({ child }) => { child.stdout.end(`${globalRoot}\n`); child.emit("close", 0); });
  assert.deepEqual(
    await detectInstallMethod({ packageRoot: globalPackage, spawnFn: npmRoot.spawnFn, env: {} }),
    { method: "npm-global", canSelfUpdate: true, command: "npm install -g muse-app@latest" },
  );
  const localPackage = join(dir, "checkout");
  mkdirSync(localPackage, { recursive: true });
  const local = await detectInstallMethod({ packageRoot: localPackage, spawnFn: npmRoot.spawnFn, env: {} });
  assert.equal(local.method, "local");
  assert.equal(local.canSelfUpdate, false);
  assert.match(local.reason, /local checkout/);
});

test("updatePackage installs, verifies, and refuses source checkouts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-update-"));
  const pkg = join(dir, "pkg");
  mkdirSync(pkg, { recursive: true });
  const runner = fakeSpawn(({ cmd, args, child }) => {
    if (args[0] === "install") { child.stdout.end("added 1 package\n"); child.emit("close", 0); return; }
    if (args.at(-1) === "--version") { child.stdout.end("9.9.9\n"); child.emit("close", 0); return; }
    child.stderr.end(`unexpected ${cmd} ${args.join(" ")}\n`); child.emit("close", 1);
  });
  const result = await updatePackage({
    current: "1.0.0", latest: "9.9.9", spawnFn: runner.spawnFn, env: {},
    installMethod: { method: "npm-global", canSelfUpdate: true, command: "npm install -g muse-app@latest" },
    packageRoot: pkg,
  });
  assert.equal(result.updated, true);
  assert.deepEqual(runner.calls[0].args, ["install", "-g", "muse-app@latest"]);
  assert.equal(runner.calls[1].args.at(-1), "--version");

  const upToDate = await updatePackage({ current: "9.9.9", latest: "9.9.9", spawnFn: runner.spawnFn, env: {} });
  assert.equal(upToDate.upToDate, true);
  await assert.rejects(() => updatePackage({
    current: "1.0.0", latest: "2.0.0", spawnFn: runner.spawnFn, env: {},
    installMethod: { method: "local", canSelfUpdate: false, reason: "local checkout" },
  }), (error) => error.code === "update_unavailable");

  const failing = fakeSpawn(({ child }) => { child.stderr.end("EACCES: permission denied\n"); child.emit("close", 1); });
  await assert.rejects(() => updatePackage({
    current: "1.0.0", latest: "2.0.0", spawnFn: failing.spawnFn, env: {},
    installMethod: { method: "npm-global", canSelfUpdate: true, command: "npm install -g muse-app@latest" },
    verify: false,
  }), /npm install failed \(exit 1\)[\s\S]*EACCES/);
});

test("scheduleDaemonRestart launches a detached delayed restart", () => {
  const runner = fakeSpawn(({ child }) => child.emit("close", 0));
  assert.equal(scheduleDaemonRestart({ bin: "/tmp/muse-app.mjs", spawnFn: runner.spawnFn, env: {} }), true);
  assert.equal(runner.calls[0].cmd, process.execPath);
  assert.deepEqual(runner.calls[0].args, ["/tmp/muse-app.mjs", "restart", "--delay", "800"]);
  assert.equal(runner.calls[0].options.detached, true);
  assert.equal(scheduleDaemonRestart({ bin: "/tmp/muse-app.mjs", spawnFn: runner.spawnFn, env: {}, host: "0.0.0.0", port: 18765 }), true);
  assert.deepEqual(runner.calls[1].args.slice(-4), ["--host", "0.0.0.0", "--port", "18765"]);
  assert.equal(scheduleDaemonRestart({ bin: "", spawnFn: runner.spawnFn, env: {} }), false);
});

test("admin update API is local-only and uses the shared update path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-update-gateway-"));
  const db = openDb(dir);
  const status = { current: "1.0.0", latest: "2.0.0", updateAvailable: true, checkedAt: new Date().toISOString(), disabled: false, error: null };
  let installedWith = null;
  let restarted = 0;
  const serverInfo = await startGateway({
    port: 0, host: "127.0.0.1", apiKey: "", adminKey: "adm", db, threadCache: null,
    getGateway: async () => fakeGateway(),
    getUpdateStatus: async () => status,
    detectInstallMethod: async () => ({ method: "npm-global", canSelfUpdate: true, command: "npm install -g muse-app@latest" }),
    updatePackage: async (opts) => { installedWith = opts; return { updated: true, current: opts.current, latest: opts.latest }; },
    scheduleDaemonRestart: () => { restarted++; return true; },
  });
  const headers = { Authorization: "Bearer adm", "Content-Type": "application/json" };
  try {
    const info = await fetch(`${serverInfo.url}/admin/update`, { headers });
    assert.equal(info.status, 200);
    const infoBody = await info.json();
    assert.equal(infoBody.updateAvailable, true);
    assert.equal(infoBody.local, true);
    assert.equal(infoBody.install.canSelfUpdate, true);

    const before = await fetch(`${serverInfo.url}/admin/update`, { method: "POST", headers, body: "{}" });
    assert.equal(before.status, 200);
    const result = await before.json();
    assert.equal(result.updated, true);
    assert.equal(result.restartScheduled, true);
    assert.deepEqual(installedWith, { current: "1.0.0", latest: "2.0.0" });
    assert.equal(restarted, 1);
  } finally {
    await new Promise((resolve) => serverInfo.server.close(resolve));
  }

  const remote = await startGateway({
    port: 0, host: "0.0.0.0", apiKey: "", adminKey: "adm", db, threadCache: null,
    getGateway: async () => fakeGateway(),
    getUpdateStatus: async () => status,
    updatePackage: async () => { throw new Error("should not run"); },
  });
  try {
    const res = await fetch(`http://127.0.0.1:${remote.port}/admin/update`, { method: "POST", headers, body: "{}" });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "local_update_required");
  } finally {
    await new Promise((resolve) => remote.server.close(resolve));
    closeDb(dir);
  }
});
