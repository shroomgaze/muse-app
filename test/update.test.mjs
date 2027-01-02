import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { startGateway } from "../src/gateway.mjs";
import { closeDb, openDb } from "../src/db.mjs";
import {
  checkForUpdate, compareVersions, detectInstallMethod, fetchLatestVersion, getUpdateStatus, readInstalledVersion,
  resolveUpdateChannel, scheduleDaemonRestart, UPDATE_RETRY_MS, UPDATE_TIMEOUT_MS, UPDATE_TTL_MS, updatePackage, versionRestartStatus,
} from "../src/update.mjs";

const fakeGateway = () => ({
  closed: false,
  async sendChat() { return { sessionId: "s1", messageId: "m1" }; },
  async history() { return []; },
  async deleteSession() { return true; },
  close() {},
});

const response = (value, ok = true, status = 200) => ({
  ok, status,
  headers: new Headers({ "content-length": String(Buffer.byteLength(JSON.stringify(value))) }),
  json: async () => value,
});
const packageResponse = (value, ok = true, status = 200) => response({ name: "muse-app", ...value }, ok, status);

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
    env: {},
    fetchImpl: async (url, init) => { seen = { url, init }; return packageResponse({ version: "0.15.15" }); },
  });
  assert.equal(seen.url, "https://registry.npmjs.org/muse-app/latest");
  assert.equal(seen.init.credentials, "omit");
  assert.equal(seen.init.redirect, "error");
  assert.deepEqual(check, { current: "0.15.14", latest: "0.15.15", channel: "latest", updateAvailable: true });
  await assert.rejects(() => checkForUpdate({ current: "1.0.0", fetchImpl: async () => packageResponse({ version: "bad" }) }), /valid version/);
  await assert.rejects(() => checkForUpdate({ current: "1.0.0", fetchImpl: async () => packageResponse({}, false, 503) }), /HTTP 503/);
  await assert.rejects(() => checkForUpdate({ current: "1.0.0", fetchImpl: async () => response({ name: "other-package", version: "2.0.0" }) }), /unexpected package/);
  const tooLarge = new Response(JSON.stringify({ name: "muse-app", version: "2.0.0" }), {
    headers: { "content-length": "1000000" },
  });
  await assert.rejects(() => checkForUpdate({ current: "1.0.0", fetchImpl: async () => tooLarge }), /response is too large/);
});

test("update channel follows prerelease versions and MUSE_APP_UPDATE_CHANNEL", async () => {
  assert.equal(resolveUpdateChannel({ current: "0.15.16-dev.1", env: {} }), "dev");
  assert.equal(resolveUpdateChannel({ current: "0.15.16", env: {} }), "latest");
  assert.equal(resolveUpdateChannel({ current: "0.15.16", env: { MUSE_APP_UPDATE_CHANNEL: "dev" } }), "dev");
  assert.equal(resolveUpdateChannel({ current: "0.15.16-dev.1", env: { MUSE_APP_UPDATE_CHANNEL: "latest" } }), "latest");
  assert.throws(() => resolveUpdateChannel({ current: "0.15.16", env: { MUSE_APP_UPDATE_CHANNEL: "nightly" } }), (error) => error.code === "update_invalid_channel");

  let seenUrl;
  const devCheck = await checkForUpdate({
    current: "0.15.16",
    env: { MUSE_APP_UPDATE_CHANNEL: "dev" },
    fetchImpl: async (url) => { seenUrl = url; return packageResponse({ version: "0.15.17-dev.1" }); },
  });
  assert.equal(seenUrl, "https://registry.npmjs.org/muse-app/dev");
  assert.equal(devCheck.channel, "dev");
  assert.equal(devCheck.updateAvailable, true);

  const prerelease = await checkForUpdate({
    current: "0.15.16-dev.1",
    env: {},
    fetchImpl: async (url) => { seenUrl = url; return packageResponse({ version: "0.15.16-dev.2" }); }
  });
  assert.equal(seenUrl, "https://registry.npmjs.org/muse-app/dev");
  assert.equal(prerelease.updateAvailable, true);
});

test("getUpdateStatus coalesces concurrent checks per database and channel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-update-flight-"));
  const db = openDb(dir);
  try {
    let calls = 0;
    let release;
    const fetchImpl = () => {
      calls++;
      return new Promise((resolve) => { release = () => resolve(packageResponse({ version: "2.0.0" })); });
    };
    const first = getUpdateStatus({ current: "1.0.0", db, now: 12345, env: {}, fetchImpl });
    const second = getUpdateStatus({ current: "1.0.0", db, now: 12346, env: {}, fetchImpl });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.latest, "2.0.0");
    assert.equal(b.latest, "2.0.0");
  } finally {
    closeDb(dir);
  }
});

test("getUpdateStatus caches success and failure per database and honors the opt-out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-update-"));
  const db = openDb(dir);
  try {
    let calls = 0;
    let failures = 0;
    let now = 1_000_000;
    const fetchOk = async () => { calls++; return packageResponse({ version: "9.9.9" }); };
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
    assert.equal(failures, 2, "one cold retry before giving up");
    const retryCached = await getUpdateStatus({ current: "1.0.0", db, now: now + UPDATE_RETRY_MS - 1, fetchImpl: fetchOk, env: {} });
    assert.equal(calls, 1, "failed refresh is backed off");
    assert.equal(failures, 2);
    assert.match(retryCached.error, /npm registry/, "cached failure keeps its reason");
    assert.equal(retryCached.latest, "9.9.9");

    const disabled = await getUpdateStatus({ current: "1.0.0", db, fetchImpl: fetchOk, env: { MUSE_APP_NO_UPDATE_CHECK: "1" } });
    assert.equal(disabled.disabled, true);
    assert.equal(disabled.latest, null);
    assert.equal(calls, 1, "disabled checks do not call the registry");

    const dev = await getUpdateStatus({
      current: "1.0.0", db, now, env: { MUSE_APP_UPDATE_CHANNEL: "dev" },
      fetchImpl: async (url) => { assert.match(url, /\/muse-app\/dev$/); return packageResponse({ version: "2.0.0-dev.1" }); },
    });
    assert.equal(dev.channel, "dev");
    assert.equal(dev.latest, "2.0.0-dev.1");
    const stableAgain = await getUpdateStatus({ current: "1.0.0", db, now, env: {}, fetchImpl: fetchOffline });
    assert.equal(stableAgain.channel, "latest");
    assert.equal(stableAgain.latest, "9.9.9", "channel caches are separate");
  } finally {
    closeDb(dir);
  }
});

test("fetchLatestVersion retries once and allows slow registries", async () => {
  assert.ok(UPDATE_TIMEOUT_MS >= 10_000, "cold registry round trips exceed 2s from far regions");
  let attempts = 0;
  const flaky = async () => {
    attempts++;
    if (attempts === 1) throw new Error("timeout");
    return packageResponse({ version: "3.2.1" });
  };
  assert.equal(await fetchLatestVersion({ fetchImpl: flaky }), "3.2.1");
  assert.equal(attempts, 2);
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

  const dev = await detectInstallMethod({ packageRoot: globalPackage, spawnFn: npmRoot.spawnFn, env: {}, channel: "dev" });
  assert.equal(dev.command, "npm install -g muse-app@dev");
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

  const devRunner = fakeSpawn(({ args, child }) => {
    if (args[0] === "install") { child.emit("close", 0); return; }
    child.stdout.end("9.9.9-dev.1\n"); child.emit("close", 0);
  });
  const devResult = await updatePackage({
    current: "1.0.0", latest: "9.9.9-dev.1", channel: "dev",
    spawnFn: devRunner.spawnFn, env: {},
    installMethod: { method: "npm-global", canSelfUpdate: true, command: "npm install -g muse-app@dev" },
    packageRoot: pkg,
  });
  assert.equal(devResult.updated, true);
  assert.equal(devResult.channel, "dev");
  assert.deepEqual(devRunner.calls[0].args, ["install", "-g", "muse-app@dev"]);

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
    getInstalledVersion: () => "1.0.0",
    isDaemonProcess: () => true,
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

test("installed version is read fresh from disk and drives restart detection", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-installed-version-"));
  assert.equal(readInstalledVersion({ packageRoot: dir }), null);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "v1.2.3-dev.1" }));
  assert.equal(readInstalledVersion({ packageRoot: dir }), "1.2.3-dev.1");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.2.4" }));
  assert.equal(readInstalledVersion({ packageRoot: dir }), "1.2.4");
  writeFileSync(join(dir, "package.json"), "{not json");
  assert.equal(readInstalledVersion({ packageRoot: dir }), null);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "banana" }));
  assert.equal(readInstalledVersion({ packageRoot: dir }), null);

  assert.deepEqual(
    versionRestartStatus({ runningVersion: "1.2.3", installedVersion: "1.2.4" }),
    { runningVersion: "1.2.3", installedVersion: "1.2.4", restartRequired: true },
  );
  assert.equal(versionRestartStatus({ runningVersion: "1.2.4", installedVersion: "1.2.4" }).restartRequired, false);
  assert.equal(versionRestartStatus({ runningVersion: "1.2.4", installedVersion: null }).restartRequired, false);
});

test("stale gateway reports restart-required and restarts without reinstalling", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-stale-gateway-"));
  const db = openDb(dir);
  const status = { current: "0.0.1", latest: "9.9.9", updateAvailable: true, checkedAt: new Date().toISOString(), disabled: false, error: null };
  let daemon = true;
  let restarted = 0;
  const options = {
    apiKey: "", adminKey: "adm", db, threadCache: null,
    getGateway: async () => fakeGateway(),
    getUpdateStatus: async () => status,
    getInstalledVersion: () => "9.9.9",
    isDaemonProcess: () => daemon,
    updatePackage: async () => { throw new Error("should not reinstall"); },
    scheduleDaemonRestart: () => { restarted++; return true; },
  };
  const headers = { Authorization: "Bearer adm", "Content-Type": "application/json" };
  const local = await startGateway({ ...options, port: 0, host: "127.0.0.1" });
  try {
    const info = await (await fetch(`${local.url}/admin/update`, { headers })).json();
    assert.equal(info.installedVersion, "9.9.9");
    assert.equal(info.runningVersion, info.current);
    assert.notEqual(info.current, "9.9.9");
    assert.equal(info.updateAvailable, false);
    assert.equal(info.restartRequired, true);
    assert.equal(info.status, "restart-required");
    assert.equal(info.canRestart, true);

    const update = await (await fetch(`${local.url}/admin/update`, { method: "POST", headers, body: "{}" })).json();
    assert.equal(update.updated, false);
    assert.equal(update.upToDate, false);
    assert.equal(update.restartRequired, true);
    assert.equal(update.canRestart, true);
    assert.equal(restarted, 0);

    daemon = false;
    const foreground = await fetch(`${local.url}/admin/restart`, { method: "POST", headers, body: "{}" });
    assert.equal(foreground.status, 409);
    assert.equal((await foreground.json()).error.code, "restart_unavailable");
    assert.equal(restarted, 0);

    daemon = true;
    const restart = await fetch(`${local.url}/admin/restart`, { method: "POST", headers, body: "{}" });
    assert.equal(restart.status, 200);
    const restartBody = await restart.json();
    assert.equal(restartBody.restartScheduled, true);
    assert.equal(restartBody.installedVersion, "9.9.9");
    assert.equal(restarted, 1);
  } finally {
    await new Promise((resolve) => local.server.close(resolve));
  }

  const remote = await startGateway({ ...options, port: 0, host: "0.0.0.0" });
  try {
    const res = await fetch(`http://127.0.0.1:${remote.port}/admin/restart`, { method: "POST", headers, body: "{}" });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error.code, "local_restart_required");
    assert.equal(restarted, 1);
  } finally {
    await new Promise((resolve) => remote.server.close(resolve));
    closeDb(dir);
  }
});
