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
// Advertised limits are a conservative client budget by default, not a
// claimed upstream maximum: clients compact against 256k and reserve 32k
// for output, so compaction stays client-side. Overflow archiving is
// only a fallback for clients that do not compact (see
// overflowThresholdChars). Users running overflow-backed long sessions
// can raise the advertised window with the modelContextWindow setting
// (dashboard, up to 1,048,576) instead of patching this file.
export const DEFAULT_MODEL_CONTEXT_WINDOW = 256_000;
export const MODEL_CONTEXT_WINDOW = DEFAULT_MODEL_CONTEXT_WINDOW;
export const MODEL_MAX_OUTPUT_TOKENS = 32_768;

/** Advertised context window: modelContextWindow setting > default. */
export function modelContextWindow() {
  const value = configNum("modelContextWindow", DEFAULT_MODEL_CONTEXT_WINDOW);
  return Number.isInteger(value) && value >= 8_192 && value <= 1_048_576
    ? value
    : DEFAULT_MODEL_CONTEXT_WINDOW;
}
// Muse has no thinking-level knob: effort is decided server-side per turn
// and reasoning_effort is ignored here. Advertise a single effort so
// clients register the model as reasoning-capable (which is what makes
// them render reasoning_content progress) without offering a fake
// low/medium/high choice.
export const MODEL_REASONING_EFFORTS = ["medium"];
// The reasoningStatus DB setting (default on) streams Muse activity as
// reasoning_content; off also stops advertising reasoning efforts.
export function reasoningEnabled() { return configBool("reasoningStatus", true); }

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
 * Behavior settings live here only; env is bootstrap/deployment only
 * (data dir, host/port, injected secrets, debug).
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

export function configNum(key, fallback) {
  const value = loadUnifiedConfig()[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function configBool(key, fallback = false) {
  const value = loadUnifiedConfig()[key];
  return typeof value === "boolean" ? value : fallback;
}

/** Side chats are deleted by default; keepThreads setting opts out. */
export function shouldDeleteThreads() {
  return !configBool("keepThreads", false);
}

/** Options for the shared-core completeChat engine (DB setting > default). */
export function coreEnvOptions() {
  return {
    timeoutMs: configNum("replyTimeoutSeconds", 240) * 1000,
    maxPromptChars: configNum("maxPromptChars", 1_000_000),
    overflowThresholdChars: configNum("overflowThresholdChars", 900_000),
    overflowKeepRecentChars: configNum("overflowKeepRecentChars", 120_000),
    inlineFileMaxBytes: configNum("inlineFileMaxBytes", 9 * 1024 * 1024),
    statusDelayMs: configNum("statusDelayMs", 2_500),
    oneshotTtlMs: configNum("oneshotTtlMs", 60_000),
  };
}
