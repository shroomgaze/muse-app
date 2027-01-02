#!/usr/bin/env node
// Publish all four muse-app packages to npm, routed by version format.
//
// This script is the guarded half of .github/workflows/publish-npm-dev.yml
// (the workflow filename stays stable because it is the npm trusted-
// publishing identity). The workflow runs it automatically on push to main
// after its test job, and on manual dispatch for dry runs and retries.
//
// Version format is the channel switch:
//   X.Y.Z-dev.N  publishes to the npm `dev` dist-tag only; `latest` is
//                verified untouched afterwards.
//   X.Y.Z        is a stable release. It is accepted only from a HEAD
//                commit titled exactly `Release X.Y.Z`, publishes to
//                `dev` first, then moves `latest` to the same version, so
//                a permanent `dev` install is never stranded behind stable.
//
// The script refuses to publish unless the version is synced in all six
// places, the changelog leads with it, the checkout is the exact expected
// commit on main, every package tarball is clean, and the registry state
// says the move is forward-only. Existing clean versions are retagged only
// to resume an interrupted release from the same commit (checked against
// the registry `gitHead`); an existing prerelease is never retagged.
//
// Usage:
//   node scripts/publish-npm.mjs --version X.Y.Z[-dev.N] --expected-sha <40-hex>
//   node scripts/publish-npm.mjs --dry-run [--version X.Y.Z[-dev.N]]

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ROOT, buildExtensionPackages } from "./lib/extension-package.mjs";

export const REGISTRY = "https://registry.npmjs.org/";
export const MIN_NPM_VERSION = "11.5.1"; // first npm CLI with trusted publishing

export const PACKAGES = Object.freeze([
  {
    name: "muse-app",
    builtDir: null, // published from the repository root
    requiredFiles: ["package.json", "README.md", "LICENSE", "CHANGELOG.md", "bin/muse-app.mjs"],
  },
  {
    name: "pi-muse-app",
    builtDir: "pi-muse-app",
    requiredFiles: ["package.json", "README.md", "LICENSE", "DISCLAIMER.md", "extensions/pi/index.mjs"],
  },
  {
    name: "opencode-muse-app",
    builtDir: "opencode-muse-app",
    requiredFiles: ["package.json", "README.md", "LICENSE", "DISCLAIMER.md", "extensions/opencode/index.mjs"],
  },
  {
    name: "mcp-muse-app",
    builtDir: "mcp-muse-app",
    requiredFiles: ["package.json", "README.md", "LICENSE", "DISCLAIMER.md", "extensions/mcp/index.mjs"],
  },
]);

const RELEASE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-dev\.([1-9]\d*))?$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

// Only two version shapes may be released from this repo: a clean stable
// version, or a `-dev.N` prerelease of the next stable version. Anything
// else (beta, rc, build metadata, leading zeroes) is refused so the
// channel routing below can never be ambiguous.
export function parseReleaseVersion(version, label = "version") {
  const match = RELEASE_VERSION_RE.exec(String(version ?? ""));
  if (!match) {
    throw new Error(
      `${label} must be a clean X.Y.Z or X.Y.Z-dev.N version, got ${JSON.stringify(version)}`,
    );
  }
  const devNumber = match[4] ? Number(match[4]) : null;
  return {
    core: match.slice(1, 4).map(Number),
    devNumber,
    channel: devNumber === null ? "latest" : "dev",
  };
}

export function releaseChannelForVersion(version) {
  return parseReleaseVersion(version, "release version").channel;
}

function parseSemver(version, label = "version") {
  const match = SEMVER_RE.exec(String(version ?? ""));
  if (!match) {
    throw new Error(`${label} must be a valid semver version, got ${JSON.stringify(version)}`);
  }
  return {
    core: match.slice(1, 4).map(Number),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

// Full semver ordering, so `0.24.0-dev.2` < `0.24.0-dev.10` < `0.24.0`.
export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  }
  if (!left.prerelease.length && !right.prerelease.length) return 0;
  if (!left.prerelease.length) return 1;
  if (!right.prerelease.length) return -1;
  for (let i = 0; i < Math.max(left.prerelease.length, right.prerelease.length); i++) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Number(x) < Number(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function assertNpmVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? "").trim());
  if (!match) throw new Error(`Could not parse npm version ${JSON.stringify(version)}`);
  const parts = match.slice(1).map(Number);
  const minimum = parseSemver(MIN_NPM_VERSION).core;
  for (let i = 0; i < 3; i++) {
    if (parts[i] === minimum[i]) continue;
    if (parts[i] > minimum[i]) return;
    throw new Error(
      `npm ${version} is too old for trusted publishing; need >= ${MIN_NPM_VERSION}`,
    );
  }
}

function readJson(root, rel) {
  return JSON.parse(readFileSync(path.join(root, ...rel.split("/")), "utf8"));
}

// Trusted publishing generates provenance automatically, and npm checks the
// manifest repository against the repository the workflow runs in. Verify
// all four manifests point at this checkout's origin before publishing any
// of them, so a mismatch cannot stop the release halfway through.
export function normalizeRepositoryUrl(value) {
  let url = typeof value === "string" ? value : value?.url;
  if (!url) return null;
  url = String(url).trim().replace(/^git\+/, "");
  const ssh = /^git@github\.com:(.+)$/.exec(url);
  if (ssh) url = `https://github.com/${ssh[1]}`;
  return url.replace(/\.git$/, "").replace(/\/$/, "").toLowerCase();
}

export function assertRepositoryMatches(name, manifest, expected) {
  const actual = normalizeRepositoryUrl(manifest?.repository);
  const wanted = normalizeRepositoryUrl(expected);
  if (!actual || actual !== wanted) {
    throw new Error(
      `${name}: package.json repository is ${actual ?? "missing"}, expected ${wanted}; ` +
        "trusted-publishing provenance would fail",
    );
  }
}

// The six places docs/RELEASING.md requires to move together, plus the
// changelog entry that must lead the file for the version being published.
export function readReleaseVersions(root = ROOT) {
  const constants = readFileSync(path.join(root, "src", "core", "constants.mjs"), "utf8");
  const constantMatch = /export const VERSION = "([^"]+)";/.exec(constants);
  if (!constantMatch) throw new Error("src/core/constants.mjs does not export a VERSION string");
  const changelog = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
  const changelogMatch = /^##\s+(\d+\.\d+\.\d+(?:-dev\.[1-9]\d*)?)(?=\s|$)/m.exec(changelog);
  if (!changelogMatch) throw new Error("CHANGELOG.md has no release version entry");
  return {
    "package.json": readJson(root, "package.json").version,
    "extensions/pi/package.json": readJson(root, "extensions/pi/package.json").version,
    "extensions/opencode/package.json": readJson(root, "extensions/opencode/package.json").version,
    "extensions/mcp/package.json": readJson(root, "extensions/mcp/package.json").version,
    "extensions/antigravity/plugin.json": readJson(root, "extensions/antigravity/plugin.json").version,
    "src/core/constants.mjs": constantMatch[1],
    "CHANGELOG.md (newest entry)": changelogMatch[1],
  };
}

export function assertVersionSync(versions, expected) {
  parseReleaseVersion(expected, "release version");
  const mismatches = Object.entries(versions).filter(([, version]) => version !== expected);
  if (mismatches.length > 0) {
    const detail = mismatches.map(([source, version]) => `${source} is ${version}`).join(", ");
    throw new Error(`Version sync failed for ${expected}: ${detail}`);
  }
}

// A clean version moves `latest`, so it needs an explicit, unambiguous
// release commit at HEAD. A version bump buried under later commits, or a
// `Prepare release` title, publishes nothing stable.
export function assertReleaseCommit(version, subject) {
  const { channel } = parseReleaseVersion(version, "release version");
  if (channel !== "latest") return;
  const expected = `Release ${version}`;
  if (String(subject ?? "").trim() !== expected) {
    throw new Error(
      `Refusing to publish stable ${version}: HEAD commit subject is ${JSON.stringify(subject)}, ` +
        `expected exactly ${JSON.stringify(expected)}`,
    );
  }
}

// Decide what to do with one package from its registry state. Moves are
// forward-only: a tag never moves to an older version, and `dev` is never
// pulled back behind a newer prerelease. A prerelease already on `dev`
// skips so a partial publish can resume; a clean version that already
// exists may only be retagged forward (same-commit check in main), which
// is how an interrupted stable release resumes.
export function decidePackageAction({ name, version, distTags = {}, versions = [] }) {
  const { channel } = parseReleaseVersion(version, "release version");
  const existing = new Set(Array.isArray(versions) ? versions : Object.keys(versions));
  for (const tag of ["dev", "latest"]) {
    if (distTags[tag] && !existing.has(distTags[tag])) {
      throw new Error(
        `${name}: ${tag} tag points at ${distTags[tag]} but the registry has no such version`,
      );
    }
  }

  if (channel === "dev") {
    if (distTags.dev === version) {
      return { action: "skip", publishTag: null, retagTags: [], reason: `already on dev at ${version}` };
    }
    if (existing.has(version)) {
      throw new Error(
        `${name}@${version} already exists on npm but dev is ${distTags.dev ?? "unset"}; ` +
          "refusing to retag an existing prerelease automatically",
      );
    }
    if (distTags.latest && compareSemver(version, distTags.latest) <= 0) {
      throw new Error(`${name}: ${version} is not newer than latest (${distTags.latest})`);
    }
    if (distTags.dev && compareSemver(version, distTags.dev) <= 0) {
      throw new Error(`${name}: ${version} is not newer than dev (${distTags.dev})`);
    }
    return {
      action: "publish",
      publishTag: "dev",
      retagTags: [],
      reason: `new dev prerelease, dev is ${distTags.dev ?? "unset"}`,
    };
  }

  const latestIsVersion = distTags.latest === version;
  const devIsVersion = distTags.dev === version;
  const devAhead = Boolean(distTags.dev && compareSemver(distTags.dev, version) > 0);
  if (latestIsVersion && (devIsVersion || devAhead)) {
    return {
      action: "skip",
      publishTag: null,
      retagTags: [],
      reason: devAhead
        ? `already on latest at ${version}; dev is ahead at ${distTags.dev}`
        : `already on latest and dev at ${version}`,
    };
  }
  if (distTags.latest && compareSemver(version, distTags.latest) < 0) {
    throw new Error(`${name}: ${version} is not newer than latest (${distTags.latest})`);
  }
  if (devAhead) {
    throw new Error(`${name}: ${version} is not newer than dev (${distTags.dev})`);
  }
  if (existing.has(version)) {
    const retagTags = [];
    if (!devIsVersion) retagTags.push("dev");
    if (!latestIsVersion) retagTags.push("latest");
    return {
      action: "retag",
      publishTag: null,
      retagTags,
      requiresSourceCheck: true,
      reason: `existing stable version; move ${retagTags.join(" and ")} forward to resume`,
    };
  }
  return {
    action: "publish",
    publishTag: "dev",
    retagTags: ["latest"],
    reason: `new stable version; publish to dev, then move latest`,
  };
}

// Retagging an existing clean version is only a resume of this release,
// never a promotion of somebody else's artifact: the registry metadata
// must show it was published from this exact commit.
export function assertExistingVersionSource(name, version, metadata, expectedHead) {
  if (!metadata || metadata.name !== name || metadata.version !== version) {
    throw new Error(`${name}@${version}: registry metadata does not match the release version`);
  }
  if (!metadata.gitHead || metadata.gitHead !== expectedHead) {
    throw new Error(
      `${name}@${version} already exists but was published from ` +
        `${metadata.gitHead ?? "an unknown commit"}, not ${expectedHead}; refusing to retag it`,
    );
  }
}

const FORBIDDEN_PREFIXES = [".github/", ".tools/", "node_modules/", ".packages/", "test/", "scripts/"];
const FORBIDDEN_SUFFIXES = [".tgz", ".db", ".db-wal", ".db-shm", ".sqlite", ".sqlite3", ".bak", ".backup"];

function isForbiddenPackPath(file) {
  if (FORBIDDEN_PREFIXES.some((prefix) => file.startsWith(prefix))) return true;
  if (FORBIDDEN_SUFFIXES.some((suffix) => file.endsWith(suffix))) return true;
  const base = file.split("/").pop();
  if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example")) return true;
  if (/cookie[^/]*\.txt$/i.test(base)) return true;
  return false;
}

export function assertPackContents(pkg, entry, version) {
  if (!entry || entry.name !== pkg.name || entry.version !== version) {
    throw new Error(
      `npm pack dry-run for ${pkg.name} reported ${entry?.name}@${entry?.version}, expected ${pkg.name}@${version}`,
    );
  }
  const files = (entry.files ?? []).map((file) => (typeof file === "string" ? file : file.path));
  const forbidden = files.filter(isForbiddenPackPath);
  if (forbidden.length > 0) {
    throw new Error(`${pkg.name} tarball would contain forbidden files: ${forbidden.join(", ")}`);
  }
  const missing = pkg.requiredFiles.filter((file) => !files.includes(file));
  if (missing.length > 0) {
    throw new Error(`${pkg.name} tarball is missing required files: ${missing.join(", ")}`);
  }
  return files;
}

export function parseArgs(argv) {
  const args = { version: null, expectedSha: null, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--version") {
      const value = argv[++i];
      if (!value) throw new Error("--version requires a value");
      args.version = value;
    } else if (arg === "--expected-sha") {
      const value = argv[++i];
      if (!value) throw new Error("--expected-sha requires a value");
      args.expectedSha = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (args.version) parseReleaseVersion(args.version, "--version");
  if (args.expectedSha && !/^[0-9a-f]{40}$/.test(args.expectedSha)) {
    throw new Error("--expected-sha must be a full 40-character commit SHA");
  }
  return args;
}

function runCapture(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.status}): ${(result.stderr || result.stdout || "").trim()}`,
    );
  }
  return result.stdout;
}

function gitValue(args) {
  return runCapture("git", ["-C", ROOT, ...args]).trim();
}

function assertCheckout({ expectedSha, dryRun }) {
  const head = gitValue(["rev-parse", "HEAD"]);
  if (expectedSha && head !== expectedSha) {
    throw new Error(`HEAD is ${head}, expected ${expectedSha}; refusing to publish a different commit`);
  }
  if (process.env.GITHUB_SHA && head !== process.env.GITHUB_SHA) {
    throw new Error(`HEAD is ${head} but GITHUB_SHA is ${process.env.GITHUB_SHA}`);
  }
  if (process.env.GITHUB_ACTIONS === "true") {
    if (!expectedSha) throw new Error("--expected-sha is required when publishing from GitHub Actions");
    if (process.env.GITHUB_REF !== "refs/heads/main") {
      throw new Error(`Refusing to publish from ${process.env.GITHUB_REF}; npm publishes run from main only`);
    }
  }
  const dirty = gitValue(["status", "--porcelain"]);
  if (dirty) {
    const message = `Working tree is not clean:\n${dirty}`;
    if (!dryRun) throw new Error(message);
    console.warn(`warning (dry-run only): ${message}`);
  }
  return head;
}

export async function fetchPackument(name, fetchImpl = fetch) {
  const response = await fetchImpl(`${REGISTRY}${encodeURIComponent(name)}`, {
    headers: {
      accept: "application/vnd.npm.install-v1+json",
      "cache-control": "no-cache",
    },
  });
  if (response.status === 404) throw new Error(`${name} does not exist on npm yet`);
  if (!response.ok) throw new Error(`Registry lookup for ${name} failed: HTTP ${response.status}`);
  const data = await response.json();
  return {
    distTags: data["dist-tags"] ?? {},
    versions: Object.keys(data.versions ?? {}),
  };
}

export async function fetchVersionMetadata(name, version, fetchImpl = fetch) {
  const response = await fetchImpl(
    `${REGISTRY}${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
    { headers: { accept: "application/json", "cache-control": "no-cache" } },
  );
  if (!response.ok) {
    throw new Error(`Registry lookup for ${name}@${version} failed: HTTP ${response.status}`);
  }
  return response.json();
}

function packDryRun(pkg, dir, version) {
  const stdout = runCapture("npm", ["pack", "--dry-run", "--json"], { cwd: dir });
  const parsed = JSON.parse(stdout);
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed);
  const entry = entries.find((candidate) => candidate?.name === pkg.name) ?? entries[0];
  return assertPackContents(pkg, entry, version);
}

function npmEnv() {
  // Trusted publishing only: strip any token-shaped environment so a stray
  // secret can never silently turn this into a token publish.
  const env = { ...process.env };
  delete env.NODE_AUTH_TOKEN;
  delete env.NPM_TOKEN;
  return env;
}

function publishPackage(pkg, dir, tag, version) {
  const result = spawnSync(
    "npm",
    ["publish", "--tag", tag, "--access", "public", "--registry", REGISTRY],
    { cwd: dir, env: npmEnv(), stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `npm publish failed for ${pkg.name}@${version} to ${tag} (${result.status}). Stopping before ` +
        "the remaining packages and before any latest move. Do not create the GitHub release; " +
        "record which tags moved, fix the cause, then rerun this same version and commit to " +
        "resume, or burn the version and start the next one (see docs/RELEASING.md).",
    );
  }
}

function retagPackage(pkg, version, tag) {
  const result = spawnSync(
    "npm",
    ["dist-tag", "add", `${pkg.name}@${version}`, tag, "--registry", REGISTRY],
    { env: npmEnv(), stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `npm dist-tag add failed for ${pkg.name}@${version} -> ${tag} (${result.status}). ` +
        "Check that the trusted publisher for this workflow allows npm dist-tag on all four " +
        "packages, record which tags moved, then rerun this same version and commit to resume " +
        "(see docs/RELEASING.md).",
    );
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTags(version, channel, { timeoutMs = 600_000, intervalMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const states = [];
    for (const pkg of PACKAGES) {
      const { distTags } = await fetchPackument(pkg.name);
      states.push({ name: pkg.name, dev: distTags.dev ?? null, latest: distTags.latest ?? null });
    }
    const done = states.every((state) => {
      if (channel === "dev") return state.dev === version;
      return (
        state.latest === version &&
        state.dev !== null &&
        compareSemver(state.dev, version) >= 0
      );
    });
    if (done) return states;
    if (Date.now() >= deadline) {
      const detail = states
        .map((state) => `${state.name} dev=${state.dev} latest=${state.latest}`)
        .join(", ");
      throw new Error(`Timed out waiting for ${channel} tags to reach ${version}: ${detail}`);
    }
    console.log(`waiting for registry propagation to ${version}...`);
    await sleep(intervalMs);
  }
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(
      "Usage: node scripts/publish-npm.mjs --version X.Y.Z[-dev.N] --expected-sha <40-hex> [--dry-run]",
    );
    return;
  }

  const versions = readReleaseVersions();
  const version = args.version ?? versions["package.json"];
  assertVersionSync(versions, version);
  const channel = releaseChannelForVersion(version);
  const head = assertCheckout(args);
  const subject = gitValue(["log", "-1", "--format=%s", "HEAD"]);

  const npmVersion = runCapture("npm", ["--version"]).trim();
  try {
    assertNpmVersion(npmVersion);
  } catch (error) {
    if (!args.dryRun) throw error;
    console.warn(`warning (dry-run only): ${error.message}`);
  }
  console.log(
    channel === "dev"
      ? `publishing muse-app ${version} to npm dev only from ${head} (npm ${npmVersion})`
      : `publishing muse-app ${version} to npm dev, then latest, from ${head} (npm ${npmVersion})`,
  );

  // Registry preflight for all four packages before anything is built or
  // published, so a refusal never leaves a half-published release behind.
  const plan = [];
  for (const pkg of PACKAGES) {
    const { distTags, versions: existing } = await fetchPackument(pkg.name);
    const decision = decidePackageAction({ name: pkg.name, version, distTags, versions: existing });
    plan.push({ pkg, distTags, ...decision });
    console.log(
      `${pkg.name}: ${decision.action} (${decision.reason}); ` +
        `dev=${distTags.dev ?? "unset"}, latest=${distTags.latest ?? "unset"}`,
    );
  }

  // Stable needs the explicit release commit, but only when something
  // would actually move: ordinary pushes after a release, whose clean
  // version is already on latest, skip without demanding the title.
  if (plan.some((step) => step.action !== "skip")) assertReleaseCommit(version, subject);

  for (const step of plan) {
    if (!step.requiresSourceCheck) continue;
    const metadata = await fetchVersionMetadata(step.pkg.name, version);
    assertExistingVersionSource(step.pkg.name, version, metadata, head);
    console.log(`${step.pkg.name}@${version}: existing artifact matches this commit; retag is a resume`);
  }

  const built = buildExtensionPackages({ baseRoot: ROOT, clean: true });
  const builtByName = new Map(built.map((pkg) => [pkg.name, pkg]));
  const origin = gitValue(["remote", "get-url", "origin"]);
  for (const step of plan) {
    step.dir = step.pkg.builtDir ? builtByName.get(step.pkg.name)?.outDir : ROOT;
    if (!step.dir) throw new Error(`Extension build did not produce ${step.pkg.name}`);
    const manifest = readJson(step.dir, "package.json");
    if (manifest.name !== step.pkg.name || manifest.version !== version) {
      throw new Error(`Built ${step.pkg.name} manifest is ${manifest.name}@${manifest.version}, expected ${version}`);
    }
    assertRepositoryMatches(step.pkg.name, manifest, origin);
    const files = packDryRun(step.pkg, step.dir, version);
    console.log(`${step.pkg.name}: tarball check passed (${files.length} files)`);
  }

  if (args.dryRun) {
    console.log("dry-run: no packages published, no dist-tags moved");
    return;
  }

  // Moving `latest` needs the dist-tag trusted-publishing permission.
  // Prove it before publishing anything by re-adding each package's
  // current dev tag to itself (a no-op move); if the permission is
  // missing, the release stops here with nothing changed.
  const latestSteps = plan.filter((step) => step.retagTags.includes("latest"));
  for (const step of latestSteps) {
    if (!step.distTags.dev) {
      console.warn(
        `warning: ${step.pkg.name} has no dev tag yet, so dist-tag permission cannot be preflighted`,
      );
      continue;
    }
    retagPackage(step.pkg, step.distTags.dev, "dev");
  }
  if (latestSteps.length > 0) console.log("dist-tag permission preflight passed");

  for (const step of plan) {
    if (step.action !== "publish") continue;
    console.log(`publishing ${step.pkg.name}@${version} to ${step.publishTag}...`);
    publishPackage(step.pkg, step.dir, step.publishTag, version);
  }
  // All four artifacts exist on dev before latest moves for any of them.
  for (const tag of ["dev", "latest"]) {
    for (const step of plan) {
      if (!step.retagTags.includes(tag)) continue;
      console.log(`moving ${step.pkg.name} ${tag} to ${version}...`);
      retagPackage(step.pkg, version, tag);
    }
  }

  const states = await waitForTags(version, channel);
  for (const state of states) {
    if (channel === "dev") {
      const before = plan.find((step) => step.pkg.name === state.name).distTags.latest ?? null;
      if (state.latest !== before) {
        throw new Error(
          `${state.name}: latest moved from ${before} to ${state.latest} during the dev publish; investigate`,
        );
      }
      console.log(`${state.name}: dev=${state.dev}, latest=${state.latest} (unchanged)`);
    } else {
      console.log(`${state.name}: dev=${state.dev}, latest=${state.latest}`);
    }
  }
  console.log(
    channel === "dev"
      ? `dev publish complete: all four packages at ${version} on dev; latest untouched`
      : `stable publish complete: all four packages at ${version} on latest, dev at or ahead of it`,
  );
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  });
}
