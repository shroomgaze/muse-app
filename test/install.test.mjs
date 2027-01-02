import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { planInstall, runInstall, writeOpenCodeConfig } from "../src/install.mjs";

test("install plans per harness", () => {
  assert.deepEqual(planInstall("pi", { env: {}, current: "0.23.0" }).steps, [{ cmd: "pi", args: ["install", "npm:pi-muse-app@latest"] }]);
  assert.deepEqual(planInstall("pi", { channel: "dev" }).steps, [{ cmd: "pi", args: ["install", "npm:pi-muse-app@dev"] }]);
  // Channel inference matches `muse-app update`: a dev prerelease CLI stays
  // on dev, the env var wins over the version, an explicit flag wins over both.
  assert.deepEqual(planInstall("pi", { env: {}, current: "0.24.0-dev.2" }).steps, [{ cmd: "pi", args: ["install", "npm:pi-muse-app@dev"] }]);
  assert.deepEqual(planInstall("opencode", { env: { MUSE_APP_UPDATE_CHANNEL: "dev" }, current: "0.24.0" }).steps, [{ cmd: "opencode", args: ["plugin", "add", "opencode-muse-app@dev"] }]);
  assert.deepEqual(planInstall("pi", { channel: "latest", env: { MUSE_APP_UPDATE_CHANNEL: "dev" }, current: "0.24.0-dev.2" }).steps, [{ cmd: "pi", args: ["install", "npm:pi-muse-app@latest"] }]);
  assert.match(planInstall("mcp", { env: {}, current: "0.24.0-dev.2" }).snippet, /muse-app@dev/);
  assert.match(planInstall("pi").notes[0], /SQLite account database/);
  assert.match(planInstall("pi").notes[0], /automatically on first use/);
  assert.match(planInstall("pi").notes[0], /\/login/);
  assert.match(planInstall("pi", { local: true, root: "/repo" }).steps[0].args[1], /repo[\\/]extensions[\\/]pi/);
  assert.equal(planInstall("antigravity").steps[0].cmd, "agy");
  assert.deepEqual(planInstall("opencode", { channel: "dev" }).steps, [{ cmd: "opencode", args: ["plugin", "add", "opencode-muse-app@dev"] }]);
  assert.deepEqual(planInstall("opencode", { local: true, root: "/repo" }).steps, [{ cmd: "opencode", args: ["plugin", "add", join("/repo", "extensions/opencode")] }]);
  assert.match(planInstall("mcp").snippet, /ask_muse|muse-app/);
  assert.throws(() => planInstall("nope"), /Unknown install target/);
  assert.throws(() => planInstall("pi", { channel: "nightly" }), /Unknown install channel/);
});

test("OpenCode install uses the native plugin CLI and prints concise setup steps", async () => {
  const lines = [];
  let spawnOptions;
  await runInstall("opencode", { channel: "dev", log: (line) => lines.push(line), spawnFn: (_cmd, args, options) => {
    spawnOptions = options;
    assert.deepEqual(args, ["plugin", "add", "opencode-muse-app@dev"]);
    const child = new EventEmitter();
    queueMicrotask(() => child.emit("close", 0));
    return child;
  } });
  assert.equal(spawnOptions.stdio, "inherit");
  assert.equal(spawnOptions.env.npm_config_prefer_online, "true");
  assert.match(lines[0], /^\$ opencode plugin add opencode-muse-app@dev$/);
  assert.match(lines[1], /Restart OpenCode to load the plugin/);
  assert.match(lines[2], /Select `muse-app\/muse-spark-1\.3`/);
});

test("dry-run executes nothing", async () => {
  const lines = [];
  await runInstall("pi", { dryRun: true, env: {}, current: "0.23.0", log: (l) => lines.push(l), spawnFn: () => { throw new Error("must not spawn"); } });
  assert.match(lines[0], /pi install npm:pi-muse-app@latest/);
});
