// Acceptance: the five session behaviours every frontend must preserve.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeChat } from "../src/core/complete-chat.mjs";
import { SessionLedger } from "../src/core/session-ledger.mjs";
import { SessionManager } from "../src/core/session-manager.mjs";
import { ThreadCache } from "../src/core/threads.mjs";
import { createEngine } from "../src/engine.mjs";

class FakeGateway {
  constructor(replies) {
    this.replies = [...replies];
    this.sent = [];
    this.events = [];
    this.seq = 0;
    this.deleted = [];
    this.closed = false;
    this.pending = null;
  }
  async sendChat({ text, items, sessionId }) {
    this.sent.push({ text, items, sessionId });
    (this.pending ??= []).push(this.replies.shift());
    return { messageId: `u-${this.sent.length}`, sessionId };
  }
  async history() {
    while (this.pending?.length) {
      const reply = this.pending.shift();
      this.seq += 2;
      this.events.push({ seq: this.seq - 1, event_name: "message.user", payload: { display_text: "p", content: "p", message_id: `u-${this.seq - 1}` } });
      this.events.push({ seq: this.seq, event_name: "message.assistant", payload: { display_text: reply, content: reply, status: "completed", message_id: `a-${this.seq}`, metadata: { message_kind: "message" } } });
    }
    return this.events;
  }
  async deleteSession(sessionId) { this.deleted.push(sessionId); return true; }
  close() { this.closed = true; }
}

const tool = { type: "function", function: { name: "read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } };
const final = (text) => JSON.stringify({ type: "final", text });

function harness(replies, { ttlMs = 600_000, now } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "muse-app-accept-"));
  const gw = new FakeGateway(replies);
  const threadCache = new ThreadCache({ ttlMs, ...(now ? { now } : {}) });
  const ledger = new SessionLedger({ file: join(dataDir, "sessions.json") });
  const sessions = new SessionManager({ threadCache, ledger, shouldDelete: () => true, threadTtlMs: ttlMs });
  const complete = async (request, sessionKey) => {
    const result = await sessions.runPinned(sessionKey, () => completeChat({
      gateway: gw, request, threadCache, sessionKey,
      onSession: (id) => sessions.onSession(id),
    }));
    sessions.finish(result, gw);
    return result;
  };
  const cleanup = async () => { await sessions.dispose(); rmSync(dataDir, { recursive: true, force: true }); };
  return { gw, threadCache, ledger, sessions, complete, cleanup };
}

test("acceptance: fresh-session hello is ledgered before use and cached", async () => {
  const { gw, ledger, complete, cleanup } = harness([final("hello")]);
  try {
    const result = await complete({ messages: [{ role: "user", content: "hi" }], tools: [tool] }, "s1");
    assert.equal(result.text, "hello");
    assert.deepEqual(ledger.list().map((row) => row.id), [result.sessionId]);
    assert.deepEqual(gw.deleted, []);
  } finally { await cleanup(); }
});

test("acceptance: auxiliary cleanup deletes only the auxiliary chat", async () => {
  const { gw, complete, cleanup } = harness([final("main"), '{"title":"Hi"}']);
  try {
    const main = await complete({ messages: [{ role: "user", content: "work" }], tools: [tool] }, "s1");
    const aux = await complete({
      messages: [{ role: "user", content: "title this" }],
      response_format: { type: "json_object" },
    }, null);
    assert.equal(aux.ephemeral, true);
    assert.deepEqual(gw.deleted, [aux.sessionId]);
    assert.notEqual(aux.sessionId, main.sessionId);
  } finally { await cleanup(); }
});

test("acceptance: idle release deletes, resume recreates with full context", async () => {
  let now = 1_000_000;
  const { gw, sessions, complete, cleanup } = harness([final("one"), final("two")], { ttlMs: 1_000, now: () => now });
  try {
    const first = await complete({ messages: [{ role: "user", content: "remember blue" }], tools: [tool] }, "s1");
    now += 2_000;
    await sessions.sweep(async () => gw);
    assert.deepEqual(gw.deleted, [first.sessionId], "idle chat released");
    const second = await complete({
      messages: [
        { role: "user", content: "remember blue" },
        { role: "assistant", content: "one" },
        { role: "user", content: "what color?" },
      ],
      tools: [tool],
    }, "s1");
    assert.notEqual(second.sessionId, first.sessionId);
    assert.match(gw.sent[1].text, /remember blue/, "resume replays context into the new chat");
  } finally { await cleanup(); }
});

test("acceptance: parallel sessions stay separate, same session serializes", async () => {
  const { gw, complete, cleanup } = harness([final("a1"), final("b1"), final("a2")]);
  try {
    const [a, b] = await Promise.all([
      complete({ messages: [{ role: "user", content: "a" }], tools: [tool] }, "sa"),
      complete({ messages: [{ role: "user", content: "b" }], tools: [tool] }, "sb"),
    ]);
    assert.notEqual(a.sessionId, b.sessionId);
    const a2 = await complete({
      messages: [
        { role: "user", content: "a" },
        { role: "assistant", content: "a1" },
        { role: "user", content: "again" },
      ],
      tools: [tool],
    }, "sa");
    assert.equal(a2.sessionId, a.sessionId, "pinned session reattaches");
    assert.equal(gw.sent.length, 3);
  } finally { await cleanup(); }
});

test("acceptance: compaction rotates to a fresh side chat", async () => {
  const { gw, complete, cleanup } = harness([final("one"), final("two")]);
  try {
    const first = await complete({ messages: [{ role: "user", content: "long history" }], tools: [tool] }, "s1");
    const second = await complete({
      messages: [
        { role: "user", content: "[summary] earlier work on the parser" },
        { role: "user", content: "continue" },
      ],
      tools: [tool],
    }, "s1");
    assert.notEqual(second.sessionId, first.sessionId, "fresh side chat after compaction");
    assert.ok(second.evictedSessions.includes(first.sessionId), "old chat evicted for deletion after success");
    assert.match(gw.sent[1].text, /earlier work on the parser/, "rotation carries the compacted context");
    assert.match(gw.sent[1].text, /Use only the supplied conversation and attachments/, "header carries the context boundary");
  } finally { await cleanup(); }
});

test("acceptance: engine fresh hello end to end", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "muse-app-accept-engine-"));
  try {
    const gw = new FakeGateway([final("hello")]);
    const engine = createEngine({ getGateway: async () => gw, dataDir });
    const result = await engine.complete(
      { model: "muse-spark-1.3", messages: [{ role: "user", content: "hi" }], tools: [tool] },
      { sessionKey: "engine-s1" },
    );
    assert.equal(result.text, "hello");
    await engine.dispose();
    assert.deepEqual(gw.deleted, [], "persisted cache keeps the chat for the next start");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
