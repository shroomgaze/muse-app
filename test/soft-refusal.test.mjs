import test from "node:test";
import assert from "node:assert/strict";
import { completeChat } from "../src/core/complete-chat.mjs";
import { isMuseSoftRefusal, isMuseSoftRefusalPrefix, museSoftRefusalText } from "../src/core/reply.mjs";

const CANNED = "Sorry, I can\u2019t help you with this request right now. Is there anything else I can help you with?";
const CANNED_MOMENT = "Sorry, I can't help you with this request at the moment. Is there anything else I can help you with?";

class FakeGateway {
  constructor(replies) {
    this.replies = [...replies];
    this.sent = [];
    this.events = [];
    this.seq = 0;
    this.pending = [];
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

test("soft refusal detection matches only the canned sentence", () => {
  assert.equal(isMuseSoftRefusal(CANNED), true);
  assert.equal(isMuseSoftRefusal("sorry, i can't help you with this request right now.  is there anything else i can help you with?"), true);
  assert.equal(isMuseSoftRefusal(CANNED_MOMENT), true);
  assert.equal(isMuseSoftRefusalPrefix("Sorry, I can't help you with this request at the mo"), true);
  assert.equal(isMuseSoftRefusal("Sorry, I can't help with that specific request."), false);
  assert.equal(isMuseSoftRefusal("Sorry, I can"), false);
  assert.equal(isMuseSoftRefusalPrefix("Sorry, I can"), true);
  assert.equal(isMuseSoftRefusalPrefix("Sorry, I can't help with that"), false);
  assert.equal(museSoftRefusalText(CANNED), CANNED.trim());
  assert.equal(museSoftRefusalText(JSON.stringify({ type: "final", text: CANNED })), CANNED);
  assert.equal(museSoftRefusalText(JSON.stringify({ type: "final", text: CANNED_MOMENT })), CANNED_MOMENT);
  assert.equal(museSoftRefusalText('{"type":"final","text":"hello"}'), null);
});

test("canned failure is retried once and the recovered reply wins", async () => {
  const gw = new FakeGateway([CANNED, '{"type":"final","text":"done"}']);
  const statuses = [];
  const result = await completeChat({
    gateway: gw,
    request: { messages: [{ role: "user", content: "hi" }] },
    softRetryDelayMs: 0,
    statusDelayMs: 0,
    onStatus: (line) => statuses.push(line),
  });
  assert.equal(result.text, "done");
  assert.equal(result.finishReason, "stop");
  assert.equal(gw.sent.length, 2);
  assert.match(gw.sent[1].text, /\[USER\]\nhi/);
  assert.deepEqual(statuses, ["Muse returned an error message, retrying"]);
});

test("soft retries are bounded and exhausted, then the text is returned as final", async () => {
  const gw = new FakeGateway([CANNED, CANNED, CANNED]);
  const statuses = [];
  const result = await completeChat({
    gateway: gw,
    request: { messages: [{ role: "user", content: "hi" }] },
    softRetryDelayMs: 0,
    statusDelayMs: 0,
    onStatus: (line) => statuses.push(line),
  });
  assert.equal(gw.sent.length, 3);
  assert.equal(result.text, CANNED);
  assert.equal(result.finishReason, "stop");
  assert.deepEqual(statuses, ["Muse returned an error message, retrying"]);
});

test("a retried canned failure works inside a tool turn", async () => {
  const tool = {
    type: "function",
    function: { name: "get_color", parameters: { type: "object", properties: { user: { type: "string" } }, required: ["user"] } },
  };
  const gw = new FakeGateway([CANNED_MOMENT, '{"type":"tool_call","name":"get_color","arguments":{"user":"me"}}']);
  const result = await completeChat({
    gateway: gw,
    request: { messages: [{ role: "user", content: "hi" }], tools: [tool] },
    softRetryDelayMs: 0,
    statusDelayMs: 0,
  });
  assert.equal(result.finishReason, "tool_calls");
  assert.equal(result.toolCalls[0].function.name, "get_color");
  assert.equal(gw.sent.length, 2);
});

test("streaming holds back a possible canned sentence and never leaks it", async () => {
  const gw = new FakeGateway([CANNED, "Recovered answer"]);
  let deltas = "";
  const result = await completeChat({
    gateway: gw,
    request: { messages: [{ role: "user", content: "hi" }] },
    softRetryDelayMs: 0,
    statusDelayMs: 0,
    onTextDelta: (delta) => { deltas += delta; },
  });
  assert.equal(result.text, "Recovered answer");
  assert.ok(!deltas.includes("Sorry"), "canned text is not streamed before retry");
  assert.equal(deltas, "Recovered answer");
});

test("streaming exhausted retries leaves content for the final write", async () => {
  const gw = new FakeGateway([CANNED, CANNED, CANNED]);
  let deltas = "";
  const result = await completeChat({
    gateway: gw,
    request: { messages: [{ role: "user", content: "hi" }] },
    softRetryDelayMs: 0,
    statusDelayMs: 0,
    onTextDelta: (delta) => { deltas += delta; },
  });
  assert.equal(result.text, CANNED);
  assert.equal(deltas, "", "canned text is left for the gateway completion write");
});
