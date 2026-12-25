import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { COOKIE_FILE, DATA_DIR, HOME } from "./config.mjs";
import { listDbAccounts, nextAccountLabel, openDb, removeDbAccount, upsertDbAccount } from "./db.mjs";
import { clearBrowserCookieCache, readBrowserCookie } from "./browser-cookies.mjs";
import { accessTokenFor } from "./core/auth.mjs";
import { MuseAuthError } from "./core/errors.mjs";

/** Parse a cookie input: Cookie header, bare hatch_sess value, JSON, or Netscape cookie jar. */
export function parseCookieInput(input) {
  let raw = String(input ?? "").trim();
  if (!raw) throw new MuseAuthError("No Muse cookie provided.");
  if (raw.startsWith("~") || raw.includes("/") || raw.includes("\\")) {
    const path = raw.replace(/^~/, HOME);
    try {
      if (statSync(path).isFile()) raw = readFileSync(path, "utf8").trim();
    } catch { /* not a file path: treat as cookie value */ }
  }
  if (!raw) throw new MuseAuthError("The cookie file is empty.");

  if (raw.startsWith("{")) {
    try {
      const obj = JSON.parse(raw);
      const cookies = obj && typeof obj === "object" && obj.cookies && typeof obj.cookies === "object" ? obj.cookies : obj;
      const pairs = Object.entries(cookies).filter(([, v]) => typeof v === "string");
      if (pairs.length) raw = pairs.map(([k, v]) => `${k}=${v}`).join("; ");
    } catch { throw new MuseAuthError("Could not parse the JSON cookie data."); }
  }

  // Netscape cookie jar (curl / browser export). Filter host and strip #HttpOnly_.
  if (raw.includes("\t")) {
    const rows = [];
    let jarRows = 0;
    for (let line of raw.split(/\r?\n/)) {
      line = line.replace(/^#HttpOnly_/, "");
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      const cols = line.split("\t");
      if (cols.length >= 7) {
        jarRows++;
        const host = cols[0].toLowerCase();
        if (host === "muse.ai" || host === ".muse.ai") rows.push(`${cols[5]}=${cols[6]}`);
      }
    }
    if (jarRows > 0) {
      if (!rows.length) throw new MuseAuthError("The cookie jar has no muse.ai rows.");
      raw = rows.join("; ");
    }
  }

  raw = raw.replace(/^Cookie:\s*/i, "").replace(/\s*\r?\n\s*/g, "; ").trim();
  if (!raw.includes("=")) raw = `hatch_sess=${raw}`;
  if (!/(^|;\s*)hatch_sess=/.test(raw)) throw new MuseAuthError("The cookie input contains no hatch_sess entry.");
  return raw;
}

export function cookiePaths() {
  return [COOKIE_FILE];
}

export function readSavedCookie() {
  // Single source of truth: the "default" account in SQLite.
  try {
    const account = listDbAccounts(openDb(DATA_DIR)).find((a) => a.id === "default");
    if (account?.cookie) return parseCookieInput(account.cookie);
  } catch { /* fall through to the legacy file */ }
  for (const path of cookiePaths()) {
    try {
      const text = readFileSync(path, "utf8").trim();
      if (text) return parseCookieInput(text);
    } catch (e) {
      if (existsSync(path) && e instanceof MuseAuthError) throw e;
    }
  }
  return undefined;
}

export const NO_MUSE_LOGIN_MESSAGE =
  "No Muse login found. Sign in at https://muse.ai/ in a local browser, use `/login` in Pi, or run `muse-app login` / `npx -y muse-app login`; or set MUSE_COOKIE.";

function existingCookie() {
  if (process.env.MUSE_COOKIE?.trim()) return parseCookieInput(process.env.MUSE_COOKIE);
  return readSavedCookie();
}

/**
 * Find a cookie without asking: MUSE_COOKIE, then the saved login (SQLite default account).
 * Pass `{ browser: true }` to also import a signed-in local browser cookie on demand.
 */
export function findCookie({ browser = false } = {}) {
  const cookie = existingCookie();
  if (cookie) return cookie;
  if (browser) {
    const found = readBrowserCookie({ refresh: true });
    if (found) {
      const cookie = parseCookieInput(found.cookie);
      if (cookie) return cookie;
    }
  }
  throw new MuseAuthError(NO_MUSE_LOGIN_MESSAGE);
}

/**
 * Side-effect-free login detection for provider availability checks.
 * Reads the saved login/env first, then a cached local browser lookup. Never
 * validates over the network or writes the database.
 */
export function detectMuseLogin({ browser = true } = {}) {
  try {
    if (existingCookie()) return { source: "saved" };
  } catch {
    return undefined;
  }
  if (!browser) return undefined;
  try {
    const found = readBrowserCookie();
    if (!found?.cookie) return undefined;
    parseCookieInput(found.cookie);
    return { source: found.source ?? "browser" };
  } catch {
    return undefined;
  }
}

/**
 * Resolve a usable Muse cookie for a native frontend request. If no saved/env
 * login exists, import a local signed-in browser cookie, validate it with
 * Muse before saving, and persist it in the shared account database.
 * `find`, `readBrowser`, `validate` and `save` are injectable for offline tests.
 */
export async function ensureMuseLogin({
  signal,
  find = existingCookie,
  readBrowser = () => readBrowserCookie({ refresh: true }),
  validate = accessTokenFor,
  save = saveCookie,
} = {}) {
  const existing = await find();
  if (existing) return { cookie: existing, source: "saved", imported: false };
  let found;
  try {
    found = await readBrowser();
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    found = undefined;
  }
  if (!found?.cookie) throw new MuseAuthError(NO_MUSE_LOGIN_MESSAGE);
  const cookie = parseCookieInput(found.cookie);
  await validate(cookie, { signal, force: true });
  save(cookie);
  return { cookie, source: found.source ?? "browser", imported: true };
}

export function saveCookie(cookieInput) {
  const cookie = parseCookieInput(cookieInput);
  const db = openDb(DATA_DIR);
  const current = listDbAccounts(db).find((account) => account.id === "default");
  upsertDbAccount({ id: "default", label: current?.label || nextAccountLabel(db), cookie }, db);
  try { unlinkSync(COOKIE_FILE); } catch { /* legacy file already gone */ }
  clearBrowserCookieCache();
  return cookie;
}

export function clearSavedCookie() {
  let removed = false;
  try { removed = removeDbAccount("default", openDb(DATA_DIR)); } catch { /* ignore */ }
  try { unlinkSync(COOKIE_FILE); removed = true; } catch { /* no legacy file */ }
  clearBrowserCookieCache();
  return removed;
}
