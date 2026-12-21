#!/usr/bin/env node
// Live acceptance check against a real Muse account (opt-in).
// Usage: MUSE_APP_LIVE=1 node scripts/live-check.mjs
import { randomUUID } from "node:crypto";
import { accessTokenFor } from "../src/core/auth.mjs";
import { findCookie } from "../src/cookies.mjs";
import { completeChat } from "../src/core/complete-chat.mjs";
import { MuseGateway } from "../src/core/link.mjs";
import { fetchQuota } from "../src/core/quota.mjs";

if (process.env.MUSE_APP_LIVE !== "1") {
  console.error("Refusing to run live checks. Set MUSE_APP_LIVE=1 to use your saved Muse login.");
  process.exit(2);
}

const results = [];
const record = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};

let gateway;
const cleanup = [];
try {
  const cookie = findCookie();
  const access = await accessTokenFor(cookie);
  const quota = await fetchQuota(access);
  record("quota", Number.isFinite(quota.percentUsed), `${quota.percentUsed}% used`);

  gateway = await MuseGateway.connect({ cookie });
  record("connect", Boolean(gateway.vmId), gateway.vmId);

  const plain = await completeChat({ gateway, request: { messages: [{ role: "user", content: "Reply with exactly: LIVE OK" }] } });
  cleanup.push(plain.sessionId);
  record("plain chat", /LIVE OK/.test(plain.text ?? ""), JSON.stringify((plain.text ?? "").slice(0, 60)));

  const structured = await completeChat({
    gateway,
    request: {
      messages: [{ role: "user", content: "Return JSON with color blue and count 3." }],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "answer",
          schema: { type: "object", properties: { color: { type: "string" }, count: { type: "integer" } }, required: ["color", "count"], additionalProperties: false },
        },
      },
    },
  });
  cleanup.push(structured.sessionId);
  record("structured output", structured.structured?.color === "blue" && structured.structured?.count === 3, JSON.stringify(structured.structured));

  const tools = [{ type: "function", function: { name: "get_color", description: "Get the user's favorite color", parameters: { type: "object", properties: {}, additionalProperties: false } } }];
  const userMessages = [{ role: "user", content: "Use the get_color tool to look up my favorite color." }];
  const first = await completeChat({ gateway, request: { messages: userMessages, tools } });
  cleanup.push(first.sessionId);
  record("tool call", first.toolCalls?.[0]?.function?.name === "get_color", JSON.stringify(first.toolCalls?.[0] ?? null));
  if (first.toolCalls?.[0]) {
    const call = first.toolCalls[0];
    const second = await completeChat({
      gateway,
      request: {
        messages: [...userMessages, { role: "assistant", content: null, tool_calls: first.toolCalls }, { role: "tool", tool_call_id: call.id, name: call.function.name, content: "green" }],
        tools,
      },
    });
    cleanup.push(second.sessionId);
    record("tool result turn", /green/i.test(second.text ?? ""), JSON.stringify((second.text ?? "").slice(0, 80)));
  }
} catch (e) {
  record("live check", false, e?.message ?? String(e));
} finally {
  if (gateway) {
    for (const sessionId of cleanup) await gateway.deleteSession(sessionId).catch(() => {});
    gateway.close("live check done");
  }
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} live checks passed`);
process.exit(failed.length ? 1 : 0);
