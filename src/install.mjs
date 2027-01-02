import { execFileSync, spawn } from "node:child_process";
import { done, step as progressStep } from "./progress.mjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "./config.mjs";
import { resolveUpdateChannel } from "./update.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "github.com/shroomgaze/muse-app";

export const INSTALL_TARGETS = ["pi", "opencode", "antigravity", "mcp"];

/** What `muse-app install <target>` will do, without doing it. */
export function planInstall(target, { root = ROOT, local = false, home = homedir(), channel = null, env = process.env, current = VERSION } = {}) {
  // Match `muse-app update`: an explicit channel wins, then
  // MUSE_APP_UPDATE_CHANNEL, then a dev prerelease version stays on dev.
  // Defaulting to latest here would skew a dev CLI against a stable plugin.
  try { channel = resolveUpdateChannel({ channel, env, current }); }
  catch { throw new Error(`Unknown install channel ${JSON.stringify(channel ?? env?.MUSE_APP_UPDATE_CHANNEL)}. Use latest or dev.`); }
  switch (target) {
    case "pi":
      return {
        steps: [{ cmd: "pi", args: ["install", local ? join(root, "extensions/pi") : `npm:pi-muse-app@${channel}`] }],
        notes: ["Pi shares muse-app's SQLite account database and imports a signed-in local browser session automatically on first use. If no browser login is found, run `/login` in Pi (or `muse-app login`), then pick `muse-app/muse-spark-1.3` in Pi."],
      };
    case "antigravity":
    case "agy":
      return {
        steps: [{ cmd: "agy", args: ["plugin", "install", local ? join(root, "extensions/antigravity") : `https://${REPO}/tree/main/extensions/antigravity`] }],
        channel,
        notes: [
          "Then delegate to the muse-worker subagent, or call ask_muse directly.",
          `muse-app sets the installed bundle's MCP server to mcp-muse-app@${channel}, matching this CLI's channel.`,
        ],
      };
    case "opencode":
      return {
        steps: [{ cmd: "opencode", args: ["plugin", "add", local ? join(root, "extensions/opencode") : `opencode-muse-app@${channel}`] }],
        notes: [
          "Restart OpenCode to load the plugin.",
          "Select `muse-app/muse-spark-1.3` in OpenCode. A signed-in local browser session is imported automatically on first use; otherwise run `muse-app login` or import a browser session in the dashboard.",
        ],
      };
    case "mcp":
      return {
        steps: [],
        snippet: JSON.stringify({ mcpServers: { "muse-app": { command: "npx", args: ["-y", `muse-app@${channel}`, "mcp"] } } }, null, 2),
        notes: ["Add this to your MCP host config. Tools: ask_muse, muse_quota."],
      };
    default:
      throw new Error(`Unknown install target ${JSON.stringify(target)}. Use: ${INSTALL_TARGETS.join(", ")}.`);
  }
}

function runStep({ cmd, args }, spawnFn, env) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(cmd, args, { stdio: "inherit", env });
    child.on("error", (e) => reject(new Error(e.code === "ENOENT" ? `${cmd} not found on PATH — install ${cmd} first, or run manually: ${cmd} ${args.join(" ")}` : e.message)));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(" ")} exited with ${code}`))));
  });
}

/** Merge the provider into an OpenCode JSON config; returns what happened. */
export function writeOpenCodeConfig(plan) {
  const jsonc = plan.configPath.replace(/\.json$/, ".jsonc");
  if (existsSync(jsonc)) return { action: "snippet", path: jsonc };
  let existing = {};
  if (existsSync(plan.configPath)) {
    try { existing = JSON.parse(readFileSync(plan.configPath, "utf8")); }
    catch { return { action: "snippet", path: plan.configPath }; }
  }
  existing.$schema ??= "https://opencode.ai/config.json";
  if (plan.config.plugins) {
    const current = Array.isArray(existing.plugins) ? existing.plugins : [];
    existing.plugins = [...new Set([...current, ...plan.config.plugins])];
  }
  if (plan.config.providers) {
    existing.providers = { ...(existing.providers ?? {}), ...plan.config.providers };
  }
  mkdirSync(dirname(plan.configPath), { recursive: true });
  writeFileSync(plan.configPath, JSON.stringify(existing, null, 2) + "\n");
  return { action: "written", path: plan.configPath };
}

/**
 * Point the installed Antigravity bundle's MCP server at a channel. The
 * bundle in the repo defaults to mcp-muse-app@latest (direct
 * `agy plugin install` has no channel input), so installing through
 * muse-app patches the installed copy's mcp_config.json instead of
 * silently skewing a dev CLI against a stable MCP runtime.
 */
export function patchAntigravityMcpConfig(pluginPath, channel) {
  const configPath = join(pluginPath, "mcp_config.json");
  let config;
  try { config = JSON.parse(readFileSync(configPath, "utf8")); }
  catch { throw new Error(`Could not read the installed Antigravity bundle config at ${configPath}, so its MCP server channel was not set to ${channel}.`); }
  if (!config?.mcpServers?.muse) throw new Error(`The installed Antigravity bundle config at ${configPath} has no muse MCP server entry, so its channel was not set to ${channel}.`);
  const spec = `mcp-muse-app@${channel}`;
  const args = Array.isArray(config.mcpServers.muse.args) ? config.mcpServers.muse.args : [];
  config.mcpServers.muse.args = args.some((arg) => typeof arg === "string" && arg.startsWith("mcp-muse-app@"))
    ? args.map((arg) => (typeof arg === "string" && arg.startsWith("mcp-muse-app@") ? spec : arg))
    : ["-y", spec];
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  return configPath;
}

function antigravityPluginPath(env, listPlugins) {
  try {
    const plugins = listPlugins
      ? listPlugins()
      : JSON.parse(execFileSync("agy", ["plugin", "list", "--json"], { env, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }));
    const plugin = Array.isArray(plugins)
      ? plugins.find((entry) => entry?.name === "agy-muse-app" || /shroomgaze\/muse-app/i.test(JSON.stringify(entry)))
      : null;
    return typeof plugin?.path === "string" ? plugin.path : null;
  } catch { return null; }
}

export async function runInstall(target, { dryRun = false, log = console.log, spawnFn = spawn, env = process.env, listAntigravityPlugins = null, ...opts } = {}) {
  const plan = planInstall(target, { env, ...opts });
  // A just-published tag can still sit behind a stale npm packument cache;
  // nested package-manager commands then resolve the old version and exit 0.
  const stepEnv = { ...env, npm_config_prefer_online: "true" };
  for (const step of plan.steps) {
    log(`$ ${step.cmd} ${step.args.join(" ")}`);
    if (!dryRun) {
      if (log === console.log) await progressStep(`Installing for ${target}`, () => runStep(step, spawnFn, stepEnv));
      else await runStep(step, spawnFn, stepEnv);
    }
  }
  if ((target === "antigravity" || target === "agy") && plan.channel) {
    if (dryRun) {
      log(`Would set the Antigravity bundle's MCP server to mcp-muse-app@${plan.channel} after install.`);
    } else {
      const pluginPath = antigravityPluginPath(env, listAntigravityPlugins);
      if (!pluginPath) {
        throw new Error(`Antigravity bundle installed, but its plugin directory could not be located via \`agy plugin list --json\`, so its MCP server channel was not set. Edit the bundle's mcp_config.json args to mcp-muse-app@${plan.channel} manually.`);
      }
      const configPath = patchAntigravityMcpConfig(pluginPath, plan.channel);
      log(`Set Antigravity MCP server to mcp-muse-app@${plan.channel} (${configPath}).`);
    }
  }
  if (plan.config) {
    if (dryRun) log(`Would merge provider into ${plan.configPath}:\n${JSON.stringify(plan.config, null, 2)}`);
    else {
      const result = writeOpenCodeConfig(plan);
      if (result.action === "written") { if (log === console.log) done(`Added Muse App plugin to ${result.path}`); else log(`Added Muse App plugin to ${result.path}`); }
      else log(`Existing config at ${result.path} is not plain JSON; merge this manually:\n${JSON.stringify(plan.config, null, 2)}`);
    }
  }
  if (plan.snippet) log(plan.snippet);
  for (const note of plan.notes) log(note);
  return plan;
}
