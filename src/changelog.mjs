// Bundled changelog parsing for the dashboard "What's new" dialog.
// Notes ship inside the package (CHANGELOG.md) so showing them after an
// update needs no network call and sends no data anywhere.
import { readFileSync } from "node:fs";
import { VERSION } from "./config.mjs";
import { compareVersions, parseVersion } from "./update.mjs";

const CHANGELOG_URL = new URL("../CHANGELOG.md", import.meta.url);
const RELEASE_TAG_BASE = "https://raw.githubusercontent.com/shroomgaze/muse-app/v";
const RELEASE_FETCH_TIMEOUT_MS = 8_000;
const RELEASE_CACHE_MAX = 24;
const releaseEntryCache = new Map();

/**
 * Parse `## x.y.z — date` sections into entries. Bullets may sit under
 * `### Group` headings (Features, Fixes, …); `notes` stays the flat list
 * and `groups` preserves the grouping for display.
 */
export function parseChangelog(text) {
  const entries = [];
  let current = null;
  let group = null;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const heading = /^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*(?:[—–-]\s*(.+))?$/.exec(line.trim());
    if (heading) {
      current = { version: heading[1], date: heading[2]?.trim() || null, notes: [], groups: [] };
      group = null;
      entries.push(current);
      continue;
    }
    const groupHeading = /^###\s+(.+)$/.exec(line.trim());
    if (current && groupHeading) {
      group = { title: groupHeading[1].trim(), notes: [] };
      current.groups.push(group);
      continue;
    }
    if (/^#{1,6}\s/.test(line.trim())) { current = null; group = null; continue; }
    const bullet = /^[-*]\s+(.+)$/.exec(line.trim());
    if (current && bullet) {
      const note = bullet[1].trim();
      current.notes.push(note);
      if (!group) { group = { title: null, notes: [] }; current.groups.push(group); }
      group.notes.push(note);
    } else if (current && current.notes.length && /^\s{2,}\S/.test(line)) {
      // Wrapped bullet continuation line.
      current.notes[current.notes.length - 1] += ` ${line.trim()}`;
      const lastGroup = current.groups[current.groups.length - 1];
      if (lastGroup?.notes.length) lastGroup.notes[lastGroup.notes.length - 1] += ` ${line.trim()}`;
    }
  }
  for (const entry of entries) entry.groups = entry.groups.filter((g) => g.notes.length);
  return entries
    .filter((entry) => parseVersion(entry.version) && entry.notes.length)
    .sort((a, b) => compareVersions(b.version, a.version));
}

let cachedEntries = null;
export function loadChangelog() {
  if (cachedEntries) return cachedEntries;
  try { cachedEntries = parseChangelog(readFileSync(CHANGELOG_URL, "utf8")); }
  catch { cachedEntries = []; }
  return cachedEntries;
}

/**
 * Entries newer than `since` and no newer than the running version, newest
 * first. Without `since`, returns the most recent entries up to `limit`.
 */
export function changelogEntries({ since = null, current = VERSION, entries = loadChangelog(), limit = 10 } = {}) {
  const visible = entries.filter((entry) => compareVersions(entry.version, current) <= 0);
  if (since === null || since === undefined || since === "") return visible.slice(0, limit);
  if (!parseVersion(since)) throw new Error(`Invalid version: ${since}`);
  return visible.filter((entry) => compareVersions(entry.version, since) > 0);
}

function entryView(entry) {
  return { version: entry.version, date: entry.date, groups: entry.groups, notes: entry.notes };
}

/** Bundled notes for versions already installed here; null for future versions. */
export function localChangelogEntry(version) {
  const clean = String(version ?? "").trim().replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(clean) || !parseVersion(clean)) return null;
  if (compareVersions(clean, VERSION) > 0) return null;
  const entry = loadChangelog().find((item) => item.version === clean);
  return entry ? entryView(entry) : null;
}

/**
 * Release notes for an update target (on demand from the dashboard update
 * prompt). Uses the bundled changelog for versions already installed and
 * otherwise fetches the tag's CHANGELOG.md from GitHub, caching successes in
 * memory. Sends no account, machine, or usage data.
 */
export async function releaseChangelogEntry(version, { fetchImpl = globalThis.fetch, timeoutMs = RELEASE_FETCH_TIMEOUT_MS } = {}) {
  const clean = String(version ?? "").trim().replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(clean) || !parseVersion(clean)) {
    throw new Error(`Invalid version: ${version}`);
  }
  const local = localChangelogEntry(clean);
  if (local) return local;
  if (releaseEntryCache.has(clean)) return releaseEntryCache.get(clean);
  if (typeof fetchImpl !== "function") throw new Error("Release notes require fetch().");
  let res;
  try {
    res = await fetchImpl(`${RELEASE_TAG_BASE}${clean}/CHANGELOG.md`, {
      headers: { Accept: "text/plain" },
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error(`Could not reach GitHub to load release notes for v${clean}.`);
  }
  if (!res.ok) throw new Error(`Release notes for v${clean} are not available (HTTP ${res.status}).`);
  const text = await res.text();
  const entry = parseChangelog(text).find((item) => item.version === clean);
  if (!entry) throw new Error(`Release notes for v${clean} were not found.`);
  const view = entryView(entry);
  releaseEntryCache.set(clean, view);
  if (releaseEntryCache.size > RELEASE_CACHE_MAX) releaseEntryCache.delete(releaseEntryCache.keys().next().value);
  return view;
}
