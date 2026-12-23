import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectIntegration, inspectIntegrations, uninstallIntegration } from "../src/integrations.mjs";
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

test("integration API lists local agents and blocks remote install attempts", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "muse-agent-api-")));
  const server = await startGateway({ host: "0.0.0.0", port: 0, adminKey: "test-admin", db, threadCache: null, getGateway: async () => ({ close() {} }) });
  try {
    const headers = { Authorization: "Bearer test-admin" };
    const checked = await fetch(`${server.url}/admin/api/integrations`, { headers });
    assert.equal(checked.status, 200);
    assert.deepEqual((await checked.json()).data.map((item) => item.id), ["pi", "opencode", "antigravity"]);
    const installed = await fetch(`${server.url}/admin/api/integrations/opencode/install`, { method: "POST", headers });
    assert.equal(installed.status, 403);
    assert.equal((await installed.json()).error.code, "local_install_required");
    const uninstalled = await fetch(`${server.url}/admin/api/integrations/opencode/uninstall`, { method: "POST", headers });
    assert.equal(uninstalled.status, 403);
    assert.equal((await uninstalled.json()).error.code, "local_install_required");
  } finally { await new Promise((resolve) => server.server.close(resolve)); }
});

test("dashboard serves bundled agent logos with same-origin CSP", async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), "muse-agent-assets-")));
  const server = await startGateway({ host: "127.0.0.1", port: 0, db, threadCache: null, getGateway: async () => ({ close() {} }) });
  try {
    const page = await fetch(`${server.url}/admin`);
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
