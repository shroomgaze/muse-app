import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { homedir, platform } from "node:os";
import { execFileSync } from "node:child_process";
import { compareVersions, parseVersion, resolveUpdateChannel } from "./update.mjs";

const TARGETS = {
  pi: { command: "pi", installTarget: "pi", packageName: "pi-muse-app" },
  opencode: { command: "opencode", installTarget: "opencode", packageName: "opencode-muse-app" },
  antigravity: { command: "agy", installTarget: "antigravity", packageName: "agy-muse-app" },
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


function validVersion(value) {
  if (typeof value !== "string") return null;
  const version = value.trim().replace(/^v/, "");
  return parseVersion(version) ? version : null;
}

function manifestVersion(dir, packageName) {
  for (const file of ["package.json", "plugin.json"]) {
    const manifest = jsonFile(join(dir, file));
    if (manifest && (!manifest.name || manifest.name === packageName)) {
      const version = validVersion(manifest.version);
      if (version) return version;
    }
  }
  return null;
}

// Classify how an integration was installed. Only npm (Pi/OpenCode) and the
// Antigravity bundle can be updated in place; local paths, git sources and
// the legacy OpenCode provider config update with muse-app / by hand, so
// offering an Update button for them would silently change the source.
function specInfo(source, packageName) {
  if (!source) return { kind: null, pinnedVersion: null, localPath: null, channel: null };
  if (source === "legacy-provider-config") return { kind: "legacy", pinnedVersion: null, localPath: null, channel: null };
  if (/^git:/i.test(source)) return { kind: "git", pinnedVersion: null, localPath: null, channel: null };
  const localPath = source.replace(/^file:\/\//, "");
  if (/muse-app[\/]extensions[\/](pi|opencode)/.test(source) && (/^[\/.~]/.test(localPath) || /^[a-zA-Z]:/.test(localPath))) {
    return { kind: "local", pinnedVersion: null, localPath, channel: null };
  }
  const match = new RegExp(`^(?:npm:)?${packageName}(?:@(.+))?$`).exec(source);
  if (match) {
    // The install spec's own dist-tag is the channel this copy tracks
    // (npm:pi-muse-app@dev stays on dev even when the gateway is latest).
    // A pinned version or unknown tag has no channel; callers fall back.
    const tag = String(match[1] ?? "").trim().toLowerCase();
    const channel = tag === "dev" || tag === "next" ? "dev" : tag === "latest" || tag === "stable" ? "latest" : null;
    return { kind: "npm", pinnedVersion: validVersion(match[1]), localPath: null, channel };
  }
  if (source.includes(packageName)) return { kind: "npm", pinnedVersion: null, localPath: null, channel: null };
  return { kind: null, pinnedVersion: null, localPath: null, channel: null };
}

function firstVersion(dirs, packageName) {
  for (const dir of dirs) {
    const version = manifestVersion(dir, packageName);
    if (version) return version;
  }
  return null;
}

function piInstalledVersion(home, cwd, source) {
  const info = specInfo(source, "pi-muse-app");
  if (info.localPath) return manifestVersion(info.localPath, "pi-muse-app");
  return firstVersion([
    join(home, ".pi/agent/npm/node_modules/pi-muse-app"),
    join(cwd, ".pi/npm/node_modules/pi-muse-app"),
    join(home, ".pi/npm/node_modules/pi-muse-app"),
  ], "pi-muse-app") ?? info.pinnedVersion;
}

function opencodeCacheVersion(home, env, source) {
  const cacheHome = env.XDG_CACHE_HOME || join(home, ".cache");
  const npmCache = join(cacheHome, "opencode/npm");
  let specDirs = [];
  try {
    specDirs = readdirSync(npmCache)
      .filter((name) => name === "opencode-muse-app" || name.startsWith("opencode-muse-app@"))
      // Prefer the cache for the configured spec (e.g. @dev), then the rest.
      .sort((a, b) => (b === source) - (a === source));
  } catch { return null; }
  const candidates = [];
  for (const specDir of specDirs) {
    let entries = [];
    try { entries = readdirSync(join(npmCache, specDir)); } catch { continue; }
    for (const entry of entries) {
      const dir = join(npmCache, specDir, entry, "node_modules/opencode-muse-app");
      const version = manifestVersion(dir, "opencode-muse-app");
      if (!version) continue;
      let mtime = 0;
      try { mtime = statSync(dir).mtimeMs; } catch {}
      candidates.push({ version, mtime, exact: specDir === source });
    }
  }
  // OpenCode keeps older cache generations around; the newest is the one it loads.
  candidates.sort((a, b) => (b.exact - a.exact) || (b.mtime - a.mtime));
  return candidates[0]?.version ?? null;
}

function opencodeInstalledVersion(home, env, source) {
  const info = specInfo(source, "opencode-muse-app");
  if (info.localPath) return manifestVersion(info.localPath, "opencode-muse-app");
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
  return firstVersion([
    join(configHome, "opencode/node_modules/opencode-muse-app"),
    join(home, ".config/opencode/node_modules/opencode-muse-app"),
  ], "opencode-muse-app") ?? opencodeCacheVersion(home, env, source) ?? info.pinnedVersion;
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

function antigravityPlugin(env) {
  const command = candidatePaths("agy", env).find((candidate) => {
    try { accessSync(realpathSync(candidate), constants.X_OK); return true; } catch { return false; }
  });
  if (!command) return null;
  try {
    const output = execFileSync(command, ["plugin", "list", "--json"], { encoding: "utf8", timeout: 2500, stdio: ["ignore", "pipe", "ignore"] });
    const plugins = JSON.parse(output);
    if (!Array.isArray(plugins)) return null;
    return plugins.find((plugin) => /agy-muse-app|shroomgaze\/muse-app/i.test(JSON.stringify(plugin))) ?? null;
  } catch { return null; }
}

function antigravityInstalled(env) {
  return Boolean(antigravityPlugin(env));
}

// The bundle's MCP runtime channel lives in its installed mcp_config.json
// (muse-app patches it at install time; a direct `agy plugin install`
// leaves the repo default, @latest). Reading it back lets updates
// preserve the channel the copy already tracks.
function antigravityMcpChannel(pluginPath) {
  if (typeof pluginPath !== "string") return null;
  const args = jsonFile(join(pluginPath, "mcp_config.json"))?.mcpServers?.muse?.args;
  if (!Array.isArray(args)) return null;
  const spec = args.find((arg) => typeof arg === "string" && arg.startsWith("mcp-muse-app@"));
  const tag = spec?.slice("mcp-muse-app@".length).trim().toLowerCase();
  return tag === "dev" || tag === "next" ? "dev" : tag === "latest" || tag === "stable" ? "latest" : null;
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
  const base = {
    id: name, command: target.command, packageName: target.packageName,
    installedVersion: null, installKind: null, installChannel: null, canUpdate: false,
    latestVersion: null, channel: null, updateAvailable: false,
  };
  for (const candidate of candidatePaths(target.command, env)) {
    try {
      const path = realpathSync(candidate);
      const stat = statSync(path);
      if (!stat.isFile()) continue;
      accessSync(path, constants.X_OK);
      let installed = false, rawSource = null, installedVersion = null, installKind = null, installChannel = null;
      if (name === "pi") {
        rawSource = piSources(home, cwd)[0] ?? null;
        installed = Boolean(rawSource);
        if (installed) {
          const info = specInfo(rawSource, target.packageName);
          installKind = info.kind;
          installChannel = info.channel;
          installedVersion = piInstalledVersion(home, cwd, rawSource);
        }
      } else if (name === "opencode") {
        rawSource = opencodeSources(home, env)[0] ?? null;
        installed = Boolean(rawSource);
        if (installed) {
          const info = specInfo(rawSource, target.packageName);
          installKind = info.kind;
          installChannel = info.channel;
          installedVersion = opencodeInstalledVersion(home, env, rawSource);
        }
      } else {
        const plugin = antigravityPlugin(env);
        installed = Boolean(plugin);
        if (installed) {
          rawSource = "agy-muse-app";
          installKind = "bundle";
          installChannel = antigravityMcpChannel(plugin.path);
          installedVersion = validVersion(plugin.version)
            ?? (typeof plugin.path === "string" ? manifestVersion(plugin.path, target.packageName) : null);
        }
      }
      const installSource = rawSource === "legacy-provider-config" ? "legacy provider config" : rawSource;
      return {
        ...base, found: true, safe: isAbsolute(path), path, installed, installSource,
        installedVersion, installKind, installChannel,
        canUpdate: installed && (installKind === "npm" || installKind === "bundle"),
      };
    } catch {}
  }
  return { ...base, found: false, safe: false, path: null, installed: false, installSource: null };
}

/**
 * Annotate integrations with the channel version. All packages are
 * version-synced and published together, so the main muse-app channel
 * version is the extension channel version too (same proxy the OpenCode
 * update notice already uses). Local/git/legacy installs never get an
 * update offer: they refresh with muse-app itself or by hand.
 */
export function withIntegrationUpdates(integrations, { latestVersion = null, channel = null, versions = null, currentVersion = null } = {}) {
  // Each copy is compared against its own channel: the dist-tag in its
  // install spec when it has one (@dev stays on dev), else the gateway
  // channel. `versions` maps channel -> version; latestVersion/channel
  // remain as the single-channel shorthand.
  const byChannel = { ...(versions ?? {}) };
  if (channel && latestVersion && !(channel in byChannel)) byChannel[channel] = latestVersion;
  // The Antigravity bundle is installed from repo main rather than npm, and
  // main is bumped at release prep before latest moves. Compare it against the
  // newest version any checked channel or the running gateway knows, so a dev
  // first release doesn't hide its update behind a stale latest tag.
  let bundleLatest = validVersion(currentVersion);
  for (const value of Object.values(byChannel).map(validVersion).filter(Boolean)) {
    if (!bundleLatest || compareVersions(value, bundleLatest) > 0) bundleLatest = value;
  }
  if (!channel) {
    const fallback = validVersion(latestVersion);
    if (fallback && (!bundleLatest || compareVersions(fallback, bundleLatest) > 0)) bundleLatest = fallback;
  }
  return integrations.map((integration) => {
    const ownChannel = integration.installChannel ?? channel;
    const latest = integration.installKind === "bundle"
      ? bundleLatest
      : validVersion(ownChannel ? byChannel[ownChannel] : latestVersion);
    const updateAvailable = Boolean(
      integration.canUpdate && integration.installedVersion && latest
      && compareVersions(latest, integration.installedVersion) > 0,
    );
    return {
      ...integration,
      latestVersion: integration.installed ? latest : null,
      channel: integration.installed ? ownChannel : null,
      updateAvailable,
    };
  });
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
  const { env = process.env, cwd, ...installOpts } = opts;
  return runInstall(TARGETS[name].installTarget, {
    ...installOpts,
    env,
    cwd,
    channel: installOpts.channel ?? resolveUpdateChannel({ env }),
    home: installOpts.home ?? env.HOME ?? env.USERPROFILE ?? homedir(),
  });
}

/** Update an installed integration in place by reinstalling the channel build. */
export async function updateIntegration(name, opts = {}) {
  if (!TARGETS[name]) throw new Error(`Unknown integration ${JSON.stringify(name)}.`);
  const integration = inspectIntegration(name, opts);
  if (!integration.installed) throw new Error(`${name} integration is not installed.`);
  if (!integration.canUpdate) {
    throw new Error(`${name} integration was installed from ${integration.installKind ?? "an unknown source"} and cannot be updated here. It refreshes with muse-app, or reinstall it from npm.`);
  }
  // Update on the channel the copy already tracks; only a copy with no
  // dist-tag of its own follows the gateway channel.
  const channel = opts.channel ?? integration.installChannel ?? resolveUpdateChannel({ env: opts.env ?? process.env });
  if (name === "opencode" && integration.installKind === "npm") {
    // `opencode plugin add` no-ops when the plugin is already configured
    // ("already configured", exit 0, cached build untouched), and
    // `opencode plugin update` currently fails its own inspect step, so
    // an update has to remove the configured entry first, then re-add it
    // to fetch the channel build fresh. Remove+add alone still reuses the
    // cached generation while the background service runs, so the plugin's
    // npm cache entries go too; the re-add then fetches the channel build.
    const env = opts.env ?? process.env;
    const home = opts.home ?? homeOf(env);
    const sources = opencodeSources(home, env).filter((source) => source !== "legacy-provider-config");
    for (const source of sources) {
      await runPackageCommand("opencode", ["plugin", "remove", source], { spawnFn: opts.spawnFn, cwd: opts.cwd });
    }
    const npmCache = join(env.XDG_CACHE_HOME || join(home, ".cache"), "opencode/npm");
    for (const spec of new Set([...sources, `opencode-muse-app@${channel}`])) {
      if (/^opencode-muse-app(@[\w.-]+)?$/.test(spec)) rmSync(join(npmCache, spec), { recursive: true, force: true });
    }
  }
  await installIntegration(name, { ...opts, channel });
  const after = inspectIntegration(name, opts);
  if (integration.installedVersion && after.installedVersion
    && compareVersions(after.installedVersion, integration.installedVersion) <= 0) {
    throw new Error(`${name} update did not change the installed version (still v${after.installedVersion}); the package manager may have used stale registry metadata. Try again in a few minutes.`);
  }
  return { updated: true, id: name, channel, fromVersion: integration.installedVersion, toVersion: after.installedVersion ?? null };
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
