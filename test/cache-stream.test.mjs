import test from "node:test";
import assert from "node:assert/strict";
import { completeChat } from "../src/core.mjs";
import { startGateway } from "../src/gateway.mjs";
import { ThreadCache } from "../src/threads.mjs";

class FakeGateway {
  constructor(replies) {
    this.replies = [...replies];
    this.sent = [];
    this.events = [];
    this.seq = 0;
    this.pending = [];
    this.closed = false;
    this.deleted = [];
  }
  async sendChat({ text, sessionId }) {
    this.sent.push({ text, sessionId });
    this.pending.push(this.replies.shift());
    return { messageId: `u-${this.sent.length}`, sessionId };
  }
  async history() {
    while (this.pending.length) {
      const reply = this.pending.shift();
      this.seq += 2;
      this.events.push({ seq: this.seq - 1, event_name: "message.user", payload: { content: "prompt", message_id: `u-${this.seq - 1}` } });
      this.events.push({
        seq: this.seq, event_name: "message.assistant",
        payload: { display_text: reply, content: reply, status: "completed", message_id: `a-${this.seq}`, metadata: { message_kind: "message" } },
      });
    }
    return this.events;
  }
  async deleteSession(id) { this.deleted.push(id); return true; }
  close() {}
}

class PartialGateway extends FakeGateway {
  constructor(partial, final, commentary = "Checking memory.") {
    super([]);
    this.partial = partial;
    this.final = final;
    this.commentary = commentary;
    this.stage = 0;
  }
  async sendChat({ text, sessionId }) {
    this.sent.push({ text, sessionId });
    return { messageId: `u-${this.sent.length}`, sessionId };
  }
  async history() {
    if (this.stage === 0) {
      this.stage = 1;
      return [
        { seq: 1, event_name: "message.user", payload: { content: "prompt", message_id: "u-1" } },
        { seq: 2, event_name: "message.assistant", payload: { display_text: this.commentary, content: this.commentary, status: "completed", message_id: "a-2", metadata: { message_kind: "commentary", recipient: "commentary" } } },
        { seq: 3, event_name: "message.assistant", payload: { display_text: this.partial, content: this.partial, message_id: "a-3", metadata: { message_kind: "message" } } },
      ];
    }
    this.stage++;
    return [
      { seq: 1, event_name: "message.user", payload: { content: "prompt", message_id: "u-1" } },
      { seq: 2, event_name: "message.assistant", payload: { display_text: this.commentary, content: this.commentary, status: "completed", message_id: "a-2", metadata: { message_kind: "commentary", recipient: "commentary" } } },
      { seq: 3, event_name: "message.assistant", payload: { display_text: this.final, content: this.final, status: "completed", message_id: "a-3", metadata: { message_kind: "message" } } },
    ];
  }
}

test("ThreadCache matches exact prefixes, requires an appended message, and evicts", () => {
  let now = 1000;
  const cache = new ThreadCache({ maxEntries: 2, ttlMs: 10_000, now: () => now });
  const h = "header";
  const m1 = [{ role: "user", content: "hi" }];
  assert.equal(cache.find(m1, h).hit, null);
  cache.remember({ sessionId: "s1", messages: m1, headerKey: h, baselineSeq: 2 });
  assert.equal(cache.find(m1, h).hit, null, "same messages do not need reuse");
  assert.equal(cache.find([...m1, { role: "assistant", content: "hello" }], h).hit.sessionId, "s1");
  assert.equal(cache.find([...m1], "different-header").hit, null);
  now += 10;
  cache.remember({ sessionId: "s2", messages: [{ role: "user", content: "other" }], headerKey: h, baselineSeq: 4 });
  now += 10;
  const ev = cache.remember({ sessionId: "s3", messages: [{ role: "user", content: "third" }], headerKey: h, baselineSeq: 6 }).evicted;
  assert.deepEqual(ev, ["s1"], "least recently used entry is evicted");
  now += 11_000;
  assert.deepEqual(cache.prune().sort(), ["s2", "s3"]);
  assert.equal(cache.size, 0);
});

test("completeChat reuses a cached Muse session with a delta prompt", async () => {
  const cache = new ThreadCache();
  const gw = new FakeGateway(['{"type":"final","text":"hello"}', '{"type":"final","text":"again"}', '{"type":"final","text":"fresh"}']);
  const first = await completeChat({ gateway: gw, threadCache: cache, request: { messages: [{ role: "user", content: "hi" }] } });
  assert.equal(first.cached, false);
  const sid = first.sessionId;
  assert.match(gw.sent[0].text, /\[USER\]\nhi/);
  const second = await completeChat({
    gateway: gw, threadCache: cache,
    request: { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: "again" }] },
  });
  assert.equal(second.cached, true);
  assert.equal(second.sessionId, sid);
  assert.equal(gw.sent[1].sessionId, sid);
  assert.match(gw.sent[1].text, /\[CONVERSATION UPDATE\]/);
  assert.match(gw.sent[1].text, /\[USER\]\nagain/);
  assert.ok(!gw.sent[1].text.includes("[USER]\nhi"), "old prefix is not resent");
  const third = await completeChat({ gateway: gw, threadCache: cache, request: { messages: [{ role: "user", content: "unrelated" }] } });
  assert.equal(third.cached, false);
  assert.notEqual(third.sessionId, sid);
});

test("completeChat emits plain-text deltas and ignores commentary", async () => {
  const gw = new PartialGateway("Hel", "Hello world");
  const deltas = [];
  const result = await completeChat({
    gateway: gw, timeoutMs: 5000, onTextDelta: (delta) => deltas.push(delta),
    request: { messages: [{ role: "user", content: "greet" }] },
  });
  assert.equal(result.text, "Hello world");
  assert.deepEqual(deltas, ["Hel", "lo world"]);
  assert.ok(!deltas.join("").includes("Checking memory"));
});

test("completeChat does not stream when tools or structured output are active", async () => {
  const gw = new FakeGateway(['{"x":1}', '{"x":1}']);
  const deltas = [];
  const result = await completeChat({
    gateway: gw, onTextDelta: (d) => deltas.push(d),
    request: {
      messages: [{ role: "user", content: "json" }],
      response_format: { type: "json_object" },
    },
  });
  assert.equal(result.text, '{"x":1}');
  assert.deepEqual(deltas, [], "structured output is buffered until validation");
});

test("Gateway streams incremental plain-text chunks, not only a final chunk", async () => {
  const gw = new PartialGateway("Hel", "Hello world");
  const serverInfo = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, threadCache: null });
  try {
    const res = await fetch(`${serverInfo.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", stream: true, messages: [{ role: "user", content: "greet" }] }),
    });
    assert.equal(res.status, 200);
    const sse = await res.text();
    assert.match(sse, /"content":"Hel"/);
    assert.match(sse, /"content":"lo world"/);
    assert.match(sse, /"finish_reason":"stop"/);
    assert.match(sse, /data: \[DONE\]/);
  } finally {
    await new Promise((resolve) => serverInfo.server.close(resolve));
  }
});

class SubscriptionGateway extends FakeGateway {
  async subscribe(sessionId, onEvent) {
    const emit = (event, payload) => onEvent({ type: "event", event, payload });
    queueMicrotask(() => {
      emit("delta.message_start", { message_id: "commentary-1", metadata: { message_kind: "commentary" } });
      emit("delta.text_append", { message_id: "commentary-1", text: "Checking memory." });
      emit("delta.message_start", { message_id: "msg-1", metadata: { message_kind: "message" } });
      emit("delta.text_append", { message_id: "msg-1", text: "Real " });
      emit("delta.text_append", { message_id: "msg-1", text: "answer" });
      emit("delta.message_done", { message_id: "msg-1" });
    });
    return { close() {}, ended: new Promise(() => {}) };
  }
}

test("completeChat streams subscription deltas and filters commentary", async () => {
  const gw = new SubscriptionGateway(['{"type":"final","text":"Real answer"}']);
  const deltas = [];
  const result = await completeChat({
    gateway: gw, timeoutMs: 5000, onTextDelta: (delta) => deltas.push(delta),
    request: { messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(result.text, "Real answer");
  assert.deepEqual(deltas, ["Real ", "answer"]);
  assert.ok(!deltas.join("").includes("Checking memory"));
});
