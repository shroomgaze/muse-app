import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { homedir, platform } from "node:os";
import { execFileSync } from "node:child_process";

const TARGETS = {
  pi: { command: "pi", installTarget: "pi" },
  opencode: { command: "opencode", installTarget: "opencode" },
  antigravity: { command: "agy", installTarget: "antigravity" },
};

function candidatePaths(command, env) {
  const pathDirs = String(env.PATH ?? "").split(delimiter).filter(Boolean);
  const extensions = platform() === "win32"
    ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
    : [""];
  const candidates = pathDirs.flatMap((dir) => extensions.map((ext) => join(dir, command + ext)));
  if (command === "opencode") {
    const home = env.HOME || env.USERPROFILE || homedir();
    candidates.push(...extensions.map((ext) => join(home, ".opencode", "bin", command + ext)));
  }
  return candidates;
}

function homeOf(env) { return env.HOME || env.USERPROFILE || homedir(); }

function jsonFile(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function piInstalled(home, cwd) {
  for (const path of [join(home, ".pi/agent/settings.json"), join(cwd, ".pi/settings.json")]) {
    const settings = jsonFile(path);
    if ((settings?.packages ?? []).some((source) => /(?:git:github\.com\/shroomgaze\/muse-app|muse-app\/extensions\/pi)/i.test(String(source)))) return true;
  }
  return false;
}

const OPENCODE_PLUGIN_RE = /(?:opencode-muse-app|muse-app[\\/]+extensions[\\/]+opencode)/;

function opencodeInstalled(home, env) {
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
  for (const path of [join(configHome, "opencode/opencode.json"), join(home, ".config/opencode/opencode.json")]) {
    const config = jsonFile(path);
    if (config?.providers?.["muse-app"]?.package) return true;
    if (Array.isArray(config?.plugins) && config.plugins.some((entry) => OPENCODE_PLUGIN_RE.test(String(entry)))) return true;
    if (Array.isArray(config?.plugin) && config.plugin.some((entry) => OPENCODE_PLUGIN_RE.test(String(entry)))) return true;
  }
  for (const path of [join(configHome, "opencode/opencode.jsonc"), join(home, ".config/opencode/opencode.jsonc")]) {
    try {
      const text = readFileSync(path, "utf8");
      if (/"muse-app"\s*:\s*\{[\s\S]{0,1500}?"package"\s*:/.test(text)) return true;
      if (/"plugins?"\s*:\s*\[[\s\S]{0,4000}?\]/.test(text) && OPENCODE_PLUGIN_RE.test(text)) return true;
    } catch {}
  }
  return false;
}

function antigravityInstalled(env) {
  const command = candidatePaths("agy", env).find((candidate) => {
    try { accessSync(realpathSync(candidate), constants.X_OK); return true; } catch { return false; }
  });
  if (!command) return false;
  try {
    const output = execFileSync(command, ["plugin", "list", "--json"], { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] });
    const plugins = JSON.parse(output);
    return Array.isArray(plugins) && plugins.some((plugin) => /agy-muse-app|shroomgaze\/muse-app/i.test(JSON.stringify(plugin)));
  } catch { return false; }
}

function integrationInstalled(name, home, env, cwd) {
  if (name === "pi") return piInstalled(home, cwd);
  if (name === "opencode") return opencodeInstalled(home, env);
  if (name === "antigravity") return antigravityInstalled(env);
  return false;
}

export function inspectIntegration(name, { env = process.env, cwd = process.cwd() } = {}) {
  const target = TARGETS[name];
  if (!target) throw new Error(`Unknown integration ${JSON.stringify(name)}.`);
  const home = homeOf(env);
  for (const candidate of candidatePaths(target.command, env)) {
    try {
      const path = realpathSync(candidate);
      const stat = statSync(path);
      if (!stat.isFile()) continue;
      accessSync(path, constants.X_OK);
      return { id: name, command: target.command, found: true, safe: isAbsolute(path), path, installed: integrationInstalled(name, home, env, cwd) };
    } catch {}
  }
  return { id: name, command: target.command, found: false, safe: false, path: null, installed: false };
}

export function inspectIntegrations(opts) {
  return Object.keys(TARGETS).map((name) => inspectIntegration(name, opts));
}

export async function installIntegration(name, opts = {}) {
  if (!TARGETS[name]) throw new Error(`Unknown integration ${JSON.stringify(name)}.`);
  const { runInstall } = await import("./install.mjs");
  return runInstall(TARGETS[name].installTarget, {
    ...opts,
    home: opts.home ?? homedir(),
  });
}
