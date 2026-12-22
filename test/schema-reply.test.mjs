import test from "node:test";
import assert from "node:assert/strict";
import { parseToolArguments, validateSchema } from "../src/core/schema.mjs";
import { normalizeToolChoice } from "../src/core/protocol.mjs";
import { parseReply } from "../src/core/reply.mjs";

const colorTool = {
  type: "function",
  function: {
    name: "get_color",
    parameters: {
      type: "object",
      properties: { user: { type: "string", minLength: 1 } },
      required: ["user"],
      additionalProperties: false,
    },
  },
};
const searchTool = {
  type: "function",
  function: {
    name: "search",
    parameters: {
      type: "object",
      properties: { q: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 10 } },
      required: ["q"],
      additionalProperties: false,
    },
  },
};

test("schema validation covers required, type, enum, additionalProperties, ranges", () => {
  assert.deepEqual(validateSchema(colorTool.function.parameters, { user: "me" }), []);
  const errors = validateSchema(colorTool.function.parameters, { wrong: 1 });
  assert.ok(errors.some((e) => e.includes("user: is required")));
  assert.ok(errors.some((e) => e.includes("wrong: additional property is not allowed")));
  assert.ok(validateSchema(searchTool.function.parameters, { q: "x", limit: 0 }).some((e) => e.includes("below minimum")));
  assert.ok(validateSchema(searchTool.function.parameters, { q: "x", limit: 1.5 }).some((e) => e.includes("expected integer")));
  assert.deepEqual(validateSchema({ anyOf: [{ type: "string" }, { type: "number" }] }, 3), []);
  assert.ok(validateSchema({ enum: ["a", "b"] }, "c").some((e) => e.includes("must be one of")));
  assert.ok(parseToolArguments('{"user":"a"}').ok);
  assert.ok(!parseToolArguments("not json").ok);
  assert.ok(!parseToolArguments("[1,2]").ok);
});

test("tool_choice accepts OpenAI forms and rejects malformed or undeclared choices", () => {
  assert.equal(normalizeToolChoice(undefined, [colorTool]), "auto");
  assert.equal(normalizeToolChoice("required", [colorTool]), "required");
  assert.throws(() => normalizeToolChoice("required", []), /at least one declared tool/);
  assert.deepEqual(normalizeToolChoice({ type: "function", function: { name: "get_color" } }, [colorTool]), {
    type: "function", function: { name: "get_color" },
  });
  assert.throws(() => normalizeToolChoice({ type: "function", function: { name: "missing" } }, [colorTool]), /unknown tool/);
  assert.throws(() => normalizeToolChoice({ type: "provider_tool", name: "get_color" }, [colorTool]), /tool_choice must be/);
  assert.throws(() => normalizeToolChoice("sometimes", [colorTool]), /tool_choice must be/);
});

test("parseReply handles final envelopes, plain prose and tool calls", () => {
  const final = parseReply('{"type":"final","text":"hello"}');
  assert.deepEqual(final, { kind: "final", text: "hello" });
  const preamble = parseReply('Checking provider slot\n{"type":"final","text":"unwrapped"}');
  assert.deepEqual(preamble, { kind: "final", text: "unwrapped" });
  const salvage = parseReply('{"type":"final","text":"line one\nline two"}');
  assert.deepEqual(salvage, { kind: "final", text: "line one\nline two" });
  const prose = parseReply("just a normal answer");
  assert.deepEqual(prose, { kind: "final", text: "just a normal answer" });

  const single = parseReply('{"type":"tool_call","name":"get_color","arguments":{"user":"me"}}', { tools: [colorTool] });
  assert.equal(single.kind, "tools");
  assert.deepEqual(single.calls, [{ name: "get_color", arguments: { user: "me" } }]);

  const batch = parseReply(JSON.stringify({ type: "tool_calls", calls: [{ name: "get_color", arguments: { user: "me" } }, { name: "search", arguments: { q: "x", limit: 3 } }] }), { tools: [colorTool, searchTool] });
  assert.equal(batch.kind, "tools");
  assert.equal(batch.calls.length, 2);
});

test("parseReply rejects invalid/unknown/parallel tool calls with clear errors", () => {
  const missing = parseReply('{"type":"tool_call","name":"get_color","arguments":{}}', { tools: [colorTool] });
  assert.equal(missing.kind, "invalid");
  assert.ok(missing.errors.some((e) => e.includes("user: is required")));

  const unknown = parseReply('{"type":"tool_call","name":"nope","arguments":{}}', { tools: [colorTool] });
  assert.equal(unknown.kind, "invalid");
  assert.ok(unknown.errors.some((e) => e.includes("unknown tool")));

  const two = JSON.stringify({ type: "tool_calls", calls: [{ name: "search", arguments: { q: "a" } }, { name: "search", arguments: { q: "b" } }] });
  const disabled = parseReply(two, { tools: [searchTool], parallel: false });
  assert.equal(disabled.kind, "invalid");
  assert.ok(disabled.errors.some((e) => e.includes("parallel")));

  const required = parseReply('{"type":"final","text":"no tool"}', { tools: [colorTool], toolChoice: "required" });
  assert.equal(required.kind, "invalid");
  assert.ok(required.errors.some((e) => e.includes("tool_choice")));

  const quote = parseReply('The tool envelope looks like {"type":"tool_call","name":"get_color","arguments":{"user":"me"}} in prose.', { tools: [colorTool] });
  assert.equal(quote.kind, "final", "quoted envelope inside prose stays plain text");
});

test("parseReply never leaks a malformed protocol envelope as final text", () => {
  const malformed = '{"type":"tool_calls","calls":[{"name":"bash","arguments":{"command":"ls\ncat package.json"}}]}';
  const parsed = parseReply(malformed, { tools: [{ type: "function", function: { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } } } } }] });
  assert.equal(parsed.kind, "invalid");
  assert.ok(parsed.errors.some((e) => e.includes("protocol envelope")));
});
