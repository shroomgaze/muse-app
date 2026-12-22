import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadUnifiedConfig } from "../src/config.mjs";
import { migrateLegacyState } from "../src/migrate.mjs";

test("migration copies missing legacy state once, never overwrites", () => {
  const root = mkdtempSync(join(tmpdir(), "muse-app-migrate-"));
  try {
    const legacy = join(root, "legacy");
    const dataDir = join(root, "data");
    mkdirSync(legacy, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(legacy, "cookie.txt"), "hatch_sess=legacy\n");
    writeFileSync(join(legacy, "identity.json"), "{\"id\":\"x\"}");
    writeFileSync(join(legacy, "config.json"), "{\"cleanup\":\"archive\"}");
    writeFileSync(join(dataDir, "identity.json"), "{\"id\":\"current\"}");
    const copied = migrateLegacyState({ dataDir, legacyDirs: [legacy] });
    assert.deepEqual(copied.sort(), ["cookie.txt", "legacy-config.json"]);
    assert.equal(readFileSync(join(dataDir, "cookie.txt"), "utf8"), "hatch_sess=legacy\n");
    assert.equal(readFileSync(join(dataDir, "identity.json"), "utf8"), "{\"id\":\"current\"}", "existing file untouched");
    if (process.platform !== "win32") assert.equal(statSync(join(dataDir, "cookie.txt")).mode & 0o777, 0o600);
    assert.ok(existsSync(join(legacy, "cookie.txt")), "legacy copy kept during transition");
    assert.deepEqual(migrateLegacyState({ dataDir, legacyDirs: [legacy] }), [], "second run is a no-op");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unified config loads objects and rejects junk", () => {
  const root = mkdtempSync(join(tmpdir(), "muse-app-config-"));
  try {
    const file = join(root, "config.json");
    writeFileSync(file, JSON.stringify({ threadTtlMs: 1234, keepThreads: true }));
    assert.deepEqual(loadUnifiedConfig(file), { threadTtlMs: 1234, keepThreads: true });
    writeFileSync(file, "not json");
    assert.deepEqual(loadUnifiedConfig(file), {});
    assert.deepEqual(loadUnifiedConfig(join(root, "missing.json")), {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
