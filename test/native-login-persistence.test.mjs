import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "muse-app-native-login-db-"));
process.env.MUSE_APP_DATA_DIR = dataDir;
process.env.MUSE_APP_NO_ENV_FILE = "1";
delete process.env.MUSE_COOKIE;
delete process.env.MUSE_APP_NO_BROWSER_COOKIE;

const { clearSavedCookie, ensureMuseLogin, readSavedCookie } = await import("../src/cookies.mjs");
const { closeDb, listDbAccounts, openDb } = await import("../src/db.mjs");

test.after(() => {
  clearSavedCookie();
  closeDb(dataDir);
  rmSync(dataDir, { recursive: true, force: true });
});

test("ensureMuseLogin persists an imported browser login in the shared account database", async () => {
  let validated = 0;
  const first = await ensureMuseLogin({
    find: () => undefined,
    readBrowser: () => ({ cookie: "hatch_sess=persisted-login", source: "Firefox" }),
    validate: async (cookie) => {
      validated++;
      assert.equal(cookie, "hatch_sess=persisted-login");
    },
  });
  assert.deepEqual(first, {
    cookie: "hatch_sess=persisted-login",
    source: "Firefox",
    imported: true,
  });
  assert.equal(validated, 1);
  const accounts = listDbAccounts(openDb(dataDir));
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].id, "default");
  assert.equal(accounts[0].cookie, "hatch_sess=persisted-login");
  assert.equal(readSavedCookie(), "hatch_sess=persisted-login");

  let browserCalls = 0;
  const second = await ensureMuseLogin({
    readBrowser: () => { browserCalls++; return { cookie: "hatch_sess=replacement" }; },
    validate: async () => { throw new Error("must not revalidate saved login"); },
  });
  assert.deepEqual(second, {
    cookie: "hatch_sess=persisted-login",
    source: "saved",
    imported: false,
  });
  assert.equal(browserCalls, 0);
});
