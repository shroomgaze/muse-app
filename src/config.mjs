import { homedir } from "node:os";
import { join } from "node:path";

export const VERSION = "0.4.0";
export const MODEL_ALIASES = ["muse-chat", "muse", "muse-web", "muse-plain"];
export const DEFAULT_MODEL = "muse-chat";

export const HOME = homedir();
export const DATA_DIR = process.env.MUSE_APP_DATA_DIR?.trim()
  ? process.env.MUSE_APP_DATA_DIR.trim().replace(/^~/, HOME)
  : join(HOME, ".config", "muse-app");
export const COOKIE_FILE = join(DATA_DIR, "cookie.txt");
export const STATE_FILE = join(DATA_DIR, "state.json");
export const IDENTITY_FILE = join(DATA_DIR, "identity.json");
export const ERROR_LOG = join(DATA_DIR, "error.log");

export const MUSE_WEB = "https://muse.ai";
export const MUSE_API = "https://api.muse.ai";
export const NOISE_HOST = "hatch.metaaivm.com";
export const QUOTA_URL = "https://hatch-api.meta.ai/hatch/subscription";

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
