import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { planInstall, runInstall, writeOpenCodeConfig } from "../src/install.mjs";

test("install plans per harness", () => {
  assert.deepEqual(planInstall("pi").steps, [{ cmd: "pi", args: ["install", "git:github.com/shroomgaze/muse-app"] }]);
  assert.match(planInstall("pi").notes[0], /shared SQLite database/);
  assert.doesNotMatch(planInstall("pi").notes[0], /\/login/);
  assert.match(planInstall("pi", { local: true, root: "/repo" }).steps[0].args[1], /repo[\\/]extensions[\\/]pi/);
  assert.equal(planInstall("antigravity").steps[0].cmd, "agy");
  assert.match(planInstall("mcp").snippet, /ask_muse|muse-app/);
  assert.throws(() => planInstall("nope"), /Unknown install target/);
});

test("opencode config merge preserves existing plugins and providers", () => {
  const home = mkdtempSync(join(tmpdir(), "muse-install-"));
  const dir = join(home, ".config/opencode");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "opencode.json"), JSON.stringify({
    providers: { other: {} },
    plugins: ["other-plugin"],
  }));
  const plan = planInstall("opencode", { home, root: "/repo" });
  assert.equal(writeOpenCodeConfig(plan).action, "written");
  const saved = JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8"));
  assert.ok(saved.providers.other);
  assert.deepEqual(saved.plugins, ["other-plugin", join("/repo", "extensions/opencode")]);
  assert.equal(writeOpenCodeConfig(plan).action, "written");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "opencode.json"), "utf8")).plugins, saved.plugins);
});

test("dry-run executes nothing", async () => {
  const lines = [];
  await runInstall("pi", { dryRun: true, log: (l) => lines.push(l), spawnFn: () => { throw new Error("must not spawn"); } });
  assert.match(lines[0], /pi install git:/);
});
