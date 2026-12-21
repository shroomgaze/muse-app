// One-time migration from per-frontend state locations into the unified
// DATA_DIR shared by gateway, CLI, and native extensions. Copies only
// missing files, never overwrites, never deletes the legacy copy (the
// standalone frontend may still be in use during transition).
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR, HOME } from "./config.mjs";

const LEGACY_DIRS = [join(HOME, ".pi", "agent", "muse")];
const FILES = [
  ["cookie.txt", "cookie.txt"],
  ["identity.json", "identity.json"],
  ["config.json", "legacy-config.json"],
];
const MARKER = ".migrated-v1.json";

/**
 * options: dataDir?, legacyDirs? (injectable, tests)
 * Returns the list of destination file names copied ([] when already done).
 */
export function migrateLegacyState(options = {}) {
  const dataDir = options.dataDir ?? DATA_DIR;
  const legacyDirs = options.legacyDirs ?? LEGACY_DIRS;
  const marker = join(dataDir, MARKER);
  if (existsSync(marker)) return [];
  const copied = [];
  for (const legacyDir of legacyDirs) {
    if (!existsSync(legacyDir)) continue;
    for (const [from, to] of FILES) {
      const source = join(legacyDir, from);
      const dest = join(dataDir, to);
      if (!existsSync(source) || existsSync(dest)) continue;
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      copyFileSync(source, dest);
      chmodSync(dest, 0o600);
      copied.push(to);
    }
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(marker, JSON.stringify({ migratedAt: new Date().toISOString(), copied }, null, 2) + "\n", { mode: 0o600 });
  return copied;
}
