import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  PACKAGES,
  assertExistingVersionSource,
  assertNpmVersion,
  assertPackContents,
  assertReleaseCommit,
  assertRepositoryMatches,
  assertVersionSync,
  compareSemver,
  decidePackageAction,
  normalizeRepositoryUrl,
  parseArgs,
  parseReleaseVersion,
  releaseChannelForVersion,
} from "../scripts/publish-npm.mjs";

test("npm publish covers exactly the four synced packages", () => {
  assert.deepEqual(
    PACKAGES.map((pkg) => pkg.name),
    ["muse-app", "pi-muse-app", "opencode-muse-app", "mcp-muse-app"],
  );
});

test("version format routes the channel and rejects other prereleases", () => {
  assert.equal(releaseChannelForVersion("0.24.0-dev.1"), "dev");
  assert.equal(releaseChannelForVersion("0.24.0"), "latest");
  assert.deepEqual(parseReleaseVersion("0.24.0-dev.10"), {
    core: [0, 24, 0],
    devNumber: 10,
    channel: "dev",
  });
  for (const bad of ["0.24.0-dev.0", "0.24.0-beta.1", "0.24.0-rc.1", "0.24", "v0.24.0", "0.24.0+build"]) {
    assert.throws(() => parseReleaseVersion(bad), /clean X\.Y\.Z or X\.Y\.Z-dev\.N/, bad);
  }
});

test("compareSemver orders dev prereleases before the clean release", () => {
  assert.equal(compareSemver("0.24.0-dev.1", "0.23.0"), 1);
  assert.equal(compareSemver("0.24.0-dev.2", "0.24.0-dev.10"), -1);
  assert.equal(compareSemver("0.24.0-dev.10", "0.24.0"), -1);
  assert.equal(compareSemver("0.24.0", "0.24.0-dev.99"), 1);
  assert.equal(compareSemver("1.0.0", "1.0.0"), 0);
});

test("dev prereleases publish to dev only and never retag", () => {
  const base = {
    name: "muse-app",
    version: "0.24.0-dev.1",
    distTags: { latest: "0.23.0", dev: "0.23.0" },
    versions: ["0.23.0"],
  };
  assert.deepEqual(decidePackageAction(base), {
    action: "publish",
    publishTag: "dev",
    retagTags: [],
    reason: "new dev prerelease, dev is 0.23.0",
  });
  assert.equal(
    decidePackageAction({
      ...base,
      version: "0.24.0-dev.2",
      distTags: { latest: "0.23.0", dev: "0.24.0-dev.1" },
      versions: ["0.23.0", "0.24.0-dev.1"],
    }).action,
    "publish",
  );
  assert.equal(
    decidePackageAction({
      ...base,
      distTags: { latest: "0.23.0", dev: "0.24.0-dev.1" },
      versions: ["0.23.0", "0.24.0-dev.1"],
    }).action,
    "skip",
  );
  assert.throws(
    () =>
      decidePackageAction({
        ...base,
        distTags: { latest: "0.23.0", dev: "0.23.0" },
        versions: ["0.23.0", "0.24.0-dev.1"],
      }),
    /refusing to retag an existing prerelease/,
  );
  assert.throws(
    () => decidePackageAction({ ...base, distTags: { latest: "0.24.0", dev: "0.23.0" }, versions: ["0.23.0", "0.24.0"] }),
    /not newer than latest/,
  );
  assert.throws(
    () =>
      decidePackageAction({
        ...base,
        distTags: { latest: "0.23.0", dev: "0.24.0-dev.2" },
        versions: ["0.23.0", "0.24.0-dev.2"],
      }),
    /not newer than dev/,
  );
});

test("clean versions publish to dev, then move latest, and resume by retagging", () => {
  const base = {
    name: "muse-app",
    version: "0.24.0",
    distTags: { latest: "0.23.0", dev: "0.24.0-dev.3" },
    versions: ["0.23.0", "0.24.0-dev.3"],
  };
  assert.deepEqual(decidePackageAction(base), {
    action: "publish",
    publishTag: "dev",
    retagTags: ["latest"],
    reason: "new stable version; publish to dev, then move latest",
  });
  // Interrupted after the dev publish: retag latest only, with source check.
  const resumeLatest = decidePackageAction({
    ...base,
    distTags: { latest: "0.23.0", dev: "0.24.0" },
    versions: [...base.versions, "0.24.0"],
  });
  assert.equal(resumeLatest.action, "retag");
  assert.deepEqual(resumeLatest.retagTags, ["latest"]);
  assert.equal(resumeLatest.requiresSourceCheck, true);
  // Interrupted before either tag moved: retag dev, then latest.
  assert.deepEqual(
    decidePackageAction({
      ...base,
      distTags: { latest: "0.23.0", dev: "0.24.0-dev.3" },
      versions: [...base.versions, "0.24.0"],
    }).retagTags,
    ["dev", "latest"],
  );
  // Already released: ordinary pushes skip, even once dev moves ahead.
  assert.equal(
    decidePackageAction({
      ...base,
      distTags: { latest: "0.24.0", dev: "0.24.0" },
      versions: [...base.versions, "0.24.0"],
    }).action,
    "skip",
  );
  assert.equal(
    decidePackageAction({
      ...base,
      distTags: { latest: "0.24.0", dev: "0.25.0-dev.1" },
      versions: [...base.versions, "0.24.0", "0.25.0-dev.1"],
    }).action,
    "skip",
  );
  // Latest moved but dev lagging behind on the prerelease: pull dev forward.
  assert.deepEqual(
    decidePackageAction({
      ...base,
      distTags: { latest: "0.24.0", dev: "0.24.0-dev.3" },
      versions: [...base.versions, "0.24.0"],
    }).retagTags,
    ["dev"],
  );
  assert.throws(
    () =>
      decidePackageAction({
        ...base,
        distTags: { latest: "0.23.0", dev: "0.25.0-dev.1" },
        versions: ["0.23.0", "0.25.0-dev.1"],
      }),
    /not newer than dev/,
  );
  assert.throws(
    () =>
      decidePackageAction({
        ...base,
        version: "0.23.0",
        distTags: { latest: "0.24.0", dev: "0.24.0" },
        versions: ["0.23.0", "0.24.0"],
      }),
    /not newer than latest/,
  );
  assert.throws(
    () =>
      decidePackageAction({
        ...base,
        distTags: { latest: "0.23.0", dev: "0.24.0-dev.3" },
        versions: ["0.23.0"],
      }),
    /registry has no such version/,
  );
});

test("stable requires an exact Release commit; dev prereleases do not", () => {
  assert.doesNotThrow(() => assertReleaseCommit("0.24.0", "Release 0.24.0"));
  assert.throws(() => assertReleaseCommit("0.24.0", "Prepare release 0.24.0"), /Refusing to publish stable/);
  assert.throws(() => assertReleaseCommit("0.24.0", "chore(release): prepare 0.24.0"), /Refusing to publish stable/);
  assert.throws(() => assertReleaseCommit("0.24.0", "Release 0.24.1"), /Refusing to publish stable/);
  assert.doesNotThrow(() => assertReleaseCommit("0.24.0-dev.1", "chore(release): prepare 0.24.0-dev.1"));
});

test("existing stable versions retag only from the same commit", () => {
  const head = "a".repeat(40);
  assert.doesNotThrow(() =>
    assertExistingVersionSource("muse-app", "0.24.0", { name: "muse-app", version: "0.24.0", gitHead: head }, head),
  );
  assert.throws(
    () =>
      assertExistingVersionSource(
        "muse-app",
        "0.24.0",
        { name: "muse-app", version: "0.24.0", gitHead: "b".repeat(40) },
        head,
      ),
    /refusing to retag/,
  );
  assert.throws(
    () => assertExistingVersionSource("muse-app", "0.24.0", { name: "muse-app", version: "0.24.0" }, head),
    /unknown commit/,
  );
});

test("version sync, npm floor, and argument guards", () => {
  assert.doesNotThrow(() => assertVersionSync({ a: "0.24.0-dev.1", b: "0.24.0-dev.1" }, "0.24.0-dev.1"));
  assert.doesNotThrow(() => assertVersionSync({ a: "0.24.0", b: "0.24.0" }, "0.24.0"));
  assert.throws(() => assertVersionSync({ a: "0.24.0", b: "0.24.0-dev.1" }, "0.24.0"), /Version sync failed/);
  assert.throws(() => assertVersionSync({ a: "0.24.0-beta.1" }, "0.24.0-beta.1"), /X\.Y\.Z-dev\.N/);
  assert.doesNotThrow(() => assertNpmVersion("11.5.1"));
  assert.throws(() => assertNpmVersion("11.5.0"), /too old for trusted publishing/);
  assert.deepEqual(parseArgs(["--version", "0.24.0-dev.1", "--expected-sha", "a".repeat(40), "--dry-run"]), {
    version: "0.24.0-dev.1",
    expectedSha: "a".repeat(40),
    dryRun: true,
    help: false,
  });
  assert.throws(() => parseArgs(["--version", "0.24.0-rc.1"]), /X\.Y\.Z-dev\.N/);
  assert.throws(() => parseArgs(["--expected-sha", "abc"]), /40-character/);
  assert.throws(() => parseArgs(["--tag", "latest"]), /Unknown argument/);
});

test("repository guard accepts equivalent GitHub URLs and rejects others", () => {
  assert.equal(
    normalizeRepositoryUrl("git+https://github.com/shroomgaze/muse-app.git"),
    "https://github.com/shroomgaze/muse-app",
  );
  assert.doesNotThrow(() =>
    assertRepositoryMatches(
      "pi-muse-app",
      { repository: { url: "https://github.com/shroomgaze/muse-app", directory: "extensions/pi" } },
      "git@github.com:shroomgaze/muse-app.git",
    ),
  );
  assert.throws(
    () =>
      assertRepositoryMatches(
        "muse-app",
        { repository: "https://github.com/someone-else/muse-app" },
        "https://github.com/shroomgaze/muse-app.git",
      ),
    /provenance would fail/,
  );
});

test("pack guard rejects secrets and missing required files", () => {
  const pkg = PACKAGES[0];
  const entry = (files) => ({ name: pkg.name, version: "0.24.0-dev.1", files: files.map((path) => ({ path })) });
  assert.doesNotThrow(() => assertPackContents(pkg, entry(pkg.requiredFiles), "0.24.0-dev.1"));
  assert.throws(
    () => assertPackContents(pkg, entry([...pkg.requiredFiles, ".env"]), "0.24.0-dev.1"),
    /forbidden files: \.env/,
  );
  assert.throws(
    () => assertPackContents(pkg, entry([...pkg.requiredFiles, "scripts/publish-npm.mjs"]), "0.24.0-dev.1"),
    /forbidden files/,
  );
  assert.throws(
    () => assertPackContents(pkg, entry(pkg.requiredFiles.slice(1)), "0.24.0-dev.1"),
    /missing required files/,
  );
});

test("publish workflow routes by version format, OIDC-only, manual dry run kept", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/publish-npm-dev.yml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /^\s+push:\n\s+branches: \[main\]/m);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /needs: test/);
  assert.match(workflow, /id-token: write/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /default: true\n\s+type: boolean/);
  assert.match(workflow, /scripts\/publish-npm\.mjs/);
  assert.match(workflow, /X\.Y\.Z-dev\.N/);
  assert.doesNotMatch(workflow, /NODE_AUTH_TOKEN|NPM_TOKEN|secrets\./);
  assert.doesNotMatch(workflow, /publish-npm-dev\.mjs/);
});
