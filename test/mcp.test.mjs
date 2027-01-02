import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createMcpHandler } from "../src/mcp.mjs";

test("MCP handler initializes, lists tools, and answers ask_muse", async () => {
  const calls = [];
  const engine = {
    complete: async (request, options) => {
      calls.push({ request, options });
      return { text: "blue" };
    },
    dispose: async () => {},
  };
  const handler = createMcpHandler({ engine, quota: async () => "used 10%" });
  const init = await handler.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  assert.equal(init.result.serverInfo.name, "muse-app");
  assert.equal(await handler.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const list = await handler.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), ["ask_muse", "muse_quota"]);
  const ask = await handler.handle({
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "ask_muse", arguments: { prompt: "favorite color?", session: "review" } },
  });
  assert.equal(ask.result.content[0].text, "blue");
  assert.equal(ask.result.isError, false);
  assert.equal(calls[0].options.sessionKey, "mcp:review");
  assert.equal(calls[0].options.pinWithoutTools, true, "a named ask_muse session pins its no-tool conversation");
  const anon = await handler.handle({
    jsonrpc: "2.0", id: 7, method: "tools/call",
    params: { name: "ask_muse", arguments: { prompt: "one-shot?" } },
  });
  assert.equal(anon.result.isError, false);
  assert.equal(calls[1].options.sessionKey, null, "unnamed ask_muse stays unpinned");
  assert.equal(calls[1].options.pinWithoutTools, false);
  const quota = await handler.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "muse_quota", arguments: {} } });
  assert.equal(quota.result.content[0].text, "used 10%");
  const bad = await handler.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ask_muse", arguments: {} } });
  assert.equal(bad.result.isError, true);
  const unknown = await handler.handle({ jsonrpc: "2.0", id: 6, method: "nope" });
  assert.equal(unknown.error.code, -32601);
});

test("Antigravity plugin bundle is well-formed", () => {
  const plugin = JSON.parse(readFileSync(new URL("../extensions/antigravity/plugin.json", import.meta.url), "utf8"));
  assert.equal(plugin.name, "agy-muse-app");
  const mcp = JSON.parse(readFileSync(new URL("../extensions/antigravity/mcp_config.json", import.meta.url), "utf8"));
  assert.deepEqual(mcp.mcpServers.muse.args, ["-y", "mcp-muse-app@latest"]);
});
