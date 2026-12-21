// Best-effort import of a signed-in Muse web session from local browser cookie stores.
// Muse has no OAuth/device login: the web app keeps its session in the `hatch_sess` cookie.
// This module reads that cookie from Chromium-based profiles, Firefox, and Safari where possible.
// It never sends cookies anywhere; validation happens through the normal auth flow.

import { execFileSync } from "node:child_process";
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

let DatabaseSync = null;
try {
  ({ DatabaseSync } = createRequire(import.meta.url)("node:sqlite"));
} catch { /* Node without node:sqlite: Chromium/Firefox auto-import is skipped */ }

const COOKIE_NAME = "hatch_sess";
const IV = Buffer.from(" ".repeat(16), "ascii");
let cached = { at: 0, result: undefined };

function isMuseHost(host) {
  const h = String(host ?? "").toLowerCase();
  return h === "muse.ai" || h.endsWith(".muse.ai");
}

function isUsableCookieValue(value) {
  return typeof value === "string" && value.length > 0 && /^[\x20-\x7e]+$/.test(value);
}

export function deriveChromeKey(password, iterations) {
  return pbkdf2Sync(String(password), "saltysalt", iterations, 16, "sha1");
}

/** Decrypt a Chromium `v10`/`v11` cookie value (AES-128-CBC, optional 32-byte host digest prefix). */
export function decryptChromeValue(encryptedValue, hostKey, key) {
  const buf = Buffer.isBuffer(encryptedValue) ? encryptedValue : Buffer.from(encryptedValue ?? []);
  if (buf.length < 4) return undefined;
  const version = buf.subarray(0, 3).toString("ascii");
  if (version !== "v10" && version !== "v11") return undefined;
  let plain;
  try {
    const decipher = createDecipheriv("aes-128-cbc", key, IV);
    plain = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]);
  } catch { return undefined; }
  if (!plain.length) return undefined;
  const hostHash = createHash("sha256").update(String(hostKey)).digest();
  if (plain.length >= 32 && plain.subarray(0, 32).equals(hostHash)) plain = plain.subarray(32);
  const value = plain.toString("utf8");
  return isUsableCookieValue(value) ? value : undefined;
}

function copySqliteDatabase(path) {
  const dir = mkdtempSync(join(tmpdir(), "muse-app-cookie-"));
  const copy = join(dir, "cookies.sqlite");
  copyFileSync(path, copy);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(path + suffix)) copyFileSync(path + suffix, copy + suffix);
  }
  return { dir, copy };
}

function queryRows(path, sql, params) {
  if (!DatabaseSync) return [];
  let copied;
  try {
    copied = copySqliteDatabase(path);
    const db = new DatabaseSync(copied.copy, { readOnly: true });
    try {
      return db.prepare(sql).all(...params);
    } finally {
      db.close();
    }
  } catch {
    return [];
  } finally {
    if (copied) rmSync(copied.dir, { recursive: true, force: true });
  }
}

const keyCache = new Map();

function chromeKeysFor(store) {
  if (keyCache.has(store.label)) return keyCache.get(store.label);
  const keys = [];
  const addPassword = (password, iterations) => {
    if (!password) return;
    const key = deriveChromeKey(password, iterations);
    if (!keys.some((k) => k.equals(key))) keys.push(key);
  };
  if (process.platform === "darwin") {
    for (const args of [
      ["find-generic-password", "-w", "-s", store.service, "-a", store.account],
      ["find-generic-password", "-w", "-s", store.service],
    ]) {
      try {
        const password = execFileSync("security", args, {
          timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
        }).toString("utf8").trim();
        if (password) { addPassword(password, 1003); break; }
      } catch { /* try next lookup */ }
    }
  } else if (process.platform === "linux") {
    try {
      const password = execFileSync("secret-tool", ["lookup", "application", store.keyringName], {
        timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
      }).toString("utf8").trim();
      if (password) addPassword(password, 1);
    } catch { /* keyring helper unavailable */ }
    addPassword("peanuts", 1);
    addPassword("peanuts", 1003);
  }
  keyCache.set(store.label, keys);
  return keys;
}

function chromeStores() {
  const home = process.env.HOME || homedir();
  const stores = [];
  const add = (base, label, service, account, keyringName) => {
    if (existsSync(base)) stores.push({ base, label, service, account, keyringName });
  };
  if (process.platform === "darwin") {
    const base = join(home, "Library", "Application Support");
    add(join(base, "Google", "Chrome"), "Chrome", "Chrome Safe Storage", "Chrome", "chrome");
    add(join(base, "Chromium"), "Chromium", "Chromium Safe Storage", "Chromium", "chromium");
    add(join(base, "BraveSoftware", "Brave-Browser"), "Brave", "Brave Safe Storage", "Brave", "brave");
    add(join(base, "Microsoft Edge"), "Edge", "Microsoft Edge Safe Storage", "Microsoft Edge", "microsoft-edge");
    add(join(base, "Vivaldi"), "Vivaldi", "Vivaldi Safe Storage", "Vivaldi", "vivaldi");
    add(join(base, "Arc", "User Data"), "Arc", "Arc Safe Storage", "Arc", "arc");
  } else if (process.platform === "linux") {
    add(join(home, ".config", "google-chrome"), "Chrome", "", "", "chrome");
    add(join(home, ".config", "chromium"), "Chromium", "", "", "chromium");
    add(join(home, ".config", "BraveSoftware", "Brave-Browser"), "Brave", "", "", "brave");
    add(join(home, ".config", "microsoft-edge"), "Edge", "", "", "microsoft-edge");
    add(join(home, ".config", "vivaldi"), "Vivaldi", "", "", "vivaldi");
  } else if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const base = process.env.LOCALAPPDATA;
    add(join(base, "Google", "Chrome", "User Data"), "Chrome", "", "", "chrome");
    add(join(base, "Chromium", "User Data"), "Chromium", "", "", "chromium");
    add(join(base, "BraveSoftware", "Brave-Browser", "User Data"), "Brave", "", "", "brave");
    add(join(base, "Microsoft", "Edge", "User Data"), "Edge", "", "", "microsoft-edge");
    add(join(base, "Vivaldi", "User Data"), "Vivaldi", "", "", "vivaldi");
  }
  return stores;
}

function chromeCookieDatabases(store) {
  const paths = [];
  let entries;
  try { entries = readdirSync(store.base, { withFileTypes: true }); } catch { return paths; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    for (const rel of [["Cookies"], ["Network", "Cookies"]]) {
      const p = join(store.base, entry.name, ...rel);
      if (existsSync(p)) paths.push(p);
    }
  }
  const direct = join(store.base, "Cookies");
  if (existsSync(direct)) paths.push(direct);
  return paths;
}

function chromeCookieFromDatabase(path, store) {
  const rows = queryRows(
    path,
    "SELECT host_key, value, encrypted_value, CAST(last_access_utc AS REAL) AS last_access_utc FROM cookies WHERE name = ? AND host_key LIKE ? ORDER BY last_access_utc DESC",
    [COOKIE_NAME, "%muse.ai"],
  );
  if (!rows.length) return undefined;
  let keys;
  for (const row of rows) {
    if (!isMuseHost(row.host_key)) continue;
    let value = typeof row.value === "string" && row.value ? row.value : undefined;
    if (!value && row.encrypted_value?.length) {
      if (!keys) keys = chromeKeysFor(store);
      for (const key of keys) {
        value = decryptChromeValue(row.encrypted_value, row.host_key, key);
        if (value) break;
      }
    }
    if (!isUsableCookieValue(value)) continue;
    return { value, source: store.label, at: Number(row.last_access_utc) || 0 };
  }
  return undefined;
}

function firefoxCookieDatabases() {
  const home = process.env.HOME || homedir();
  const roots = [];
  if (process.platform === "darwin") roots.push(join(home, "Library", "Application Support", "Firefox", "Profiles"));
  else if (process.platform === "linux") roots.push(join(home, ".mozilla", "firefox"));
  else if (process.platform === "win32" && process.env.APPDATA) roots.push(join(process.env.APPDATA, "Mozilla", "Firefox", "Profiles"));
  const paths = [];
  for (const root of roots) {
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const p = join(root, entry.name, "cookies.sqlite");
      if (existsSync(p)) paths.push(p);
    }
  }
  return paths;
}

function firefoxCookieFromDatabase(path) {
  const rows = queryRows(
    path,
    "SELECT host, name, value, lastAccessed FROM moz_cookies WHERE name = ? AND host LIKE ? ORDER BY lastAccessed DESC",
    [COOKIE_NAME, "%muse.ai"],
  );
  for (const row of rows) {
    if (!isMuseHost(row.host)) continue;
    if (!isUsableCookieValue(row.value)) continue;
    return { value: row.value, source: "Firefox", at: (Number(row.lastAccessed) || 0) * 1_000_000 };
  }
  return undefined;
}

function readCString(buf, start, end) {
  if (start < 0 || start >= buf.length || start > end) return undefined;
  let stop = start;
  while (stop < buf.length && stop < end && buf[stop] !== 0) stop++;
  if (stop >= buf.length || stop >= end) return undefined;
  return buf.toString("utf8", start, stop);
}

export function parseSafariBinaryCookies(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf.toString("ascii", 0, 4) !== "cook") return [];
  const pageCount = buf.readUInt32BE(4);
  if (pageCount > 1024) return [];
  let cursor = 8;
  const pageSizes = [];
  for (let i = 0; i < pageCount; i++) {
    if (cursor + 4 > buf.length) return [];
    pageSizes.push(buf.readUInt32BE(cursor));
    cursor += 4;
  }
  let pageOffset = cursor;
  const cookies = [];
  for (const size of pageSizes) {
    const pageEnd = Math.min(buf.length, pageOffset + size);
    const page = buf.subarray(pageOffset, pageEnd);
    pageOffset += size;
    if (page.length < 8) continue;
    const count = page.readUInt32LE(4);
    if (count > 10000) continue;
    for (let i = 0; i < count; i++) {
      const offsetPos = 8 + i * 4;
      if (offsetPos + 4 > page.length) break;
      const start = page.readUInt32LE(offsetPos);
      if (start + 24 > page.length) continue;
      const urlOffset = page.readUInt32LE(start + 8);
      const nameOffset = page.readUInt32LE(start + 12);
      const valueOffset = page.readUInt32LE(start + 20);
      const host = readCString(page, start + urlOffset, page.length);
      const name = readCString(page, start + nameOffset, page.length);
      const value = readCString(page, start + valueOffset, page.length);
      if (host && name && isUsableCookieValue(value)) cookies.push({ host, name, value });
    }
  }
  return cookies;
}

function safariCookiePaths() {
  if (process.platform !== "darwin") return [];
  const home = process.env.HOME || homedir();
  return [
    join(home, "Library", "Cookies", "Cookies.binarycookies"),
    join(home, "Library", "Containers", "com.apple.Safari", "Data", "Library", "Cookies", "Cookies.binarycookies"),
  ];
}

function safariCookie() {
  for (const path of safariCookiePaths()) {
    let buf;
    try { buf = readFileSync(path); } catch { continue; }
    for (const row of parseSafariBinaryCookies(buf)) {
      if (row.name !== COOKIE_NAME || !isMuseHost(row.host)) continue;
      return { value: row.value, source: "Safari", at: 0 };
    }
  }
  return undefined;
}

/**
 * Read `hatch_sess` from local browser cookie stores. Returns `{ cookie, source }` or undefined.
 * Results are cached briefly; pass `{ refresh: true }` after the user signs in.
 */
export function readBrowserCookie({ refresh = false, maxAgeMs = 60_000 } = {}) {
  if (["1", "true", "yes", "on"].includes(String(process.env.MUSE_APP_NO_BROWSER_COOKIE ?? "").trim().toLowerCase())) {
    return undefined;
  }
  if (!refresh && Date.now() - cached.at < maxAgeMs) return cached.result;
  let best;
  const consider = (candidate) => {
    if (!candidate || !isUsableCookieValue(candidate.value)) return;
    if (!best || (candidate.at || 0) > (best.at || 0)) best = candidate;
  };
  for (const store of chromeStores()) {
    for (const path of chromeCookieDatabases(store)) consider(chromeCookieFromDatabase(path, store));
  }
  for (const path of firefoxCookieDatabases()) consider(firefoxCookieFromDatabase(path));
  const safari = safariCookie();
  if (safari) consider(safari);
  const result = best ? { cookie: `${COOKIE_NAME}=${best.value}`, source: best.source } : undefined;
  cached = { at: Date.now(), result };
  return result;
}

export function clearBrowserCookieCache() {
  cached = { at: 0, result: undefined };
}
