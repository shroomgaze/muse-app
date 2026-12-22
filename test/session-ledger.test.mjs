import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionLedger } from "../src/core/session-ledger.mjs";
import { startGateway } from "../src/gateway.mjs";

test("SessionLedger records, removes, and flags dead-owner leftovers", () => {
  const file = join(mkdtempSync(join(tmpdir(), "muse-ledger-")), "sessions.json");
  const ledger = new SessionLedger({ file });
  ledger.add("s1");
  ledger.add("s1");
  assert.equal(ledger.list().length, 1);
  assert.equal(ledger.stale(60_000).length, 0);
  writeFileSync(file, JSON.stringify({ sessions: [{ id: "old", pid: 999999, createdAt: Date.now() }] }));
  assert.deepEqual(ledger.stale(60_000).map((r) => r.id), ["old"]);
  ledger.remove("old");
  assert.equal(ledger.list().length, 0);
});

test("Gateway ledgers sessions, retries failed deletes, sweeps leftovers", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "muse-ledger-")), "sessions.json");
  writeFileSync(file, JSON.stringify({ sessions: [{ id: "leftover", pid: 999999, createdAt: Date.now() }] }));
  const ledger = new SessionLedger({ file });
  const deleted = [];
  let failNext = true;
  const gw = {
    seq: 0,
    async sendChat({ sessionId }) { return { messageId: "u1", sessionId }; },
    async history() {
      this.seq += 2;
      return [{ seq: this.seq, event_name: "message.assistant", payload: { display_text: '{"type":"final","text":"ok"}', content: '{"type":"final","text":"ok"}', status: "completed", message_id: `a-${this.seq}`, metadata: { message_kind: "message" } } }];
    },
    async deleteSession(id) {
      if (id !== "leftover" && failNext) { failNext = false; return false; }
      deleted.push(id);
      return true;
    },
  };
  const info = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, threadCache: null, sessionLedger: ledger });
  try {
    await info.cleanupSessions();
    assert.ok(deleted.includes("leftover"));
    const res = await fetch(`${info.url}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    await res.json();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ledger.list().length, 1); // delete failed once, still recorded
    await info.cleanupSessions();
    assert.equal(ledger.list().length, 0); // retry succeeded
  } finally {
    await info.dispose();
    await new Promise((r) => info.server.close(r));
  }
});

test("Gateway titles cached side chats by client", async () => {
  const { ThreadCache } = await import("../src/core/threads.mjs");
  const renamed = [];
  const gw = {
    seq: 0,
    async sendChat({ sessionId }) { return { messageId: "u1", sessionId }; },
    async history() {
      this.seq += 2;
      return [{ seq: this.seq, event_name: "message.assistant", payload: { display_text: '{"type":"final","text":"ok"}', content: '{"type":"final","text":"ok"}', status: "completed", message_id: `a-${this.seq}`, metadata: { message_kind: "message" } } }];
    },
    async deleteSession() { return true; },
    async renameSession(id, title) { renamed.push([id, title]); return true; },
  };
  const info = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, threadCache: new ThreadCache() });
  try {
    const tools = [{ type: "function", function: { name: "mcp__acmeapp_5b4cb186__list_agents", parameters: { type: "object", properties: {} } } }];
    const post = (messages) => fetch(`${info.url}/v1/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "muse-spark-1.3", messages, tools }) });
    assert.equal((await post([{ role: "user", content: "hi" }])).status, 200);
    assert.equal((await post([{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }, { role: "user", content: "again" }])).status, 200);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(renamed.length, 1);
    assert.match(renamed[0][1], /^Acmeapp session: [0-9a-f-]{36}$/);
  } finally {
    await info.dispose();
    await new Promise((r) => info.server.close(r));
  }
});
