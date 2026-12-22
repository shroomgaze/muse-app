import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getSettings, openDb, setSettings } from "../src/db.mjs";
import { DbSessionLedger } from "../src/db-ledger.mjs";
import { KeyStore } from "../src/keystore.mjs";

test("SQLite store migrates legacy JSON and serves settings, sessions, keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-db-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ threadCacheMax: 9 }));
  writeFileSync(join(dir, "sessions.json"), JSON.stringify({ sessions: [{ id: "old-chat", pid: 999999, createdAt: 1 }] }));
  const db = openDb(dir);
  assert.deepEqual(getSettings(db), { threadCacheMax: 9 });
  setSettings({ threadCacheMax: 12, keepThreads: false }, db);
  assert.deepEqual(getSettings(db), { threadCacheMax: 12, keepThreads: false });
  setSettings({ keepThreads: null }, db);
  assert.deepEqual(getSettings(db), { threadCacheMax: 12 });

  const ledger = new DbSessionLedger({ db });
  assert.equal(ledger.list()[0].id, "old-chat");
  assert.equal(ledger.stale(1000).length, 1, "dead-owner row is stale");
  ledger.add("new-chat");
  ledger.add("new-chat");
  assert.equal(ledger.list().length, 2);
  ledger.remove("old-chat");
  assert.deepEqual(ledger.list().map((r) => r.id), ["new-chat"]);

  const keys = new KeyStore({ db });
  const created = keys.create("laptop");
  assert.equal(keys.verify(created.key).name, "laptop");
  assert.equal(new KeyStore({ db }).verify(created.key).id, created.id, "keys persist in DB");
  assert.equal(keys.revoke(created.id), true);
  assert.equal(keys.verify(created.key), undefined);
});

test("Accounts and usage persist in SQLite", async () => {
  const { listDbAccounts, nextAccountLabel, recordUsage, removeDbAccount, upsertDbAccount, usageSummary } = await import("../src/db.mjs");
  const dir = mkdtempSync(join(tmpdir(), "muse-db-"));
  const db = openDb(dir);
  assert.equal(nextAccountLabel(db), "Account 1");
  upsertDbAccount({ id: "default", label: "Default", cookie: "hatch_sess=secret" }, db);
  assert.equal(listDbAccounts(db)[0].label, "Default");
  assert.equal(nextAccountLabel(db), "Account 1");
  upsertDbAccount({ id: "account-1", label: "Account 1", cookie: "hatch_sess=two" }, db);
  upsertDbAccount({ id: "account-3", label: "Account 3", cookie: "hatch_sess=three" }, db);
  assert.equal(nextAccountLabel(db), "Account 4");
  removeDbAccount("account-1", db);
  removeDbAccount("account-3", db);
  recordUsage({ method: "POST", path: "/v1/chat/completions", status: 200, ms: 120, model: "muse-spark-1.3", account: "default", apiKeyName: "laptop", promptTokens: 10, completionTokens: 5, cached: true }, db);
  recordUsage({ method: "POST", path: "/v1/chat/completions", status: 500, ms: 80, model: "muse-spark-1.3", account: "default" }, db);
  const usage = usageSummary(db);
  assert.equal(usage.totals.requests, 2);
  assert.equal(usage.totals.errors, 1);
  assert.equal(usage.today.tokens, 15);
  assert.equal(usage.byAccount[0].name, "default");
  assert.equal(removeDbAccount("default", db), true);
  assert.equal(listDbAccounts(db).length, 0);
  assert.equal(nextAccountLabel(db), "Account 1");
});

test("Legacy Default account labels migrate to Account N", async () => {
  const { listDbAccounts, nextAccountLabel, upsertDbAccount } = await import("../src/db.mjs");
  const dir = mkdtempSync(join(tmpdir(), "muse-db-"));
  let db = openDb(dir);
  upsertDbAccount({ id: "default", label: "Default", cookie: "hatch_sess=one" }, db);
  closeDb(dir);
  db = openDb(dir);
  const accounts = listDbAccounts(db);
  assert.equal(accounts[0].label, "Account 1");
  assert.equal(nextAccountLabel(db), "Account 2");
});

test("Session ledger tracks account, idle staleness, and delete failures", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-db-"));
  const db = openDb(dir);
  let now = 1_000_000;
  const ledger = new DbSessionLedger({ db, now: () => now });
  ledger.add("chat-1", { accountId: "main" });
  now += 60 * 60 * 1000; // created an hour ago...
  ledger.touch("chat-1"); // ...but used just now, so not stale
  assert.equal(ledger.stale(10 * 60 * 1000).length, 0);
  now += 11 * 60 * 1000;
  assert.equal(ledger.stale(10 * 60 * 1000).length, 1, "idle past TTL is stale");
  ledger.markDeleteFailed("chat-1", new Error("gateway closed"));
  const row = ledger.list()[0];
  assert.equal(row.accountId, "main");
  assert.equal(row.state, "delete_failed");
  assert.equal(row.deleteAttempts, 1);
  assert.equal(row.lastError, "gateway closed");
});

test("Session ledger lease, delete claim, and persisted thread cache", async () => {
  const { ThreadCache } = await import("../src/core/threads.mjs");
  const dir = mkdtempSync(join(tmpdir(), "muse-db-"));
  const db = openDb(dir);
  let now = 2_000_000;
  const a = new DbSessionLedger({ db, now: () => now, instanceId: "instance-a" });
  const b = new DbSessionLedger({ db, now: () => now, instanceId: "instance-b" });
  a.add("chat-lease", { accountId: "main" });
  assert.equal(b.stale(1000).length, 0, "fresh owner heartbeat blocks other-process cleanup");
  assert.equal(a.claimDelete("chat-lease"), true);
  assert.equal(b.claimDelete("chat-lease"), false, "delete claim is atomic across instances");
  now += 91_000;
  assert.equal(b.stale(1000).length, 1, "expired lease makes the row sweepable");

  const cache = new ThreadCache({ now: () => now });
  a.bindCache(cache);
  cache.remember({
    sessionId: "chat-cached", messages: [{ role: "user", content: "hi" }],
    headerKey: "h", baselineSeq: 4, sessionKey: "sess-1", accountId: "main",
  });
  const restored = new ThreadCache({ now: () => now });
  assert.equal(b.bindCache(restored), 1);
  const hit = restored.find(
    [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: "again" }], "h",
  ).hit;
  assert.equal(hit.sessionId, "chat-cached");
  assert.equal(hit.accountId, "main");
  assert.equal(restored.findBySessionKey("sess-1").sessionId, "chat-cached", "hashed session key restores pinning");
});

test("Session ledger records client identity and chat title", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-db-"));
  const db = openDb(dir);
  const ledger = new DbSessionLedger({ db });
  ledger.add("db-session-1", { accountId: "main" });
  ledger.recordTitle("db-session-1", {
    clientName: "OpenBot",
    clientSessionId: "cfa01e62-0709-40ec-b47a-38d80b800b06",
    title: "OpenBot session: cfa01e62-0709-40ec-b47a-38d80b800b06",
  });
  assert.equal(ledger.titleOf("db-session-1").titledAt, null);
  ledger.markTitled("db-session-1");
  const row = ledger.list()[0];
  assert.equal(row.clientName, "OpenBot");
  assert.equal(row.clientSessionId, "cfa01e62-0709-40ec-b47a-38d80b800b06");
  assert.equal(row.title, "OpenBot session: cfa01e62-0709-40ec-b47a-38d80b800b06");
  assert.ok(row.titledAt);
});
