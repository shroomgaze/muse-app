#!/usr/bin/env node
// Build standalone publishable extension packages into .packages/ (or --out).
// Zero runtime dependencies: each package carries the traced src/ closure.

import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, buildExtensionPackages } from "./lib/extension-package.mjs";

function parseArgs(argv) {
  const args = { outRoot: path.join(ROOT, ".packages"), clean: false, only: null, json: false, pack: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--clean") args.clean = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--pack") args.pack = true;
    else if (arg === "--out") {
      const value = argv[++i];
      if (!value) throw new Error("--out requires a directory path");
      args.outRoot = path.resolve(value);
    } else if (arg === "--only") {
      const value = argv[++i];
      if (!value) throw new Error("--only requires a comma-separated target list");
      args.only = value;
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function packPackage(outDir, outRoot) {
  mkdirSync(outRoot, { recursive: true });
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const result = spawnSync(npm, ["pack", "--json", "--pack-destination", outRoot], {
    cwd: outDir,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`npm pack failed for ${outDir}: ${(result.stderr || result.stdout || "").trim()}`);
  }
  const packed = JSON.parse(result.stdout);
  const entries = Array.isArray(packed) ? packed : Object.values(packed);
  return entries.map((entry) => path.join(outRoot, entry.filename));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/build-extensions.mjs [--clean] [--pack] [--only pi,opencode,mcp] [--out DIR] [--json]");
    return;
  }
  const built = buildExtensionPackages({
    baseRoot: ROOT,
    outRoot: args.outRoot,
    clean: args.clean,
    only: args.only ?? undefined,
  });
  const results = built.map((pkg) => {
    const tarballs = args.pack ? packPackage(pkg.outDir, path.resolve(args.outRoot)) : [];
    return {
      target: pkg.targetName,
      name: pkg.name,
      version: pkg.version,
      outDir: pkg.outDir,
      entry: pkg.entry,
      files: pkg.files.length,
      tarballs,
    };
  });
  if (args.json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    for (const result of results) {
      console.log(`built ${result.name}@${result.version} (${result.files} files) -> ${result.outDir}`);
      for (const tarball of result.tarballs) console.log(`packed ${tarball}`);
    }
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    main();
  } catch (error) {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}

export { parseArgs, packPackage };
