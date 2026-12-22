import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountPool } from "../src/accounts.mjs";
import { KeyStore } from "../src/keystore.mjs";
import { startGateway } from "../src/gateway.mjs";
import { openDb } from "../src/db.mjs";

const fakeGateway = () => ({
  closed: false, replies: ['{"type":"final","text":"ok"}'], events: [], seq: 0,
  sent: [],
  async sendChat({ text, sessionId }) {
    this.sent.push({ text, sessionId });
    this.seq += 2;
    const reply = this.replies.shift() ?? '{"type":"final","text":"ok"}';
    this.events.push({ seq: this.seq, event_name: "message.assistant", payload: { display_text: reply, content: reply, status: "completed", message_id: `a-${this.seq}`, metadata: { message_kind: "message" } } });
    return { messageId: `u-${this.sent.length}`, sessionId };
  },
  async history() { return this.events; },
  async deleteSession() { return true; },
  close() { this.closed = true; },
});

test("AccountPool prefers higher remaining quota, then least recently used, and skips failing accounts", async () => {
  let now = 1000;
  const accounts = [
    { id: "exhausted", cookie: "hatch_sess=a", quota: { remainingPercent: 0, percentUsed: 100 } },
    { id: "healthy", cookie: "hatch_sess=b", quota: { remainingPercent: 50, percentUsed: 50 } },
    { id: "tight", cookie: "hatch_sess=c", quota: { remainingPercent: 2, percentUsed: 98 } },
  ];
  const created = [];
  const pool = new AccountPool({
    accounts,
    now: () => now,
    connect: async ({ cookie }) => {
      if (cookie === "hatch_sess=bad") throw new Error("login expired");
      const g = fakeGateway();
      g.cookie = cookie;
      created.push(g);
      return g;
    },
  });
  const first = await pool.getGateway();
  assert.equal(first.cookie, "hatch_sess=b", "healthy account is chosen first");
  now += 100;
  const second = await pool.getGateway();
  assert.equal(second.cookie, "hatch_sess=b", "a healthy account stays preferred over low-quota accounts");
  assert.equal(pool.describe().find((a) => a.id === "healthy").quota.remainingPercent, 50);
  const topped = new AccountPool({
    accounts: [
      { id: "capped", cookie: "hatch_sess=x", quota: { remainingPercent: 0, topupBalance: 3_000_000, topupTotal: 3_000_000 } },
      { id: "tight2", cookie: "hatch_sess=y", quota: { remainingPercent: 2 } },
    ],
    connect: async ({ cookie }) => ({ cookie, closed: false }),
  });
  assert.equal((await topped.getGateway()).cookie, "hatch_sess=x", "additional tokens keep a capped account ahead of a tight one");
  assert.equal(topped.describe()[0].quota.additionalTokens, 3_000_000);
  pool.states.find((s) => s.id === "healthy").quota = { remainingPercent: 0, percentUsed: 100 };
  now += 100;
  const third = await pool.getGateway();
  assert.equal(third.cookie, "hatch_sess=c", "tight account is used before exhausted accounts");
  pool.states.find((s) => s.id === "tight").quota = { remainingPercent: 0, percentUsed: 100 };
  now += 100;
  const fourth = await pool.getGateway();
  assert.equal(fourth.cookie, "hatch_sess=a", "exhausted account is used only as a last resort");
  assert.equal(created.length, 3);
  const described = pool.describe();
  assert.equal(JSON.stringify(described).includes("hatch_sess"), false, "credentials are never exposed");

  // A failing account is cooled down and the pool falls through to another account.
  const failPool = new AccountPool({
    accounts: [
      { id: "broken", cookie: "hatch_sess=bad" },
      { id: "working", cookie: "hatch_sess=ok" },
    ],
    now: () => now,
    connect: async ({ cookie }) => {
      if (cookie === "hatch_sess=bad") throw new Error("login expired");
      const g = fakeGateway();
      g.cookie = cookie;
      return g;
    },
  });
  const ok = await failPool.getGateway();
  assert.equal(ok.cookie, "hatch_sess=ok");
  const desc = failPool.describe().find((a) => a.id === "broken");
  assert.equal(desc.error, "login expired");
  assert.equal(desc.coolingDown, true);

  const quotaPool = new AccountPool({
    accounts: [{ id: "one", cookie: "hatch_sess=one" }],
    connect: async () => fakeGateway(),
    getQuota: async () => ({ remainingPercent: 42, percentUsed: 58, tierName: "Plan" }),
  });
  const refreshed = await quotaPool.refreshQuota();
  assert.equal(refreshed[0].ok, true);
  assert.equal(quotaPool.describe()[0].quota.remainingPercent, 42);
});

test("KeyStore stores only hashes and supports create/list/verify/revoke", () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-keys-"));
  const file = join(dir, "keys.json");
  const store = new KeyStore({ file });
  const created = store.create("ci");
  assert.match(created.key, /^muse_sk_/);
  assert.equal(store.size, 1);
  const listed = store.list();
  assert.equal(listed[0].name, "ci");
  assert.equal(listed[0].key, undefined);
  assert.equal(listed[0].hash, undefined);
  assert.equal(store.verify(created.key).id, created.id);
  assert.equal(store.verify("wrong"), undefined);
  const saved = readFileSync(file, "utf8");
  assert.ok(!saved.includes(created.key), "plaintext key is never persisted");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(store.revoke(created.id), true);
  assert.equal(store.verify(created.key), undefined);
  assert.equal(store.revoke(created.id), false);
});

test("Gateway admin API manages keys, status, requests; key auth gates /v1", async () => {
  const dir = mkdtempSync(join(tmpdir(), "muse-admin-"));
  const keyStore = new KeyStore({ file: join(dir, "keys.json") });
  const gw = fakeGateway();
  const serverInfo = await startGateway({
    port: 0, host: "127.0.0.1", apiKey: "", adminKey: "admin-secret",
    keyStore, db: openDb(dir), getGateway: async () => gw, threadCache: null,
  });
  const admin = { Authorization: "Bearer admin-secret", "Content-Type": "application/json" };
  try {
    const url = serverInfo.url;
    assert.equal((await fetch(`${url}/admin/status`)).status, 401);
    const statusRes = await fetch(`${url}/admin/status`, { headers: admin });
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.ok, true);
    assert.equal(status.keys.fileBacked, true);

    const createRes = await fetch(`${url}/admin/keys`, {
      method: "POST", headers: admin, body: JSON.stringify({ name: "client" }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.match(created.key, /^muse_sk_/);
    const secondCreate = await fetch(`${url}/admin/keys`, {
      method: "POST", headers: admin, body: JSON.stringify({ name: "backup" }),
    });
    const second = await secondCreate.json();

    assert.equal((await fetch(`${url}/v1/models`)).status, 401, "auth turns on once a key exists");
    assert.equal((await fetch(`${url}/v1/models`, { headers: { Authorization: `Bearer ${created.key}` } })).status, 200);
    const listRes = await fetch(`${url}/admin/keys`, { headers: admin });
    const listed = await listRes.json();
    assert.equal(listed.data.length, 2);
    assert.equal(listed.data[0].key, undefined);

    const reqRes = await fetch(`${url}/admin/requests?limit=10`, { headers: admin });
    const reqs = await reqRes.json();
    assert.ok(reqs.data.some((r) => r.path === "/v1/models" && r.status === 200));
    assert.ok(reqs.data.some((r) => r.path === "/v1/models" && r.status === 401));

    const delRes = await fetch(`${url}/admin/keys/${created.id}`, { method: "DELETE", headers: admin });
    assert.equal(delRes.status, 200);
    assert.equal((await fetch(`${url}/v1/models`, { headers: { Authorization: `Bearer ${created.key}` } })).status, 401);
    assert.equal((await fetch(`${url}/v1/models`, { headers: { Authorization: `Bearer ${second.key}` } })).status, 200);
  } finally {
    await new Promise((resolve) => serverInfo.server.close(resolve));
  }
});

test("Gateway admin requires login without MUSE_APP_ADMIN_KEY and pools expose accounts", async () => {
  const disabled = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", adminKey: "", db: openDb(mkdtempSync(join(tmpdir(), "muse-admin-"))), getGateway: async () => fakeGateway(), threadCache: null });
  try {
    const res = await fetch(`${disabled.url}/admin/status`);
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, "admin_login_required");
  } finally {
    await new Promise((resolve) => disabled.server.close(resolve));
  }

  const pool = new AccountPool({
    accounts: [{ id: "acct", label: "Main", cookie: "hatch_sess=x" }],
    connect: async () => fakeGateway(),
  });
  const started = await startGateway({
    port: 0, host: "127.0.0.1", apiKey: "", adminKey: "adm", db: openDb(mkdtempSync(join(tmpdir(), "muse-admin-"))), accounts: pool, threadCache: null,
  });
  try {
    const accountsRes = await fetch(`${started.url}/admin/accounts`, { headers: { Authorization: "Bearer adm" } });
    const accounts = await accountsRes.json();
    assert.equal(accounts.data[0].id, "acct");
    assert.equal(JSON.stringify(accounts).includes("hatch_sess"), false);
    const chat = await fetch(`${started.url}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", messages: [{ role: "user", content: "hello" }] }),
    });
    assert.equal(chat.status, 200);
    const reqs = await (await fetch(`${started.url}/admin/requests`, { headers: { Authorization: "Bearer adm" } })).json();
    assert.ok(reqs.data.some((r) => r.path === "/v1/chat/completions" && r.account === "acct"));
  } finally {
    pool.close();
    await new Promise((resolve) => started.server.close(resolve));
  }
});

test("AccountPool warmup pre-connects enabled accounts only", async () => {
  const connected = [];
  const pool = new AccountPool({
    accounts: [
      { id: "on", cookie: "hatch_sess=on" },
      { id: "off", cookie: "hatch_sess=off", enabled: false },
    ],
    connect: async ({ cookie, signal }) => {
      assert.equal(signal, undefined, "shared connect inherits no caller signal");
      connected.push(cookie);
      return { cookie, closed: false };
    },
  });
  await pool.warmup();
  assert.deepEqual(connected, ["hatch_sess=on"]);
  assert.equal(pool.describe().find((a) => a.id === "on").connected, true);
  assert.equal((await pool.getGateway()).cookie, "hatch_sess=on");
  assert.equal(connected.length, 1, "warm gateway is reused, not reconnected");
});

test("Gateway thread cache routes hits back to the owning account", async () => {
  const { ThreadCache } = await import("../src/core/threads.mjs");
  const { DbSessionLedger } = await import("../src/db-ledger.mjs");
  const dir = mkdtempSync(join(tmpdir(), "muse-affinity-"));
  const db = openDb(dir);
  const gateways = { "hatch_sess=a": fakeGateway(), "hatch_sess=b": fakeGateway() };
  const pool = new AccountPool({
    accounts: [
      { id: "a", cookie: "hatch_sess=a", quota: { remainingPercent: 90 } },
      { id: "b", cookie: "hatch_sess=b", quota: { remainingPercent: 10 } },
    ],
    connect: async ({ cookie }) => gateways[cookie],
  });
  const info = await startGateway({
    port: 0, host: "127.0.0.1", apiKey: "", db, accounts: pool,
    threadCache: new ThreadCache(), sessionLedger: new DbSessionLedger({ db }),
  });
  try {
    const post = (messages) => fetch(`${info.url}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", messages }),
    });
    assert.equal((await post([{ role: "user", content: "hi" }])).status, 200);
    assert.equal(gateways["hatch_sess=a"].sent.length, 1, "healthy account takes the first turn");
    // Quota flips: a fresh request would pick b, but the cached chat lives on a.
    pool.states.find((s) => s.id === "a").quota = { remainingPercent: 0 };
    pool.states.find((s) => s.id === "b").quota = { remainingPercent: 99 };
    assert.equal((await post([
      { role: "user", content: "hi" }, { role: "assistant", content: "ok" }, { role: "user", content: "again" },
    ])).status, 200);
    assert.equal(gateways["hatch_sess=a"].sent.length, 2, "cache hit stays on its owning account");
    assert.equal(gateways["hatch_sess=b"].sent.length, 0);
    assert.match(gateways["hatch_sess=a"].sent[1].text, /CONVERSATION UPDATE/, "delta prompt on the owning account");
  } finally {
    await info.dispose();
    await new Promise((r) => info.server.close(r));
  }
});
