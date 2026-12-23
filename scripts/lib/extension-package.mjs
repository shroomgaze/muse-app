// Build standalone, publishable extension packages from the repository source
// tree. Each package keeps the source layout (extensions/<name>/index.mjs plus
// the imported src/ closure) so relative imports stay unchanged and no runtime
// dependency is added.

import {
  chmodSync,
  copyFileSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { traceRuntimeClosure } from "./module-closure.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const EXTENSION_TARGETS = Object.freeze({
  pi: {
    dir: "extensions/pi",
    entry: "extensions/pi/index.mjs",
    readme: "extensions/pi/README.md",
    allowedExternal: ["@earendil-works/pi-ai"],
  },
  opencode: {
    dir: "extensions/opencode",
    entry: "extensions/opencode/index.mjs",
    entries: ["extensions/opencode/index.mjs", "extensions/opencode/server.mjs"],
    readme: "extensions/opencode/README.md",
    allowedExternal: [],
  },
  mcp: {
    dir: "extensions/mcp",
    entry: "extensions/mcp/index.mjs",
    readme: "extensions/mcp/README.md",
    allowedExternal: [],
  },
});

const REQUIRED_DOCS = Object.freeze([
  { source: "LICENSE", target: "LICENSE" },
  { source: "DISCLAIMER.md", target: "DISCLAIMER.md" },
]);

const PROTECTED_TOP_LEVEL = new Set([
  ".git",
  ".github",
  "bin",
  "docs",
  "extensions",
  "scripts",
  "src",
  "test",
]);

const BUILD_MARKER = ".muse-package-build";

const NPM_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function outputDirName(name) {
  return name.startsWith("@") ? name.slice(1).replace("/", "-") : name;
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertSafeOutputDir(baseRoot, outDir) {
  const resolved = path.resolve(outDir);
  if (resolved === baseRoot) throw new Error(`Unsafe package output directory: ${resolved}`);
  if (isInside(baseRoot, resolved)) {
    const rel = toPosix(path.relative(baseRoot, resolved));
    const top = rel.split("/")[0];
    if (PROTECTED_TOP_LEVEL.has(top)) {
      throw new Error(`Refusing to target protected repository path: ${resolved}`);
    }
  }
  return resolved;
}

function validateManifest(manifest, targetName, config) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`extensions/${targetName}/package.json must contain a JSON object`);
  }
  if (typeof manifest.name !== "string" || manifest.name.length > 214 || !NPM_NAME_RE.test(manifest.name)) {
    throw new Error(`extensions/${targetName}/package.json must specify a valid npm package name`);
  }
  if (typeof manifest.version !== "string" || !SEMVER_RE.test(manifest.version)) {
    throw new Error(`extensions/${targetName}/package.json must specify a valid SemVer version`);
  }
  if (manifest.dependencies && Object.keys(manifest.dependencies).length > 0) {
    throw new Error(`extensions/${targetName}/package.json must stay runtime dependency-free`);
  }
  if (manifest.peerDependencies !== undefined) {
    if (!manifest.peerDependencies || typeof manifest.peerDependencies !== "object" || Array.isArray(manifest.peerDependencies)) {
      throw new Error(`extensions/${targetName}/package.json peerDependencies must be an object`);
    }
  }
  if (manifest.type !== undefined && manifest.type !== "module") {
    throw new Error(`extensions/${targetName}/package.json must use type "module"`);
  }
  const entry = "./index.mjs";
  const declaresEntry =
    (Array.isArray(manifest.pi?.extensions) && manifest.pi.extensions.includes(entry)) ||
    manifest.main === entry ||
    manifest.exports?.["."] === entry ||
    Object.values(manifest.bin ?? {}).includes(entry);
  if (!declaresEntry) {
    throw new Error(
      `extensions/${targetName}/package.json must declare ${entry} as main, exports["."], bin, or pi.extensions`,
    );
  }
}

function remapPackageEntry(value, extDir) {
  if (typeof value !== "string") return value;
  if (!value.startsWith("./")) return value;
  const rel = value.slice(2);
  if (rel === "README.md") return "./README.md";
  if (rel.startsWith("../") || rel === "..") throw new Error(`Unsafe package entry: ${value}`);
  return `./${extDir}/${rel}`;
}

function remapExports(value, extDir) {
  if (typeof value === "string") return remapPackageEntry(value, extDir);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const out = {};
    for (const [key, nested] of Object.entries(value)) out[key] = remapExports(nested, extDir);
    return out;
  }
  return value;
}

function buildOutputManifest(manifest, config, packageFiles) {
  const extDir = config.dir;
  const out = {};
  const orderedFields = [
    "name",
    "version",
    "description",
    "license",
    "author",
    "type",
    "engines",
    "keywords",
    "repository",
    "homepage",
    "bugs",
    "peerDependencies",
  ];
  for (const field of orderedFields) {
    if (manifest[field] !== undefined) out[field] = manifest[field];
  }
  out.type ??= "module";
  if (manifest.main !== undefined) out.main = remapPackageEntry(manifest.main, extDir);
  if (manifest.exports !== undefined) out.exports = remapExports(manifest.exports, extDir);
  if (manifest.bin !== undefined) {
    out.bin = {};
    for (const [name, value] of Object.entries(manifest.bin)) {
      out.bin[name] = remapPackageEntry(value, extDir);
    }
  }
  if (manifest.pi !== undefined) {
    out.pi = {
      ...manifest.pi,
      extensions: Array.isArray(manifest.pi.extensions)
        ? manifest.pi.extensions.map((entry) => remapPackageEntry(entry, extDir))
        : [],
    };
  }
  out.files = packageFiles;
  return out;
}

function assertNoUnmanagedExisting(outDir) {
  const stat = lstatSync(outDir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Package output path is not a regular directory: ${outDir}`);
  }
  return true;
}

/**
 * Build one standalone extension package. Returns metadata about the output.
 */
export function buildExtensionPackage({
  targetName,
  baseRoot = ROOT,
  outRoot = path.join(baseRoot, ".packages"),
  clean = false,
} = {}) {
  const config = EXTENSION_TARGETS[targetName];
  if (!config) {
    throw new Error(`Unknown extension target ${JSON.stringify(targetName)}. Use: ${Object.keys(EXTENSION_TARGETS).join(", ")}.`);
  }
  const root = path.resolve(baseRoot);
  const manifestPath = path.join(root, config.dir, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  validateManifest(manifest, targetName, config);

  const allowedExternal = [
    ...new Set([
      ...(config.allowedExternal ?? []),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ]),
  ];
  const runtimeFiles = [...new Set((config.entries ?? [config.entry]).flatMap((entry) => traceRuntimeClosure({
    baseRoot: root,
    entry,
    allowedRoots: [`${config.dir}/`, "src/"],
    allowedExternal,
    label: manifest.name,
  })))].sort();

  for (const doc of REQUIRED_DOCS) {
    if (!existsSync(path.join(root, doc.source))) {
      throw new Error(`Missing required package document: ${doc.source}`);
    }
  }
  if (!existsSync(path.join(root, config.readme))) {
    throw new Error(`Missing extension README: ${config.readme}`);
  }

  const resolvedOutRoot = path.resolve(outRoot);
  const outDir = assertSafeOutputDir(root, path.join(resolvedOutRoot, outputDirName(manifest.name)));
  if (!isInside(resolvedOutRoot, outDir)) {
    throw new Error(`Package output escapes out directory: ${outDir}`);
  }
  const exists = assertNoUnmanagedExisting(outDir);
  if (exists) {
    const markerPath = path.join(outDir, BUILD_MARKER);
    if (!clean) {
      throw new Error(`Output directory already exists (pass --clean to rebuild): ${outDir}`);
    }
    if (!existsSync(markerPath)) {
      throw new Error(`Refusing to clean unmanaged existing directory (missing ${BUILD_MARKER}): ${outDir}`);
    }
    rmSync(outDir, { recursive: true, force: true });
  }

  const packageFiles = [
    ...runtimeFiles,
    "README.md",
    ...REQUIRED_DOCS.map((doc) => doc.target),
  ].sort();
  const outManifest = buildOutputManifest(manifest, config, packageFiles);

  mkdirSync(outDir, { recursive: true });
  for (const rel of runtimeFiles) {
    const src = path.join(root, ...rel.split("/"));
    const dest = path.join(outDir, ...rel.split("/"));
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(src, dest, fsConstants.COPYFILE_EXCL);
  }
  copyFileSync(path.join(root, config.readme), path.join(outDir, "README.md"), fsConstants.COPYFILE_EXCL);
  for (const doc of REQUIRED_DOCS) {
    copyFileSync(path.join(root, doc.source), path.join(outDir, doc.target), fsConstants.COPYFILE_EXCL);
  }
  writeFileSync(path.join(outDir, "package.json"), JSON.stringify(outManifest, null, 2) + "\n");
  for (const entry of Object.values(outManifest.bin ?? {})) {
    const rel = path.posix.normalize(entry.replace(/^\.\//, ""));
    if (!runtimeFiles.includes(rel)) throw new Error(`bin entry missing from package closure: ${entry}`);
    chmodSync(path.join(outDir, ...rel.split("/")), 0o755);
  }
  writeFileSync(path.join(outDir, BUILD_MARKER), JSON.stringify({ builder: "scripts/build-extensions.mjs" }) + "\n");

  return {
    targetName,
    name: outManifest.name,
    version: outManifest.version,
    outDir,
    entry: `./${config.entry}`,
    runtimeFiles,
    files: packageFiles,
    manifest: outManifest,
  };
}

export function buildExtensionPackages({
  baseRoot = ROOT,
  outRoot = path.join(baseRoot, ".packages"),
  clean = false,
  only = Object.keys(EXTENSION_TARGETS),
} = {}) {
  const names = Array.isArray(only) ? only : String(only).split(",").map((s) => s.trim()).filter(Boolean);
  for (const name of names) {
    if (!EXTENSION_TARGETS[name]) {
      throw new Error(`Unknown extension target ${JSON.stringify(name)}. Use: ${Object.keys(EXTENSION_TARGETS).join(", ")}.`);
    }
  }
  return names.map((targetName) => buildExtensionPackage({ targetName, baseRoot, outRoot, clean }));
}
