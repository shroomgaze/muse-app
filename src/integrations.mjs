import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { homedir, platform } from "node:os";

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

export function inspectIntegration(name, { env = process.env } = {}) {
  const target = TARGETS[name];
  if (!target) throw new Error(`Unknown integration ${JSON.stringify(name)}.`);
  for (const candidate of candidatePaths(target.command, env)) {
    try {
      const path = realpathSync(candidate);
      const stat = statSync(path);
      if (!stat.isFile()) continue;
      accessSync(path, constants.X_OK);
      return { id: name, command: target.command, found: true, safe: isAbsolute(path), path };
    } catch {}
  }
  return { id: name, command: target.command, found: false, safe: false, path: null };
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
