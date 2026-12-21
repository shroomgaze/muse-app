import test from "node:test";
import assert from "node:assert/strict";
import { convertResponsesRequest, responsesInputToMessages, convertResponsesTools, convertResponsesTextFormat, ResponseStore } from "../src/responses.mjs";
import { startGateway } from "../src/gateway.mjs";

class FakeGateway {
  constructor(replies) {
    this.replies = [...replies];
    this.sent = [];
    this.events = [];
    this.seq = 0;
    this.pending = [];
    this.closed = false;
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
  async deleteSession() { return true; }
  close() {}
}

test("Responses input, tools, tool_choice and text format convert to Chat Completions", () => {
  const messages = responsesInputToMessages([
    { role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }] },
    { type: "function_call", call_id: "call_1", name: "search", arguments: "{\"q\":\"x\"}" },
    { type: "function_call_output", call_id: "call_1", output: "result" },
  ]);
  assert.equal(messages[0].role, "user");
  assert.deepEqual(messages[0].content[1], { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } });
  assert.equal(messages[1].role, "assistant");
  assert.equal(messages[1].tool_calls[0].function.name, "search");
  assert.deepEqual(messages[2], { role: "tool", tool_call_id: "call_1", name: "search", content: "result" });

  const tools = convertResponsesTools([
    { type: "function", name: "search", description: "Search", parameters: { type: "object", properties: { q: { type: "string" } } } },
  ]);
  assert.equal(tools[0].function.name, "search");
  assert.equal(tools[0].function.parameters.properties.q.type, "string");

  assert.deepEqual(convertResponsesTextFormat({ format: { type: "json_object" } }), { type: "json_object" });
  assert.equal(convertResponsesTextFormat({ format: { type: "json_schema", name: "x", schema: { type: "object" } } }).json_schema.name, "x");
  assert.equal(convertResponsesTextFormat({ format: { type: "text" } }), undefined);

  const converted = convertResponsesRequest({
    model: "muse-spark-1.3", instructions: "be brief", input: "hello",
    tools: [{ type: "function", name: "f", parameters: { type: "object", properties: {} } }],
    tool_choice: { type: "function", name: "f" },
  });
  assert.equal(converted.chatRequest.messages[0].role, "system");
  assert.equal(converted.chatRequest.messages[1].content, "hello");
  assert.deepEqual(converted.chatRequest.tool_choice, { type: "function", function: { name: "f" } });
});

test("Gateway /v1/responses non-streaming, previous_response_id and stored history", async () => {
  const gw = new FakeGateway(['{"type":"final","text":"first answer"}', '{"type":"final","text":"second answer"}']);
  const store = new ResponseStore();
  const serverInfo = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, responseStore: store, threadCache: null });
  try {
    const firstRes = await fetch(`${serverInfo.url}/v1/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", instructions: "be brief", input: "hello", store: true }),
    });
    assert.equal(firstRes.status, 200);
    const first = await firstRes.json();
    assert.equal(first.object, "response");
    assert.equal(first.status, "completed");
    assert.match(first.id, /^resp_/);
    assert.equal(first.output[0].type, "message");
    assert.equal(first.output[0].content[0].type, "output_text");
    assert.equal(first.output[0].content[0].text, "first answer");
    assert.ok(first.usage.input_tokens > 0);
    assert.equal(store.size, 1);

    const secondRes = await fetch(`${serverInfo.url}/v1/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", previous_response_id: first.id, input: "follow up" }),
    });
    assert.equal(secondRes.status, 200);
    const second = await secondRes.json();
    assert.equal(second.output[0].content[0].text, "second answer");
    assert.equal(second.previous_response_id, first.id);
    assert.match(gw.sent[1].text, /\[CONVERSATION\]/);
    assert.match(gw.sent[1].text, /hello/);
    assert.match(gw.sent[1].text, /first answer/);
    assert.match(gw.sent[1].text, /follow up/);

    const missing = await fetch(`${serverInfo.url}/v1/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", previous_response_id: "resp_missing", input: "x" }),
    });
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).error.code, "previous_response_not_found");
  } finally {
    await new Promise((resolve) => serverInfo.server.close(resolve));
  }
});

test("Gateway /v1/responses returns function_call items", async () => {
  const gw = new FakeGateway(['{"type":"tool_call","name":"get_color","arguments":{"user":"me"}}']);
  const serverInfo = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, threadCache: null });
  try {
    const res = await fetch(`${serverInfo.url}/v1/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "muse-spark-1.3", input: "color?",
        tools: [{ type: "function", name: "get_color", parameters: { type: "object", properties: { user: { type: "string" } }, required: ["user"] } }],
        tool_choice: "required",
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.output[0].type, "function_call");
    assert.equal(data.output[0].name, "get_color");
    assert.equal(data.output[0].arguments, '{"user":"me"}');
  } finally {
    await new Promise((resolve) => serverInfo.server.close(resolve));
  }
});

test("Gateway /v1/responses streaming emits Responses SSE events", async () => {
  const gw = new FakeGateway(['{"type":"final","text":"streamed answer"}']);
  const serverInfo = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, threadCache: null });
  try {
    const res = await fetch(`${serverInfo.url}/v1/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", input: "hi", stream: true }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    const sse = await res.text();
    for (const event of ["response.created", "response.in_progress", "response.output_item.added", "response.content_part.added", "response.output_text.delta", "response.output_text.done", "response.content_part.done", "response.output_item.done", "response.completed"]) {
      assert.match(sse, new RegExp(`event: ${event}`));
    }
    assert.match(sse, /"delta":"streamed answer"/);
    assert.match(sse, /"status":"completed"/);
  } finally {
    await new Promise((resolve) => serverInfo.server.close(resolve));
  }
});

test("Gateway /v1/responses streaming first tool turn emits no reasoning summary", async () => {
  const gw = new FakeGateway(['{"type":"tool_call","name":"get_color","arguments":{"user":"me"}}']);
  const serverInfo = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, threadCache: null });
  try {
    const res = await fetch(`${serverInfo.url}/v1/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "muse-spark-1.3", input: "color?", stream: true,
        tools: [{ type: "function", name: "get_color", parameters: { type: "object", properties: { user: { type: "string" } }, required: ["user"] } }],
      }),
    });
    assert.equal(res.status, 200);
    const sse = await res.text();
    assert.ok(!sse.includes("reasoning_summary"));
    assert.match(sse, /event: response.function_call_arguments.done/);
    assert.match(sse, /event: response.completed/);
    assert.match(sse, /"output_index":0,"item":\{"id":"fc_/);
  } finally {
    await new Promise((resolve) => serverInfo.server.close(resolve));
  }
});
