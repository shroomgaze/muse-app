import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { changelogEntries, loadChangelog, parseChangelog } from "../src/changelog.mjs";
import { VERSION } from "../src/config.mjs";

test("parseChangelog reads version sections, dates, bullets, and wrapped lines", () => {
  const entries = parseChangelog([
    "# Changelog",
    "",
    "## 1.2.0 — 2026-01-02",
    "",
    "- New thing",
    "  that wraps.",
    "- Another thing",
    "",
    "## 1.1.0",
    "",
    "- Old thing",
    "",
    "## not-a-version",
    "",
    "- Ignored",
  ].join("\n"));
  assert.deepEqual(entries, [
    {
      version: "1.2.0",
      date: "2026-01-02",
      notes: ["New thing that wraps.", "Another thing"],
      groups: [{ title: null, notes: ["New thing that wraps.", "Another thing"] }],
    },
    {
      version: "1.1.0",
      date: null,
      notes: ["Old thing"],
      groups: [{ title: null, notes: ["Old thing"] }],
    },
  ]);
});

test("parseChangelog keeps ### group headings", () => {
  const entries = parseChangelog([
    "## 1.2.0 — 2026-01-02",
    "",
    "### Features",
    "",
    "- New thing",
    "",
    "### Fixes",
    "",
    "- Fixed thing",
    "  that wraps.",
  ].join("\n"));
  assert.deepEqual(entries[0].notes, ["New thing", "Fixed thing that wraps."]);
  assert.deepEqual(entries[0].groups, [
    { title: "Features", notes: ["New thing"] },
    { title: "Fixes", notes: ["Fixed thing that wraps."] },
  ]);
});

test("changelogEntries returns only versions after since, up to current", () => {
  const entries = parseChangelog([
    "## 2.0.0", "- Future", "",
    "## 1.2.0", "- New", "",
    "## 1.1.0", "- Mid", "",
    "## 1.0.0", "- Old",
  ].join("\n"));
  assert.deepEqual(
    changelogEntries({ since: "1.0.0", current: "1.2.0", entries }).map((e) => e.version),
    ["1.2.0", "1.1.0"],
  );
  assert.deepEqual(
    changelogEntries({ current: "1.2.0", entries, limit: 1 }).map((e) => e.version),
    ["1.2.0"],
  );
  assert.throws(() => changelogEntries({ since: "nope", current: "1.2.0", entries }), /Invalid version/);
});

test("bundled changelog covers the current version and ships in the package", () => {
  const entries = loadChangelog();
  assert.ok(entries.length > 0, "CHANGELOG.md parses to entries");
  assert.equal(entries[0].version, VERSION, "newest changelog entry matches VERSION; add notes when bumping");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.ok(pkg.files.includes("CHANGELOG.md"), "CHANGELOG.md is included in the npm tarball");
  const dashboard = readFileSync(new URL("../src/dashboard.html", import.meta.url), "utf8");
  assert.match(dashboard, /muse-app-pending-changelog/);
  assert.match(dashboard, /\/admin\/api\/changelog/);
  assert.match(dashboard, /What's new in v/);
});
