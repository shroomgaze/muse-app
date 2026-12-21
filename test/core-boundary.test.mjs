// Roadmap phase 2 boundary: src/core/ is the shared core every frontend
// bundles, so it may only import node: builtins and sibling core modules.
// Gateway/CLI concerns (config files, cookie storage, accounts) stay out.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

test("src/core imports only node: builtins and sibling core modules", () => {
  const dir = new URL("../src/core/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".mjs"));
  assert.ok(files.length >= 5, "core transport modules exist");
  for (const file of files) {
    const source = readFileSync(new URL(file, dir), "utf8");
    for (const match of source.matchAll(/from\s+"([^"]+)"/g)) {
      const specifier = match[1];
      assert.ok(
        specifier.startsWith("node:") || /^\.\/[a-z-]+\.mjs$/.test(specifier),
        `${file} imports ${specifier}, which crosses the core boundary`,
      );
    }
  }
});
