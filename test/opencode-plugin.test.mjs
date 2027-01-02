import test from "node:test";
import assert from "node:assert/strict";
import { createMuseAppOpenCodePlugin } from "../extensions/opencode/index.mjs";
import { mergeOpenCodeConfig, PROVIDER_ID } from "../extensions/opencode/models.mjs";
import { createMuseAppOpenCodeV2Plugin } from "../extensions/opencode/v2.mjs";
import { startMuseV2Bridge, BRIDGE_TOKEN_HEADER } from "../extensions/opencode/v2-bridge.mjs";

const noUpdate = async () => ({ updateAvailable: false, current: "1.0.0", latest: "1.0.0" });

function fakeEngine({ result = { text: "hello", finishReason: "stop", usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }, onComplete } = {}) {
  const calls = [];
  return {
    calls,
    disposed: 0,
    async complete(request, options) {
      calls.push({ request, options });
      if (onComplete) return onComplete({ request, options });
      return result;
    },
    async dispose() { this.disposed++; },
  };
}

function sseEvents(text) {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block.startsWith("data: "))
    .map((block) => block.slice("data: ".length))
    .filter((data) => data !== "[DONE]")
    .map((data) => JSON.parse(data));
}

test("opencode V1 plugin config and auth loader expose shared-db provider", async () => {
  const engine = fakeEngine();
  const createPlugin = createMuseAppOpenCodePlugin({ engine, getUpdateStatus: noUpdate });
  const hooks = await createPlugin({}, {});
  const config = mergeOpenCodeConfig({ providers: { other: {} }, provider: { other: {} } });
  assert.ok(config.provider.other);
  assert.equal(config.provider[PROVIDER_ID].npm, "@ai-sdk/openai-compatible");
  assert.equal(config.provider[PROVIDER_ID].models["muse-spark-1.3"].tool_call, true);
  assert.equal((await hooks.provider.models())["muse-spark-1.3"].tool_call, true);
  const loader = await hooks.auth.loader();
  assert.equal(loader.baseURL, "http://muse-app.local/v1");
  assert.equal(typeof loader.fetch, "function");
});

test("opencode config merge refreshes the canonical model budget over a stale persisted limit", () => {
  const config = mergeOpenCodeConfig({
    provider: {
      [PROVIDER_ID]: {
        models: {
          "muse-spark-1.3": { limit: { context: 1_048_576, output: 131_072 }, custom: true },
          other: { limit: { context: 1, output: 1 } },
        },
      },
    },
  });
  const model = config.provider[PROVIDER_ID].models["muse-spark-1.3"];
  assert.deepEqual(model.limit, { context: 256_000, output: 32_768 });
  assert.equal(model.custom, true, "extra user keys on the canonical model are preserved");
  assert.deepEqual(config.provider[PROVIDER_ID].models.other.limit, { context: 1, output: 1 });
});

test("opencode V1 fetch maps OpenAI chat and streams core deltas/tool calls", async () => {
  const engine = fakeEngine({
    onComplete: async ({ options }) => {
      options.onStatus?.("Checking");
      options.onTextDelta?.("hel");
      return {
        text: "hello",
        finishReason: "stop",
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      };
    },
  });
  const hooks = await (await createMuseAppOpenCodePlugin({ engine, getUpdateStatus: noUpdate }))({}, {});
  const loader = await hooks.auth.loader();

  const response = await loader.fetch("http://muse-app.local/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-opencode-session-id": "ses_test" },
    body: JSON.stringify({
      model: "muse-spark-1.3",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read", description: "read", parameters: { type: "object" } } }],
    }),
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.choices[0].message.content, "hello");
  assert.equal(engine.calls[0].options.sessionKey, "ses_test");
  assert.equal(engine.calls[0].request.tools[0].function.name, "read");

  const streamResponse = await loader.fetch("http://muse-app.local/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "muse-spark-1.3",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.equal(streamResponse.status, 200);
  const text = await streamResponse.text();
  assert.match(text, /data: \[DONE\]/);
  const events = sseEvents(text);
  assert.equal(events[0].choices[0].delta.role, "assistant");
  assert.ok(events.some((event) => event.choices?.[0]?.delta?.reasoning_content === "Checking\n"));
  assert.ok(events.some((event) => event.choices?.[0]?.delta?.content === "hel"));
  assert.ok(events.some((event) => event.choices?.[0]?.delta?.content === "lo"));
  assert.equal(events.at(-1).usage.total_tokens, 8);

  const toolEngine = fakeEngine({
    result: {
      toolCalls: [{ id: "call-1", type: "function", function: { name: "read", arguments: "{\"path\":\"x\"}" } }],
      finishReason: "tool_calls",
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    },
  });
  const toolHooks = await (await createMuseAppOpenCodePlugin({ engine: toolEngine, getUpdateStatus: noUpdate }))({}, {});
  const toolLoader = await toolHooks.auth.loader();
  const toolResponse = await toolLoader.fetch("http://muse-app.local/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "muse-spark-1.3", stream: true, messages: [{ role: "user", content: "read" }] }),
  });
  const toolEvents = sseEvents(await toolResponse.text());
  const toolDelta = toolEvents.find((event) => event.choices?.[0]?.delta?.tool_calls);
  assert.equal(toolDelta.choices[0].delta.tool_calls[0].function.name, "read");
  assert.equal(toolEvents.some((event) => event.choices?.[0]?.finish_reason === "tool_calls"), true);
});

test("opencode V1 fetch returns OpenAI error status for rejected requests", async () => {
  const engine = fakeEngine({
    onComplete: async () => {
      const error = new Error("bad request");
      error.status = 400;
      throw error;
    },
  });
  const hooks = await (await createMuseAppOpenCodePlugin({ engine, getUpdateStatus: noUpdate }))({}, {});
  const loader = await hooks.auth.loader();
  const response = await loader.fetch("http://muse-app.local/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 400);
  const payload = await response.json();
  assert.equal(payload.error.type, "invalid_request_error");
});

test("opencode V2 loopback bridge authenticates and serves streaming responses", async () => {
  const engine = fakeEngine();
  const bridge = await startMuseV2Bridge({ engine });
  try {
    const noAuth = await fetch(`${bridge.baseUrl}/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(noAuth.status, 401);

    const badPath = await fetch(`${bridge.baseUrl}/other`, {
      headers: { [BRIDGE_TOKEN_HEADER]: bridge.token },
    });
    assert.equal(badPath.status, 404);

    const response = await fetch(`${bridge.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", [BRIDGE_TOKEN_HEADER]: bridge.token },
      body: JSON.stringify({ model: "muse-spark-1.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const text = await response.text();
    assert.match(text, /data: \[DONE\]/);
  } finally {
    await bridge.close();
  }
});

test("opencode V2 plugin registers provider through transform and disposes cleanly", async () => {
  const engine = fakeEngine();
  let added;
  let disposedRegistration = false;
  const plugin = createMuseAppOpenCodeV2Plugin({ engine, maxBodyBytes: 1024 * 1024, getUpdateStatus: noUpdate });
  assert.equal(plugin.id, "opencode-muse-app");
  const cleanup = await plugin.setup({
    provider: {
      async transform(callback) {
        callback({
          add(definition) {
            added = definition;
          },
        });
        return { async dispose() { disposedRegistration = true; } };
      },
    },
  });
  assert.ok(added);
  assert.equal(added.info.id, "muse-app");
  assert.equal(added.info.activation, "enabled");
  assert.equal(added.info.package, "@opencode/ai/providers/openai-compatible");
  assert.equal(added.info.settings.apiKey, false);
  assert.match(added.info.settings.baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.ok(added.info.headers[BRIDGE_TOKEN_HEADER]);
  assert.equal(added.models[0].id, "muse-spark-1.3");

  const response = await fetch(`${added.info.settings.baseURL}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [BRIDGE_TOKEN_HEADER]: added.info.headers[BRIDGE_TOKEN_HEADER],
    },
    body: JSON.stringify({ model: "muse-spark-1.3", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, "hello");
  assert.equal(engine.calls.length, 1);

  await cleanup();
  assert.equal(disposedRegistration, true);
  assert.equal(engine.disposed, 1);
});

test("opencode update check surfaces in the model name and stays silent on failure", async () => {
  const { checkOpenCodeUpdate } = await import("../extensions/opencode/update-notice.mjs");
  const lines = [];
  const latest = await checkOpenCodeUpdate({
    deps: { getUpdateStatus: async () => ({ updateAvailable: true, current: "1.0.0", latest: "2.0.0" }) },
    write: (line) => lines.push(line),
  });
  assert.equal(latest, "2.0.0");
  assert.match(lines[0], /v1\.0\.0 -> v2\.0\.0/);
  assert.equal(await checkOpenCodeUpdate({ deps: { getUpdateStatus: async () => { throw new Error("offline"); } }, write: () => {} }), null);
  const hooks = await (await createMuseAppOpenCodePlugin({
    engine: fakeEngine(),
    getUpdateStatus: async () => ({ updateAvailable: true, current: "1.0.0", latest: "2.0.0" }),
  }))({}, {});
  assert.match((await hooks.provider.models())["muse-spark-1.3"].name, /update v2\.0\.0 available/);
});
