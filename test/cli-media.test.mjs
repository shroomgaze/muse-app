import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertOutputAvailable,
  assertStdoutMediaOutput,
  buildMediaRequest,
  correctedMediaOutput,
  mediaMetadata,
  outputFormatWarning,
  resolveMediaPrompt,
  writeMediaAsset,
} from "../src/cli-media.mjs";
import { createEngine } from "../src/engine.mjs";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "muse-app-cli-media-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("buildMediaRequest builds image generation and file-attach edit requests", (t) => {
  const dir = tempDir(t);
  const reference = join(dir, "blue-cat.png");
  writeFileSync(reference, PNG_BYTES);
  const generated = buildMediaRequest("image", { size: "1024x1024", format: "webp" }, "a blue cat");
  assert.equal(generated.kind, "image");
  assert.equal(generated.outputFormat, "webp");
  assert.deepEqual(generated.references, []);
  const edited = buildMediaRequest("image", { image: [reference] }, "add a red hat");
  assert.equal(edited.references.length, 1);
  assert.equal(edited.references[0].mime_type, "image/png");
  assert.equal(edited.references[0].filename, "blue-cat.png");
  assert.equal(edited.references[0].data_base64, PNG_BYTES.toString("base64"));
  // A known output extension selects the image format hint, like audio:
  // `-o kdb.png` must ask for PNG instead of accepting WebP under that name.
  assert.equal(buildMediaRequest("image", { output: "kdb.png" }, "kdb and haaland").outputFormat, "png");
  assert.equal(buildMediaRequest("image", { output: "kdb.JPG" }, "x").outputFormat, "jpeg");
  assert.equal(buildMediaRequest("image", { output: "kdb.png", format: "webp" }, "x").outputFormat, "webp", "explicit --format wins");
  assert.equal(buildMediaRequest("image", { output: "kdb.gif" }, "x").outputFormat, undefined);
  assert.equal(buildMediaRequest("image", { output: "-" }, "x").outputFormat, undefined);
  const portrait = buildMediaRequest("image", { "aspect-ratio": "9:16", reference: [reference] }, "a vertical blue cat");
  assert.equal(portrait.aspectRatio, "9:16");
  assert.equal(portrait.size, undefined);
  assert.equal(portrait.references.length, 1);
  assert.throws(() => buildMediaRequest("image", { "aspect-ratio": "7:5" }, "x"), /Unsupported --aspect-ratio/);
  assert.throws(
    () => buildMediaRequest("image", { "aspect-ratio": "9:16", size: "576x1024" }, "x"),
    /cannot be used together/,
  );
});

test("buildMediaRequest builds video requests and rejects invalid references", (t) => {
  const dir = tempDir(t);
  const reference = join(dir, "frame.png");
  writeFileSync(reference, PNG_BYTES);
  const video = buildMediaRequest("video", { image: [reference], size: "1280x720", seconds: "5" }, "the cat waves");
  assert.equal(video.kind, "video");
  assert.equal(video.seconds, 5);
  assert.equal(video.references.length, 1);
  const vertical = buildMediaRequest("video", { reference: [reference], "aspect-ratio": "9:16" }, "the cat waves");
  assert.equal(vertical.aspectRatio, "9:16");
  assert.equal(vertical.references.length, 1);
  assert.throws(
    () => buildMediaRequest("video", { image: [reference], reference: [reference] }, "x"),
    /at most one reference/,
  );
  assert.throws(() => buildMediaRequest("image", { seconds: "5" }, "x"), /only supported/);
  assert.throws(() => buildMediaRequest("video", { format: "png" }, "x"), /only supported/);
  assert.throws(() => buildMediaRequest("video", { image: [reference, reference] }, "x"), /at most one reference/);
  assert.throws(() => buildMediaRequest("image", { image: Array.from({ length: 9 }, () => reference) }, "x"), /At most 8/);
  assert.throws(() => buildMediaRequest("image", { image: [join(dir, "missing.png")] }, "x"), /Could not read/);
  const text = join(dir, "notes.txt");
  writeFileSync(text, "not an image");
  assert.throws(() => buildMediaRequest("image", { image: [text] }, "x"), /raster image/);
});

test("buildMediaRequest builds audio speech requests and rejects image-only options", (t) => {
  const dir = tempDir(t);
  const reference = join(dir, "frame.png");
  writeFileSync(reference, PNG_BYTES);
  const audio = buildMediaRequest(
    "audio",
    { output: "hello.wav", voice: "alloy", instructions: "Warm", speed: "1.25" },
    "Hello from Muse",
  );
  assert.equal(audio.kind, "audio");
  assert.equal(audio.voice, "alloy");
  assert.equal(audio.speed, 1.25);
  assert.equal(audio.outputFormat, "wav");
  assert.equal(buildMediaRequest("audio", { format: "flac" }, "Hello").outputFormat, "flac");
  assert.throws(() => buildMediaRequest("audio", { image: [reference] }, "x"), /not supported/);
  assert.throws(() => buildMediaRequest("audio", { reference: [reference] }, "x"), /not supported/);
  assert.throws(() => buildMediaRequest("audio", { "aspect-ratio": "16:9" }, "x"), /only supported/);
  assert.throws(() => buildMediaRequest("audio", { size: "1024x1024" }, "x"), /only supported/);
  assert.throws(() => buildMediaRequest("image", { voice: "alloy" }, "x"), /only supported/);
});

test("resolveMediaPrompt reads long prompts from a file, stdin, or positionally", (t) => {
  const dir = tempDir(t);
  const promptFile = join(dir, "prompt.txt");
  writeFileSync(promptFile, "\uFEFF  a very long prompt\nwith lines  \n");
  assert.equal(resolveMediaPrompt({ promptFile }), "a very long prompt\nwith lines");
  assert.equal(resolveMediaPrompt({ positional: " inline " }), "inline");
  assert.equal(resolveMediaPrompt({ stdin: " piped " }), "piped");
  assert.equal(resolveMediaPrompt({ promptFile: "-", stdin: " from stdin " }), "from stdin");
  assert.equal(resolveMediaPrompt({}), "");
  assert.throws(
    () => resolveMediaPrompt({ positional: "inline", promptFile }),
    /cannot be combined with a positional prompt/,
  );
  assert.throws(() => resolveMediaPrompt({ promptFile: join(dir, "missing.txt") }), /Could not read prompt file/);
  assert.throws(() => resolveMediaPrompt({ promptFile: dir }), /is not a file/);
  const empty = join(dir, "empty.txt");
  writeFileSync(empty, "  \n");
  assert.throws(() => resolveMediaPrompt({ promptFile: empty }), /is empty/);
  const binary = join(dir, "binary.txt");
  writeFileSync(binary, Buffer.from([0xff, 0xfe, 0xfd]));
  assert.throws(() => resolveMediaPrompt({ promptFile: binary }), /not valid UTF-8/);
  const huge = join(dir, "huge.txt");
  writeFileSync(huge, "x".repeat(1024 * 1024 + 1));
  assert.throws(() => resolveMediaPrompt({ promptFile: huge }), /larger than 1 MiB/);
});

test("assertStdoutMediaOutput guards raw stdout output", () => {
  assert.equal(assertStdoutMediaOutput("cat.png"), false);
  assert.equal(assertStdoutMediaOutput("-"), true);
  assert.equal(assertOutputAvailable("-"), undefined);
  assert.throws(() => assertStdoutMediaOutput("-", { json: true }), /cannot be combined with --json/);
  assert.throws(() => assertStdoutMediaOutput("-", { force: true }), /--force cannot be combined/);
  assert.throws(() => assertStdoutMediaOutput("-", { isTTY: true }), /refusing to write binary to a terminal/);
});

test("outputFormatWarning flags a returned format that differs from the output name", () => {
  const mp3 = { filename: "speech.mp3", mimeType: "audio/mpeg" };
  assert.match(outputFormatWarning("hello.wav", mp3), /returned \.mp3.*instead of \.wav; saved as hello\.mp3/);
  const webp = { filename: "generated.webp", mimeType: "image/webp" };
  assert.equal(correctedMediaOutput("kdb.png", webp), "kdb.webp");
  assert.match(outputFormatWarning("kdb.png", webp, "/tmp/kdb.webp"), /saved as \/tmp\/kdb\.webp/);
  assert.equal(correctedMediaOutput("cat.jpeg", { filename: "cat.jpg", mimeType: "image/jpeg" }), "cat.jpeg", "aliases are not corrected");
  assert.equal(correctedMediaOutput("hello.bin", mp3), "hello.bin", "unknown extensions stay as requested");
  assert.equal(correctedMediaOutput("hello", mp3), "hello", "missing extensions stay as requested");
  assert.equal(correctedMediaOutput("-", webp), "-");
  assert.equal(outputFormatWarning("hello.mp3", mp3), null);
  assert.equal(outputFormatWarning("hello.mpeg", mp3), null, "mpeg is an mp3 alias");
  assert.equal(
    outputFormatWarning("cat.jpeg", { filename: "cat.jpg", mimeType: "image/jpeg" }),
    null,
    "jpeg is a jpg alias",
  );
  assert.equal(outputFormatWarning("hello.bin", mp3), null, "unknown extensions stay quiet");
  assert.equal(outputFormatWarning(null, mp3), null);
});

test("writeMediaAsset writes atomically and refuses overwrite without force", (t) => {
  const dir = tempDir(t);
  const output = join(dir, "nested", "cat.png");
  const asset = { data: PNG_BYTES, filename: "generated.png", mimeType: "image/png", width: 1024, height: 1024 };
  assert.equal(writeMediaAsset(asset, output), output);
  assert.deepEqual(readFileSync(output), PNG_BYTES);
  assert.deepEqual(readdirSync(join(dir, "nested")), ["cat.png"]);
  assert.throws(() => assertOutputAvailable(output), /already exists/);
  assert.throws(() => writeMediaAsset(asset, output), /already exists/);
  const replacement = Buffer.from("replacement");
  assert.equal(writeMediaAsset({ ...asset, data: replacement }, output, { force: true }), output);
  assert.deepEqual(readFileSync(output), replacement);
  assert.equal(mediaMetadata("image", asset, output).bytes, PNG_BYTES.length);

  // WebP bytes requested as kdb.png are saved as kdb.webp, never under the
  // lying .png name, and the returned path is the real one.
  const webpBytes = Buffer.from("RIFFxxxxWEBP");
  const webpAsset = { data: webpBytes, filename: "generated.webp", mimeType: "image/webp" };
  const requested = join(dir, "kdb.png");
  const corrected = join(dir, "kdb.webp");
  assert.equal(writeMediaAsset(webpAsset, requested), corrected);
  assert.deepEqual(readFileSync(corrected), webpBytes);
  assert.equal(existsSync(requested), false);
  assert.equal(mediaMetadata("image", webpAsset, corrected).filename, "kdb.webp");
  // The corrected target is still no-clobber without --force.
  assert.throws(() => writeMediaAsset(webpAsset, requested), /kdb\.webp already exists/);
});

test("engine.generateMedia reports health and closes on dispose", async (t) => {
  const dataDir = tempDir(t);
  const img = { path: "sandbox:" + "//workspace/media-generation-cat.png", mime: "image/png", width: 1024, height: 1024, byte_len: PNG_BYTES.length, label: "cat.png" };
  const gateway = {
    accountId: "acct-1", deletedSessions: [], closed: false,
    async sendChat(input) { return { messageId: "u-1", sessionId: input.sessionId }; },
    async history() { return [
      { seq: 2, event_name: "message.assistant", display_text: "Done", payload: { status: "completed", display_text: "Done", metadata: { message_kind: "message" } } },
      { seq: 3, event_name: "delta.presentation", payload: { kind: "image", data: { images: [img] } } },
    ]; },
    async downloadFile() { return PNG_BYTES; },
    async requestJson() { return { ok: true }; },
    async deleteSession(id) { this.deletedSessions.push(id); return true; },
    close() { this.closed = true; },
  };
  const healthy = [];
  const failures = [];
  let closeReason = null;
  const engine = createEngine({
    getGateway: async () => gateway,
    reportFailure: (id, error) => failures.push([id, error]),
    markHealthy: (id) => healthy.push(id),
    close: async (reason) => { closeReason = reason; gateway.close(); },
    dataDir,
  });
  try {
    const request = { kind: "image", prompt: "a blue cat", references: [], size: "1024x1024", outputFormat: "png" };
    const result = await engine.generateMedia(request, { pollMs: 1, graceMs: 1, timeoutMs: 500 });
    assert.equal(result.assets.length, 1);
    assert.deepEqual(result.assets[0].data, PNG_BYTES);
    assert.deepEqual(healthy, ["acct-1"]);
    assert.deepEqual(failures, []);
    assert.equal(gateway.deletedSessions.length, 1);
  } finally { await engine.dispose(); }
  assert.equal(closeReason, "engine disposed");
  assert.equal(gateway.closed, true);
  assert.equal(existsSync(join(dataDir, "muse-app.db")), true);
});

test("client media skill routes generation to the CLI", () => {
  const skill = readFileSync(new URL("../skills/muse-app-media/SKILL.md", import.meta.url), "utf8");
  assert.ok(skill.includes("name: muse-app-media"));
  assert.ok(skill.includes("muse-app image"));
  assert.ok(skill.includes("muse-app video"));
  assert.ok(skill.includes("muse-app audio"));
  assert.ok(skill.includes("-i ./blue-cat.png"));
  assert.ok(skill.includes("--prompt-file ./prompt.txt"));
  assert.ok(skill.includes("8,000 characters"));
  assert.ok(skill.includes("verify the output file exists and is non-empty"));
});
