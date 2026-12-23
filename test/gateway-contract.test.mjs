import test from "node:test";
import assert from "node:assert/strict";
import { startGateway } from "../src/gateway.mjs";
import { MuseAuthError } from "../src/core/errors.mjs";
import { MuseGatewayError } from "../src/core/link.mjs";
import { toolStatusLine } from "../src/core/complete-chat.mjs";

class FakeGateway {
  constructor(replies) { this.replies = [...replies]; this.sent = []; this.events = []; this.seq = 0; this.pending = []; this.closed = false; }
  async sendChat({ text, sessionId }) {
    this.sent.push({ text, sessionId });
    const reply = this.replies.shift();
    if (reply instanceof Error) throw reply;
    this.pending.push(reply);
    return { messageId: `u-${this.sent.length}`, sessionId };
  }
  async history() {
    while (this.pending.length) {
      const reply = this.pending.shift();
      this.seq += 2;
      this.events.push({ seq: this.seq, event_name: "message.assistant", payload: { display_text: reply, content: reply, status: "completed", message_id: `a-${this.seq}`, metadata: { message_kind: "message" } } });
    }
    return this.events;
  }
  async deleteSession() { return true; }
  close() {}
}

async function withGateway(options, fn) {
  const serverInfo = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", threadCache: null, getGateway: async () => options.gateway, ...options });
  try { return await fn(serverInfo); }
  finally { await new Promise((resolve) => serverInfo.server.close(resolve)); }
}

test("Chat Completions HTTP tool-call loop and SSE tool_calls delta", async () => {
  const gw = new FakeGateway([
    '{"type":"tool_call","name":"get_color","arguments":{"user":"me"}}',
    '{"type":"final","text":"green"}',
    '{"type":"tool_call","name":"get_color","arguments":{"user":"me"}}',
  ]);
  await withGateway({ gateway: gw }, async ({ url }) => {
    const tools = [{ type: "function", function: { name: "get_color", parameters: { type: "object", properties: { user: { type: "string" } }, required: ["user"] } } }];
    const first = await fetch(`${url}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", tool_choice: "required", tools, messages: [{ role: "user", content: "color?" }] }),
    });
    assert.equal(first.status, 200);
    const firstData = await first.json();
    const call = firstData.choices[0].message.tool_calls[0];
    assert.equal(firstData.choices[0].finish_reason, "tool_calls");

    const second = await fetch(`${url}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "muse-spark-1.3", tools,
        messages: [
          { role: "user", content: "color?" },
          { role: "assistant", content: null, tool_calls: firstData.choices[0].message.tool_calls },
          { role: "tool", tool_call_id: call.id, name: "get_color", content: "green" },
        ],
      }),
    });
    const secondData = await second.json();
    assert.equal(secondData.choices[0].message.content, "green");

    const stream = await fetch(`${url}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", stream: true, tool_choice: "required", tools, messages: [{ role: "user", content: "color?" }] }),
    });
    const sse = await stream.text();
    assert.match(sse, /"tool_calls":\[\{"index":0/);
    assert.match(sse, /"finish_reason":"tool_calls"/);
  });
});

test("Chat Completions streams every parallel tool call with stable indices", async () => {
  const gw = new FakeGateway(['{"type":"tool_calls","calls":[{"name":"read_a","arguments":{"path":"a.txt"}},{"name":"read_b","arguments":{"path":"b.txt"}},{"name":"read_c","arguments":{"path":"c.txt"}}]}']);
  await withGateway({ gateway: gw }, async ({ url }) => {
    const tools = ["a", "b", "c"].map((name) => ({
      type: "function",
      function: { name: `read_${name}`, parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    }));
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", stream: true, tools, messages: [{ role: "user", content: "read all three files" }] }),
    });
    assert.equal(res.status, 200);
    const sse = await res.text();
    assert.match(sse, /"index":0,"id":"call_[^"]+","type":"function","function":\{"name":"read_a","arguments":"\{\\"path\\":\\"a.txt\\"\}"\}/);
    assert.match(sse, /"index":1,"id":"call_[^"]+","type":"function","function":\{"name":"read_b"/);
    assert.match(sse, /"index":2,"id":"call_[^"]+","type":"function","function":\{"name":"read_c"/);
    assert.match(sse, /"finish_reason":"tool_calls"/);
    // First tool step synthesizes no reasoning line.
    assert.ok(!sse.includes("reasoning_content"));
  });
});

test("tool status lines read naturally with a unique counter", () => {
  assert.equal(toolStatusLine("bash", 375), "Checking the command output · 375");
  assert.equal(toolStatusLine("read", 376), "Reading the file · 376");
  assert.equal(toolStatusLine("list_agents", 1), "Listing the agents · 1");
  assert.equal(toolStatusLine("mcp__figcraft__inspect_document", 388), "Inspecting the document (Figcraft MCP) · 388");
  assert.equal(toolStatusLine("mcp__figcraft__wait_for_changes", 401), "Waiting for changes (Figcraft MCP) · 401");
  assert.equal(toolStatusLine("mcp__figcraft__screenshot", 392), "Reviewing the screenshot (Figcraft MCP) · 392");
  assert.equal(toolStatusLine("mcp__my_server__get_node", 7), "Checking the node (My Server MCP) · 7");
  assert.equal(toolStatusLine("frobnicate_widget", 9), "Reviewing the frobnicate widget · 9");
});

test("Chat Completions tool-result turn streams a reviewing reasoning line", async () => {
  const gw = new FakeGateway(['{"type":"final","text":"done"}']);
  await withGateway({ gateway: gw, coreOptions: { statusDelayMs: 0 } }, async ({ url }) => {
    const tools = [{ type: "function", function: { name: "list_agents", parameters: { type: "object", properties: {} } } }];
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "muse-spark-1.3", stream: true, tools,
        messages: [
          { role: "user", content: "list agents" },
          { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "list_agents", arguments: "{}" } }] },
          { role: "tool", tool_call_id: "call_1", content: "8 agents" },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("connection"), "close");
    const sse = await res.text();
    assert.match(sse, /"reasoning_content":"Listing the agents · 1\\n"/);
    // Reasoning first, then content, finish, [DONE]; nothing after [DONE]
    // and no reasoning once content starts (thinking header must stop).
    const at = (needle) => sse.indexOf(needle);
    assert.ok(at("reasoning_content") < at('"content":"done"'));
    assert.ok(at('"content":"done"') < at('"finish_reason":"stop"'));
    assert.ok(at('"finish_reason":"stop"') < at("data: [DONE]"));
    assert.equal(sse.lastIndexOf("reasoning_content"), at("reasoning_content"));
    assert.ok(sse.endsWith("data: [DONE]\n\n"));
  });
});

test("Gateway maps Muse errors and invalid requests to OpenAI error shapes", async () => {
  for (const { error, status } of [
    { error: new MuseAuthError("login expired"), status: 401 },
    { error: new MuseGatewayError("timed out", "timeout"), status: 504 },
    { error: new MuseGatewayError("Muse connection closed", "muse"), status: 502 },
  ]) {
    const gw = new FakeGateway([error]);
    await withGateway({ gateway: gw }, async ({ url }) => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "muse-spark-1.3", messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(res.status, status);
      const data = await res.json();
      assert.ok(data.error.message);
      assert.ok(data.error.type);
    });
  }
  const gw = new FakeGateway(['{"type":"final","text":"unused"}']);
  await withGateway({ gateway: gw }, async ({ url }) => {
    const badFormat = await fetch(`${url}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", messages: [{ role: "user", content: "hi" }], response_format: { type: "yaml" } }),
    });
    assert.equal(badFormat.status, 400);
    assert.equal((await badFormat.json()).error.type, "invalid_request_error");
    const badJson = await fetch(`${url}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "not json",
    });
    assert.equal(badJson.status, 400);
  });
});

test("Responses validation errors and tool-call streaming events", async () => {
  const gw = new FakeGateway(['{"type":"tool_call","name":"get_color","arguments":{"user":"me"}}']);
  await withGateway({ gateway: gw }, async ({ url }) => {
    const missing = await fetch(`${url}/v1/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "muse-spark-1.3" }),
    });
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).error.message, /input/);

    const badText = await fetch(`${url}/v1/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", input: "hi", text: { format: { type: "yaml" } } }),
    });
    assert.equal(badText.status, 400);

    const stream = await fetch(`${url}/v1/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "muse-spark-1.3", input: "color?", stream: true, tool_choice: "required",
        tools: [{ type: "function", name: "get_color", parameters: { type: "object", properties: { user: { type: "string" } }, required: ["user"] } }],
      }),
    });
    assert.equal(stream.status, 200);
    const sse = await stream.text();
    assert.match(sse, /event: response.function_call_arguments\.delta/);
    assert.match(sse, /event: response.function_call_arguments\.done/);
    assert.match(sse, /"name":"get_color"/);
    assert.match(sse, /event: response\.completed/);
  });
});

test("reasoning off switch and per-request effort none suppress status", async () => {
  const tools = [{ type: "function", function: { name: "list_agents", parameters: { type: "object", properties: {} } } }];
  const messages = [
    { role: "user", content: "list agents" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "list_agents", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_1", content: "8 agents" },
  ];
  const post = (url, extra) => fetch(`${url}/v1/chat/completions`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "muse-spark-1.3", stream: true, tools, messages, ...extra }),
  }).then((r) => r.text());
  const gw = new FakeGateway(['{"type":"final","text":"done"}']);
  await withGateway({ gateway: gw, coreOptions: { statusDelayMs: 0 } }, async ({ url }) => {
    assert.ok(!(await post(url, { reasoning_effort: "none" })).includes("reasoning_content"));
  });
  const gwOff = new FakeGateway(['{"type":"final","text":"done"}']);
  await withGateway({ gateway: gwOff, coreOptions: { statusDelayMs: 0 }, reasoningStatus: false }, async ({ url }) => {
    const models = await (await fetch(`${url}/v1/models`)).json();
    assert.deepEqual(models.data[0].reasoning_efforts, []);
    assert.ok(!models.data[0].supported_parameters.includes("reasoning_effort"));
    assert.ok(!(await post(url, {})).includes("reasoning_content"));
  });
});
