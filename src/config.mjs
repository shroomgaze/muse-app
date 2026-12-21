import { readFileSync } from "node:fs";
import { getSettings, openDb } from "./db.mjs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Load MUSE_APP_*/MUSE_COOKIE settings from a .env file (cwd first, then the
// package root) so `cp .env.example .env` works as users expect. Real
// environment variables always win; other keys are ignored. Set
// MUSE_APP_NO_ENV_FILE=1 to disable.
function loadDotEnv() {
  if (process.env.MUSE_APP_NO_ENV_FILE === "1" || process.env.NODE_TEST_CONTEXT) return;
  const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  for (const file of [join(process.cwd(), ".env"), join(packageRoot, ".env")]) {
    let text;
    try { text = readFileSync(file, "utf8"); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?(MUSE_APP_[A-Z0-9_]+|MUSE_COOKIE)\s*=\s*(.*?)\s*$/.exec(line);
      if (!m || process.env[m[1]] !== undefined) continue;
      let value = m[2];
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      process.env[m[1]] = value;
    }
  }
}
loadDotEnv();

export { VERSION, MUSE_WEB, MUSE_API, NOISE_HOST, QUOTA_URL } from "./core/constants.mjs";
export const DEFAULT_MODEL = "muse-spark-1.3";
export const MODEL_NAME = "Muse Spark 1.3";
export const MODEL_INPUT_MODALITIES = ["text", "image", "audio", "video", "pdf"];
export const MODEL_CONTEXT_WINDOW = 1_048_576;
export const MODEL_MAX_OUTPUT_TOKENS = 131_072;
// Muse has no thinking-level knob: effort is decided server-side per turn
// and reasoning_effort is ignored here. Advertise a single effort so
// clients register the model as reasoning-capable (which is what makes
// them render reasoning_content progress) without offering a fake
// low/medium/high choice.
export const MODEL_REASONING_EFFORTS = ["medium"];
// MUSE_APP_REASONING=off stops streaming Muse activity as reasoning_content
// and stops advertising reasoning efforts; default "status" keeps progress.
export function reasoningEnabled() {
  return !["off", "false", "0", "none"].includes(String(process.env.MUSE_APP_REASONING ?? "status").trim().toLowerCase());
}

export const HOME = homedir();
export const DATA_DIR = process.env.MUSE_APP_DATA_DIR?.trim()
  ? process.env.MUSE_APP_DATA_DIR.trim().replace(/^~/, HOME)
  : join(HOME, ".config", "muse-app");
export const COOKIE_FILE = join(DATA_DIR, "cookie.txt");
export const STATE_FILE = join(DATA_DIR, "state.json");
export const IDENTITY_FILE = join(DATA_DIR, "identity.json");
export const ERROR_LOG = join(DATA_DIR, "error.log");

export const numEnv = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};
export const boolEnv = (name, fallback = false) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return !["0", "false", "off", "no"].includes(raw.trim().toLowerCase());
};

/** Unified settings shared by every frontend, stored in SQLite
 * (DATA_DIR/muse-app.db, editable in the admin dashboard).
 * Environment variables win over settings; settings win over defaults.
 * Passing a file path reads legacy JSON instead (tests/migration). */
export const CONFIG_FILE = join(DATA_DIR, "config.json");
export function loadUnifiedConfig(file) {
  if (file) {
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      return data && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch { return {}; }
  }
  try { return getSettings(openDb(DATA_DIR)); } catch { return {}; }
}

export function configNum(envName, key, fallback) {
  if (process.env[envName] !== undefined && process.env[envName] !== "") return numEnv(envName, fallback);
  const value = loadUnifiedConfig()[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function configBool(envName, key, fallback = false) {
  if (process.env[envName] !== undefined && process.env[envName] !== "") return boolEnv(envName, fallback);
  const value = loadUnifiedConfig()[key];
  return typeof value === "boolean" ? value : fallback;
}

/** Side chats are deleted by default; MUSE_APP_KEEP_THREADS=1 opts out. */
export function shouldDeleteThreads() {
  return !configBool("MUSE_APP_KEEP_THREADS", "keepThreads", false);
}

/** Options for the shared-core completeChat engine (env > config > default). */
export function coreEnvOptions() {
  return {
    timeoutMs: configNum("MUSE_APP_REPLY_TIMEOUT", "replyTimeoutSeconds", 240) * 1000,
    maxPromptChars: configNum("MUSE_APP_MAX_PROMPT_CHARS", "maxPromptChars", 180_000),
    inlineFileMaxBytes: configNum("MUSE_APP_INLINE_FILE_MAX_BYTES", "inlineFileMaxBytes", 9 * 1024 * 1024),
    statusDelayMs: configNum("MUSE_APP_STATUS_DELAY_MS", "statusDelayMs", 2_500),
    oneshotTtlMs: configNum("MUSE_APP_ONESHOT_TTL_MS", "oneshotTtlMs", 60_000),
  };
}
