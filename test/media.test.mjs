import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMediaPrompt, chooseMediaAssets, extractMediaAssets, generateMedia, isPendingMediaReply, mediaPath,
} from "../src/core/media.mjs";
import {
  createMediaStore, createVideoTaskStore, parseImageEditRequest, parseImageGenerationRequest,
  parseAudioSpeechRequest, parseMultipart, parseVideoRequest, videoObject,
} from "../src/media.mjs";
import { startGateway } from "../src/gateway.mjs";

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function resourceEvent({ seq = 3, path = "workspace/media-generation-red.webp", mime = "image/webp", width = 1600, height = 1600, size = 52800, label = "red circle" } = {}) {
  return {
    seq,
    event_name: "message.assistant",
    display_text: "Done — saved in the workspace.",
    payload: {
      status: "completed",
      display_text: "Done — saved in the workspace.",
      content: "Done — saved in the workspace.",
      metadata: { message_kind: "message" },
    },
    resources: [{
      kind: mime.startsWith("video/") ? "video" : "image",
      label,
      mime_type: mime,
      uri: `sandbox://${path}`,
      metadata: JSON.stringify({ kind: mime.startsWith("video/") ? "video" : "image", mime_type: mime, path, width, height, size_bytes: size }),
    }],
  };
}

function imagePresentation({ seq = 4, path = "workspace/media-generation-red.png", mime = "image/png", width = 1536, height = 1024, label = "Blue mountain" } = {}) {
  return {
    seq,
    event_name: "delta.presentation",
    display_text: label,
    payload: {
      kind: "image",
      display_text: label,
      data: { images: [{ path: `sandbox://${path}`, mime, width, height, byte_len: PNG_BYTES.length, label }] },
    },
  };
}

function imageEvents(opts = {}) {
  return [
    { seq: 1, event_name: "message.user", display_text: "draw", payload: { content: "draw" } },
    { seq: 2, event_name: "message.assistant", display_text: "Generating...", payload: { status: "completed", display_text: "Generating...", metadata: { message_kind: "commentary" } } },
    resourceEvent(opts.resource),
    imagePresentation(opts.presentation),
  ];
}

function videoEvents() {
  return [
    { seq: 1, event_name: "message.user", display_text: "video", payload: { content: "video" } },
    {
      seq: 2,
      event_name: "message.assistant",
      display_text: "Done — saved in the workspace.",
      payload: { status: "completed", display_text: "Done — saved in the workspace.", metadata: { message_kind: "message" } },
    },
    {
      seq: 3,
      event_name: "delta.presentation",
      display_text: "clip.mp4",
      payload: {
        kind: "video",
        display_text: "clip.mp4",
        data: { videos: [{ path: "sandbox://workspace/media-generation-clip.mp4", mime: "video/mp4", byte_len: 52308, duration_ms: 4000, label: "clip.mp4" }] },
      },
    },
  ];
}

function audioEvents() {
  return [
    {
      seq: 2,
      event_name: "message.assistant",
      display_text: "Done",
      payload: { status: "completed", display_text: "Done", metadata: { message_kind: "message" } },
    },
    {
      seq: 3,
      event_name: "delta.presentation",
      display_text: "speech.mp3",
      payload: {
        kind: "audio",
        display_text: "speech.mp3",
        data: {
          audios: [{
            path: "workspace/media-generation-speech.mp3",
            mime: "audio/mpeg",
            byte_len: 8,
            duration_ms: 2500,
            label: "speech.mp3",
          }],
        },
      },
    },
  ];
}

class FakeMediaGateway {
  constructor({ events = imageEvents(), bytes = PNG_BYTES } = {}) {
    this.events = events;
    this.bytes = bytes;
    this.sent = [];
    this.uploads = [];
    this.downloaded = [];
    this.deletedSessions = [];
    this.requests = [];
    this.accountId = "acct-1";
    this.historyCalls = 0;
    this.closed = false;
  }
  async sendChat({ items, sessionId }) {
    this.sent.push({ items, sessionId });
    return { messageId: "u-1", sessionId };
  }
  async history() {
    this.historyCalls++;
    if (typeof this.events === "function") return this.events(this.historyCalls);
    return this.events;
  }
  async downloadFile(path) {
    this.downloaded.push(path);
    return this.bytes;
  }
  async uploadFile({ data, filename }) {
    this.uploads.push({ bytes: data.length, filename });
    return `workspace/user/files/uploaded_${filename}`;
  }
  async requestJson(verb, path, body) {
    this.requests.push({ verb, path, body });
    return { ok: true };
  }
  async deleteSession(id) {
    this.deletedSessions.push(id);
    return true;
  }
  close() { this.closed = true; }
}

function multipartBody(parts, boundary = "MUSE-BOUNDARY-42") {
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    const filename = part.filename !== undefined ? `; filename="${part.filename}"` : "";
    const type = part.contentType ? `\r\nContent-Type: ${part.contentType}` : "";
    chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"${filename}${type}\r\n\r\n`));
    chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(String(part.data)));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

test("media path sanitizer accepts workspace sandbox paths and rejects escapes/URLs", () => {
  assert.equal(mediaPath("sandbox://workspace/media-generation-a%20b.png"), "workspace/media-generation-a b.png");
  assert.equal(mediaPath("workspace/clip.mp4?x=1#y"), "workspace/clip.mp4");
  assert.equal(mediaPath("sandbox://workspace/../secret"), null);
  assert.equal(mediaPath("workspace/a/../../b"), null);
  assert.equal(mediaPath("https://example.com/a.png"), null);
  assert.equal(mediaPath("sandbox://workspace/evil\\name.png"), null);
  assert.equal(mediaPath("sandbox://workspace/"), null);
});

test("extractMediaAssets prefers presentation media and ignores commentary and old events", () => {
  const events = [
    resourceEvent({ seq: 1, path: "workspace/old.webp" }),
    ...imageEvents(),
    { seq: 9, event_name: "message.assistant", display_text: "progress", payload: { status: "completed", metadata: { message_kind: "commentary" } }, resources: [{ kind: "image", mime_type: "image/webp", uri: "sandbox://workspace/commentary.webp" }] },
  ];
  const assets = extractMediaAssets(events, { baseline: 1 });
  assert.equal(assets.filter((a) => a.path === "workspace/old.webp").length, 0);
  const fresh = assets;
  const chosen = chooseMediaAssets(fresh, "image");
  assert.equal(chosen.length, 1);
  assert.equal(chosen[0].source, "presentation");
  assert.equal(chosen[0].path, "workspace/media-generation-red.png");
  assert.equal(chosen[0].mimeType, "image/png");
  assert.equal(chosen[0].width, 1536);
  assert.equal(chosen[0].height, 1024);
  assert.ok(!fresh.some((a) => a.path === "workspace/commentary.webp"));
  const baselineAssets = extractMediaAssets(events, { baseline: 4 });
  assert.ok(baselineAssets.every((a) => a.path !== "workspace/media-generation-red.png"));
});

test("extractMediaAssets falls back to assistant resources and scans content links", () => {
  const events = [
    resourceEvent({ path: "workspace/media-generation-fallback.webp" }),
    {
      seq: 5,
      event_name: "message.assistant",
      display_text: "Done ![clip](sandbox://workspace/media-generation-clip.mp4)",
      payload: { status: "completed", metadata: { message_kind: "message" }, content: "![clip](sandbox://workspace/media-generation-clip.mp4)" },
      resources: [],
    },
  ];
  const assets = extractMediaAssets(events);
  assert.equal(chooseMediaAssets(assets, "image")[0].path, "workspace/media-generation-fallback.webp");
  assert.equal(chooseMediaAssets(assets, "video")[0].path, "workspace/media-generation-clip.mp4");
  assert.equal(chooseMediaAssets(assets, "video")[0].source, "content");
});

test("buildMediaPrompt includes format, size, duration, reference and cleanup token instructions", () => {
  const image = buildMediaPrompt({ kind: "image", prompt: "a blue mountain", token: "abc123", size: "1536x1024", outputFormat: "png", references: 0 });
  assert.match(image, /Generate an image/);
  assert.match(image, /a blue mountain/);
  assert.match(image, /1536x1024/);
  assert.match(image, /PNG/);
  assert.match(image, /media-generation-abc123-/);
  const edit = buildMediaPrompt({ kind: "image", prompt: "make it blue", token: "t", references: 2 });
  assert.match(edit, /Edit the attached reference image\(s\)/);
  assert.match(edit, /Preserve the attached reference/);
  const video = buildMediaPrompt({ kind: "video", prompt: "a bouncing ball", token: "vid", seconds: 4, size: "1280x720", references: 1 });
  assert.match(video, /Create a video using the attached reference/);
  assert.match(video, /about 4 seconds/);
  assert.match(video, /1280x720/);
  assert.match(video, /media-generation-vid-/);
  const portrait = buildMediaPrompt({ kind: "image", prompt: "a vertical mountain", token: "port", aspectRatio: "9:16", references: 0 });
  assert.match(portrait, /Aspect ratio: 9:16/);
  assert.doesNotMatch(portrait, /Target size/);
  const vertical = buildMediaPrompt({ kind: "video", prompt: "a bouncing ball", token: "vert", aspectRatio: "9:16", references: 1 });
  assert.match(vertical, /Aspect ratio: 9:16/);
  const audio = buildMediaPrompt({
    kind: "audio",
    prompt: "Hello from Muse",
    token: "aud",
    outputFormat: "wav",
    voice: "alloy",
    instructions: "Warm and calm",
    speed: 1.25,
  });
  assert.match(audio, /Generate an audio file/);
  assert.match(audio, /Voice: alloy/);
  assert.match(audio, /Warm and calm/);
  assert.match(audio, /WAV/);
  assert.match(audio, /media-generation-aud-/);
});

test("parseMultipart handles fields, binary files, repeated images and quoted boundaries", () => {
  const boundary = "BOUNDARY-XYZ";
  const body = multipartBody([
    { name: "prompt", data: "turn the ball blue" },
    { name: "n", data: "1" },
    { name: "image", filename: "first.png", contentType: "image/png", data: Buffer.concat([PNG_BYTES, Buffer.from("\r\n\r\nstill data")]) },
    { name: "image", filename: "second.png", contentType: "image/png", data: PNG_BYTES },
  ], boundary);
  const parsed = parseMultipart(body, `multipart/form-data; boundary="${boundary}"`);
  assert.equal(parsed.fields.prompt, "turn the ball blue");
  assert.equal(parsed.fields.n, "1");
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.files[0].field, "image");
  assert.equal(parsed.files[0].filename, "first.png");
  assert.equal(parsed.files[0].contentType, "image/png");
  assert.deepEqual(parsed.files[0].data, Buffer.concat([PNG_BYTES, Buffer.from("\r\n\r\nstill data")]));
  assert.deepEqual(parsed.files[1].data, PNG_BYTES);
  assert.throws(() => parseMultipart(body, "multipart/form-data"), /boundary/i);
  assert.throws(() => parseMultipart(body, "application/json"), /multipart/i);
  assert.throws(() => parseMultipart(Buffer.from("--b\r\nContent-Disposition: form-data; name=\"x\"\r\n\r\ny"), "multipart/form-data; boundary=b"), /closing/i);
});

test("request parsers validate images, edits and videos strictly", () => {
  const image = parseImageGenerationRequest({ prompt: "a cat", n: 1, size: "1024x1024", response_format: "b64_json", output_format: "jpg" });
  assert.equal(image.outputFormat, "jpeg");
  assert.equal(image.responseFormat, "b64_json");
  assert.equal(image.size, "1024x1024");
  assert.equal(parseImageGenerationRequest({ prompt: "a cat", n: "1", size: "auto" }).size, undefined);
  assert.throws(() => parseImageGenerationRequest({ prompt: "x", n: 2 }), (e) => e.status === 400 && e.code === "unsupported_parameter");
  assert.throws(() => parseImageGenerationRequest({ prompt: "x", size: "100" }), (e) => e.code === "invalid_size");
  assert.throws(() => parseImageGenerationRequest({ prompt: "x", size: "9999x9999" }), (e) => e.code === "invalid_size");
  assert.throws(() => parseImageGenerationRequest({ prompt: "x", output_format: "gif" }), (e) => e.code === "unsupported_parameter");
  assert.throws(() => parseImageGenerationRequest({ prompt: "x", response_format: "file" }), (e) => e.code === "unsupported_parameter");
  assert.throws(() => parseImageGenerationRequest({ prompt: "  " }), (e) => e.code === "invalid_request");

  const dataUrl = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;
  const edit = parseImageEditRequest({ body: { prompt: "make blue", image: dataUrl } });
  assert.equal(edit.references.length, 1);
  assert.equal(edit.references[0].mime_type, "image/png");
  assert.equal(edit.references[0].data_base64, PNG_BYTES.toString("base64"));
  const multipart = parseMultipart(multipartBody([
    { name: "prompt", data: "make blue" },
    { name: "image", filename: "ref.bin", contentType: "application/octet-stream", data: PNG_BYTES },
  ]), "multipart/form-data; boundary=MUSE-BOUNDARY-42");
  const editMultipart = parseImageEditRequest({ multipart });
  assert.equal(editMultipart.references[0].mime_type, "image/png", "sniffs PNG bytes when content-type is generic");
  assert.throws(() => parseImageEditRequest({ body: { prompt: "x" } }), (e) => e.code === "invalid_request");
  assert.throws(() => parseImageEditRequest({ body: { prompt: "x", image: dataUrl, mask: dataUrl } }), (e) => e.code === "unsupported_parameter");
  assert.throws(() => parseImageEditRequest({ body: { prompt: "x", image: "data:text/plain;base64,AAAA" } }), (e) => e.code === "invalid_image");
  assert.throws(() => parseImageEditRequest({ body: { prompt: "x", image: "https://example.com/a.png" } }), (e) => e.code === "invalid_image");
  assert.throws(() => parseImageEditRequest({ body: { prompt: "x", images: Array.from({ length: 9 }, () => dataUrl) } }), (e) => e.code === "invalid_request");

  const video = parseVideoRequest({ body: { prompt: "a ball", seconds: "4", size: "1280x720", input_reference: dataUrl } });
  assert.equal(video.seconds, 4);
  assert.equal(video.size, "1280x720");
  assert.equal(video.references.length, 1);
  assert.throws(() => parseVideoRequest({ body: { prompt: "x", seconds: 0 } }), (e) => e.code === "invalid_seconds");
  assert.throws(() => parseVideoRequest({ body: { prompt: "x", seconds: 31 } }), (e) => e.code === "invalid_seconds");
  assert.throws(() => parseVideoRequest({ body: { prompt: "x", input_reference: [dataUrl, dataUrl] } }), (e) => e.code === "invalid_request");
  const speech = parseAudioSpeechRequest({
    input: "Hello",
    voice: { id: "alloy" },
    instructions: "Warm",
    speed: "1.25",
    response_format: "wav",
  });
  assert.equal(speech.kind, "audio");
  assert.equal(speech.voice, "alloy");
  assert.equal(speech.speed, 1.25);
  assert.equal(speech.outputFormat, "wav");
  assert.equal(parseAudioSpeechRequest({ prompt: "A short jingle" }).outputFormat, "mp3");
  assert.throws(
    () => parseAudioSpeechRequest({ input: "x", response_format: "png" }),
    (e) => e.code === "unsupported_parameter",
  );
  assert.throws(() => parseAudioSpeechRequest({ input: "x", speed: 5 }), (e) => e.code === "invalid_speed");
  assert.throws(
    () => parseAudioSpeechRequest({ input: "x", speed: true }),
    (e) => e.code === "invalid_speed",
    "boolean speed is not coerced to 1",
  );
  assert.throws(
    () => parseAudioSpeechRequest({ input: "x", n: 2 }),
    (e) => e.code === "unsupported_parameter",
    "n must be 1, like image and video",
  );
  assert.throws(() => parseAudioSpeechRequest({}), /input is required/);
  assert.throws(
    () => parseAudioSpeechRequest({ input: "x", stream_format: "sse" }),
    (e) => e.code === "unsupported_parameter",
  );
});

test("media store bounds entries, bytes and TTL; video task store expires tasks", () => {
  let now = 1000;
  const store = createMediaStore({ ttlMs: 100, maxEntries: 2, maxBytes: 10, now: () => now });
  const a = store.put({ data: Buffer.from("1234"), mimeType: "image/png", filename: "a.png" });
  const b = store.put({ data: Buffer.from("123456"), mimeType: "image/png", filename: "b.png" });
  assert.equal(store.size, 2);
  const c = store.put({ data: Buffer.from("78901"), mimeType: "image/webp", filename: "c.webp" });
  assert.equal(store.size, 1);
  assert.equal(store.bytes, 5);
  assert.ok(!store.get(a.id));
  assert.ok(!store.get(b.id));
  assert.ok(store.get(c.id).filename.endsWith(".webp"));
  now += 101;
  assert.equal(store.get(c.id), null);
  assert.equal(store.size, 0);

  const tasks = createVideoTaskStore({ ttlMs: 100, maxTasks: 2, now: () => now });
  const t1 = tasks.create({ id: "a", status: "completed" });
  const t2 = tasks.create({ id: "b", status: "completed" });
  now += 1;
  tasks.create({ id: "c", status: "completed" });
  assert.equal(tasks.size, 2);
  assert.ok(!tasks.get(t1.id));
  now += 200;
  assert.ok(!tasks.get(t2.id));
  assert.equal(tasks.list().length, 0);
  const obj = videoObject({ id: "v1", model: "muse-spark-1.3", status: "completed", progress: 100, createdAt: 1000, completedAt: 2600, expiresAt: 4600, seconds: 4, size: "1280x720", actualSize: "1280x720" });
  assert.equal(obj.object, "video");
  assert.equal(obj.seconds, "4");
  assert.equal(obj.completed_at, 2);
  assert.equal(obj.error, null);
});

test("generateMedia sends references, downloads the original presentation media, and cleans up", async () => {
  const gateway = new FakeMediaGateway({ events: imageEvents() });
  const result = await generateMedia({
    gateway, kind: "image", prompt: "a red circle", references: [{ mime_type: "image/png", data_base64: PNG_BYTES.toString("base64"), filename: "ref.png" }],
    outputFormat: "png", size: "1024x1024", pollMs: 1, graceMs: 5, timeoutMs: 200,
  });
  assert.equal(result.assets.length, 1);
  assert.equal(result.assets[0].path, "workspace/media-generation-red.png");
  assert.equal(result.assets[0].mimeType, "image/png");
  assert.deepEqual(result.assets[0].data, PNG_BYTES);
  assert.equal(gateway.sent.length, 1);
  const items = gateway.sent[0].items;
  assert.equal(items[0].type, "text");
  assert.match(items[0].text, /Edit the attached reference image/);
  assert.equal(items[1].type, "image");
  assert.equal(items[1].mime_type, "image/png");
  assert.equal(items[1].data_base64, PNG_BYTES.toString("base64"));
  assert.deepEqual(gateway.downloaded, ["workspace/media-generation-red.png"]);
  assert.equal(gateway.deletedSessions.length, 1);
  const deletedPaths = gateway.requests.filter((r) => r.path === "/fs/delete").map((r) => r.body.path);
  assert.ok(deletedPaths.includes("workspace/media-generation-red.png"));
  assert.ok(deletedPaths.includes("workspace/media-generation-red.webp"));
  assert.ok(gateway.requests.every((r) => r.path !== "/fs/delete" || r.body.recursive === true));
});

test("generateMedia uploads large references, waits through the grace window, and supports video events", async () => {
  const gateway = new FakeMediaGateway({ events: videoEvents(), bytes: Buffer.from("VIDEO") });
  const result = await generateMedia({
    gateway, kind: "video", prompt: "a bouncing ball", seconds: 4, size: "1280x720",
    references: [{ mime_type: "image/png", data_base64: PNG_BYTES.toString("base64"), filename: "big.png" }],
    inlineFileMaxBytes: 2, pollMs: 1, graceMs: 5, timeoutMs: 200,
  });
  assert.equal(result.assets[0].kind, "video");
  assert.equal(result.assets[0].path, "workspace/media-generation-clip.mp4");
  assert.equal(result.assets[0].durationMs, 4000);
  assert.equal(result.assets[0].mimeType, "video/mp4");
  assert.equal(gateway.sent[0].items[1].type, "file_ref");
  assert.match(gateway.sent[0].items[1].path, /^workspace\/user\/files\//);
  const deletedPaths = gateway.requests.filter((r) => r.path === "/fs/delete").map((r) => r.body.path);
  assert.ok(deletedPaths.some((p) => p.startsWith("workspace/user/files/")));
  assert.ok(deletedPaths.includes("workspace/media-generation-clip.mp4"));
});

test("generateMedia times out and reports missing media without leaking sessions", async () => {
  const empty = new FakeMediaGateway({ events: [] });
  await assert.rejects(
    () => generateMedia({ gateway: empty, kind: "image", prompt: "x", pollMs: 1, graceMs: 1, timeoutMs: 10 }),
    (e) => e.status === 504 && e.code === "media_timeout",
  );
  const noMedia = new FakeMediaGateway({
    events: [{ seq: 2, event_name: "message.assistant", display_text: "I cannot draw", payload: { status: "completed", display_text: "I cannot draw", content: "I cannot draw", metadata: { message_kind: "message" } }, resources: [] }],
  });
  await assert.rejects(
    () => generateMedia({ gateway: noMedia, kind: "image", prompt: "x", pollMs: 1, graceMs: 5, timeoutMs: 200 }),
    (e) => e.status === 502 && e.code === "media_not_generated" && /I cannot draw/.test(e.message),
  );
  assert.equal(noMedia.deletedSessions.length, 1);
});

test("generateMedia accepts fallback resources when presentation events are absent", async () => {
  const events = [resourceEvent({ path: "workspace/media-generation-fallback.webp", mime: "image/webp", width: 800, height: 600 })];
  const gateway = new FakeMediaGateway({ events, bytes: Buffer.from("WEBP") });
  const result = await generateMedia({ gateway, kind: "image", prompt: "x", pollMs: 1, graceMs: 5, timeoutMs: 200 });
  assert.equal(result.assets[0].path, "workspace/media-generation-fallback.webp");
  assert.equal(result.assets[0].mimeType, "image/webp");
  assert.equal(result.assets[0].width, 800);
  assert.equal(result.assets[0].height, 600);
});

test("generateMedia waits through a pending promise reply for late video delivery", async () => {
  const pendingText = "Generating your 5-second video of the blue cat waving now — I'll send it here when it's ready.";
  assert.equal(isPendingMediaReply(pendingText), true);
  assert.equal(isPendingMediaReply("Done — saved in the workspace."), false);
  assert.equal(isPendingMediaReply("I cannot draw"), false);
  const pending = { seq: 2, event_name: "message.assistant", display_text: pendingText, payload: { status: "completed", display_text: pendingText, content: pendingText, metadata: { message_kind: "message" } }, resources: [] };
  const delivered = videoEvents().map((ev) => ({ ...ev, seq: ev.seq + 2 }));
  const gateway = new FakeMediaGateway({
    events: (calls) => (calls <= 8 ? [pending] : [pending, ...delivered]),
    bytes: Buffer.from("VIDEO"),
  });
  const result = await generateMedia({ gateway, kind: "video", prompt: "the blue cat waves", seconds: 5, pollMs: 1, graceMs: 5, timeoutMs: 2000 });
  assert.equal(result.assets[0].kind, "video");
  assert.equal(result.assets[0].path, "workspace/media-generation-clip.mp4");
  assert.ok(gateway.historyCalls > 8);
  assert.match(gateway.sent[0].items[0].text, /Finish the generation in this same turn/);
  assert.equal(gateway.deletedSessions.length, 1);
});

test("generateMedia supports audio presentation events", async () => {
  const gateway = new FakeMediaGateway({ events: audioEvents(), bytes: Buffer.from("FAKE-MP3") });
  const result = await generateMedia({
    gateway,
    kind: "audio",
    prompt: "Hello from Muse",
    outputFormat: "mp3",
    voice: "alloy",
    instructions: "Warm and calm",
    speed: 1.25,
    pollMs: 1,
    graceMs: 5,
    timeoutMs: 200,
  });
  assert.equal(result.assets[0].kind, "audio");
  assert.equal(result.assets[0].path, "workspace/media-generation-speech.mp3");
  assert.equal(result.assets[0].mimeType, "audio/mpeg");
  assert.equal(result.assets[0].durationMs, 2500);
  assert.deepEqual(result.assets[0].data, Buffer.from("FAKE-MP3"));
  assert.match(gateway.sent[0].items[0].text, /Voice: alloy/);
  assert.equal(gateway.deletedSessions.length, 1);
});

test("Gateway serves images generation, edits, media retrieval and b64_json", async () => {
  const gw = new FakeMediaGateway({ events: imageEvents(), bytes: PNG_BYTES });
  const info = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, mediaPollMs: 1, mediaGraceMs: 5, mediaTimeoutMs: 500 });
  try {
    const base = info.url;
    const gen = await fetch(`${base}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", prompt: "a red circle", size: "1024x1024", output_format: "png" }),
    });
    assert.equal(gen.status, 200);
    const data = await gen.json();
    assert.equal(typeof data.created, "number");
    assert.equal(data.data.length, 1);
    assert.match(data.data[0].url, new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/v1/media/media_`));
    const img = await fetch(data.data[0].url);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG_BYTES);
    assert.equal(gw.deletedSessions.length, 1);
    assert.ok(gw.requests.some((r) => r.path === "/fs/delete" && r.body.path === "workspace/media-generation-red.png"));

    const b64 = await fetch(`${base}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "a red circle", response_format: "b64_json" }),
    });
    assert.equal(b64.status, 200);
    const b64Data = await b64.json();
    assert.deepEqual(Buffer.from(b64Data.data[0].b64_json, "base64"), PNG_BYTES);

    const boundary = "EDIT-BOUNDARY";
    const form = multipartBody([
      { name: "prompt", data: "make the circle blue" },
      { name: "image", filename: "red.png", contentType: "image/png", data: PNG_BYTES },
      { name: "response_format", data: "b64_json" },
    ], boundary);
    const edit = await fetch(`${base}/v1/images/edits`, {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
      body: form,
    });
    assert.equal(edit.status, 200);
    const editData = await edit.json();
    assert.deepEqual(Buffer.from(editData.data[0].b64_json, "base64"), PNG_BYTES);
    assert.equal(gw.sent.at(-1).items[1].type, "image");
    assert.equal(gw.sent.at(-1).items[1].mime_type, "image/png");

    const jsonEdit = await fetch(`${base}/v1/images/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "make it blue", image: `data:image/png;base64,${PNG_BYTES.toString("base64")}` }),
    });
    assert.equal(jsonEdit.status, 200);

    const n2 = await fetch(`${base}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x", n: 2 }),
    });
    assert.equal(n2.status, 400);
    assert.equal((await n2.json()).error.code, "unsupported_parameter");
    const maskRes = await fetch(`${base}/v1/images/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x", image: `data:image/png;base64,${PNG_BYTES.toString("base64")}`, mask: "x" }),
    });
    assert.equal(maskRes.status, 400);
    assert.equal((await maskRes.json()).error.code, "unsupported_parameter");

    const missing = await fetch(`${base}/v1/media/media_doesnotexist`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, "media_not_found");
  } finally {
    await info.dispose();
    await new Promise((resolve) => info.server.close(resolve));
  }
});

test("Gateway video tasks run asynchronously, expose content, cancel and report failures", async () => {
  const gw = new FakeMediaGateway({ events: videoEvents(), bytes: Buffer.from("FAKE-MP4") });
  const info = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, mediaPollMs: 1, mediaGraceMs: 5, mediaTimeoutMs: 500 });
  try {
    const base = info.url;
    const create = await fetch(`${base}/v1/videos`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse-spark-1.3", prompt: "a bouncing ball", seconds: "4", size: "1280x720" }),
    });
    assert.equal(create.status, 200);
    const created = await create.json();
    assert.equal(created.object, "video");
    assert.equal(created.model, "muse-spark-1.3");
    assert.ok(["queued", "in_progress", "completed"].includes(created.status));
    assert.equal(created.seconds, "4");
    assert.equal(created.size, "1280x720");
    let status;
    let last;
    for (let i = 0; i < 100; i++) {
      const res = await fetch(`${base}/v1/videos/${created.id}`);
      assert.equal(res.status, 200);
      last = await res.json();
      status = last.status;
      if (status === "completed" || status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(status, "completed");
    assert.equal(last.progress, 100);
    assert.equal(typeof last.completed_at, "number");
    assert.equal(last.error, null);
    const content = await fetch(`${base}/v1/videos/${created.id}/content`);
    assert.equal(content.status, 200);
    assert.equal(content.headers.get("content-type"), "video/mp4");
    assert.equal(await content.text(), "FAKE-MP4");
    const list = await (await fetch(`${base}/v1/videos`)).json();
    assert.equal(list.object, "list");
    assert.ok(list.data.some((item) => item.id === created.id));
    const del = await fetch(`${base}/v1/videos/${created.id}`, { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal((await del.json()).deleted, true);
    assert.equal((await fetch(`${base}/v1/videos/${created.id}`)).status, 404);
    assert.equal(gw.deletedSessions.length, 1);

    // Failed generation is reported through the task object, not an HTTP error on create.
    const failing = new FakeMediaGateway({ events: [] });
    const info2 = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => failing, mediaPollMs: 1, mediaGraceMs: 1, mediaTimeoutMs: 10 });
    try {
      const res = await fetch(`${info2.url}/v1/videos`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "a ball" }),
      });
      const task = await res.json();
      let failed;
      for (let i = 0; i < 100; i++) {
        failed = await (await fetch(`${info2.url}/v1/videos/${task.id}`)).json();
        if (failed.status === "failed" || failed.status === "completed") break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(failed.status, "failed");
      assert.equal(failed.progress, 100);
      assert.match(failed.error.message, /Timed out|did not return/);
      assert.equal((await fetch(`${info2.url}/v1/videos/${task.id}/content`)).status, 409);
    } finally {
      await info2.dispose();
      await new Promise((resolve) => info2.server.close(resolve));
    }
  } finally {
    await info.dispose();
    await new Promise((resolve) => info.server.close(resolve));
  }
});

test("Gateway serves OpenAI-compatible audio speech as binary audio", async () => {
  const gw = new FakeMediaGateway({ events: audioEvents(), bytes: Buffer.from("FAKE-MP3") });
  const info = await startGateway({
    port: 0,
    host: "127.0.0.1",
    apiKey: "",
    getGateway: async () => gw,
    mediaPollMs: 1,
    mediaGraceMs: 5,
    mediaTimeoutMs: 500,
  });
  try {
    const res = await fetch(`${info.url}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input: "Hello from Muse",
        voice: "alloy",
        instructions: "Warm and calm",
        speed: 1.25,
        response_format: "wav",
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "audio/mpeg");
    assert.match(res.headers.get("content-disposition"), /speech/);
    assert.equal(await res.text(), "FAKE-MP3");
    assert.match(gw.sent[0].items[0].text, /Hello from Muse/);
    assert.match(gw.sent[0].items[0].text, /WAV/);
    const alias = await fetch(`${info.url}/v1/audio/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: "Alias check" }),
    });
    assert.equal(alias.status, 200, "the generations alias serves the same audio speech route");
    assert.equal(await alias.text(), "FAKE-MP3");
    const invalid = await fetch(`${info.url}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: "x", speed: 5 }),
    });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, "invalid_speed");
  } finally {
    await info.dispose();
    await new Promise((resolve) => info.server.close(resolve));
  }
});

test("Gateway media endpoints require the configured API key", async () => {
  const gw = new FakeMediaGateway({ events: imageEvents(), bytes: PNG_BYTES });
  const info = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "secret-key", getGateway: async () => gw, mediaPollMs: 1, mediaGraceMs: 5, mediaTimeoutMs: 500 });
  try {
    const noKey = await fetch(`${info.url}/v1/images/generations`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "x" }),
    });
    assert.equal(noKey.status, 401);
    const noKeyAudio = await fetch(`${info.url}/v1/audio/speech`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ input: "x" }),
    });
    assert.equal(noKeyAudio.status, 401, "audio speech requires the API key too");
    const withKey = await fetch(`${info.url}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer secret-key" },
      body: JSON.stringify({ prompt: "x" }),
    });
    assert.equal(withKey.status, 200);
    const data = await withKey.json();
    const noKeyFetch = await fetch(data.data[0].url);
    assert.equal(noKeyFetch.status, 401);
    const withKeyFetch = await fetch(data.data[0].url, { headers: { Authorization: "Bearer secret-key" } });
    assert.equal(withKeyFetch.status, 200);
  } finally {
    await info.dispose();
    await new Promise((resolve) => info.server.close(resolve));
  }
});
