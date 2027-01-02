// Gateway helpers for OpenAI-compatible image, video and audio endpoints:
// in-memory media/task stores, multipart form parsing, request validation
// and response shapes. Zero dependencies; core generation lives in
// src/core/media.mjs.
import { randomUUID } from "node:crypto";
import {
  canonicalBase64, extForMime, mimeForFilename, normalizeMime, parseDataUrl,
  sanitizeFilename,
} from "./core/attachments.mjs";
import { MuseReplyError } from "./core/errors.mjs";

export const DEFAULT_MEDIA_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_MEDIA_MAX_ENTRIES = 128;
export const DEFAULT_MEDIA_MAX_BYTES = 256 * 1024 * 1024;
export const MEDIA_PROMPT_MAX_CHARS = 8_000;
export const MEDIA_MAX_REFERENCES = 8;
export const MEDIA_MAX_SIDE = 8192;
export const MEDIA_MAX_PIXELS = 64_000_000;

const invalid = (message, code = "invalid_request") => new MuseReplyError(message, { status: 400, code });
const unsupported = (message, code = "unsupported_parameter") => new MuseReplyError(message, { status: 400, code });

/** Small in-memory binary store for generated media, bounded by TTL,
 * entry count and total bytes. Nothing is written to disk. */
export function createMediaStore({
  ttlMs = DEFAULT_MEDIA_TTL_MS,
  maxEntries = DEFAULT_MEDIA_MAX_ENTRIES,
  maxBytes = DEFAULT_MEDIA_MAX_BYTES,
  now = Date.now,
} = {}) {
  const entries = new Map();
  const prune = () => {
    const t = now();
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= t) entries.delete(id);
    }
  };
  const totalBytes = () => {
    let total = 0;
    for (const entry of entries.values()) total += entry.data.length;
    return total;
  };
  const trim = () => {
    prune();
    while (entries.size > maxEntries || totalBytes() > maxBytes) {
      let oldest = null;
      for (const entry of entries.values()) {
        if (!oldest || entry.createdAt < oldest.createdAt) oldest = entry;
      }
      if (!oldest) break;
      entries.delete(oldest.id);
    }
  };
  return {
    put({ data, mimeType, filename, width, height, durationMs, kind } = {}) {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
      const mime = normalizeMime(mimeType) || "application/octet-stream";
      const id = `media_${randomUUID().replace(/-/g, "")}`;
      const createdAt = now();
      const entry = {
        id,
        kind: kind ?? (mime.startsWith("video/") ? "video" : mime.startsWith("audio/") ? "audio" : "image"),
        mimeType: mime,
        data: buffer,
        filename: sanitizeFilename(filename, mime, { prefix: entryPrefix(mime) }),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        createdAt,
        expiresAt: createdAt + ttlMs,
      };
      entries.set(id, entry);
      trim();
      return entry;
    },
    get(id) {
      prune();
      return entries.get(String(id ?? "")) ?? null;
    },
    remove(id) {
      return entries.delete(String(id ?? ""));
    },
    prune,
    clear() { entries.clear(); },
    get size() { prune(); return entries.size; },
    get bytes() { prune(); return totalBytes(); },
  };
}

function entryPrefix(mime) {
  const normalized = normalizeMime(mime);
  return normalized.startsWith("video/") ? "video" : normalized.startsWith("audio/") ? "audio" : "image";
}

/** In-memory async video task store with TTL and a small ceiling. */
export function createVideoTaskStore({
  ttlMs = DEFAULT_MEDIA_TTL_MS,
  maxTasks = DEFAULT_MEDIA_MAX_ENTRIES,
  now = Date.now,
} = {}) {
  const tasks = new Map();
  const prune = () => {
    const t = now();
    for (const [id, task] of tasks) {
      if (task.expiresAt && task.expiresAt <= t) tasks.delete(id);
    }
  };
  return {
    create(task) {
      const createdAt = now();
      const entry = { ...task, createdAt, expiresAt: createdAt + ttlMs };
      tasks.set(entry.id, entry);
      prune();
      while (tasks.size > maxTasks) {
        let oldest = null;
        for (const item of tasks.values()) {
          if (!oldest || item.createdAt < oldest.createdAt) oldest = item;
        }
        if (!oldest) break;
        tasks.delete(oldest.id);
      }
      return entry;
    },
    get(id) {
      prune();
      return tasks.get(String(id ?? "")) ?? null;
    },
    remove(id) {
      return tasks.delete(String(id ?? ""));
    },
    list() {
      prune();
      return [...tasks.values()].sort((a, b) => a.createdAt - b.createdAt);
    },
    prune,
    clear() { tasks.clear(); },
    get size() { prune(); return tasks.size; },
    now,
  };
}

/** Parse a multipart/form-data body (bounded by the caller's request limit). */
export function parseMultipart(body, contentType) {
  if (!Buffer.isBuffer(body)) throw invalid("Multipart body is empty.", "invalid_multipart");
  const header = String(contentType ?? "");
  if (!/^multipart\/form-data\s*(?:;|$)/i.test(header)) {
    throw invalid("Content-Type must be multipart/form-data.", "invalid_multipart");
  }
  const match = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(header);
  const boundary = (match?.[1] ?? match?.[2] ?? "").trim();
  if (!boundary || boundary.length > 200 || /[\r\n]/.test(boundary)) {
    throw invalid("Multipart boundary is missing or invalid.", "invalid_multipart");
  }
  const delimiter = Buffer.from(`--${boundary}`);
  const crlfDelimiter = Buffer.from(`\r\n--${boundary}`);
  const lfDelimiter = Buffer.from(`\n--${boundary}`);
  const fields = {};
  const files = [];
  const addField = (name, value) => {
    if (Object.hasOwn(fields, name)) fields[name] = Array.isArray(fields[name]) ? [...fields[name], value] : [fields[name], value];
    else fields[name] = value;
  };
  let pos = body.indexOf(delimiter);
  if (pos < 0) throw invalid("Multipart body has no boundary.", "invalid_multipart");
  pos += delimiter.length;
  let parts = 0;
  for (;;) {
    if (pos + 1 < body.length && body[pos] === 45 && body[pos + 1] === 45) {
      pos += 2;
      break;
    }
    if (body[pos] === 13 && body[pos + 1] === 10) pos += 2;
    else if (body[pos] === 10) pos += 1;
    else throw invalid("Malformed multipart boundary.", "invalid_multipart");
    const headerEnd = body.indexOf("\r\n\r\n", pos);
    const altHeaderEnd = body.indexOf("\n\n", pos);
    let sep = 4;
    let end = headerEnd;
    if (end < 0 || (altHeaderEnd >= 0 && altHeaderEnd < end)) { end = altHeaderEnd; sep = 2; }
    if (end < 0 || end - pos > 32 * 1024) throw invalid("Malformed multipart part headers.", "invalid_multipart");
    const rawHeaders = body.subarray(pos, end).toString("utf8");
    const headers = {};
    for (const line of rawHeaders.split(/\r?\n/)) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const value = line.slice(colon + 1).trim();
      if (key) headers[key] = headers[key] ? `${headers[key]}, ${value}` : value;
    }
    const dataStart = end + sep;
    let dataEnd = body.indexOf(crlfDelimiter, dataStart);
    let after = 2;
    if (dataEnd < 0) {
      dataEnd = body.indexOf(lfDelimiter, dataStart);
      after = 1;
    }
    if (dataEnd < 0) throw invalid("Multipart body is missing its closing boundary.", "invalid_multipart");
    const data = body.subarray(dataStart, dataEnd);
    parts++;
    if (parts > 64) throw invalid("Too many multipart fields.", "invalid_multipart");
    const disposition = headers["content-disposition"] ?? "";
    const nameMatch = /(?:^|;)\s*name=(?:"((?:\\.|[^"])*)"|([^;\s]+))/i.exec(disposition);
    if (nameMatch) {
      const name = (nameMatch[1] ?? nameMatch[2] ?? "").replace(/\\"/g, "\"");
      const filenameMatch = /(?:^|;)\s*filename=(?:"((?:\\.|[^"])*)"|([^;\s]+))/i.exec(disposition);
      if (filenameMatch) {
        const filename = (filenameMatch[1] ?? filenameMatch[2] ?? "").replace(/\\"/g, "\"");
        files.push({
          field: name,
          filename,
          contentType: normalizeMime(headers["content-type"]) || "application/octet-stream",
          data: Buffer.from(data),
        });
      } else {
        addField(name, data.toString("utf8"));
      }
    }
    pos = dataEnd + after + delimiter.length;
  }
  return { fields, files };
}

export function fieldValue(fields, name) {
  const value = fields?.[name];
  return Array.isArray(value) ? value[value.length - 1] : value;
}

function normalizePrompt(value, field = "prompt") {
  if (typeof value !== "string" || !value.trim()) throw invalid(`${field} is required.`, "invalid_request");
  const prompt = value.trim();
  if (prompt.length > MEDIA_PROMPT_MAX_CHARS) {
    throw invalid(`${field} is longer than ${MEDIA_PROMPT_MAX_CHARS} characters.`, "invalid_request");
  }
  return prompt;
}

function parseN(value) {
  if (value === undefined || value === null || value === "") return 1;
  const n = Number(value);
  if (!Number.isInteger(n) || n !== 1) {
    throw unsupported("n must be 1; Muse returns one media item per request.", "unsupported_parameter");
  }
  return 1;
}

export function parseMediaSize(value) {
  if (value === undefined || value === null || value === "" || String(value).toLowerCase() === "auto") return undefined;
  const raw = String(value).trim().toLowerCase();
  const match = /^(\d{2,4})x(\d{2,4})$/.exec(raw);
  if (!match) throw invalid("size must look like WIDTHxHEIGHT (for example 1024x1024) or auto.", "invalid_size");
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < 64 || height < 64 || width > MEDIA_MAX_SIDE || height > MEDIA_MAX_SIDE || width * height > MEDIA_MAX_PIXELS) {
    throw invalid(`size dimensions must be between 64 and ${MEDIA_MAX_SIDE} pixels per side and at most ${MEDIA_MAX_PIXELS} pixels total.`, "invalid_size");
  }
  return `${width}x${height}`;
}

export function parseMediaSeconds(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || !Number.isInteger(seconds) || seconds < 1 || seconds > 30) {
    throw invalid("seconds must be an integer between 1 and 30.", "invalid_seconds");
  }
  return seconds;
}

export function parseOutputFormat(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const format = String(value).trim().toLowerCase();
  if (format === "jpg" || format === "jpeg") return "jpeg";
  if (format === "png" || format === "webp") return format;
  throw unsupported("output_format must be png, jpeg, or webp.", "unsupported_parameter");
}

function parseResponseFormat(value) {
  if (value === undefined || value === null || value === "") return "url";
  const format = String(value).trim().toLowerCase();
  if (format !== "url" && format !== "b64_json") {
    throw unsupported("response_format must be url or b64_json.", "unsupported_parameter");
  }
  return format;
}

function parseModel(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !value.trim()) throw invalid("model must be a non-empty string.", "invalid_request");
  return value.trim().slice(0, 200);
}

function sniffRasterMime(data) {
  if (!data || data.length < 4) return null;
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (data.length >= 12 && data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (data[0] === 0x42 && data[1] === 0x4d) return "image/bmp";
  if (data.length >= 12 && data.subarray(4, 8).toString("latin1") === "ftyp") {
    const brand = data.subarray(8, 12).toString("latin1");
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand === "heic" || brand === "heix" || brand === "mif1" || brand === "msf1") return "image/heif";
  }
  return null;
}

export function referenceFromBuffer({ data, mimeType, filename }, index = 0) {
  if (!Buffer.isBuffer(data) || !data.length) throw invalid(`Reference image ${index + 1} is empty.`, "invalid_image");
  const sniffed = sniffRasterMime(data);
  let mime = normalizeMime(mimeType);
  if (!mime.startsWith("image/")) {
    mime = sniffed || mimeForFilename(filename);
  }
  if (!mime.startsWith("image/") || mime === "image/svg+xml") {
    throw invalid(`Reference image ${index + 1} must be a raster image (PNG, JPEG, WebP, GIF, HEIC, AVIF).`, "invalid_image");
  }
  const name = sanitizeFilename(filename, mime, { prefix: "reference", index: index + 1 });
  const { base64 } = canonicalBase64(data.toString("base64"), { what: `reference image ${index + 1}` });
  return { mime_type: mime, data_base64: base64, filename: name };
}

function referenceFromJson(value, index) {
  if (typeof value === "string") {
    if (value.startsWith("data:")) {
      const parsed = parseDataUrl(value);
      return referenceFromBuffer({ data: Buffer.from(parsed.data, "base64"), mimeType: parsed.mime }, index);
    }
    const buffer = Buffer.from(value.replace(/\s+/g, ""), "base64");
    return referenceFromBuffer({ data: buffer, mimeType: sniffRasterMime(buffer) }, index);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`Reference image ${index + 1} is not an image or data URL.`, "invalid_image");
  }
  const filename = value.filename ?? value.name;
  const mime = value.mime_type ?? value.mimeType ?? value.content_type ?? value.contentType;
  const source = value.data_url ?? value.dataUrl ?? value.url ?? value.image_url?.url ?? value.data ?? value.file_data;
  if (typeof source !== "string" || !source) {
    throw invalid(`Reference image ${index + 1} is missing data.`, "invalid_image");
  }
  if (source.startsWith("data:")) {
    const parsed = parseDataUrl(source);
    return referenceFromBuffer({ data: Buffer.from(parsed.data, "base64"), mimeType: mime || parsed.mime, filename }, index);
  }
  if (/^https?:\/\//i.test(source)) {
    throw invalid("Remote image URLs are not fetched; send inline image data or upload the file.", "invalid_image");
  }
  const buffer = Buffer.from(source.replace(/\s+/g, ""), "base64");
  return referenceFromBuffer({ data: buffer, mimeType: mime, filename }, index);
}

function normalizeReferences(list) {
  if (!Array.isArray(list)) list = list === undefined || list === null ? [] : [list];
  if (list.length > MEDIA_MAX_REFERENCES) {
    throw invalid(`At most ${MEDIA_MAX_REFERENCES} reference images are supported per request.`, "invalid_request");
  }
  return list.map((value, index) => referenceFromJson(value, index));
}

export function parseImageGenerationRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Request body must be a JSON object.");
  return {
    kind: "image",
    prompt: normalizePrompt(body.prompt),
    model: parseModel(body.model),
    n: parseN(body.n),
    size: parseMediaSize(body.size),
    responseFormat: parseResponseFormat(body.response_format),
    outputFormat: parseOutputFormat(body.output_format),
    references: [],
  };
}

function normalizeMultipartFields(fields) {
  return {
    prompt: fieldValue(fields, "prompt"),
    model: fieldValue(fields, "model"),
    n: fieldValue(fields, "n"),
    size: fieldValue(fields, "size"),
    response_format: fieldValue(fields, "response_format"),
    output_format: fieldValue(fields, "output_format"),
    mask: fieldValue(fields, "mask"),
  };
}

/** Parse either JSON or multipart input for /v1/images/edits. */
export function parseImageEditRequest({ body = null, multipart = null } = {}) {
  let input;
  let references;
  if (multipart) {
    if (multipart.files.some((file) => file.field === "mask" || file.field === "mask[]") || fieldValue(multipart.fields, "mask")) {
      throw unsupported("mask is not supported by Muse image edits; describe the edit in prompt instead.", "unsupported_parameter");
    }
    input = normalizeMultipartFields(multipart.fields);
    const files = multipart.files.filter((file) => file.field === "image" || file.field === "image[]");
    references = files.map((file, index) => referenceFromBuffer({ data: file.data, mimeType: file.contentType, filename: file.filename }, index));
    if (!references.length) throw invalid("image is required for /v1/images/edits.", "invalid_request");
  } else {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Request body must be a JSON object or multipart form data.");
    if (body.mask !== undefined && body.mask !== null && body.mask !== "") {
      throw unsupported("mask is not supported by Muse image edits; describe the edit in prompt instead.", "unsupported_parameter");
    }
    input = body;
    const raw = body.image ?? body.images;
    references = normalizeReferences(raw);
    if (!references.length) throw invalid("image is required for /v1/images/edits.", "invalid_request");
  }
  return {
    kind: "image",
    prompt: normalizePrompt(input.prompt),
    model: parseModel(input.model),
    n: parseN(input.n),
    size: parseMediaSize(input.size),
    responseFormat: parseResponseFormat(input.response_format),
    outputFormat: parseOutputFormat(input.output_format),
    references,
  };
}

/** Parse either JSON or multipart input for /v1/videos. */
export function parseVideoRequest({ body = null, multipart = null } = {}) {
  let input;
  let references;
  if (multipart) {
    input = {
      prompt: fieldValue(multipart.fields, "prompt"),
      model: fieldValue(multipart.fields, "model"),
      size: fieldValue(multipart.fields, "size"),
      seconds: fieldValue(multipart.fields, "seconds"),
      n: fieldValue(multipart.fields, "n"),
    };
    const files = multipart.files.filter((file) => file.field === "input_reference" || file.field === "input_reference[]" || file.field === "image" || file.field === "image[]");
    references = files.map((file, index) => referenceFromBuffer({ data: file.data, mimeType: file.contentType, filename: file.filename }, index));
  } else {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Request body must be a JSON object or multipart form data.");
    input = body;
    const raw = body.input_reference ?? body.image ?? body.images;
    references = normalizeReferences(raw);
  }
  if (references.length > 1) throw invalid("Videos accept at most one input_reference image.", "invalid_request");
  return {
    kind: "video",
    prompt: normalizePrompt(input.prompt),
    model: parseModel(input.model),
    n: parseN(input.n),
    size: parseMediaSize(input.size),
    seconds: parseMediaSeconds(input.seconds),
    responseFormat: "url",
    outputFormat: undefined,
    references,
  };
}

export function parseAudioOutputFormat(value) {
  if (value === undefined || value === null || value === "") return "mp3";
  const format = String(value).trim().toLowerCase();
  if (["mp3", "opus", "aac", "flac", "wav", "pcm", "ogg", "m4a"].includes(format)) return format;
  throw unsupported("response_format must be mp3, opus, aac, flac, wav, pcm, ogg, or m4a.", "unsupported_parameter");
}

function parseVoice(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const voice = typeof value === "object" && !Array.isArray(value) ? value.id ?? value.name : value;
  if (typeof voice !== "string" || !voice.trim()) throw invalid("voice must be a non-empty string.", "invalid_request");
  return voice.trim().slice(0, 200);
}

function parseInstructions(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !value.trim()) throw invalid("instructions must be a non-empty string.", "invalid_request");
  const instructions = value.trim();
  if (instructions.length > 2_000) throw invalid("instructions is longer than 2000 characters.", "invalid_request");
  return instructions;
}

function parseSpeed(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" && typeof value !== "string") {
    throw invalid("speed must be a number between 0.25 and 4.", "invalid_speed");
  }
  const speed = Number(value);
  if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) {
    throw invalid("speed must be a number between 0.25 and 4.", "invalid_speed");
  }
  return speed;
}

/** Parse an OpenAI-compatible /v1/audio/speech request. */
export function parseAudioSpeechRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw invalid("Request body must be a JSON object.");
  if (body.stream_format !== undefined && body.stream_format !== null && body.stream_format !== "" && String(body.stream_format).toLowerCase() !== "audio") {
    throw unsupported("stream_format must be audio; streamed speech events are not supported.", "unsupported_parameter");
  }
  const promptField = body.input === undefined || body.input === null ? (body.prompt === undefined || body.prompt === null ? "input" : "prompt") : "input";
  const prompt = normalizePrompt(body.input ?? body.prompt, promptField);
  const outputFormat = parseAudioOutputFormat(body.response_format ?? body.output_format);
  return {
    kind: "audio",
    prompt,
    input: prompt,
    model: parseModel(body.model),
    n: parseN(body.n),
    voice: parseVoice(body.voice),
    instructions: parseInstructions(body.instructions),
    speed: parseSpeed(body.speed),
    responseFormat: outputFormat,
    outputFormat,
    references: [],
  };
}

export function mediaFormatFromMime(mime) {
  const normalized = normalizeMime(mime);
  if (normalized === "image/jpeg") return "jpeg";
  if (normalized === "image/png") return "png";
  if (normalized === "image/webp") return "webp";
  return extForMime(normalized) || normalized.split("/").pop() || "bin";
}

/** Build an OpenAI Images API response from generated assets. */
export function imageResponse({ assets, responseFormat = "url", baseUrl, mediaStore }) {
  const created = Math.floor(Date.now() / 1000);
  const data = assets.map((asset) => {
    if (responseFormat === "b64_json") return { b64_json: asset.data.toString("base64") };
    const stored = mediaStore.put({
      data: asset.data,
      mimeType: asset.mimeType,
      filename: asset.filename,
      width: asset.width,
      height: asset.height,
      durationMs: asset.durationMs,
      kind: "image",
    });
    return { url: `${baseUrl}/v1/media/${stored.id}` };
  });
  return { created, data };
}

/** Build an OpenAI Videos API video object from an internal task record. */
export function videoObject(task) {
  const seconds = task.seconds ?? task.actualSeconds;
  const size = task.size ?? task.actualSize;
  return {
    id: task.id,
    object: "video",
    model: task.model ?? "muse-spark-1.3",
    status: task.status,
    progress: task.progress ?? 0,
    created_at: Math.floor(task.createdAt / 1000),
    completed_at: task.completedAt ? Math.floor(task.completedAt / 1000) : null,
    expires_at: task.expiresAt ? Math.floor(task.expiresAt / 1000) : null,
    seconds: seconds !== undefined && seconds !== null ? String(seconds) : null,
    size: size ?? null,
    error: task.status === "failed"
      ? { message: task.error?.message ?? "Video generation failed.", code: task.error?.code ?? "video_generation_failed" }
      : null,
  };
}

export function videoFilename(task) {
  const mime = task.mimeType ?? "video/mp4";
  return sanitizeFilename(task.filename || `video.${extForMime(mime) || "mp4"}`, mime, { prefix: "video" });
}
