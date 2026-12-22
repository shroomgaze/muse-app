import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine } from "../src/engine.mjs";
import { toRequest as opencodeRequest } from "../extensions/opencode/index.mjs";
import { toRequest as piRequest } from "../extensions/pi/index.mjs";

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

test("Pi provider reads system prompt and tools from transcript protocol", () => {
  const request = piRequest({ id: "muse-spark-1.3" }, {
    messages: [
      { role: "system", content: "be concise", toolsAdded: [{ name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }], timestamp: 0 },
      { role: "user", content: "read README", timestamp: 1 },
    ],
  });
  assert.equal(request.messages[0].role, "system");
  assert.match(request.messages[0].content, /be concise/);
  assert.equal(request.tools[0].function.name, "read_file");
  assert.deepEqual(request.tools[0].function.parameters.required, ["path"]);
  assert.deepEqual(piRequest({ id: "muse-spark-1.3" }, {
    messages: [{ role: "system", content: "", toolsAdded: [{ name: "read_file", description: "", parameters: { type: "object", properties: {} } }], timestamp: 0 }],
  }, { toolChoice: "none" }).tools, undefined);
});

test("Pi provider maps assistant tool calls and results for replay", () => {
  const request = piRequest({ id: "muse-spark-1.3" }, {
    messages: [
      { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "read_file", arguments: { path: "README.md" } }], timestamp: 1 },
      { role: "toolResult", toolCallId: "call-1", toolName: "read_file", content: [{ type: "text", text: "hello" }], isError: false, timestamp: 2 },
    ],
  });
  assert.equal(request.messages[0].tool_calls[0].function.name, "read_file");
  assert.deepEqual(request.messages[1], { role: "tool", tool_call_id: "call-1", content: "hello" });
});

test("opencode provider converts AI SDK prompt and tools", () => {
  const request = opencodeRequest("muse-spark-1.3", {
    prompt: [
      { role: "system", content: "be terse" },
      { role: "user", content: [{ type: "text", text: "color?" }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "get_color", input: { user: "a" } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "get_color", output: { type: "text", value: "blue" } }] },
    ],
    tools: [{ type: "function", name: "get_color", description: "", inputSchema: { type: "object", properties: {} } }],
    toolChoice: { type: "auto" },
  });
  assert.equal(request.messages[0].role, "system");
  assert.equal(request.messages[2].tool_calls[0].function.name, "get_color");
  assert.deepEqual(request.messages[3], { role: "tool", tool_call_id: "c1", content: "blue" });
  assert.equal(request.tools[0].function.name, "get_color");
  assert.equal(request.parallel_tool_calls, true);
});

test("engine completes in-process, persists cache across dispose, and restores it", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "muse-app-engine-"));
  try {
    const gw = new FakeGateway(['{"type":"final","text":"hello"}', '{"type":"final","text":"again"}']);
    const engine = createEngine({ getGateway: async () => gw, dataDir });
    const result = await engine.complete(
      { model: "muse-spark-1.3", messages: [{ role: "user", content: "hi" }] },
      { sessionKey: "test-session" },
    );
    assert.equal(result.text, "hello");
    assert.deepEqual(gw.deleted, [], "cached chat survives the turn");
    await engine.dispose();
    assert.deepEqual(gw.deleted, [], "persisted cached chat survives dispose for restart continuity");
    const engine2 = createEngine({ getGateway: async () => gw, dataDir });
    const second = await engine2.complete(
      { model: "muse-spark-1.3", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: "again" }] },
      { sessionKey: "test-session" },
    );
    assert.equal(second.sessionId, result.sessionId, "restored cache reuses the same side chat");
    assert.equal(second.cached, true);
    assert.match(gw.sent[1].text, /\[CONVERSATION UPDATE\]/, "only the delta is sent after restore");
    await engine2.dispose();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
