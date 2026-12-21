// Phase 1 of docs/ROADMAP.md: shared offline contract fixtures.
// The JSON cases under fixtures/contract/ are the contract every frontend
// (gateway today, Pi/OpenCode extensions next) must satisfy identically.
// Add cases there, not here; this runner only interprets the fixture format.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseReply, protocolSignal } from "../src/core/reply.mjs";
import { serializeMessages } from "../src/core/prompt.mjs";

function loadFixture(name) {
  return JSON.parse(readFileSync(new URL(`../fixtures/contract/${name}`, import.meta.url), "utf8"));
}

const replyFixture = loadFixture("reply-cases.json");
for (const c of replyFixture.cases) {
  test(`contract/reply: ${c.name}`, () => {
    const tools = (c.tools ?? []).map((name) => {
      const tool = replyFixture.tools[name];
      assert.ok(tool, `fixture references unknown tool ${name}`);
      return tool;
    });
    const parsed = parseReply(c.input, { tools, ...(c.options ?? {}) });
    assert.equal(parsed.kind, c.expect.kind);
    if (c.expect.kind === "final") assert.equal(parsed.text, c.expect.text);
    if (c.expect.kind === "tools") assert.deepEqual(parsed.calls, c.expect.calls);
    if (c.expect.kind === "invalid") {
      for (const needle of c.expect.errorsContain ?? []) {
        assert.ok(
          parsed.errors.some((e) => e.includes(needle)),
          `expected an error containing ${JSON.stringify(needle)}, got ${JSON.stringify(parsed.errors)}`,
        );
      }
    }
    if ("signal" in c) assert.equal(protocolSignal(c.input), c.signal ?? undefined);
  });
}

const promptFixture = loadFixture("prompt-cases.json");
for (const c of promptFixture.cases) {
  test(`contract/prompt: ${c.name}`, () => {
    const { transcript, attachments } = serializeMessages(c.messages, c.options ?? {});
    assert.equal(transcript, c.expect.transcript);
    assert.equal(attachments.length, c.expect.attachments.length);
    c.expect.attachments.forEach((expected, i) => {
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(attachments[i][key], value, `attachments[${i}].${key}`);
      }
    });
  });
}
