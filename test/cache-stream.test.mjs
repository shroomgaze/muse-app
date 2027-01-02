import test from "node:test";
import assert from "node:assert/strict";
import { completeChat } from "../src/core/complete-chat.mjs";
import { startGateway } from "../src/gateway.mjs";
import { ThreadCache } from "../src/core/threads.mjs";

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
  const longHi = `hi ${"x".repeat(40_000)}`;
  const first = await completeChat({ gateway: gw, threadCache: cache, request: { messages: [{ role: "user", content: longHi }] } });
  assert.equal(first.cached, false);
  const sid = first.sessionId;
  assert.match(gw.sent[0].text, /\[USER\]\nhi/);
  const second = await completeChat({
    gateway: gw, threadCache: cache,
    request: { messages: [{ role: "user", content: longHi }, { role: "assistant", content: "hello" }, { role: "user", content: "again" }] },
  });
  assert.equal(second.cached, true);
  assert.equal(second.sessionId, sid);
  assert.equal(gw.sent[1].sessionId, sid);
  assert.match(gw.sent[1].text, /\[CONVERSATION UPDATE\]/);
  assert.match(gw.sent[1].text, /\[USER\]\nagain/);
  assert.ok(!gw.sent[1].text.includes("[USER]\nhi"), "old prefix is not resent");
  assert.equal(first.usage.prompt_tokens_details.cached_tokens, 0);
  assert.ok(second.usage.prompt_tokens_details.cached_tokens > 0, "cached prefix is reported as cached_tokens");
  assert.equal(second.usage.total_tokens, second.usage.prompt_tokens + second.usage.completion_tokens,
    "total_tokens excludes the cached prefix so summing clients do not double-count history");
  const third = await completeChat({ gateway: gw, threadCache: cache, request: { messages: [{ role: "user", content: "unrelated" }] } });
  assert.equal(third.cached, false);
  assert.notEqual(third.sessionId, sid);
});

test("usage context size is uncapped, so meters keep moving past maxPromptChars", async () => {
  const cache = new ThreadCache();
  const gw = new FakeGateway(['{"type":"final","text":"one"}', '{"type":"final","text":"two"}']);
  const cap = 8_000;
  const contextOf = (u) => u.prompt_tokens + u.prompt_tokens_details.cached_tokens;
  const first = await completeChat({
    gateway: gw, threadCache: cache, maxPromptChars: cap,
    request: { messages: [{ role: "user", content: "x".repeat(80_000) }] },
  });
  assert.ok(gw.sent[0].text.length <= cap + 200, "sent prompt stays capped");
  assert.ok(contextOf(first.usage) > 19_000, `context size reflects the full history, got ${contextOf(first.usage)}`);
  const second = await completeChat({
    gateway: gw, threadCache: cache, maxPromptChars: cap,
    request: { messages: [
      { role: "user", content: "x".repeat(80_000) },
      { role: "assistant", content: "one" },
      { role: "user", content: "y".repeat(40_000) },
    ] },
  });
  assert.ok(contextOf(second.usage) > contextOf(first.usage) + 9_000,
    `context size grows with history instead of pinning at the cap: ${contextOf(first.usage)} -> ${contextOf(second.usage)}`);
});

test("explicit session id pins the tool conversation to one side chat", async () => {
  const cache = new ThreadCache();
  const tools = [{ type: "function", function: { name: "list_agents", parameters: { type: "object", properties: {} } } }];
  const gw = new FakeGateway(['{"type":"final","text":"one"}', '{"type":"final","text":"two"}', '{"type":"final","text":"aux"}']);
  const first = await completeChat({ gateway: gw, threadCache: cache, sessionKey: "sess-1", request: { tools, messages: [{ role: "system", content: "v1" }, { role: "user", content: "hi" }] } });
  // System prompt mutated and history compacted: prefix cache misses, pin
  // rotates to a fresh side chat and evicts the old one after success.
  const second = await completeChat({ gateway: gw, threadCache: cache, sessionKey: "sess-1", request: { tools, messages: [{ role: "system", content: "v2" }, { role: "user", content: "compacted summary" }, { role: "user", content: "continue" }] } });
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(second.cached, false);
  assert.equal(second.cacheOutcome, "pinned-rotate");
  assert.ok(second.evictedSessions.includes(first.sessionId));
  assert.doesNotMatch(gw.sent[1].text, /\[CONVERSATION RESYNC\]/);
  // No-tool auxiliary with the same id never pins or reuses the main chat.
  const aux = await completeChat({ gateway: gw, threadCache: cache, sessionKey: "sess-1", request: { messages: [{ role: "user", content: "title this" }] } });
  assert.notEqual(aux.sessionId, second.sessionId);
  assert.equal(cache.findBySessionKey("sess-1").sessionId, second.sessionId);
});

test("volatile injected context and regenerated call ids still hit the prefix cache", async () => {
  const cache = new ThreadCache();
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }];
  const gw = new FakeGateway(['{"type":"final","text":"one"}', '{"type":"final","text":"two"}']);
  const outcomes = [];
  const first = await completeChat({ gateway: gw, threadCache: cache, sessionKey: "sess-v", onCacheOutcome: (o) => outcomes.push(o), request: { tools, messages: [
    { role: "system", content: "ctx <openbot_local_time>Local time now: Sat 13:14</openbot_local_time>" },
    { role: "user", content: "hi" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_1", content: "result" },
  ] } });
  const second = await completeChat({ gateway: gw, threadCache: cache, sessionKey: "sess-v", onCacheOutcome: (o) => outcomes.push(o), request: { tools, messages: [
    { role: "system", content: "ctx <openbot_local_time>Local time now: Sat 13:19</openbot_local_time>" },
    { role: "user", content: "hi" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_99", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_99", content: "result" },
    { role: "user", content: "continue" },
  ] } });
  assert.equal(second.sessionId, first.sessionId, "volatile head changes do not spawn a new side chat");
  assert.equal(second.cached, true);
  assert.deepEqual(outcomes, ["miss:no-entries", "prefix-hit"]);
  assert.equal(second.cacheOutcome, "prefix-hit");
});

test("pinned session reuses its side chat with a delta when only the head mutated", async () => {
  const cache = new ThreadCache();
  const tools = [{ type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } }];
  const gw = new FakeGateway(['{"type":"final","text":"one"}', '{"type":"final","text":"two"}']);
  const tail = [
    { role: "user", content: "a" }, { role: "assistant", content: "b" },
    { role: "user", content: "c" }, { role: "assistant", content: "d" },
    { role: "user", content: "e" },
  ];
  const first = await completeChat({ gateway: gw, threadCache: cache, sessionKey: "sess-p", request: { tools, messages: [{ role: "system", content: "task state: queued" }, ...tail] } });
  const second = await completeChat({ gateway: gw, threadCache: cache, sessionKey: "sess-p", request: { tools, messages: [
    { role: "system", content: "task state: running, assignment updated" }, ...tail,
    { role: "assistant", content: "f" }, { role: "user", content: "g" },
  ] } });
  assert.equal(second.sessionId, first.sessionId, "pinned chat is reused, not rotated");
  assert.equal(second.cached, true);
  assert.equal(second.cacheOutcome, "pinned-delta");
  assert.match(gw.sent[1].text, /\[CONVERSATION UPDATE\]/);
  assert.match(gw.sent[1].text, /\[USER\]\ng/);
  assert.ok(!gw.sent[1].text.includes("[USER]\na"), "old prefix is not resent");
});

test("structured no-tool auxiliaries are ephemeral and never cached", async () => {
  const cache = new ThreadCache();
  const gw = new FakeGateway(['{"title":"Hello"}']);
  const result = await completeChat({ gateway: gw, threadCache: cache, request: { messages: [{ role: "user", content: "title this" }], response_format: { type: "json_object" } } });
  assert.equal(result.ephemeral, true);
  assert.equal(cache.size, 0);
});

test("named no-tool sessions pin to one side chat and send only the next prompt", async () => {
  let now = 1_000_000;
  const cache = new ThreadCache({ ttlMs: 600_000, now: () => now });
  const gw = new FakeGateway(["blue", "favorite color"]);
  const options = {
    gateway: gw,
    threadCache: cache,
    oneshotTtlMs: 60_000,
    sessionKey: "mcp:review",
    pinWithoutTools: true,
  };
  const first = await completeChat({ ...options, request: { messages: [{ role: "user", content: "favorite color?" }] } });
  assert.equal(first.ephemeral, false);
  assert.equal(cache.size, 1);
  const second = await completeChat({ ...options, request: { messages: [{ role: "user", content: "what did I ask?" }] } });
  assert.equal(second.cached, true);
  assert.equal(second.cacheOutcome, "pinned-delta");
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(gw.sent[1].sessionId, first.sessionId);
  assert.match(gw.sent[1].text, /\[CONVERSATION UPDATE\]/);
  assert.match(gw.sent[1].text, /\[USER\]\nwhat did I ask\?/);
  assert.ok(!gw.sent[1].text.includes("[USER]\nfavorite color?"), "the previous prompt is not resent");
  now += 61_000;
  assert.deepEqual(cache.prune(), [], "named sessions use the full cache TTL, not the one-shot TTL");
});

test("named no-tool sessions never inherit another session's side chat by prefix", async () => {
  const cache = new ThreadCache({ ttlMs: 600_000 });
  const gw = new FakeGateway(["a-one", "b-one", "anon", "a-two"]);
  const base = { gateway: gw, threadCache: cache, oneshotTtlMs: 60_000, pinWithoutTools: true };
  const prompt = { messages: [{ role: "user", content: "same first prompt" }] };
  const aFirst = await completeChat({ ...base, sessionKey: "mcp:a", request: prompt });
  const bFirst = await completeChat({ ...base, sessionKey: "mcp:b", request: prompt });
  assert.notEqual(bFirst.sessionId, aFirst.sessionId, "session b starts its own side chat, not a's");
  assert.equal(bFirst.cached, false);
  const anon = await completeChat({
    gateway: gw,
    threadCache: cache,
    oneshotTtlMs: 60_000,
    request: prompt,
  });
  assert.notEqual(anon.sessionId, aFirst.sessionId, "unnamed calls do not reuse a named session");
  assert.notEqual(anon.sessionId, bFirst.sessionId);
  const aSecond = await completeChat({
    ...base,
    sessionKey: "mcp:a",
    request: { messages: [{ role: "user", content: "follow up" }] },
  });
  assert.equal(aSecond.sessionId, aFirst.sessionId, "session a continuity survives b and the unnamed call");
  assert.equal(aSecond.cacheOutcome, "pinned-delta");
});

test("named no-tool session continuations do not resend system instructions", async () => {
  const cache = new ThreadCache({ ttlMs: 600_000 });
  const gw = new FakeGateway(["one", "two"]);
  const options = {
    gateway: gw,
    threadCache: cache,
    oneshotTtlMs: 60_000,
    sessionKey: "mcp:sys",
    pinWithoutTools: true,
  };
  await completeChat({
    ...options,
    request: {
      messages: [
        { role: "system", content: "be terse" },
        { role: "user", content: "first" },
      ],
    },
  });
  const second = await completeChat({
    ...options,
    request: {
      messages: [
        { role: "system", content: "be verbose instead" },
        { role: "user", content: "second" },
      ],
    },
  });
  assert.equal(second.cacheOutcome, "pinned-delta");
  assert.match(gw.sent[1].text, /\[USER\]\nsecond/);
  assert.ok(!gw.sent[1].text.includes("be verbose instead"), "changed system is not resent into the pinned chat");
  assert.ok(!gw.sent[1].text.includes("be terse"));
});

test("no-tool one-shot calls get the short cache TTL", async () => {
  let now = 1_000_000;
  const cache = new ThreadCache({ ttlMs: 600_000, now: () => now });
  const gw = new FakeGateway(["title"]);
  const result = await completeChat({ gateway: gw, threadCache: cache, oneshotTtlMs: 60_000, request: { messages: [{ role: "user", content: "name this chat" }] } });
  assert.equal(result.cached, false);
  now += 61_000;
  assert.deepEqual(cache.prune(), [result.sessionId], "auxiliary side chat expires after the one-shot TTL, not the full TTL");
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

test("Gateway streams Muse activity through the OpenAI reasoning_content field", async () => {
  const gw = new SubscriptionGateway(['{"type":"final","text":"Real answer"}']);
  const serverInfo = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, threadCache: null, coreOptions: { statusDelayMs: 0 } });
  try {
    const res = await fetch(`${serverInfo.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", stream: true, messages: [{ role: "user", content: "greet" }] }),
    });
    assert.equal(res.status, 200);
    const sse = await res.text();
    assert.match(sse, /"reasoning_content":"Searching project files\\n"/);
    assert.match(sse, /"content":"Real "/);
    assert.match(sse, /"finish_reason":"stop"/);
  } finally {
    await new Promise((resolve) => serverInfo.server.close(resolve));
  }
});

test("Gateway streams incremental plain-text chunks, not only a final chunk", async () => {
  const gw = new PartialGateway("Hel", "Hello world");
  const serverInfo = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, threadCache: null, coreOptions: { statusDelayMs: 0 } });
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
      emit("agent.status", { activity_text: "Searching project files", activity_code: "searching" });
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

test("completeChat streams subscription deltas and forwards Muse activity status", async () => {
  const gw = new SubscriptionGateway(['{"type":"final","text":"Real answer"}']);
  const deltas = [];
  const statuses = [];
  const result = await completeChat({
    gateway: gw, timeoutMs: 5000, statusDelayMs: 0, onTextDelta: (delta) => deltas.push(delta),
    onStatus: (status) => statuses.push(status),
    request: { messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(result.text, "Real answer");
  assert.deepEqual(deltas, ["Real ", "answer"]);
  assert.deepEqual(statuses, ["Searching project files"]);
  assert.ok(!deltas.join("").includes("Checking memory"));
});

test("completeChat suppresses upstream status during tool turns, keeps local lines", async () => {
  class RecordStatusGateway extends FakeGateway {
    async subscribe(sessionId, onEvent) {
      const emit = (event, payload) => onEvent({ type: "event", event, payload });
      queueMicrotask(() => {
        emit("agent.status", { activity_text: "Preparing record", activity_code: "working" });
        emit("delta.message_start", { message_id: "commentary-1", metadata: { message_kind: "commentary" } });
        emit("delta.text_append", { message_id: "commentary-1", text: "Converting conversation" });
        emit("delta.message_done", { message_id: "commentary-1" });
        emit("delta.message_start", { message_id: "msg-1", metadata: { message_kind: "message" } });
        emit("delta.text_append", { message_id: "msg-1", text: "done" });
        emit("delta.message_done", { message_id: "msg-1" });
      });
      return { close() {}, ended: new Promise(() => {}) };
    }
  }
  const tool = { type: "function", function: { name: "bash", parameters: { type: "object", properties: {} } } };
  const gw = new RecordStatusGateway(['{"type":"tool_calls', '{"type":"final","text":"done"}']);
  const statuses = [];
  const result = await completeChat({
    gateway: gw, timeoutMs: 5000, statusDelayMs: 0,
    onStatus: (status) => statuses.push(status),
    request: {
      tools: [tool],
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "", tool_calls: [
          { id: "call-1", type: "function", function: { name: "bash", arguments: "{}" } },
          { id: "call-2", type: "function", function: { name: "bash", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: "call-1", content: "ok" },
        { role: "tool", tool_call_id: "call-2", content: "ok" },
      ],
    },
  });
  assert.equal(result.text, "done");
  assert.deepEqual(statuses, ["Checking those results", "Previous reply was invalid, retrying"],
    "upstream record-framing narration is suppressed; synthesized and repair lines still pass");
});

test("completeChat subscribes before sending and heals a deleted cached chat", async () => {
  const order = [];
  class OrderGateway extends FakeGateway {
    async subscribe() {
      order.push("subscribe");
      throw new Error("subscription unavailable");
    }
    async sendChat(args) { order.push("send"); return super.sendChat(args); }
  }
  const gw = new OrderGateway(['{"type":"final","text":"one"}', '{"type":"final","text":"two"}']);
  const cache = new ThreadCache();
  const first = await completeChat({ gateway: gw, threadCache: cache, request: { messages: [{ role: "user", content: "hi" }] } });
  assert.deepEqual(order.slice(0, 2), ["subscribe", "send"], "subscription opens before the turn is sent");
  gw.events = []; // side chat deleted outside muse-app: history is gone
  const second = await completeChat({
    gateway: gw, threadCache: cache,
    request: { messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "one" }, { role: "user", content: "again" }] },
  });
  assert.notEqual(second.sessionId, first.sessionId, "deleted cached chat is recreated");
  assert.equal(second.cached, false);
  assert.match(gw.sent[1].text, /\[USER\]\nhi/, "full context is replayed into the new chat");
});
