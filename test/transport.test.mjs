import test from "node:test";
import assert from "node:assert/strict";
import { NoiseChannel } from "../src/core/noise.mjs";

test("NoiseChannel encodes chunked request bodies and resets without throwing", () => {
  const passThrough = { encrypt: (_aad, plaintext) => Buffer.from(plaintext) };
  const channel = new NoiseChannel(passThrough, passThrough);
  const started = channel.request("POST", "/fs/write", Buffer.alloc(0), [], false);
  assert.ok(started.streamId > 0);
  assert.ok(Array.isArray(started.frames) && started.frames.length > 0);
  const chunk = channel.bodyChunk(started.streamId, Buffer.from("hello"), false);
  assert.ok(Array.isArray(chunk) && chunk.length > 0);
  const last = channel.bodyChunk(started.streamId, Buffer.from("world"), true);
  assert.ok(Array.isArray(last) && last.length > 0);
  const reset = channel.reset(started.streamId, "cancelled");
  assert.ok(Array.isArray(reset) && reset.length > 0);
  assert.throws(() => channel.request("POST", "/large", Buffer.alloc(17 * 1024 * 1024), [], true), /too large/);
});
