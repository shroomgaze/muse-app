import test from "node:test";
import assert from "node:assert/strict";
import {
  canonicalBase64, mimeForFilename, isTextMime, isTextExtension, parseDataUrl,
} from "../src/core/attachments.mjs";
import { serializeMessages } from "../src/core/prompt.mjs";
import { completeChat, estimateAttachmentTokens } from "../src/core/complete-chat.mjs";
import { MuseGateway } from "../src/core/link.mjs";
import { responsesInputToMessages, convertResponsesRequest } from "../src/responses.mjs";
import { startGateway } from "../src/gateway.mjs";

const DATA = {
  png: "data:image/png;base64,AAAA",
  pdf: "data:application/pdf;base64,JVBERi0=",
  wav: "data:audio/wav;base64,UklGRg==",
  mp4: "data:video/mp4;base64,AAAA",
};

test("attachment MIME inference, data URL parsing and base64 validation", () => {
  assert.equal(mimeForFilename("doc.pdf"), "application/pdf");
  assert.equal(mimeForFilename("clip.WAV"), "audio/wav");
  assert.equal(mimeForFilename("movie.mp4"), "video/mp4");
  assert.equal(mimeForFilename("photo.jpg"), "image/jpeg");
  assert.equal(mimeForFilename("file.unknown"), "application/octet-stream");
  assert.equal(isTextMime("text/markdown"), true);
  assert.equal(isTextMime("application/pdf"), false);
  assert.equal(isTextExtension("notes.md"), true);
  assert.equal(isTextExtension("video.mp4"), false);
  assert.deepEqual(parseDataUrl(DATA.pdf), { mime: "application/pdf", data: "JVBERi0=" });
  assert.throws(() => parseDataUrl("data:text/plain,hello"), /base64/);
  assert.equal(canonicalBase64("AAAA").base64, "AAAA");
  assert.throws(() => canonicalBase64("not base64!!"), /Invalid base64/);
  assert.throws(() => canonicalBase64("", { what: "PDF" }), /Empty PDF/);
});

test("serializeMessages produces image and file attachments for multimodal parts", () => {
  const { transcript, attachments } = serializeMessages([
    {
      role: "user",
      content: [
        { type: "text", text: "Analyze these files" },
        { type: "image_url", image_url: { url: DATA.png } },
        { type: "file", file: { filename: "report.pdf", file_data: DATA.pdf } },
        { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
        { type: "video_url", video_url: { url: DATA.mp4 } },
        { type: "file", file: { filename: "raw.bin", file_data: "AAAA", mime_type: "application/octet-stream" } },
        { type: "image_url", image_url: { url: "https://example.com/remote.png" } },
        { type: "file", file: { filename: "remote.pdf", file_url: "https://example.com/remote.pdf" } },
        { type: "file", file: { file_id: "file-123" } },
      ],
    },
  ]);
  assert.match(transcript, /Analyze these files/);
  assert.match(transcript, /\[image attached: image-1\.png\]/);
  assert.match(transcript, /\[PDF attached: report\.pdf\]/);
  assert.match(transcript, /\[audio attached: audio-3\.wav\]/);
  assert.match(transcript, /\[video attached: video-4\.mp4\]/);
  assert.match(transcript, /\[file attached: raw\.bin\]/);
  assert.match(transcript, /\[image URL omitted by muse-app/);
  assert.match(transcript, /\[file URL omitted by muse-app/);
  assert.match(transcript, /file_id references are not supported/);
  assert.equal(attachments.length, 5);
  assert.deepEqual(
    attachments.map((a) => [a.type, a.mime_type, a.filename]),
    [
      ["image", "image/png", "image-1.png"],
      ["file", "application/pdf", "report.pdf"],
      ["file", "audio/wav", "audio-3.wav"],
      ["file", "video/mp4", "video-4.mp4"],
      ["file", "application/octet-stream", "raw.bin"],
    ],
  );
  assert.equal(attachments[1].data_base64, "JVBERi0=");
});

test("serializeMessages keeps only the most recent attachments instead of failing", () => {
  const messages = Array.from({ length: 20 }, (_, i) => ({
    role: "tool",
    name: "read",
    content: [{ type: "image_url", image_url: { url: DATA.png }, filename: `shot-${i + 1}.png` }],
  }));
  const { transcript, attachments } = serializeMessages(messages);
  assert.equal(attachments.length, 16);
  assert.equal(attachments[0].filename, "shot-5.png");
  assert.equal(attachments.at(-1).filename, "shot-20.png");
  assert.match(transcript, /4 older attachment\(s\) omitted/);
});

test("attachment token estimates are capped, not base64-sized", () => {
  const big = "A".repeat(400_000);
  assert.equal(estimateAttachmentTokens({ mime_type: "image/png", data_base64: big }), 1600);
  assert.equal(estimateAttachmentTokens({ mime_type: "audio/wav", data_base64: big }), 8000);
  assert.equal(estimateAttachmentTokens({ mime_type: "video/mp4", data_base64: big }), 16000);
  assert.equal(estimateAttachmentTokens({ mime_type: "application/pdf", data_base64: big }), 32000);
  assert.equal(estimateAttachmentTokens({ mime_type: "image/png" }), 1600);
});

test("serializeMessages rejects malformed attachment base64 with a 400 error", () => {
  assert.throws(
    () => serializeMessages([{ role: "user", content: [{ type: "file", file: { filename: "bad.pdf", file_data: "!!!not base64" } }] }]),
    (error) => error.status === 400 && /base64/i.test(error.message),
  );
  assert.throws(
    () => serializeMessages([{ role: "user", content: [{ type: "image_url", image_url: { url: "data:application/pdf;base64,AAAA" } }] }]),
    (error) => error.status === 400 && /image MIME/i.test(error.message),
  );
});

class FakeGateway {
  constructor(replies = ['{"type":"final","text":"ok"}']) {
    this.replies = [...replies];
    this.sent = [];
    this.uploads = [];
    this.events = [];
    this.seq = 0;
    this.pending = [];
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
  async deleteSession() { return true; }
  close() {}
}

test("completeChat sends inline multimodal items to Muse and uploads large attachments", async () => {
  const gateway = new FakeGateway();
  const result = await completeChat({
    gateway,
    request: {
      model: "muse-spark-1.3",
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "summarize" },
          { type: "file", file: { filename: "report.pdf", file_data: DATA.pdf } },
          { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
        ],
      }],
    },
  });
  assert.equal(result.text, "ok");
  assert.equal(gateway.sent.length, 1);
  const items = gateway.sent[0].items;
  assert.equal(items[0].type, "text");
  assert.match(items[0].text, /summarize/);
  assert.equal(items[1].type, "file");
  assert.equal(items[1].mime_type, "application/pdf");
  assert.equal(items[1].filename, "report.pdf");
  assert.equal(items[1].data_base64, "JVBERi0=");
  assert.equal(items[2].type, "file");
  assert.equal(items[2].mime_type, "audio/wav");
  assert.equal(items[2].data_base64, "UklGRg==");

  {
    const uploadGateway = new FakeGateway();
    await completeChat({
      gateway: uploadGateway, inlineFileMaxBytes: 3,
      request: {
        model: "muse-spark-1.3",
        messages: [{ role: "user", content: [{ type: "file", file: { filename: "big.pdf", file_data: "data:application/pdf;base64,AAAAAA==" } }] }],
      },
    });
    assert.equal(uploadGateway.uploads.length, 1);
    assert.equal(uploadGateway.uploads[0].bytes, 4);
    assert.equal(uploadGateway.uploads[0].filename, "big.pdf");
    const ref = uploadGateway.sent[0].items[1];
    assert.equal(ref.type, "file_ref");
    assert.equal(ref.mime_type, "application/pdf");
    assert.equal(ref.path, "workspace/user/files/uploaded_big.pdf");
    assert.equal(ref.filename, "big.pdf");
  }
});

test("MuseGateway.uploadFile chunks /fs/write and renames multi-chunk uploads", async () => {
  const calls = [];
  const gateway = Object.create(MuseGateway.prototype);
  gateway.requestJson = async (verb, path, body) => {
    calls.push({ verb, path, body });
    return { ok: true };
  };
  const small = await gateway.uploadFile({ data: Buffer.from("hello"), filename: "../hello world.pdf" });
  assert.match(small, /^workspace\/user\/files\/[a-z0-9]+_[a-zA-Z0-9-]+_hello_world\.pdf$/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/fs/write");
  assert.equal(calls[0].body.overwrite, true);
  assert.equal(calls[0].body.append, false);
  assert.equal(calls[0].body.data_base64, Buffer.from("hello").toString("base64"));

  calls.length = 0;
  const data = Buffer.alloc(512 * 1024 * 2 + 1, 7);
  const dest = await gateway.uploadFile({ data, filename: "clip.mp4" });
  assert.match(dest, /_clip\.mp4$/);
  const writes = calls.filter((call) => call.path === "/fs/write");
  assert.equal(writes.length, 3);
  assert.equal(writes[0].body.overwrite, true);
  assert.equal(writes[0].body.append, false);
  assert.equal(writes[1].body.overwrite, false);
  assert.equal(writes[1].body.append, true);
  assert.equal(writes[2].body.append, true);
  assert.ok(writes[0].body.path.includes(".upload-"));
  const rename = calls.find((call) => call.path === "/fs/rename");
  assert.ok(rename);
  assert.equal(rename.body.source, writes[0].body.path);
  assert.equal(rename.body.destination, dest);
  assert.equal(rename.body.overwrite, true);
});

test("Responses conversion preserves input_file, input_audio and video parts", () => {
  const messages = responsesInputToMessages([
    { role: "user", content: [
      { type: "input_text", text: "review" },
      { type: "input_file", filename: "report.pdf", file_data: DATA.pdf },
      { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
      { type: "input_video", video_url: DATA.mp4, filename: "clip.mp4" },
    ] },
    { type: "input_file", filename: "second.pdf", file_data: DATA.pdf },
    { type: "input_audio", data: "UklGRg==", format: "wav" },
  ]);
  assert.equal(messages[0].role, "user");
  assert.equal(messages[0].content[0].type, "text");
  assert.deepEqual(messages[0].content[1], {
    type: "file", file: { filename: "report.pdf", file_data: DATA.pdf },
  });
  assert.equal(messages[0].content[2].type, "input_audio");
  assert.equal(messages[0].content[2].input_audio.format, "wav");
  assert.equal(messages[0].content[3].type, "video_url");
  assert.equal(messages[0].content[3].video_url.url, DATA.mp4);
  assert.equal(messages[1].content[0].type, "file");
  assert.equal(messages[1].content[0].file.filename, "second.pdf");
  assert.equal(messages[2].content[0].type, "input_audio");
  assert.equal(messages[2].content[0].input_audio.format, "wav");

  const converted = convertResponsesRequest({ model: "muse-spark-1.3", input: [{ type: "input_file", filename: "x.pdf", file_data: DATA.pdf }] });
  assert.equal(converted.chatRequest.messages[0].content[0].type, "file");
});

test("Gateway accepts multimodal Chat Completions and Responses inputs", async () => {
  const gw = new FakeGateway(['{"type":"final","text":"chat ok"}', '{"type":"final","text":"resp ok"}']);
  const serverInfo = await startGateway({ port: 0, host: "127.0.0.1", apiKey: "", getGateway: async () => gw, threadCache: null });
  try {
    const chat = await fetch(`${serverInfo.url}/v1/chat/completions`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "muse-spark-1.3",
        messages: [{ role: "user", content: [
          { type: "text", text: "check" },
          { type: "image_url", image_url: { url: DATA.png } },
          { type: "file", file: { filename: "report.pdf", file_data: DATA.pdf } },
          { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
        ] }],
      }),
    });
    assert.equal(chat.status, 200);
    assert.equal((await chat.json()).choices[0].message.content, "chat ok");
    const chatItems = gw.sent[0].items;
    assert.deepEqual(chatItems.slice(1).map((item) => [item.type, item.mime_type, item.filename]), [
      ["image", "image/png", "image-1.png"],
      ["file", "application/pdf", "report.pdf"],
      ["file", "audio/wav", "audio-3.wav"],
    ]);

    const resp = await fetch(`${serverInfo.url}/v1/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "muse-spark-1.3",
        input: [{ role: "user", content: [
          { type: "input_text", text: "check" },
          { type: "input_file", filename: "report.pdf", file_data: DATA.pdf },
          { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
        ] }],
      }),
    });
    assert.equal(resp.status, 200);
    assert.equal((await resp.json()).output[0].content[0].text, "resp ok");
    const respItems = gw.sent[1].items;
    assert.deepEqual(respItems.slice(1).map((item) => [item.type, item.mime_type, item.filename]), [
      ["file", "application/pdf", "report.pdf"],
      ["file", "audio/wav", "audio-2.wav"],
    ]);

    const models = await (await fetch(`${serverInfo.url}/v1/models`)).json();
    assert.deepEqual(models.data[0].input_modalities, ["text", "image", "audio", "video", "pdf"]);
    assert.deepEqual(models.data[0].output_modalities, ["text"]);
  } finally {
    await new Promise((resolve) => serverInfo.server.close(resolve));
  }
});
