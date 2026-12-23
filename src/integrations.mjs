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

const PI_PACKAGE_RE = /^(?:npm:pi-muse-app(?:@\S+)?|git:github\.com\/shroomgaze\/muse-app(?:#\S+)?|.*muse-app[\\/]extensions[\\/]pi)$/i;
const OPENCODE_PLUGIN_RE = /(?:opencode-muse-app|muse-app[\\/]+extensions[\\/]+opencode)/;

function piEntries(home, cwd) {
  const entries = [];
  const seen = new Set();
  for (const [path, local] of [[join(home, ".pi/agent/settings.json"), false], [join(cwd, ".pi/settings.json"), true]]) {
    const settings = jsonFile(path);
    for (const source of settings?.packages ?? []) {
      if (!PI_PACKAGE_RE.test(String(source))) continue;
      const entry = { source: String(source), local };
      const key = `${local}:${entry.source}`;
      if (!seen.has(key)) { seen.add(key); entries.push(entry); }
    }
  }
  return entries;
}

function piSources(home, cwd) {
  return [...new Set(piEntries(home, cwd).map((entry) => entry.source))];
}

function piInstalled(home, cwd) {
  return piSources(home, cwd).length > 0;
}

function opencodeSources(home, env) {
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
  const sources = [];
  for (const path of [join(configHome, "opencode/opencode.json"), join(home, ".config/opencode/opencode.json")]) {
    const config = jsonFile(path);
    if (config?.providers?.["muse-app"]?.package) sources.push(String(config.providers["muse-app"].package));
    for (const entry of [...(config?.plugins ?? []), ...(config?.plugin ?? [])]) {
      if (OPENCODE_PLUGIN_RE.test(String(entry))) sources.push(String(entry));
    }
  }
  for (const path of [join(configHome, "opencode/opencode.jsonc"), join(home, ".config/opencode/opencode.jsonc")]) {
    try {
      const text = readFileSync(path, "utf8");
      if (/"muse-app"\s*:\s*\{[\s\S]{0,1500}?"package"\s*:/.test(text)) sources.push("legacy-provider-config");
      if (/"plugins?"\s*:\s*\[[\s\S]{0,4000}?\]/.test(text) && OPENCODE_PLUGIN_RE.test(text)) {
        for (const match of text.matchAll(/"((?:opencode-muse-app|[^"\n]*muse-app[\\/]extensions[\\/]opencode)[^"\n]*)"/g)) sources.push(match[1]);
      }
    } catch {}
  }
  return [...new Set(sources)];
}

function opencodeInstalled(home, env) {
  return opencodeSources(home, env).length > 0;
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
      const installed = integrationInstalled(name, home, env, cwd);
      const rawSource = name === "pi" ? piSources(home, cwd)[0] : name === "opencode" ? opencodeSources(home, env)[0] : installed ? "agy-muse-app" : null;
      const installSource = rawSource === "legacy-provider-config" ? "legacy provider config" : (rawSource ?? null);
      return { id: name, command: target.command, found: true, safe: isAbsolute(path), path, installed, installSource };
    } catch {}
  }
  return { id: name, command: target.command, found: false, safe: false, path: null, installed: false, installSource: null };
}

export function inspectIntegrations(opts) {
  return Object.keys(TARGETS).map((name) => inspectIntegration(name, opts));
}

function runPackageCommand(command, args, { spawnFn = execFileSync, cwd } = {}) {
  if (spawnFn === execFileSync) {
    return execFileSync(command, args, { cwd, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
  }
  return new Promise((resolve, reject) => {
    const child = spawnFn(command, args, { cwd, stdio: "inherit" });
    child.on("error", (error) => reject(error));
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(`${command} ${args.join(" ")} exited with ${code}`)));
  });
}

export async function installIntegration(name, opts = {}) {
  if (!TARGETS[name]) throw new Error(`Unknown integration ${JSON.stringify(name)}.`);
  const { runInstall } = await import("./install.mjs");
  return runInstall(TARGETS[name].installTarget, {
    ...opts,
    home: opts.home ?? homedir(),
  });
}

export async function uninstallIntegration(name, { env = process.env, cwd = process.cwd(), spawnFn = execFileSync } = {}) {
  if (!TARGETS[name]) throw new Error(`Unknown integration ${JSON.stringify(name)}.`);
  const home = homeOf(env);
  const commands = [];
  if (name === "pi") {
    for (const entry of piEntries(home, cwd)) {
      commands.push({ command: "pi", args: ["remove", entry.source, ...(entry.local ? ["-l"] : [])] });
    }
  } else if (name === "opencode") {
    const sources = opencodeSources(home, env);
    const removable = sources.filter((source) => source !== "legacy-provider-config");
    if (!removable.length && sources.length) {
      throw new Error("OpenCode uses a legacy muse-app provider config. Remove providers.muse-app from your OpenCode config manually.");
    }
    for (const source of removable) commands.push({ command: "opencode", args: ["plugin", "remove", source] });
  } else {
    if (antigravityInstalled(env)) commands.push({ command: "agy", args: ["plugin", "uninstall", "agy-muse-app"] });
  }
  if (!commands.length) return { removed: false, id: name };
  for (const { command, args } of commands) await runPackageCommand(command, args, { spawnFn, cwd });
  const last = commands[commands.length - 1];
  return { removed: true, id: name, command: last.command, args: last.args, commands };
}
