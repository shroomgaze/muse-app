// Inline multimodal attachment helpers: MIME detection, data URLs and base64 validation.

export const MAX_ATTACHMENTS = 16;
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const DEFAULT_INLINE_ATTACHMENT_BYTES = 9 * 1024 * 1024;

const MIME_BY_EXT = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff", svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain", log: "text/plain", md: "text/markdown", markdown: "text/markdown",
  csv: "text/csv", tsv: "text/tab-separated-values", json: "application/json",
  html: "text/html", htm: "text/html", xml: "application/xml",
  yaml: "application/yaml", yml: "application/yaml", toml: "application/toml",
  js: "application/javascript", mjs: "application/javascript", cjs: "application/javascript",
  css: "text/css", sh: "application/x-sh", bash: "application/x-sh", sql: "application/sql",
  py: "text/x-python", rb: "text/x-ruby", go: "text/x-go", rs: "text/x-rust",
  ts: "text/plain", tsx: "text/plain", jsx: "text/plain", c: "text/plain", h: "text/plain",
  cpp: "text/plain", hpp: "text/plain", java: "text/plain", ini: "text/plain",
  mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg", oga: "audio/ogg",
  flac: "audio/flac", aac: "audio/aac", opus: "audio/opus", weba: "audio/webm", pcm: "audio/pcm",
  mp4: "video/mp4", m4v: "video/x-m4v", mov: "video/quicktime", webm: "video/webm",
  mkv: "video/x-matroska", avi: "video/x-msvideo", mpeg: "video/mpeg", mpg: "video/mpeg", "3gp": "video/3gpp",
};

const EXT_BY_MIME = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
  "image/bmp": "bmp", "image/tiff": "tiff", "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "text/plain": "txt", "text/markdown": "md", "text/csv": "csv", "text/tab-separated-values": "tsv",
  "application/json": "json", "text/html": "html", "application/xml": "xml", "text/css": "css",
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/mp4": "m4a", "audio/ogg": "ogg",
  "audio/flac": "flac", "audio/aac": "aac", "audio/opus": "opus", "audio/webm": "weba", "audio/pcm": "pcm",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm", "video/x-matroska": "mkv",
  "video/x-m4v": "m4v", "video/x-msvideo": "avi", "video/mpeg": "mpeg", "video/3gpp": "3gp",
};

const AUDIO_FORMAT_MIME = {
  wav: "audio/wav", wave: "audio/wav", mp3: "audio/mpeg", mpeg: "audio/mpeg",
  m4a: "audio/mp4", mp4: "audio/mp4", ogg: "audio/ogg", oga: "audio/ogg",
  flac: "audio/flac", aac: "audio/aac", opus: "audio/opus", webm: "audio/webm",
  pcm: "audio/pcm", pcm16: "audio/pcm",
};

const TEXT_EXTENSIONS = new Set([
  "txt", "log", "md", "markdown", "csv", "tsv", "json", "html", "htm", "xml", "yaml", "yml",
  "toml", "js", "mjs", "cjs", "css", "sh", "bash", "sql", "py", "rb", "go", "rs", "ts",
  "tsx", "jsx", "c", "h", "cpp", "hpp", "java", "ini",
]);

export function attachmentError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function normalizeMime(value) {
  return String(value ?? "").split(";")[0].trim().toLowerCase();
}

export function mimeForFilename(filename) {
  const name = String(filename ?? "");
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = base.slice(dot + 1).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function extForMime(mime) {
  return EXT_BY_MIME[normalizeMime(mime)] ?? "";
}

export function isTextExtension(filename) {
  const name = String(filename ?? "");
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot >= 0 && TEXT_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

export function isTextMime(mime) {
  const normalized = normalizeMime(mime);
  return normalized.startsWith("text/") || [
    "application/json", "application/xml", "application/javascript", "application/x-sh",
    "application/yaml", "application/toml", "application/sql",
  ].includes(normalized);
}

export function audioMimeForFormat(format) {
  return AUDIO_FORMAT_MIME[String(format ?? "").toLowerCase().replace(/^\./, "")] ?? "audio/wav";
}

export function parseDataUrl(url) {
  if (typeof url !== "string" || !url.startsWith("data:")) return undefined;
  const comma = url.indexOf(",");
  if (comma < 0) throw attachmentError("Invalid data URL: missing comma.");
  const meta = url.slice(5, comma);
  if (!/(?:^|;)base64(?:;|$)/i.test(meta)) {
    throw attachmentError("Only base64 data URLs are supported for attachments.");
  }
  const mime = normalizeMime(meta.split(";")[0]) || "application/octet-stream";
  return { mime, data: url.slice(comma + 1) };
}

/** Validate and canonicalize base64, returning the decoded byte length. */
export function canonicalBase64(value, { what = "attachment", maxBytes = MAX_ATTACHMENT_BYTES } = {}) {
  const raw = String(value ?? "").replace(/\s+/g, "");
  if (!raw) throw attachmentError(`Empty ${what} data.`);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw attachmentError(`Invalid base64 in ${what} data.`);
  const padded = raw.length % 4 === 0 ? raw : raw + "=".repeat(4 - (raw.length % 4));
  if (padded.length % 4 !== 0) throw attachmentError(`Invalid base64 length in ${what} data.`);
  const buffer = Buffer.from(padded, "base64");
  if (!buffer.length) throw attachmentError(`Empty ${what} data.`);
  if (buffer.length > maxBytes) {
    throw attachmentError(`${what} is larger than ${Math.round(maxBytes / (1024 * 1024))} MB.`, 413);
  }
  return { base64: buffer.toString("base64"), bytes: buffer.length };
}

export function sanitizeFilename(name, mime, { prefix = "file", index = 1 } = {}) {
  let base = String(name ?? "").split(/[\\/]/).pop() ?? "";
  base = base.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!base) {
    const ext = extForMime(mime);
    base = `${prefix}-${index}${ext ? `.${ext}` : ""}`;
  }
  return base.slice(0, 120) || `${prefix}-${index}`;
}

export function attachmentTypeForMime(mime) {
  return normalizeMime(mime).startsWith("image/") ? "image" : "file";
}

export function attachmentLabel(mime, filename) {
  const normalized = normalizeMime(mime);
  if (normalized.startsWith("image/")) return `[image attached: ${filename}]`;
  if (normalized.startsWith("audio/")) return `[audio attached: ${filename}]`;
  if (normalized.startsWith("video/")) return `[video attached: ${filename}]`;
  if (normalized === "application/pdf") return `[PDF attached: ${filename}]`;
  return `[file attached: ${filename}]`;
}
