import test from "node:test";
import assert from "node:assert/strict";
import { completeChat } from "../src/core/complete-chat.mjs";
import { MuseReplyError } from "../src/core/errors.mjs";
import { startGateway } from "../src/gateway.mjs";

class FakeGateway {
  constructor(replies) {
    this.replies = [...replies];
    this.sent = [];
    this.events = [];
    this.seq = 0;
    this.deleted = 0;
    this.closed = false;
    this.messageIndex = 0;
    this.pending = null;
  }
  async sendChat({ text, items, sessionId }) {
    this.sent.push({ text, items, sessionId });
    const reply = this.replies.shift();
    (this.pending ??= []).push(reply);
    return { messageId: `u-${this.sent.length}`, sessionId };
  }
  async history() {
    while (this.pending?.length) {
      const reply = this.pending.shift();
      this.seq += 2;
      this.events.push({
        seq: this.seq - 1,
        event_name: "message.user",
        payload: { display_text: "prompt", content: "prompt", message_id: `u-${this.seq - 1}` },
      });
      this.events.push({
        seq: this.seq,
        event_name: "message.assistant",
        payload: {
          display_text: reply,
          content: reply,
          status: "completed",
          message_id: `a-${this.seq}`,
          metadata: { message_kind: "message" },
        },
      });
    }
    return this.events;
  }
  async deleteSession() { this.deleted++; return true; }
  close() { this.closed = true; }
}

const colorTool = {
  type: "function",
  function: {
    name: "get_color",
    parameters: { type: "object", properties: { user: { type: "string" } }, required: ["user"] },
  },
};

test("completeChat rejects unsupported completion cardinality and malformed formats", async () => {
  const request = { messages: [{ role: "user", content: "hi" }] };
  await assert.rejects(
    () => completeChat({ gateway: new FakeGateway([]), request: { ...request, n: 2 } }),
    (error) => error instanceof MuseReplyError && error.status === 400 && error.code === "unsupported_parameter",
  );
  await assert.rejects(
    () => completeChat({ gateway: new FakeGateway([]), request: { ...request, response_format: "json_object" } }),
    (error) => error instanceof MuseReplyError && error.status === 400 && error.code === "invalid_request",
  );
  await assert.rejects(
    () => completeChat({ gateway: new FakeGateway([]), request: { ...request, tool_choice: "required" } }),
    (error) => error instanceof MuseReplyError && error.status === 400 && error.code === "invalid_request",
  );
  await assert.rejects(
    () => completeChat({ gateway: new FakeGateway([]), request: { ...request, tool_choice: { type: "function", function: { name: "missing" } } } }),
    (error) => error instanceof MuseReplyError && error.status === 400 && error.code === "invalid_request",
  );
});

test("completeChat returns final text and sends full messages", async () => {
  const gw = new FakeGateway(['{"type":"final","text":"hello"}']);
  const result = await completeChat({
    gateway: gw,
    request: { messages: [{ role: "user", content: "hi" }] },
  });
  assert.equal(result.text, "hello");
  assert.equal(result.finishReason, "stop");
  assert.equal(gw.sent.length, 1);
  assert.match(gw.sent[0].text, /\[USER\]\nhi/);
  assert.ok(result.usage.total_tokens > 0);
});

test("completeChat translates tool calls into OpenAI tool_calls", async () => {
  const gw = new FakeGateway(['{"type":"tool_calls","calls":[{"name":"get_color","arguments":{"user":"me"}}]}']);
  const result = await completeChat({
    gateway: gw,
    request: { messages: [{ role: "user", content: "color?" }], tools: [colorTool], tool_choice: "required" },
  });
  assert.equal(result.finishReason, "tool_calls");
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].type, "function");
  assert.equal(result.toolCalls[0].function.name, "get_color");
  assert.equal(result.toolCalls[0].function.arguments, '{"user":"me"}');
  assert.match(gw.sent[0].text, /TOOL PROTOCOL/);
  assert.match(gw.sent[0].text, /get_color/);
});

test("completeChat repairs an invalid tool envelope once", async () => {
  const gw = new FakeGateway([
    '{"type":"tool_call","name":"get_color","arguments":{}}',
    '{"type":"final","text":"recovered"}',
  ]);
  const result = await completeChat({
    gateway: gw,
    request: { messages: [{ role: "user", content: "color?" }], tools: [colorTool] },
  });
  assert.equal(result.repairs, 1);
  assert.equal(result.text, "recovered");
  assert.equal(gw.sent.length, 2);
  assert.match(gw.sent[1].text, /\[REPAIR 1\/2\]/);
  assert.match(gw.sent[1].text, /user: is required/);
});

test("completeChat stops after 2 repairs with plain error", async () => {
  const bad = '{"type":"tool_call","name":"get_color","arguments":{}}';
  const gw = new FakeGateway([bad, bad, bad]);
  await assert.rejects(
    () => completeChat({ gateway: gw, request: { messages: [{ role: "user", content: "color?" }], tools: [colorTool], tool_choice: "required" } }),
    (err) => err instanceof MuseReplyError && err.code === "tool_call_required" && /after 2 repair attempt/.test(err.message),
  );
  assert.equal(gw.sent.length, 3, "initial reply + 2 repair prompts");
});

test("completeChat validates and repairs structured JSON output", async () => {
  const gw = new FakeGateway(["not json", '{"color":"blue","count":2}']);
  const result = await completeChat({
    gateway: gw,
    request: {
      messages: [{ role: "user", content: "json please" }],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "answer",
          schema: {
            type: "object",
            properties: { color: { type: "string" }, count: { type: "integer" } },
            required: ["color", "count"],
            additionalProperties: false,
          },
        },
      },
    },
  });
  assert.equal(result.repairs, 1);
  assert.deepEqual(result.structured, { color: "blue", count: 2 });
  assert.equal(result.text, '{"color":"blue","count":2}');
});

test("Gateway serves OpenAI models, chat completions, streaming and errors", async () => {
  const gw = new FakeGateway([
    '{"type":"final","text":"gateway ok"}',
    '{"type":"final","text":"stream ok"}',
    '{"type":"final","text":"authed"}',
  ]);
  const serverInfo = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw });
  try {
    const base = serverInfo.url;
    const models = await (await fetch(`${base}/v1/models`)).json();
    assert.equal(models.object, "list");
    assert.deepEqual(models.data.map((m) => m.id), ["muse-spark-1.3"]);
    assert.equal(models.data[0].name, "Muse Spark 1.3");
    assert.equal(models.data[0].display_name, "Muse Spark 1.3");
    const oneModel = await (await fetch(`${base}/v1/models/muse-spark-1.3`)).json();
    assert.equal(oneModel.id, "muse-spark-1.3");
    assert.equal(oneModel.name, "Muse Spark 1.3");
    assert.equal(oneModel.display_name, "Muse Spark 1.3");
    // Some custom-provider probes read only these shapes; without them
    // the model registers as non-reasoning / small-context / text-only.
    assert.equal(models.data[0].context_length, 1_048_576);
    assert.deepEqual(models.data[0].limit, { context: 1_048_576, output: 131_072 });
    assert.equal(models.data[0].top_provider.max_completion_tokens, 131_072);
    assert.deepEqual(models.data[0].architecture.input_modalities, ["text", "image", "audio", "video", "pdf"]);
    assert.deepEqual(models.data[0].modalities.input, models.data[0].architecture.input_modalities);
    assert.deepEqual(models.data[0].reasoning.supported_efforts, ["medium"]);
    assert.deepEqual(models.data[0].reasoning_efforts, models.data[0].reasoning.supported_efforts);
    const health = await (await fetch(`${base}/healthz`)).json();
    assert.equal(health.ok, true);

    const chat = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(chat.status, 200);
    const data = await chat.json();
    assert.equal(data.choices[0].message.content, "gateway ok");
    assert.equal(data.object, "chat.completion");

    const streamRes = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", stream: true, messages: [{ role: "user", content: "stream" }] }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get("content-type"), /text\/event-stream/);
    const sse = await streamRes.text();
    assert.match(sse, /"content":"stream ok"/);
    assert.match(sse, /"finish_reason":"stop"/);
    assert.match(sse, /data: \[DONE\]/);

    const bad = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", messages: [] }),
    });
    assert.equal(bad.status, 400);
    const err = await bad.json();
    assert.equal(err.error.type, "invalid_request_error");
  } finally {
    await new Promise((resolve) => serverInfo.server.close(resolve));
  }
});

test("Gateway enforces configured API key", async () => {
  const gw = new FakeGateway(['{"type":"final","text":"authed"}']);
  const serverInfo = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "secret-key", getGateway: async () => gw });
  try {
    const noKey = await fetch(`${serverInfo.url}/v1/models`);
    assert.equal(noKey.status, 401);
    const withKey = await fetch(`${serverInfo.url}/v1/models`, { headers: { Authorization: "Bearer secret-key" } });
    assert.equal(withKey.status, 200);
    const chat = await fetch(`${serverInfo.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-key" },
      body: JSON.stringify({ model: "muse-spark-1.3", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(chat.status, 200);
    assert.equal((await chat.json()).choices[0].message.content, "authed");
  } finally {
    await new Promise((resolve) => serverInfo.server.close(resolve));
  }
});
