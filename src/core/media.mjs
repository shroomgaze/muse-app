// Image/video/audio generation over Muse's web agent.
//
// Muse has no dedicated generation HTTP endpoint: its agent creates media
// with its own tools and writes the finished file into the VM workspace.
// Each request runs in a fresh ephemeral side chat (ledgered by the caller,
// deleted here), harvests the file reference from assistant/presentation
// events, downloads the bytes over the file route, and optionally removes
// the generated workspace file.
import { randomUUID } from "node:crypto";
import { canonicalBase64, mimeForFilename, normalizeMime, sanitizeFilename } from "./attachments.mjs";
import { MuseReplyError } from "./errors.mjs";
import { sleep } from "./link.mjs";

export const DEFAULT_MEDIA_TIMEOUT_MS = 240_000;
export const DEFAULT_MEDIA_POLL_MS = 1_000;
export const DEFAULT_MEDIA_GRACE_MS = 3_000;
export const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const MAX_MEDIA_REFERENCES = 8;

export function isCommentaryEvent(ev) {
  const p = ev?.payload && typeof ev.payload === "object" ? ev.payload : {};
  const meta = p.metadata && typeof p.metadata === "object" ? p.metadata : {};
  return meta.message_kind === "commentary" || meta.recipient === "commentary";
}

/**
 * Muse sometimes answers with a completed "generating now, I'll send it
 * when it's ready" message and delivers the file later in the same chat.
 * That reply is not final: keep polling until the media arrives or the
 * overall timeout hits, instead of failing after the short grace window
 * (which also deletes the session and kills the pending generation).
 */
export function isPendingMediaReply(text) {
  const value = String(text ?? "").trim();
  if (!value) return false;
  return /\b(i'?ll|i will|we'?ll|we will)\s+(send|share|post|deliver|upload|attach|drop)\b[^.]*\b(when|once|as soon as|ready|done|finished|complete)\b/i.test(value)
    || /\b(generating|creating|rendering|making|producing|working on)\b[^.]*\b(now|in progress|when (it'?s|its) ready|shortly|in a (moment|bit|few))\b/i.test(value)
    || /\b(please wait|hang tight|hold on|one moment|just a moment|in progress|on its way|coming right up)\b/i.test(value);
}

export function mediaKindFromMime(mime) {
  const normalized = normalizeMime(mime);
  if (normalized.startsWith("image/")) return "image";
  if (normalized.startsWith("video/")) return "video";
  if (normalized.startsWith("audio/")) return "audio";
  return null;
}

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

/** Normalize a Muse workspace media reference to a safe relative path. */
export function mediaPath(value) {
  if (typeof value !== "string") return null;
  let raw = value.trim();
  if (!raw) return null;
  raw = raw.split("#")[0].split("?")[0];
  if (raw.startsWith("sandbox://")) raw = raw.slice("sandbox://".length);
  raw = raw.replace(/^\/+/, "");
  if (!raw.startsWith("workspace/")) return null;
  const segments = raw.split("/").map(safeDecode);
  if (segments[0] !== "workspace" || segments.length < 2) return null;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.includes("\\") || segment.includes("\0")) {
      return null;
    }
    if (/[\x00-\x1f\x7f]/.test(segment)) return null;
  }
  return segments.join("/");
}

function basename(path) {
  return String(path ?? "").split("/").pop() ?? "";
}

function inferMime(path) {
  return mimeForFilename(path);
}

function parseResourceMetadata(value) {
  if (!value) return {};
  if (typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function addAsset(out, input) {
  const path = mediaPath(input.path ?? input.uri);
  if (!path) return;
  const kind = input.kind === "image" || input.kind === "video" || input.kind === "audio" ? input.kind : mediaKindFromMime(input.mimeType) ?? mediaKindFromMime(inferMime(path));
  if (!kind) return;
  const mimeType = normalizeMime(input.mimeType) || inferMime(path);
  if (!mediaKindFromMime(mimeType)) return;
  const key = `${input.source ?? "media"}:${path}`;
  if (out.seen.has(key)) return;
  out.seen.add(key);
  const width = Number.isFinite(Number(input.width)) ? Number(input.width) : undefined;
  const height = Number.isFinite(Number(input.height)) ? Number(input.height) : undefined;
  const sizeBytes = Number.isFinite(Number(input.sizeBytes)) ? Number(input.sizeBytes) : undefined;
  const durationMs = Number.isFinite(Number(input.durationMs)) ? Number(input.durationMs) : undefined;
  out.items.push({
    kind,
    path,
    mimeType,
    filename: sanitizeFilename(basename(path), mimeType, { prefix: kind }),
    label: typeof input.label === "string" ? input.label.slice(0, 500) : "",
    source: input.source ?? "media",
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  });
}

function addPresentationAssets(out, ev) {
  const p = ev?.payload && typeof ev.payload === "object" ? ev.payload : {};
  const kind = p.kind;
  if (kind !== "image" && kind !== "video" && kind !== "audio") return;
  const data = p.data && typeof p.data === "object" ? p.data : {};
  const rawList = kind === "image" ? data.images : kind === "video" ? data.videos : data.audios ?? data.audio ?? data.files;
  const list = Array.isArray(rawList) ? rawList : rawList && typeof rawList === "object" ? [rawList] : [];
  const fallbackPath = (kind === "audio" ? p.audio_path : kind === "video" ? p.video_path : p.image_path) ?? p.path;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const mimeType = item.mime ?? item.mime_type ?? p.mime_type;
    addAsset(out, {
      source: "presentation",
      kind: mimeType ? mediaKindFromMime(mimeType) ?? kind : kind,
      path: item.path ?? item.uri ?? fallbackPath,
      mimeType,
      label: item.label ?? p.display_text,
      width: item.width,
      height: item.height,
      sizeBytes: item.byte_len ?? item.size_bytes,
      durationMs: item.duration_ms,
    });
  }
  if (!list.length && fallbackPath) {
    addAsset(out, {
      source: "presentation",
      kind,
      path: fallbackPath,
      mimeType: p.mime_type,
      label: p.display_text,
    });
  }
}

function addResourceAssets(out, ev) {
  if (!Array.isArray(ev?.resources)) return;
  for (const resource of ev.resources) {
    if (!resource || typeof resource !== "object") continue;
    const meta = parseResourceMetadata(resource.metadata);
    const mimeType = meta.mime_type ?? resource.mime_type;
    const path = meta.path ?? resource.uri;
    const kind = meta.kind ?? resource.kind ?? mediaKindFromMime(mimeType);
    addAsset(out, {
      source: "resources",
      kind,
      path,
      mimeType,
      label: resource.label ?? meta.label,
      width: meta.width,
      height: meta.height,
      sizeBytes: meta.size_bytes ?? meta.byte_len,
      durationMs: meta.duration_ms,
    });
  }
}

function addContentAssets(out, ev) {
  const p = ev?.payload && typeof ev.payload === "object" ? ev.payload : {};
  if (p.metadata?.message_kind === "commentary" || p.metadata?.recipient === "commentary") return;
  const text = [ev?.display_text, p.display_text, p.content].filter((v) => typeof v === "string").join("\n");
  if (!text) return;
  const re = /sandbox:\/\/workspace\/[^\s)\]"']+/g;
  let match;
  while ((match = re.exec(text))) {
    const raw = match[0].replace(/[.,;:]+$/, "");
    addAsset(out, { source: "content", kind: mediaKindFromMime(inferMime(raw)) ?? undefined, path: raw, mimeType: inferMime(raw), label: raw });
  }
}

/**
 * Harvest generated media references from Muse chat events. Presentation
 * events describe the media the chat UI actually renders; resource entries
 * on assistant messages are the fallback. Events at or below `baseline`
 * and commentary messages are ignored.
 */
export function extractMediaAssets(events, { baseline = 0 } = {}) {
  const out = { items: [], seen: new Set() };
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || Number(ev.seq ?? 0) <= baseline) continue;
    const name = ev.event_name || ev.event || "";
    if (name === "delta.presentation") {
      addPresentationAssets(out, ev);
      continue;
    }
    if (name !== "message.assistant") continue;
    if (isCommentaryEvent(ev)) continue;
    addResourceAssets(out, ev);
    addContentAssets(out, ev);
  }
  return out.items;
}

export function chooseMediaAssets(assets, kind) {
  const matching = (assets ?? []).filter((asset) => asset.kind === kind);
  const presentations = matching.filter((asset) => asset.source === "presentation");
  return presentations.length ? presentations : matching;
}

function mediaFormat(outputFormat) {
  const format = String(outputFormat ?? "").trim().toLowerCase();
  if (!format) return null;
  if (format === "jpg") return { label: "JPEG", ext: "jpg" };
  if (format === "jpeg") return { label: "JPEG", ext: "jpg" };
  if (format === "png") return { label: "PNG", ext: "png" };
  if (format === "webp") return { label: "WebP", ext: "webp" };
  return null;
}

function audioFormat(outputFormat) {
  const format = String(outputFormat ?? "").trim().toLowerCase();
  if (!format) return null;
  const formats = {
    mp3: { label: "MP3", ext: "mp3" },
    wav: { label: "WAV", ext: "wav" },
    ogg: { label: "Ogg Vorbis", ext: "ogg" },
    flac: { label: "FLAC", ext: "flac" },
    aac: { label: "AAC", ext: "aac" },
    opus: { label: "Opus", ext: "opus" },
    m4a: { label: "M4A", ext: "m4a" },
    pcm: { label: "raw PCM", ext: "pcm" },
  };
  return formats[format] ?? null;
}

/** Build the instruction sent to Muse for a media generation chat. */
export function buildMediaPrompt({ kind, prompt, token, references = 0, size, aspectRatio, seconds, outputFormat, voice, instructions, speed } = {}) {
  const text = String(prompt ?? "").trim();
  const lines = [];
  if (kind === "audio") {
    lines.push("Generate an audio file for this request:", text, "");
    lines.push("Requirements:");
    if (voice) lines.push(`- Voice: ${voice}.`);
    if (instructions) lines.push(`- Delivery instructions: ${instructions}`);
    if (speed !== undefined && speed !== null) lines.push(`- Speaking speed: about ${speed}x normal speed.`);
    const format = audioFormat(outputFormat);
    if (format) lines.push(`- Save the finished audio as ${format.label} (.${format.ext}).`);
    if (references > 0) lines.push("- Use the attached reference image(s) as context for the audio.");
    lines.push("- Use your audio or spoken-audio generation tool to create a real audio file, not a transcript, HTML, code, or a document.");
    lines.push("- Finish the generation in this same turn and reply only after the file is saved. Do not reply that it is generating or that you will send it later.");
    lines.push(`- Save the finished audio in the workspace with a filename starting with "media-generation-${token}-".`);
    return lines.join("\n");
  }
  if (kind === "video") {
    lines.push(references > 0 ? "Create a video using the attached reference image(s) for this request:" : "Create a video for this request:", text, "");
    lines.push("Requirements:");
    if (seconds !== undefined && seconds !== null) lines.push(`- Duration: about ${seconds} seconds.`);
    if (aspectRatio) lines.push(`- Aspect ratio: ${aspectRatio}.`);
    else if (size) lines.push(`- Target size / aspect ratio: ${size}.`);
    if (references > 0) lines.push("- Use the attached reference image(s) as the visual reference.");
    lines.push("- Use your video generation tool to create a real video file, not HTML, code, or a document.");
    lines.push("- Finish the generation in this same turn and reply only after the file is saved. Do not reply that it is generating or that you will send it later.");
    lines.push(`- Save the finished video in the workspace with a filename starting with "media-generation-${token}-".`);
    return lines.join("\n");
  }
  lines.push(references > 0
    ? "Edit the attached reference image(s) according to this request:"
    : "Generate an image for this request:", text, "");
  lines.push("Requirements:");
  if (aspectRatio) lines.push(`- Aspect ratio: ${aspectRatio}.`);
  else if (size) lines.push(`- Target size / aspect ratio: ${size}.`);
  const format = mediaFormat(outputFormat);
  if (format) lines.push(`- Save the finished image as ${format.label} (.${format.ext}).`);
  if (references > 0) lines.push("- Preserve the attached reference image(s) unless the request asks to change them.");
  lines.push("- Use your image generation tool to create a real image file, not HTML, code, or a document.");
  lines.push("- Finish the generation in this same turn and reply only after the file is saved. Do not reply that it is generating or that you will send it later.");
  lines.push(`- Save the finished image in the workspace with a filename starting with "media-generation-${token}-".`);
  return lines.join("\n");
}

function abortError() {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function assertReferences(references) {
  if (!Array.isArray(references) || !references.length) return [];
  if (references.length > MAX_MEDIA_REFERENCES) {
    throw new MuseReplyError(`At most ${MAX_MEDIA_REFERENCES} reference images are supported per request.`, { status: 400, code: "invalid_request" });
  }
  return references.map((reference, index) => {
    const mime = normalizeMime(reference?.mime_type ?? reference?.mimeType);
    if (!mime.startsWith("image/") || mime === "image/svg+xml") {
      throw new MuseReplyError(`Reference ${index + 1} must be a raster image (PNG, JPEG, WebP, GIF).`, { status: 400, code: "invalid_image" });
    }
    const { base64 } = canonicalBase64(reference?.data_base64 ?? reference?.data, { what: `reference image ${index + 1}` });
    const filename = sanitizeFilename(reference?.filename, mime, { prefix: "reference", index: index + 1 });
    return { mime_type: mime, data_base64: base64, filename };
  });
}

async function deleteWorkspacePath(gateway, path, log) {
  if (!path || typeof gateway?.requestJson !== "function") return;
  try {
    await gateway.requestJson("POST", "/fs/delete", { method: "/fs/delete", path, recursive: true }, undefined, 15_000);
  } catch (e) {
    log?.("media-cleanup-failed", { path, error: e?.message ?? String(e) });
  }
}

async function downloadWorkspaceFile(gateway, path, { signal, maxBytes, timeoutMs } = {}) {
  if (typeof gateway.downloadFile === "function") {
    return gateway.downloadFile(path, { signal, maxBytes, timeoutMs });
  }
  if (typeof gateway.request !== "function") throw new MuseReplyError("Muse gateway cannot download generated media.", { status: 502, code: "media_download_failed" });
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const res = await gateway.request("GET", `/fs/raw/${encoded}`, undefined, signal, timeoutMs);
  if (res.status < 200 || res.status >= 300) {
    throw new MuseReplyError(`Muse could not read the generated media (HTTP ${res.status}).`, { status: 502, code: "media_download_failed" });
  }
  if (res.body.length > maxBytes) {
    throw new MuseReplyError("Generated media is larger than the allowed limit.", { status: 413, code: "media_too_large" });
  }
  return res.body;
}

/**
 * Run one ephemeral Muse media-generation chat and download the result.
 * options: gateway, kind ("image"|"video"|"audio"), prompt, references?,
 * size?, aspectRatio?, seconds?, outputFormat?, voice?, instructions?, speed?,
 * inlineFileMaxBytes?, timeoutMs?,
 * pollMs?, graceMs?, maxBytes?, signal?, onSession?, log?.
 * Returns { assets: [{kind,path,mimeType,filename,label,data,...}], text, sessionId }.
 */
export async function generateMedia(options = {}) {
  const {
    gateway, kind, prompt, references = [], size, aspectRatio, seconds, outputFormat, voice, instructions, speed,
    inlineFileMaxBytes = 9 * 1024 * 1024,
    timeoutMs = DEFAULT_MEDIA_TIMEOUT_MS,
    pollMs = DEFAULT_MEDIA_POLL_MS,
    graceMs = DEFAULT_MEDIA_GRACE_MS,
    maxBytes = MAX_MEDIA_BYTES,
    signal, onSession, deleteSession, log,
  } = options;
  if (!gateway) throw new MuseReplyError("Media generation requires a Muse gateway.", { status: 502, code: "media_unavailable" });
  if (kind !== "image" && kind !== "video" && kind !== "audio") throw new MuseReplyError("Unsupported media kind.", { status: 400, code: "invalid_request" });
  if (typeof prompt !== "string" || !prompt.trim()) throw new MuseReplyError("prompt is required.", { status: 400, code: "invalid_request" });
  const refs = assertReferences(references);
  const token = randomUUID().slice(0, 8);
  const sessionId = randomUUID();
  const uploadedPaths = [];
  const removeSession = typeof deleteSession === "function"
    ? deleteSession
    : (id) => gateway.deleteSession?.(id);
  let sent = false;
  let assets = [];
  let generatedPaths = [];
  try {
    onSession?.(sessionId, { accountId: gateway.accountId ?? null });
    const items = [{ type: "text", text: buildMediaPrompt({ kind, prompt, token, references: refs.length, size, aspectRatio, seconds, outputFormat, voice, instructions, speed }) }];
    for (const reference of refs) {
      const data = Buffer.from(reference.data_base64, "base64");
      if (!data.length) throw new MuseReplyError("Reference image is empty.", { status: 400, code: "invalid_image" });
      if (data.length <= inlineFileMaxBytes || typeof gateway.uploadFile !== "function") {
        if (data.length > inlineFileMaxBytes) {
          throw new MuseReplyError("Reference image exceeds the upload limit.", { status: 413, code: "media_too_large" });
        }
        items.push({ type: "image", mime_type: reference.mime_type, data_base64: reference.data_base64, filename: reference.filename });
      } else {
        const path = await gateway.uploadFile({ data, filename: reference.filename, mimeType: reference.mime_type, signal });
        if (path) uploadedPaths.push(path);
        items.push({ type: "file_ref", mime_type: reference.mime_type, path, filename: reference.filename });
      }
    }
    try {
      await gateway.sendChat({ items, sessionId, signal });
    } catch (e) {
      try { await removeSession(sessionId); } catch { /* sweep handles leftovers */ }
      throw e;
    }
    sent = true;
    let finalMessage = null;
    let finalSeq = null;
    let finalAt = 0;
    let finalText = "";
    const started = Date.now();
    let lastAssets = [];
    for (;;) {
      if (signal?.aborted) throw abortError();
      const events = await gateway.history(sessionId, 100, signal);
      const all = extractMediaAssets(events, { baseline: 0 });
      lastAssets = all;
      generatedPaths = [...new Set([...generatedPaths, ...all.map((asset) => asset.path)])];
      const assistants = (Array.isArray(events) ? events : []).filter((ev) => {
        const name = ev?.event_name || ev?.event || "";
        return name === "message.assistant" && !isCommentaryEvent(ev);
      });
      const failed = assistants.find((ev) => ev?.payload?.status === "failed");
      if (failed && !assistants.some((ev) => ev?.payload?.status === "completed")) {
        throw new MuseReplyError("Muse could not generate the requested media.", { status: 502, code: "media_generation_failed" });
      }
      const completed = assistants.filter((ev) => ev?.payload?.status === "completed");
      if (completed.length) {
        finalMessage = completed[completed.length - 1];
        finalText = finalMessage.display_text || finalMessage.payload?.display_text || finalMessage.payload?.content || "";
        const seq = finalMessage.seq ?? finalMessage.id ?? null;
        if (seq !== finalSeq) { finalSeq = seq; finalAt = 0; }
      }
      const presentations = all.filter((asset) => asset.kind === kind && asset.source === "presentation");
      const fallback = chooseMediaAssets(all, kind);
      if (finalMessage && presentations.length) {
        assets = presentations;
        break;
      }
      if (finalMessage && !fallback.length && isPendingMediaReply(finalText)) {
        // Async delivery promised: the file lands later in this chat.
        // Keep polling (timeout below still bounds the wait); do not start
        // the grace clock or delete the session out from under it.
        log?.("media-pending-reply", { kind });
      } else if (finalMessage) {
        if (!finalAt) finalAt = Date.now();
        if (Date.now() - finalAt >= graceMs) {
          if (fallback.length) {
            assets = fallback;
            break;
          }
          const detail = finalText ? ` Muse replied: ${JSON.stringify(finalText.slice(0, 200))}` : "";
          throw new MuseReplyError(`Muse did not return a generated ${kind}.${detail}`, { status: 502, code: "media_not_generated" });
        }
      }
      if (Date.now() - started > timeoutMs) {
        throw new MuseReplyError(`Timed out waiting for Muse to generate the ${kind} after ${Math.round(timeoutMs / 1000)}s.`, { status: 504, code: "media_timeout" });
      }
      await sleep(Math.min(pollMs, Math.max(1, graceMs)), signal);
    }
    generatedPaths = [...new Set([...generatedPaths, ...lastAssets.map((asset) => asset.path), ...assets.map((asset) => asset.path)])];
    const results = [];
    for (const asset of assets) {
      const data = await downloadWorkspaceFile(gateway, asset.path, { signal, maxBytes, timeoutMs });
      if (!Buffer.isBuffer(data) || !data.length) {
        throw new MuseReplyError("Muse returned empty generated media.", { status: 502, code: "media_download_failed" });
      }
      const label = asset.label || asset.filename;
      results.push({ ...asset, data, ...(label ? { label } : {}) });
    }
    return { assets: results, text: finalText, sessionId, generatedPaths };
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    throw e;
  } finally {
    if (sent) {
      try { await removeSession(sessionId); } catch (e) { log?.("media-session-delete-failed", { error: e?.message ?? String(e) }); }
    }
    for (const path of uploadedPaths) await deleteWorkspacePath(gateway, path, log);
    const cleanupPaths = generatedPaths.filter((path) => {
      const name = basename(path);
      return name.includes(token) || name.startsWith("media-generation-");
    });
    for (const path of cleanupPaths) await deleteWorkspacePath(gateway, path, log);
  }
}
