// CLI media helpers: validate image/video/audio requests, load local reference
// images, and write the generated asset without clobbering existing files.
import { randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { MAX_ATTACHMENT_BYTES, mimeForFilename } from "./core/attachments.mjs";
import {
  MEDIA_MAX_REFERENCES,
  parseAudioSpeechRequest,
  parseImageGenerationRequest,
  parseVideoRequest,
  referenceFromBuffer,
} from "./media.mjs";

function loadReferences(paths) {
  return paths.map((input, index) => {
    const path = resolve(String(input));
    let stat;
    try {
      stat = statSync(path);
    } catch (e) {
      throw new Error(`Could not read reference image ${input}: ${e.message}`);
    }
    if (!stat.isFile()) throw new Error(`${input} is not a file`);
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      throw new Error(`${basename(path)} is larger than ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB`);
    }
    try {
      return referenceFromBuffer({
        data: readFileSync(path),
        mimeType: mimeForFilename(path),
        filename: basename(path),
      }, index);
    } catch (e) {
      throw new Error(`${input}: ${e.message}`);
    }
  });
}

export const MEDIA_ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "4:5", "5:4", "21:9"];

// The prompt itself is capped at 8,000 characters downstream; this bound only
// stops a stray huge file from being loaded into memory before that check.
const MAX_PROMPT_FILE_BYTES = 1024 * 1024;

/**
 * Resolve the media prompt from exactly one source: a positional argument,
 * `--prompt-file <path>` (`-` reads stdin), or piped stdin. Long prompts
 * belong in a file so clients never inline them into a shell command, where
 * quoting, argument-length limits, and transcript bloat bite. The 8,000
 * character cap is still enforced by the request parsers in media.mjs.
 */
export function resolveMediaPrompt({ positional = "", promptFile, stdin = "" } = {}) {
  const inline = String(positional ?? "").trim();
  if (promptFile === undefined) return inline || String(stdin ?? "").trim();
  if (inline) {
    throw new Error("--prompt-file cannot be combined with a positional prompt; pass one or the other");
  }
  if (promptFile === "-") return String(stdin ?? "").trim();
  const path = resolve(String(promptFile));
  let stat;
  try {
    stat = statSync(path);
  } catch (e) {
    throw new Error(`Could not read prompt file ${promptFile}: ${e.message}`);
  }
  if (!stat.isFile()) throw new Error(`${promptFile} is not a file`);
  if (stat.size > MAX_PROMPT_FILE_BYTES) {
    throw new Error(`${basename(path)} is larger than 1 MiB; media prompts are capped at 8,000 characters`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch (e) {
    if (e instanceof TypeError) throw new Error(`${promptFile} is not valid UTF-8 text`);
    throw new Error(`Could not read prompt file ${promptFile}: ${e.message}`);
  }
  const prompt = text.replace(/^\uFEFF/, "").trim();
  if (!prompt) throw new Error(`Prompt file ${promptFile} is empty`);
  return prompt;
}

function parseAspectRatio(kind, flags) {
  const value = flags["aspect-ratio"] ?? flags.aspectRatio;
  if (value === undefined) return undefined;
  if (kind !== "image" && kind !== "video") {
    throw new Error("--aspect-ratio is only supported by muse-app image and muse-app video");
  }
  const normalized = String(value).trim();
  if (!MEDIA_ASPECT_RATIOS.includes(normalized)) {
    throw new Error(`Unsupported --aspect-ratio "${value}". Supported: ${MEDIA_ASPECT_RATIOS.join(", ")}`);
  }
  if (flags.size !== undefined) {
    throw new Error("--aspect-ratio and --size cannot be used together; pass one or the other");
  }
  return normalized;
}

/**
 * Build the same validated request shape the gateway media routes use.
 * Local reference files are attached by value; no Muse workspace media ID
 * or gateway server is involved, so edits chain from the previous output.
 */
export function buildMediaRequest(kind, flags, prompt) {
  const referencePaths = [...(flags.image ?? []), ...(flags.reference ?? [])];
  const aspectRatio = parseAspectRatio(kind, flags);
  if (kind === "image") {
    if (flags.seconds !== undefined) throw new Error("--seconds is only supported by muse-app video");
    if (flags.voice !== undefined || flags.instructions !== undefined || flags.speed !== undefined) {
      throw new Error("--voice, --instructions and --speed are only supported by muse-app audio");
    }
    if (referencePaths.length > MEDIA_MAX_REFERENCES) {
      throw new Error(`At most ${MEDIA_MAX_REFERENCES} reference images are supported per request.`);
    }
    // A known output extension is the user's format choice, exactly as for
    // audio: `-o kdb.png` must ask Muse for PNG, not silently accept
    // whatever container comes back under a .png name.
    const outputExt = extname(String(flags.output ?? "")).slice(1).toLowerCase();
    const inferredFormat = ["png", "jpg", "jpeg", "webp"].includes(outputExt) ? outputExt : undefined;
    const request = parseImageGenerationRequest({
      prompt,
      model: flags.model,
      size: flags.size,
      output_format: flags.format ?? flags["output-format"] ?? inferredFormat,
    });
    return { ...request, aspectRatio, references: loadReferences(referencePaths) };
  }
  if (kind === "video") {
    if (flags.format !== undefined || flags["output-format"] !== undefined) {
      throw new Error("--format is only supported by muse-app image and muse-app audio");
    }
    if (flags.voice !== undefined || flags.instructions !== undefined || flags.speed !== undefined) {
      throw new Error("--voice, --instructions and --speed are only supported by muse-app audio");
    }
    if (referencePaths.length > 1) throw new Error("Videos accept at most one reference image.");
    const request = parseVideoRequest({
      body: { prompt, model: flags.model, size: flags.size, seconds: flags.seconds },
    });
    return { ...request, aspectRatio, references: loadReferences(referencePaths) };
  }
  if (kind === "audio") {
    if (flags.size !== undefined) throw new Error("--size is only supported by muse-app image and muse-app video");
    if (flags.seconds !== undefined) throw new Error("--seconds is only supported by muse-app video");
    if (referencePaths.length) throw new Error("Reference images are not supported by muse-app audio");
    const outputExt = extname(String(flags.output ?? "")).slice(1).toLowerCase();
    const inferredFormat = ["mp3", "opus", "aac", "flac", "wav", "pcm", "ogg", "m4a"].includes(outputExt) ? outputExt : undefined;
    return parseAudioSpeechRequest({
      input: prompt,
      model: flags.model,
      voice: flags.voice,
      instructions: flags.instructions,
      speed: flags.speed,
      response_format: flags.format ?? flags["output-format"] ?? inferredFormat,
    });
  }
  throw new Error(`Unsupported media kind ${JSON.stringify(kind)}`);
}

/** `-o -` pipes raw media bytes to stdout; guard the combinations that would corrupt or misdirect them. */
export function assertStdoutMediaOutput(output, { json = false, force = false, isTTY = false } = {}) {
  if (output !== "-") return false;
  if (json) throw new Error("-o - writes raw media bytes to stdout and cannot be combined with --json");
  if (force) throw new Error("--force cannot be combined with -o - (stdout)");
  if (isTTY) throw new Error("-o - writes raw media bytes; refusing to write binary to a terminal. Redirect stdout or pass -o <path>.");
  return true;
}

export function assertOutputAvailable(output, force = false) {
  if (!output || output === "-" || force) return;
  const target = resolve(String(output));
  if (existsSync(target)) {
    throw new Error(`${target} already exists; pass --force to overwrite it`);
  }
}

/** Write generated bytes atomically; refuse to overwrite unless forced. */
export function writeMediaAsset(asset, output, { force = false } = {}) {
  if (!asset?.data?.length) throw new Error("Muse returned empty generated media.");
  // Never write bytes under a known extension for a different container
  // (WebP bytes in kdb.png): correct the extension and return the real
  // path, so the printed path and --json metadata tell the truth.
  const target = correctedMediaOutput(resolve(String(output || asset.filename || "media-output")), asset);
  assertOutputAvailable(target, force);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    writeFileSync(tmp, asset.data, { mode: 0o644, flag: "wx" });
    if (force) {
      renameSync(tmp, target);
    } else {
      try {
        linkSync(tmp, target);
      } catch (e) {
        if (e?.code === "EEXIST") throw new Error(`${target} already exists; pass --force to overwrite it`);
        throw e;
      }
      unlinkSync(tmp);
    }
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already moved or never created */ }
    throw e;
  }
  return target;
}

const FORMAT_ALIASES = { jpeg: "jpg", mpeg: "mp3", wave: "wav", oga: "ogg" };
const KNOWN_MEDIA_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "webp", "gif", "bmp", "avif",
  "mp4", "mov", "webm", "mkv",
  "mp3", "mpeg", "wav", "wave", "ogg", "oga", "opus", "flac", "aac", "m4a", "pcm",
]);

function normalizedExtension(name) {
  const ext = extname(basename(String(name ?? ""))).slice(1).toLowerCase();
  return ext ? FORMAT_ALIASES[ext] ?? ext : "";
}

const MIME_EXTENSIONS = {
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
  "image/gif": "gif", "image/bmp": "bmp", "image/avif": "avif",
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav",
  "audio/ogg": "ogg", "audio/opus": "opus", "audio/flac": "flac",
  "audio/aac": "aac", "audio/mp4": "m4a",
};

function actualExtension(asset) {
  const fromFilename = normalizedExtension(asset?.filename);
  if (KNOWN_MEDIA_EXTENSIONS.has(fromFilename)) return fromFilename;
  return MIME_EXTENSIONS[String(asset?.mimeType ?? "").toLowerCase()] ?? "";
}

/**
 * The path the asset will actually be saved to: the requested output,
 * with its extension corrected when it names a known media format that
 * differs from the returned container. Unknown or missing extensions are
 * left exactly as requested.
 */
export function correctedMediaOutput(output, asset) {
  if (!output || output === "-") return output;
  const outputExt = normalizedExtension(output);
  const actualExt = actualExtension(asset);
  if (!KNOWN_MEDIA_EXTENSIONS.has(outputExt) || !actualExt || outputExt === actualExt) return output;
  const ext = extname(String(output));
  return `${String(output).slice(0, -ext.length)}.${actualExt}`;
}

/**
 * Format is a hint to the agent, so the returned container can differ from
 * the requested output filename even after the extension selects the hint.
 * The file is saved under the corrected extension (see
 * correctedMediaOutput); warn so nobody looks for the requested name.
 */
export function outputFormatWarning(output, asset, savedPath) {
  if (!output) return null;
  const outputExt = normalizedExtension(output);
  const actualExt = actualExtension(asset);
  if (!KNOWN_MEDIA_EXTENSIONS.has(outputExt) || !actualExt) return null;
  if (outputExt === actualExt) return null;
  const mime = asset?.mimeType ? ` (${asset.mimeType})` : "";
  const saved = savedPath ?? correctedMediaOutput(output, asset);
  return `warning: Muse returned .${actualExt}${mime} media instead of .${outputExt}; saved as ${saved} so the extension matches the actual format.`;
}

export function mediaMetadata(kind, asset, path) {
  const metadata = {
    kind,
    path,
    filename: basename(path),
    mimeType: asset.mimeType ?? null,
    bytes: asset.data.length,
  };
  if (asset.width) metadata.width = asset.width;
  if (asset.height) metadata.height = asset.height;
  if (asset.durationMs) {
    metadata.durationMs = asset.durationMs;
    metadata.seconds = Math.max(1, Math.round(asset.durationMs / 1000));
  }
  if (asset.label) metadata.label = asset.label;
  return metadata;
}
