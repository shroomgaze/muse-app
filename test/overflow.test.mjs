import test from "node:test";
import assert from "node:assert/strict";
import { buildPrompt } from "../src/core/protocol.mjs";
import { completeChat } from "../src/core/complete-chat.mjs";
import { ThreadCache } from "../src/core/threads.mjs";
import { SETTINGS_SCHEMA, validateSettingsPatch } from "../src/db.mjs";

class FakeGateway {
  constructor(replies = ['{"type":"final","text":"ok"}']) {
    this.replies = [...replies];
    this.sent = [];
    this.uploads = [];
    this.events = [];
    this.seq = 0;
    this.pending = [];
    this.deleted = [];
    this.closed = false;
  }
  async sendChat({ text, items, sessionId }) {
    this.sent.push({ text, items, sessionId });
    this.pending.push(this.replies.shift() ?? '{"type":"final","text":"ok"}');
    return { messageId: `u-${this.sent.length}`, sessionId };
  }
  async history() {
    while (this.pending.length) {
      const reply = this.pending.shift();
      this.seq += 2;
      this.events.push({ seq: this.seq - 1, event_name: "message.user", payload: { display_text: "p", content: "p", message_id: `u-${this.seq - 1}` } });
      this.events.push({
        seq: this.seq, event_name: "message.assistant",
        payload: { display_text: reply, content: reply, status: "completed", message_id: `a-${this.seq}`, metadata: { message_kind: "message" } },
      });
    }
    return this.events;
  }
  async uploadFile({ data, filename }) {
    this.uploads.push({ bytes: data.length, filename });
    return `workspace/user/files/uploaded_${filename}`;
  }
  async deleteSession(sessionId) { this.deleted.push(sessionId); return true; }
  close() { this.closed = true; }
}

const decodeAttachment = (attachment) => Buffer.from(attachment.data_base64, "base64").toString("utf8");

test("under threshold, long history stays inline with no overflow attachment or truncation", () => {
  const pad = "z".repeat(120_000);
  const out = buildPrompt({
    tools: [], toolChoice: "auto",
    messages: [{ role: "user", content: "prefix " + pad }],
  });
  assert.equal(out.overflowed, false);
  assert.deepEqual(out.attachments, []);
  assert.ok(out.prompt.includes(pad), "under the overflow threshold nothing is dropped");
  assert.doesNotMatch(out.prompt, /prompt truncated/);
});

test("older history offloads to conversation_history.txt while recent turns stay inline", () => {
  const chunk = "log line ok 1234567890\n".repeat(100);
  const out = buildPrompt({
    tools: [], toolChoice: "auto",
    overflowThresholdChars: 3000,
    overflowKeepRecentChars: 500,
    messages: [
      { role: "system", content: "Be concise." },
      { role: "user", content: "Earlier fact: ALPHA_77\n" + chunk },
      { role: "assistant", content: "Stored ALPHA_77." },
      { role: "user", content: "Middle noise:\n" + chunk },
      { role: "assistant", content: "Noted." },
      { role: "user", content: "What was the earlier fact?" },
    ],
  });
  assert.equal(out.overflowed, true);
  assert.deepEqual(out.attachments.map((a) => a.filename), ["conversation_history.txt"]);
  assert.equal(out.attachments[0].type, "file");
  assert.equal(out.attachments[0].mime_type, "text/plain");
  const archived = decodeAttachment(out.attachments[0]);
  assert.match(archived, /ALPHA_77/);
  assert.match(archived, /Middle noise:/);
  assert.match(out.prompt, /\[SYSTEM INSTRUCTIONS\]\nBe concise\./);
  assert.match(out.prompt, /conversation_history\.txt/);
  assert.match(out.prompt, /attached to this message as `conversation_history\.txt`/);
  assert.match(out.prompt, /not a file in the workspace, so do not look for it on the filesystem/);
  assert.match(out.prompt, /What was the earlier fact\?/);
  assert.ok(!out.prompt.includes("ALPHA_77"), "archived facts leave the inline prompt");
  assert.ok(out.overflow.inlineChars < out.overflow.originalChars);
  assert.ok(out.overflow.archivedChars > 0);
});

test("a single oversized turn offloads to prompt_context.txt with a bounded preview", () => {
  const giant = "HEAD_NEEDLE\n" + "a".repeat(30_000) + "\nTAIL_NEEDLE";
  const out = buildPrompt({
    tools: [], toolChoice: "auto",
    overflowThresholdChars: 20_000,
    overflowKeepRecentChars: 10_000,
    messages: [{ role: "user", content: giant }],
  });
  assert.equal(out.overflowed, true);
  assert.deepEqual(out.attachments.map((a) => a.filename), ["prompt_context.txt"]);
  assert.equal(decodeAttachment(out.attachments[0]), `[USER]\n${giant}`);
  assert.match(out.prompt, /HEAD_NEEDLE/);
  assert.match(out.prompt, /TAIL_NEEDLE/);
  assert.match(out.prompt, /prompt_context\.txt/);
  assert.match(out.prompt, /PREVIEW START/);
  assert.ok(!out.prompt.includes("a".repeat(20_000)), "inline preview does not contain the whole giant turn");
  assert.ok(out.prompt.length < 15_000);
});

test("a giant latest tool result keeps the triggering user prompt inline and archives both", () => {
  const oldPad = "OLD_LOG line\n".repeat(2_000);
  const newPad = "NEW_LOG line\n".repeat(1_000) + "\nERR_9042\n" + "NEW_LOG line\n".repeat(1_000);
  const tool = {
    type: "function",
    function: {
      name: "shell",
      description: "Run a command",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
    },
  };
  const out = buildPrompt({
    tools: [tool], toolChoice: "auto",
    overflowThresholdChars: 40_000,
    overflowKeepRecentChars: 20_000,
    messages: [
      { role: "system", content: "You are a coding agent." },
      { role: "user", content: "Legacy path is /etc/legacy.conf" },
      { role: "assistant", content: "Noted." },
      { role: "tool", name: "shell", content: oldPad },
      { role: "user", content: "Inspect big.log and report the error code." },
      {
        role: "assistant", content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "shell", arguments: "{\"command\":\"cat big.log\"}" } }],
      },
      { role: "tool", tool_call_id: "c1", name: "shell", content: newPad },
    ],
  });
  assert.equal(out.overflowed, true);
  assert.deepEqual(out.attachments.map((a) => a.filename), ["conversation_history.txt", "latest_turn.txt"]);
  const history = decodeAttachment(out.attachments[0]);
  const latest = decodeAttachment(out.attachments[1]);
  assert.match(history, /\/etc\/legacy\.conf/);
  assert.match(latest, /ERR_9042/);
  assert.match(out.prompt, /Inspect big\.log and report the error code\./);
  assert.match(out.prompt, /Available tasks \(compact signatures\)/);
  assert.ok(!out.prompt.includes("/etc/legacy.conf"));
  assert.ok(!out.prompt.includes("ERR_9042"));
});

test("threshold 0 disables overflow and keeps full history inline", () => {
  const big = "k".repeat(50_000);
  const out = buildPrompt({
    tools: [], toolChoice: "auto",
    overflowThresholdChars: 0,
    messages: [
      { role: "user", content: "old " + big },
      { role: "assistant", content: "ok" },
      { role: "user", content: "next" },
    ],
  });
  assert.equal(out.overflowed, false);
  assert.deepEqual(out.attachments, []);
  assert.ok(out.prompt.includes(big));
});

test("completeChat forces a fresh side chat for overflow and evicts the old one after success", async () => {
  const cache = new ThreadCache();
  const gw = new FakeGateway(['{"type":"final","text":"one"}', '{"type":"final","text":"two"}']);
  const longKey = "remember " + "x".repeat(5_000);
  const first = await completeChat({
    gateway: gw, threadCache: cache, overflowThresholdChars: 0,
    request: { messages: [{ role: "user", content: longKey }] },
  });
  assert.equal(first.cached, false);
  assert.equal(first.overflowed, false);
  const second = await completeChat({
    gateway: gw, threadCache: cache,
    overflowThresholdChars: 3000, overflowKeepRecentChars: 500,
    request: {
      messages: [
        { role: "user", content: longKey },
        { role: "assistant", content: "one" },
        { role: "user", content: "next question" },
      ],
    },
  });
  assert.equal(second.cached, false, "overflow must not reuse the cached side chat via delta update");
  assert.equal(second.overflowed, true);
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(second.evictedSessions.includes(first.sessionId), true);
  assert.equal(gw.sent[1].sessionId, second.sessionId);
  assert.match(gw.sent[1].text, /\[CONVERSATION\]/);
  assert.ok(!gw.sent[1].text.includes("[CONVERSATION UPDATE]"));
  assert.match(gw.sent[1].text, /conversation_history\.txt/);
  assert.match(gw.sent[1].text, /next question/);
  assert.equal(gw.sent[1].items[1].filename, "conversation_history.txt");
  assert.equal(gw.sent[1].items[1].mime_type, "text/plain");
  assert.ok(second.usage.prompt_tokens > 0);
  const contextTokens = second.usage.prompt_tokens + second.usage.prompt_tokens_details.cached_tokens;
  assert.ok(contextTokens >= Math.floor(longKey.length / 4), "uncapped context size is still reported");
});

test("overflow on a pinned tool session rotates to a fresh side chat and evicts the pin", async () => {
  const cache = new ThreadCache();
  const gw = new FakeGateway();
  const echo = [{
    type: "function",
    function: {
      name: "echo",
      description: "Echo a value",
      parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    },
  }];
  const longKey = "pin memory " + "p".repeat(5_000);
  const first = await completeChat({
    gateway: gw, threadCache: cache, sessionKey: "pinned-session", overflowThresholdChars: 0,
    request: { tools: echo, messages: [{ role: "user", content: longKey }] },
  });
  assert.equal(first.overflowed, false);
  const second = await completeChat({
    gateway: gw, threadCache: cache, sessionKey: "pinned-session",
    overflowThresholdChars: 3000, overflowKeepRecentChars: 500,
    request: {
      tools: echo,
      messages: [
        { role: "user", content: longKey },
        { role: "assistant", content: '{"type":"final","text":"ok"}' },
        { role: "user", content: "follow up" },
      ],
    },
  });
  assert.equal(second.overflowed, true);
  assert.notEqual(second.sessionId, first.sessionId);
  assert.equal(second.evictedSessions.includes(first.sessionId), true);
  assert.match(gw.sent[1].text, /conversation_history\.txt/);
  assert.ok(!gw.sent[1].text.includes("[CONVERSATION UPDATE]"));
});

test("overflow text attachment uploads via uploadFile when it exceeds the inline limit", async () => {
  const gw = new FakeGateway();
  const pad = "w".repeat(5_000);
  const result = await completeChat({
    gateway: gw, inlineFileMaxBytes: 32,
    overflowThresholdChars: 3000, overflowKeepRecentChars: 500,
    request: {
      messages: [
        { role: "user", content: "old " + pad },
        { role: "assistant", content: "ack" },
        { role: "user", content: "now" },
      ],
    },
  });
  assert.equal(result.overflowed, true);
  assert.equal(gw.uploads.length, 1);
  assert.equal(gw.uploads[0].filename, "conversation_history.txt");
  const ref = gw.sent[0].items[1];
  assert.equal(ref.type, "file_ref");
  assert.equal(ref.mime_type, "text/plain");
  assert.equal(ref.path, "workspace/user/files/uploaded_conversation_history.txt");
});

test("overflow settings schema exposes validated defaults", () => {
  assert.equal(SETTINGS_SCHEMA.maxPromptChars.default, 1_000_000);
  assert.equal(SETTINGS_SCHEMA.overflowThresholdChars.default, 900_000);
  assert.equal(SETTINGS_SCHEMA.overflowKeepRecentChars.default, 120_000);
  assert.equal(SETTINGS_SCHEMA.overflowThresholdChars.min, 0);
  assert.equal(SETTINGS_SCHEMA.modelContextWindow.default, 256_000);
  assert.equal(SETTINGS_SCHEMA.modelContextWindow.max, 1_048_576);
  assert.deepEqual(
    validateSettingsPatch({ modelContextWindow: 1_048_576 }),
    { modelContextWindow: 1_048_576 },
  );
  assert.throws(() => validateSettingsPatch({ modelContextWindow: 1_048_577 }), /between 8192/);
  assert.deepEqual(
    validateSettingsPatch({ maxPromptChars: 700_000, overflowThresholdChars: 0, overflowKeepRecentChars: 50_000 }),
    { maxPromptChars: 700_000, overflowThresholdChars: 0, overflowKeepRecentChars: 50_000 },
  );
  assert.throws(() => validateSettingsPatch({ overflowThresholdChars: -1 }), /between 0/);
  assert.throws(() => validateSettingsPatch({ overflowKeepRecentChars: 500 }), /between 1000/);
});
