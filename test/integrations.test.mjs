import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectIntegration, inspectIntegrations, uninstallIntegration, updateIntegration, withIntegrationUpdates } from "../src/integrations.mjs";
import { startGateway } from "../src/gateway.mjs";
import { openDb } from "../src/db.mjs";

function executable(dir, name) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n");
  chmodSync(file, 0o755);
  return file;
}

test("integration checks resolve installed commands to executable files", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-agent-check-"));
  const pi = executable(dir, "pi");
  const result = inspectIntegrations({ env: { PATH: dir, HOME: dir }, cwd: dir });
  assert.deepEqual(result.map((item) => item.id), ["pi", "opencode", "antigravity"]);
  const piResult = inspectIntegration("pi", { env: { PATH: dir, HOME: dir }, cwd: dir });
  assert.equal(piResult.id, "pi"); assert.equal(piResult.command, "pi");
  assert.equal(piResult.found, true); assert.equal(piResult.safe, true);
  assert.equal(piResult.path.endsWith("/pi"), true);
  assert.equal(piResult.installed, false);
  const settingsPath = join(dir, ".pi", "agent", "settings.json");
  mkdirSync(join(dir, ".pi", "agent"), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({ packages: ["git:github.com/shroomgaze/muse-app"] }));
  assert.equal(inspectIntegration("pi", { env: { PATH: dir, HOME: dir }, cwd: dir }).installed, true);
  writeFileSync(settingsPath, JSON.stringify({ packages: ["npm:pi-muse-app@dev"] }));
  const npmPi = inspectIntegration("pi", { env: { PATH: dir, HOME: dir }, cwd: dir });
  assert.equal(npmPi.installed, true);
  assert.equal(npmPi.installSource, "npm:pi-muse-app@dev");
  assert.equal(inspectIntegration("opencode", { env: { PATH: dir, HOME: dir } }).found, false);
  const userBin = join(dir, ".opencode", "bin");
  const opencodePath = executable(userBin, "opencode");
  const opencode = inspectIntegration("opencode", { env: { PATH: "/usr/bin", HOME: dir } });
  assert.equal(opencode.found, true);
  assert.equal(opencode.safe, true);
  assert.equal(opencode.path.endsWith("/.opencode/bin/opencode"), true);
  assert.equal(opencode.installed, false);
  assert.ok(opencodePath.endsWith("opencode"));
  const configDir = join(dir, ".config", "opencode");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify({ plugins: ["/muse-app/extensions/opencode"] }));
  assert.equal(inspectIntegration("opencode", { env: { PATH: "/usr/bin", HOME: dir } }).installed, true);
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify({ plugins: ["opencode-muse-app@dev"] }));
  const npmOpenCode = inspectIntegration("opencode", { env: { PATH: "/usr/bin", HOME: dir } });
  assert.equal(npmOpenCode.installed, true);
  assert.equal(npmOpenCode.installSource, "opencode-muse-app@dev");
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify({ providers: { "muse-app": { package: "file:///muse-app/extensions/opencode/index.mjs" } } }));
  assert.equal(inspectIntegration("opencode", { env: { PATH: "/usr/bin", HOME: dir } }).installed, true);
  const jsoncPath = join(configDir, "opencode.jsonc");
  writeFileSync(jsoncPath, '{\n  "plugins": [\n    "opencode-muse-app"\n  ]\n}\n');
  assert.equal(inspectIntegration("opencode", { env: { PATH: "/usr/bin", HOME: dir } }).installed, true);
  writeFileSync(jsoncPath, '{\n  "providers": {\n    "muse-app": {\n      "package": "opencode-muse-app"\n    }\n  }\n}\n');
  assert.equal(inspectIntegration("opencode", { env: { PATH: "/usr/bin", HOME: dir } }).installed, true);
  assert.throws(() => inspectIntegration("unknown"), /Unknown integration/);
});

test("integration uninstall invokes each host's native removal command", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-agent-uninstall-"));
  const piPath = executable(dir, "pi");
  executable(dir, "opencode");
  const configDir = join(dir, ".config", "opencode");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify({ plugins: ["opencode-muse-app@dev"] }));
  const settingsDir = join(dir, ".pi", "agent");
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-muse-app@dev"] }));
  const calls = [];
  const spawnFn = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", 0));
    return child;
  };
  mkdirSync(join(dir, ".pi"), { recursive: true });
  writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ packages: ["git:github.com/shroomgaze/muse-app"] }));
  await uninstallIntegration("pi", { env: { PATH: dir, HOME: dir }, cwd: dir, spawnFn });
  await uninstallIntegration("opencode", { env: { PATH: dir, HOME: dir }, cwd: dir, spawnFn });
  assert.deepEqual(calls, [
    { command: "pi", args: ["remove", "npm:pi-muse-app@dev"] },
    { command: "pi", args: ["remove", "git:github.com/shroomgaze/muse-app", "-l"] },
    { command: "opencode", args: ["plugin", "remove", "opencode-muse-app@dev"] },
  ]);
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify({}));
  writeFileSync(join(configDir, "opencode.jsonc"), JSON.stringify({ providers: { "muse-app": { package: "x" } } }));
  await assert.rejects(
    uninstallIntegration("opencode", { env: { PATH: dir, HOME: dir }, cwd: dir, spawnFn }),
    /legacy muse-app provider config/,
  );
  assert.equal(piPath.endsWith("/pi"), true);
});


test("integration checks report installed versions and update availability", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-agent-version-"));
  executable(dir, "pi"); executable(dir, "opencode");
  const agy = join(dir, "agy");
  writeFileSync(agy, `#!/bin/sh\necho '[{"name":"agy-muse-app","enabled":true,"version":"0.15.21","path":"${dir}/agy-plugin"}]'\n`);
  chmodSync(agy, 0o755);
  const settingsDir = join(dir, ".pi", "agent");
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-muse-app@dev"] }));
  const piPkg = join(settingsDir, "npm", "node_modules", "pi-muse-app");
  mkdirSync(piPkg, { recursive: true });
  writeFileSync(join(piPkg, "package.json"), JSON.stringify({ name: "pi-muse-app", version: "0.17.0" }));
  const configDir = join(dir, ".config", "opencode");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify({ plugins: ["opencode-muse-app@dev"] }));
  for (const [stamp, version, when] of [["111", "0.15.20", new Date("2026-12-23T00:00:00Z")], ["222", "0.16.4", new Date("2026-12-24T00:00:00Z")]]) {
    const cachePkg = join(dir, ".cache", "opencode", "npm", "opencode-muse-app@dev", stamp, "node_modules", "opencode-muse-app");
    mkdirSync(cachePkg, { recursive: true });
    writeFileSync(join(cachePkg, "package.json"), JSON.stringify({ name: "opencode-muse-app", version }));
    utimesSync(cachePkg, when, when);
  }
  const env = { PATH: dir, HOME: dir };
  const checked = withIntegrationUpdates(inspectIntegrations({ env, cwd: dir }), { latestVersion: "0.17.8", channel: "dev" });
  const byId = Object.fromEntries(checked.map((item) => [item.id, item]));
  assert.equal(byId.pi.installedVersion, "0.17.0");
  assert.equal(byId.pi.installKind, "npm");
  assert.equal(byId.pi.installChannel, "dev"); // from npm:pi-muse-app@dev
  assert.equal(byId.pi.updateAvailable, true);
  assert.equal(byId.opencode.installedVersion, "0.16.4"); // newest cache generation wins
  assert.equal(byId.opencode.installChannel, "dev");
  assert.equal(byId.opencode.updateAvailable, true);
  assert.equal(byId.antigravity.installedVersion, "0.15.21");
  assert.equal(byId.antigravity.installKind, "bundle");
  assert.equal(byId.antigravity.installChannel, null); // no dist-tag: gateway channel
  assert.equal(byId.antigravity.updateAvailable, true);
  // Each copy compares against its own channel, not the gateway's: with
  // latest ahead but dev current, the @dev copies get no offer while the
  // bundle (gateway channel) does.
  const split = withIntegrationUpdates(checked, { versions: { latest: "9.9.9", dev: "0.16.4" }, channel: "latest" });
  const splitById = Object.fromEntries(split.map((item) => [item.id, item]));
  assert.equal(splitById.pi.channel, "dev");
  assert.equal(splitById.pi.latestVersion, "0.16.4");
  assert.equal(splitById.pi.updateAvailable, false);
  assert.equal(splitById.opencode.updateAvailable, false);
  assert.equal(splitById.antigravity.channel, "latest");
  assert.equal(splitById.antigravity.updateAvailable, true);
  // Current versions and unknown channel versions never offer an update.
  assert.equal(withIntegrationUpdates(checked, { latestVersion: "0.16.4" }).find((i) => i.id === "opencode").updateAvailable, false);
  assert.equal(withIntegrationUpdates(checked, {}).every((i) => i.updateAvailable === false), true);
  // Local/git installs are reported but never offered an in-place update.
  writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ packages: ["git:github.com/shroomgaze/muse-app"] }));
  const gitPi = withIntegrationUpdates([inspectIntegration("pi", { env, cwd: dir })], { latestVersion: "9.9.9" })[0];
  assert.equal(gitPi.installKind, "git");
  assert.equal(gitPi.canUpdate, false);
  assert.equal(gitPi.updateAvailable, false);
  await assert.rejects(updateIntegration("pi", { env, cwd: dir, log: () => {} }), /cannot be updated here/);
  // Updating reinstalls the channel build through the host's own command.
  writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-muse-app@dev"] }));
  const calls = [];
  const spawnFn = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", 0));
    return child;
  };
  // No explicit channel: the @dev install spec decides, not the gateway.
  const result = await updateIntegration("pi", { env, cwd: dir, spawnFn, log: () => {} });
  assert.deepEqual(calls, [{ command: "pi", args: ["install", "npm:pi-muse-app@dev"] }]);
  assert.equal(result.fromVersion, "0.17.0");
  assert.equal(result.channel, "dev");
  // OpenCode update removes the configured entry before re-adding:
  // `plugin add` alone no-ops on an already-configured plugin and the
  // cached build never refreshes.
  calls.length = 0;
  const ocResult = await updateIntegration("opencode", { env, cwd: dir, spawnFn, log: () => {} });
  assert.deepEqual(calls, [
    { command: "opencode", args: ["plugin", "remove", "opencode-muse-app@dev"] },
    { command: "opencode", args: ["plugin", "add", "opencode-muse-app@dev"] },
  ]);
  assert.equal(ocResult.fromVersion, "0.16.4");
  assert.equal(ocResult.channel, "dev");
  // The cached generations are cleared too, or the re-add reuses them
  // while OpenCode's background service is running.
  assert.equal(existsSync(join(dir, ".cache/opencode/npm/opencode-muse-app@dev")), false);
});

test("integration API lists local agents and blocks remote install attempts", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "muse-agent-api-")));
  const statusCalls = [];
  const server = await startGateway({ host: "0.0.0.0", port: 0, adminKey: "test-admin", db, threadCache: null, getGateway: async () => ({ close() {} }), getUpdateStatus: async (opts = {}) => { statusCalls.push(opts); return { latest: "9.9.9", channel: opts.channel ?? "latest" }; } });
  try {
    const headers = { Authorization: "Bearer test-admin" };
    const checked = await fetch(`${server.url}/admin/api/integrations`, { headers });
    assert.equal(checked.status, 200);
    const data = (await checked.json()).data;
    assert.deepEqual(data.map((item) => item.id), ["pi", "opencode", "antigravity"]);
    assert.equal(data[0].packageName, "pi-muse-app");
    assert.equal("installedVersion" in data[0], true);
    assert.equal("updateAvailable" in data[0], true);
    // A normal Connect load must not pin itself to an arbitrarily old
    // cached channel version: it goes through the TTL check (no cacheOnly),
    // which is what hid a real @dev extension update behind a stale cache.
    assert.equal(statusCalls.length > 0, true);
    assert.equal(statusCalls.every((opts) => !opts.cacheOnly && !opts.force), true);
    const installed = await fetch(`${server.url}/admin/api/integrations/opencode/install`, { method: "POST", headers });
    assert.equal(installed.status, 403);
    assert.equal((await installed.json()).error.code, "local_install_required");
    const uninstalled = await fetch(`${server.url}/admin/api/integrations/opencode/uninstall`, { method: "POST", headers });
    assert.equal(uninstalled.status, 403);
    assert.equal((await uninstalled.json()).error.code, "local_install_required");
    const updated = await fetch(`${server.url}/admin/api/integrations/opencode/update`, { method: "POST", headers });
    assert.equal(updated.status, 403);
    assert.equal((await updated.json()).error.code, "local_install_required");
  } finally { await new Promise((resolve) => server.server.close(resolve)); }
});

test("dashboard serves bundled agent logos with same-origin CSP", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "muse-agent-assets-")));
  const server = await startGateway({ host: "127.0.0.1", port: 0, db, threadCache: null, getGateway: async () => ({ close() {} }) });
  try {
    const page = await fetch(`${server.url}/admin`);
    const html = await page.clone().text();
    assert.match(html, /data-agent-update="pi"/);
    assert.match(html, /data-agent-update="opencode"/);
    assert.match(html, /data-agent-update="antigravity"/);
    assert.match(html, /Update to v/);
    assert.equal(html.includes("/update"), true);
    assert.match(page.headers.get("content-security-policy"), /img-src data: 'self'/);
    const svg = await fetch(`${server.url}/admin/assets/pi-logo.svg`);
    assert.equal(svg.status, 200);
    assert.match(svg.headers.get("content-type"), /image\/svg\+xml/);
    assert.match(await svg.text(), /<svg/);
    const png = await fetch(`${server.url}/admin/assets/antigravity-logo.png`);
    assert.equal(png.status, 200);
    assert.match(png.headers.get("content-type"), /image\/png/);
  } finally { await new Promise((resolve) => server.server.close(resolve)); }
});
