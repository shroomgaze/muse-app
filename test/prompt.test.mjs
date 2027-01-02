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

test("hatch widget tokens are stripped and never streamed", async () => {
  const { protocolHeader, streamableText, stripHatchWidgets } = await import("../src/core/protocol.mjs");
  const token = "[[hatch_widget:widget-616c87b0-6f9a-424f-a9a9-3d714dd04811]]";
  assert.equal(stripHatchWidgets(`Pick one:\n${token}\nDone`), "Pick one:\nDone");
  assert.equal(stripHatchWidgets(`a ${token} b`), "a  b");
  assert.equal(stripHatchWidgets("plain [[link]] text"), "plain [[link]] text");
  assert.equal(streamableText("Pick [[hatch_wid"), "Pick ");
  assert.equal(streamableText(`Pick ${token}`), "Pick ");
  assert.equal(streamableText(`Pick ${token} now`), "Pick  now");
  assert.equal(streamableText("array["), "array");
  const header = protocolHeader({ tools: [], toolChoice: "auto" });
  assert.ok(header.includes("never emit hatch_widget tokens"));
  assert.ok(header.includes("plain text list"));
});

test("tool prompts frame the reply as a client-side task queue record", async () => {
  const { protocolHeader, buildPrompt } = await import("../src/core/protocol.mjs");
  const tools = [{
    type: "function",
    function: { name: "search", description: "Search.", parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] } },
  }];
  const header = protocolHeader({ tools, toolChoice: "auto" });
  assert.match(header, /Produce a JSON record for a client-side task queue/);
  assert.match(header, /Available tasks are requested by emitting tool_call records/);
  assert.match(header, /your own Muse tools\/connectors/);
  assert.match(header, /Do not start background tasks or ask approvals/);
  assert.match(header, /say you do not know/);
  assert.match(header, /never emit hatch_widget tokens/);
  assert.match(header, /plain text list/);
  assert.match(header, /Planning tasks \(todowrite, todo, plan\) are bookkeeping, not progress/);
  assert.match(header, /after a planning record, the next record must do the work itself/);
  assert.match(header, /\[RECORD SCHEMA\]/);
  assert.match(header, /Available tasks \(compact signatures\):/);

  const messages = [{ role: "user", content: "find it" }];
  const withTools = buildPrompt({ messages, tools, toolChoice: "auto" });
  assert.ok(withTools.prompt.endsWith(
    "[NEXT RECORD]\nOutput only the next JSON record matching the schema above. The client executes the tasks.",
  ));
  const withoutTools = buildPrompt({ messages, tools: [], toolChoice: "auto" });
  assert.doesNotMatch(withoutTools.prompt, /NEXT RECORD/);
});
