import test from "node:test";
import assert from "node:assert/strict";
import { fitPrompt, parseJsonOutput, serializeMessages } from "../src/core/prompt.mjs";

test("serializeMessages maps system/user/assistant/tool history and images", () => {
  const dataUrl = "data:image/png;base64,AAAA";
  const { transcript, attachments } = serializeMessages([
    { role: "system", content: "be brief" },
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: dataUrl } }, { type: "image_url", image_url: { url: "https://example.com/a.png" } }] },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search", arguments: '{"q":"x"}' } }] },
    { role: "tool", tool_call_id: "c1", content: "result text" },
  ]);
  assert.match(transcript, /\[SYSTEM INSTRUCTIONS\]\nbe brief/);
  assert.match(transcript, /\[USER\]\nlook/);
  assert.match(transcript, /\[image attached: image-1\.png\]/);
  assert.match(transcript, /\[image URL omitted by muse-app/);
  assert.match(transcript, /"type":"tool_call".*"name":"search"/);
  assert.match(transcript, /\[TOOL_RESULT search\]\nresult text/);
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].mime_type, "image/png");
  assert.equal(attachments[0].data_base64, "AAAA");
});

test("fitPrompt truncates with an explicit marker and parseJsonOutput strips fences", () => {
  const text = "A".repeat(2000) + "B".repeat(2000);
  const clipped = fitPrompt(text, 1500);
  assert.ok(clipped.length < text.length);
  assert.match(clipped, /prompt truncated, showing \d+ of 4000 chars/);
  assert.deepEqual(parseJsonOutput('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonOutput('Here: {"a":2} done'), { a: 2 });
  assert.equal(parseJsonOutput("not json"), undefined);
});
