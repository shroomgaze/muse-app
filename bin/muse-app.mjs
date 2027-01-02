#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { accessTokenFor, fetchVms } from "../src/core/auth.mjs";
import { AccountPool, loadAccounts } from "../src/accounts.mjs";
import { clearSavedCookie, findCookie, parseCookieInput, saveCookie } from "../src/cookies.mjs";
import { MuseAuthError, MuseReplyError } from "../src/core/errors.mjs";
import { readBrowserCookie } from "../src/browser-cookies.mjs";
import { MAX_ATTACHMENT_BYTES, isTextExtension, isTextMime, mimeForFilename } from "../src/core/attachments.mjs";
import { coreEnvOptions, DATA_DIR, DEFAULT_MODEL, MODEL_NAME, shouldDeleteThreads, VERSION } from "../src/config.mjs";
import { completeChat } from "../src/core/complete-chat.mjs";
import { assertOutputAvailable, assertStdoutMediaOutput, buildMediaRequest, mediaMetadata, outputFormatWarning, resolveMediaPrompt, writeMediaAsset } from "../src/cli-media.mjs";
import { createEngine } from "../src/engine.mjs";
import { migrateLegacyState } from "../src/migrate.mjs";
import { serveMcp } from "../src/mcp.mjs";
import { runInstall } from "../src/install.mjs";
import { startGateway } from "../src/gateway.mjs";
import { MuseGateway, MuseGatewayError, sleep } from "../src/core/link.mjs";
import { createReadonlyTools } from "../src/local-tools.mjs";
import { KeyStore } from "../src/keystore.mjs";
import { DbSessionLedger } from "../src/db-ledger.mjs";
import { openDb } from "../src/db.mjs";
import { resetPassword } from "../src/admin-auth.mjs";
import { randomBytes } from "node:crypto";
import { fetchQuota, formatQuota } from "../src/core/quota.mjs";
import { daemonLogs, daemonRestart, daemonStatus, daemonStop, fetchDaemonVersion, pidAlive, readDaemonMeta, readPid, serveBackground } from "../src/daemon.mjs";
import { checkForUpdate, resolveUpdateChannel, updatePackage } from "../src/update.mjs";
import { done, green, step } from "../src/progress.mjs";

const HELP = `muse-app ${VERSION} — OpenAI-compatible Muse Web gateway & CLI

Usage:
  muse-app login [--cookie <value|path>] [--browser]
  muse-app logout
  muse-app whoami [--json]
  muse-app quota [--json]
  muse-app models [--json]
  muse-app ask [prompt] [options]
  muse-app image [prompt] [options]
  muse-app video [prompt] [options]
  muse-app audio [text] [options]    (alias: muse-app speech)
  muse-app serve [--host HOST] [--port PORT] [--api-key KEY] [--admin-key KEY]
  muse-app                       Start the background server and open dashboard
  muse-app serve --background   Run detached; logs to DATA_DIR/serve.log
  muse-app status | logs [--lines N] | stop | restart   Manage the server
  muse-app update [--check] [--channel latest|dev]  Update the global npm install
  muse-app mcp            MCP stdio server (ask_muse, muse_quota) for MCP hosts
  muse-app install <pi|opencode|antigravity|mcp> [--local] [--channel latest|dev] [--dry-run]
  muse-app keys list
  muse-app keys create [name]
  muse-app keys revoke <id>
  muse-app reset-admin-password [password]  Reset dashboard password (generates one if omitted)

ask options:
  -m, --model <id>        Model id (default ${DEFAULT_MODEL})
  -s, --system <text>     System instructions
  --system-file <path>    Read system instructions from a file
  --schema <file|json>    Request a JSON output matching a JSON Schema
  --json                  Print structured JSON result
  --tools readonly        Enable read-only local tools (read/ls/find/grep)
  --cwd <dir>             Workspace root for --tools readonly (default .)
  --max-turns <n>         Max tool rounds with --tools readonly (default 8)
  --stream / --no-stream  Stream plain-text output (default: stream)
  -o, --output <path>     Write the result to a file instead of stdout
  -f, --file <path>       Include a text file, or attach PDF/audio/video/image (repeatable)
  -i, --image <path>      Attach a local image (repeatable)
  --timeout <seconds>     Reply timeout (default: replyTimeoutSeconds setting, 240)
  --verbose               Print tool progress to stderr
  -h, --help              Show this help

image/video/audio options:
  -o, --output <path>     Output file (default: generated filename in cwd;
                          use -o - to pipe raw media bytes to stdout). A known
                          image/audio extension also selects the format hint;
                          if Muse returns another container, the extension is
                          corrected and the actual saved path is printed
  --prompt-file <path>    Read the prompt/text from a UTF-8 file instead of
                          the command line (- reads stdin); best for long
                          prompts, not with a positional prompt
  -i, --image <path>      Reference image to attach (image: up to 8, repeatable;
  -r, --reference <path>  video: at most 1). Edit by passing a previous output.
  -a, --aspect-ratio <r>  Aspect ratio hint (image/video): 1:1, 16:9, 9:16,
                          4:3, 3:4, 3:2, 2:3, 4:5, 5:4, 21:9 (not with --size)
  --size <WxH>            Requested size hint, e.g. 1024x1024 or 1280x720
  --format <format>       Output hint: png/jpeg/webp (image) or
                          mp3/opus/aac/flac/wav/pcm/ogg/m4a (audio)
  --seconds <n>           Video duration hint, 1-30 seconds
  --voice <voice>         Audio voice hint, e.g. alloy
  --instructions <text>   Audio delivery instructions
  --speed <n>             Audio speaking speed, 0.25-4
  --force                 Overwrite the output file if it exists
  --json                  Print metadata JSON (path, MIME type, bytes, dimensions)
  --timeout <seconds>     Generation timeout (default: at least 240)
  -h, --help              Show this help

Environment:
  MUSE_COOKIE             Cookie value/path override
  MUSE_APP_API_KEY        Require Bearer key on the gateway (optional)
  MUSE_APP_API_KEYS       Comma-separated extra Bearer keys
  MUSE_APP_ADMIN_KEY      Enable the /admin/* API with this Bearer key
  MUSE_APP_HOST/PORT      Gateway bind address (default 127.0.0.1:18765)
  MUSE_APP_DATA_DIR       State directory (default ~/.config/muse-app)
  MUSE_APP_NO_BROWSER_COOKIE=1 Disable local browser cookie auto-import
  MUSE_APP_NO_UPDATE_CHECK=1 Disable passive npm update checks
  MUSE_APP_UPDATE_CHANNEL  Update channel: latest (default) or dev (default on dev prereleases)
  Behavior settings (cache, TTLs, timeouts, reasoning) live in the
  admin dashboard / SQLite, not env.

Enjoying muse-app? Star it: https://github.com/shroomgaze/muse-app
Support development: https://github.com/sponsors/shroomgaze
`;

function fail(message, code = 1) {
  process.stderr.write(`muse-app: ${message}\n`);
  process.exitCode = code;
  return undefined;
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  const aliases = {
    "-m": "model", "--model": "model",
    "-s": "system", "--system": "system",
    "-o": "output", "--output": "output",
    "-f": "file", "--file": "file",
    "-i": "image", "--image": "image",
    "-r": "reference", "--reference": "reference",
    "-a": "aspect-ratio", "--aspect-ratio": "aspect-ratio",
    "--max-turns": "max-rounds",
    "-h": "help", "--help": "help",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (arg.startsWith("-") && arg.length > 1) {
      let key;
      let value;
      if (arg.startsWith("--") && arg.includes("=")) {
        const idx = arg.indexOf("=");
        key = arg.slice(0, idx);
        value = arg.slice(idx + 1);
      } else {
        key = aliases[arg] ? `--${aliases[arg]}` : arg;
      }
      const name = key.replace(/^--?/, "");
      if (["json", "no-stream", "help", "version", "stream", "verbose", "local", "dry-run", "background", "daemon", "check", "force"].includes(name)) {
        flags[name] = true;
        continue;
      }
      if (value === undefined) {
        if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
        value = argv[++i];
      }
      if (name === "file" || name === "image" || name === "reference") {
        flags[name] = flags[name] ? [...flags[name], value] : [value];
      } else {
        flags[name] = value;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

async function promptLine(question) {
  const rl = createInterface({ input, output: process.stderr });
  try { return (await rl.question(question)).trim(); }
  finally { rl.close(); }
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").trim();
}

function connectGateway(cookie, signal) {
  return MuseGateway.connect({ cookie, signal, log: process.env.MUSE_APP_DEBUG === "1" ? (tag, data) => process.stderr.write(`[muse-app] ${tag} ${JSON.stringify(data ?? "")}\n`) : undefined });
}

function openBrowser(url) {
  try {
    if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.unref();
      return true;
    }
    if (process.platform === "win32") {
      const child = spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" });
      child.unref();
      return true;
    }
    const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch { return false; }
}

async function cmdLogin(flags) {
  const finish = async (inputCookie, sourceLabel) => {
    const cookie = parseCookieInput(inputCookie);
    const access = await step("Validating login with Muse", () => accessTokenFor(cookie, { force: true }));
    await step("Saving login to muse-app.db", async () => saveCookie(cookie));
    let quotaLine = "";
    try {
      const q = await step("Checking quota", () => fetchQuota(access));
      const plan = q.isPaid === false ? "Free plan" : q.isPaid === true ? "Paid plan" : (q.tierName || "Plan");
      const extra = q.topupTokensLeft ? ` · +${Intl.NumberFormat("en", { notation: "compact" }).format(q.topupTokensLeft)} additional tokens` : "";
      quotaLine = `  Quota      ${plan} · ${Math.round(q.percentUsed)}% weekly used${extra}`;
    } catch { /* quota is a nicety, login already validated */ }
    process.stdout.write([
      "",
      `${green("✓")} Logged in to Muse${sourceLabel ? ` (from ${sourceLabel})` : ""}`,
      "",
      ...(quotaLine ? [quotaLine] : []),
      "",
      "  Next:  muse-app serve --background   gateway + dashboard",
      '         muse-app ask "Say hello"       one-shot chat',
      "         muse-app quota                 weekly + additional tokens",
      "",
    ].join("\n"));
  };
  const fromBrowser = async () => {
    const found = await step("Looking for a browser login", async () => readBrowserCookie({ refresh: true })).catch(() => null);
    if (!found) return false;
    try {
      await finish(found.cookie, found.source);
      return true;
    } catch (e) {
      if (flags.browser) process.stderr.write(`muse-app: browser login was not accepted: ${e?.message ?? e}\n`);
      return false;
    }
  };

  if (flags.cookie) return await finish(flags.cookie);
  if (process.env.MUSE_COOKIE?.trim()) return await finish(process.env.MUSE_COOKIE);
  if (await fromBrowser()) return;

  if (!process.stdin.isTTY) {
    const piped = await readStdin();
    if (piped) return await finish(piped);
    if (flags.browser) openBrowser("https://muse.ai/");
    return fail("No Muse login found. Sign in at https://muse.ai/ in your browser and retry `muse-app login`, or pass --cookie / MUSE_COOKIE.");
  }

  if (flags.browser) {
    openBrowser("https://muse.ai/");
    const pasted = await promptLine("Sign in at https://muse.ai/, then press Enter to import the browser login (or paste a cookie/file path): ");
    if (pasted) return await finish(pasted);
    if (await fromBrowser()) return;
  } else {
    const pasted = await promptLine("Paste Muse hatch_sess cookie (or cookie file path), or press Enter to open muse.ai: ");
    if (pasted) return await finish(pasted);
    process.stdout.write("Opening https://muse.ai/ in your browser.\n");
    openBrowser("https://muse.ai/");
    const afterSignIn = await promptLine("Sign in, then press Enter to import the browser login (or paste a cookie/file path): ");
    if (afterSignIn) return await finish(afterSignIn);
    if (await fromBrowser()) return;
  }

  const fallback = await promptLine("Browser login was not found. Paste a Muse cookie or cookie file path: ");
  if (fallback) return await finish(fallback);
  return fail("No cookie provided. Sign in at https://muse.ai/ and retry `muse-app login`, or pass --cookie.");
}

function cmdLogout() {
  const removed = clearSavedCookie();
  if (removed) done("Logged out — saved Muse login removed"); else process.stdout.write("No saved Muse login found.\n");
}

async function cmdWhoami(flags) {
  const cookie = findCookie();
  const access = await step("Validating login with Muse", () => accessTokenFor(cookie), { quiet: !!flags.json });
  const vms = await step("Fetching your Muse workspace", () => fetchVms(access), { quiet: !!flags.json });
  const vm = vms.find((v) => v.isDefault) ?? vms[0];
  if (flags.json) {
    process.stdout.write(JSON.stringify({ loggedIn: true, vm: vm ? { vmId: vm.vmId, state: vm.state, isDefault: vm.isDefault } : null, vms: vms.length }, null, 2) + "\n");
  } else {
    process.stdout.write(`\n${green("✓")} Logged in to Muse\n\n  VM         ${vm?.vmId ?? "(none)"}${vm?.isDefault ? " (default)" : ""}\n  State      ${vm?.state ?? "unknown"}\n  Workspaces ${vms.length}\n`);
  }
}

async function cmdQuota(flags) {
  const cookie = findCookie();
  const access = await step("Validating login with Muse", () => accessTokenFor(cookie), { quiet: !!flags.json });
  const quota = await step("Checking quota", () => fetchQuota(access), { quiet: !!flags.json });
  if (flags.json) process.stdout.write(JSON.stringify(quota, null, 2) + "\n");
  else process.stdout.write("\n" + formatQuota(quota) + "\n");
}

function cmdModels(flags) {
  const models = [DEFAULT_MODEL];
  if (flags.json) {
    process.stdout.write(JSON.stringify({
      object: "list",
      data: models.map((id) => ({
        id, object: "model", owned_by: "muse",
        name: id === DEFAULT_MODEL ? MODEL_NAME : id,
        display_name: id === DEFAULT_MODEL ? MODEL_NAME : id,
        input_modalities: ["text", "image", "audio", "video", "pdf"],
        output_modalities: ["text"],
      })),
    }, null, 2) + "\n");
  } else {
    for (const id of models) process.stdout.write(`${id}\n`);
  }
}

async function buildMessages(flags, positional) {
  let prompt = positional.join(" ").trim();
  if (!prompt) prompt = await readStdin();
  const files = flags.file ?? [];
  const images = flags.image ?? [];
  if (!prompt && !files.length && !images.length) throw new Error("No prompt provided. Pass a prompt, files, or pipe stdin.");
  let userText = prompt;
  const attachmentParts = [];
  const addDataPart = (path, stat, mime) => {
    if (stat.size > MAX_ATTACHMENT_BYTES) throw new Error(`${basename(path)} is larger than ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MiB`);
    const dataUrl = `data:${mime};base64,${readFileSync(path).toString("base64")}`;
    if (mime.startsWith("image/")) {
      attachmentParts.push({ type: "image_url", image_url: { url: dataUrl } });
    } else {
      attachmentParts.push({ type: "file", file: { filename: basename(path), file_data: dataUrl, mime_type: mime } });
    }
  };
  for (const file of files) {
    const path = resolve(file);
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error(`${file} is not a file`);
    const mime = mimeForFilename(path);
    if (isTextMime(mime) || isTextExtension(path)) {
      if (stat.size > 512 * 1024) throw new Error(`${file} is larger than 512 KiB; include a smaller excerpt`);
      userText = `[File: ${basename(path)}]\n${readFileSync(path, "utf8")}\n[/File]\n\n${userText}`.trim();
    } else {
      addDataPart(path, stat, mime);
    }
  }
  const messages = [];
  let system = flags.system;
  if (flags["system-file"]) {
    try { system = readFileSync(resolve(String(flags["system-file"])), "utf8"); }
    catch (e) { throw new Error(`Could not read --system-file: ${e.message}`); }
  }
  if (system) messages.push({ role: "system", content: String(system) });
  for (const image of images) {
    const path = resolve(image);
    const stat = statSync(path);
    if (!stat.isFile()) throw new Error(`${image} is not a file`);
    const mime = mimeForFilename(path);
    if (!mime.startsWith("image/")) throw new Error(`${image} is not an image`);
    addDataPart(path, stat, mime);
  }
  if (attachmentParts.length) {
    messages.push({
      role: "user",
      content: [{ type: "text", text: userText || "Describe the attached content." }, ...attachmentParts],
    });
  } else {
    messages.push({ role: "user", content: userText });
  }
  return messages;
}

async function cmdAsk(flags, positional) {
  const cookie = findCookie();
  const messages = await buildMessages(flags, positional);
  let responseFormat;
  if (flags.schema) {
    const raw = String(flags.schema).trim();
    let schema;
    if (raw.startsWith("{")) {
      try { schema = JSON.parse(raw); } catch (e) { throw new Error(`--schema JSON is invalid: ${e.message}`); }
    } else {
      try { schema = JSON.parse(readFileSync(resolve(raw), "utf8")); } catch (e) { throw new Error(`Could not read --schema ${raw}: ${e.message}`); }
    }
    responseFormat = { type: "json_schema", json_schema: { name: "response", schema } };
  }
  const model = flags.model ?? DEFAULT_MODEL;
  const toolsMode = flags.tools ?? "";
  if (toolsMode && toolsMode !== "readonly") throw new Error(`unsupported --tools value ${JSON.stringify(toolsMode)} (only "readonly" is supported)`);
  const timeoutMs = Number(flags.timeout ?? coreEnvOptions().timeoutMs / 1000) * 1000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("--timeout must be a positive number of seconds");

  const gateway = await step("Connecting to Muse", () => connectGateway(cookie), { ttyOnly: true, quiet: !!(flags.json || flags.output) });
  const stream = !flags.json && !flags["no-stream"] && !flags.schema && !toolsMode && !flags.output;
  let finalText;
  let streamedText = "";
  let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let structured;
  let toolCalls;
  const onTextDelta = stream
    ? (delta) => {
        if (!delta) return;
        streamedText += delta;
        process.stdout.write(delta);
      }
    : undefined;
  const sessionLedger = new DbSessionLedger();
  const onSession = (id, meta) => { if (shouldDeleteThreads()) sessionLedger.add(id, meta); };
  const deleteAndForget = async (id) => {
    if (!shouldDeleteThreads()) return;
    const ok = await gateway.deleteSession(id).catch(() => false);
    if (ok !== false) sessionLedger.remove(id);
  };
  try {
    if (toolsMode === "readonly") {
      const workspace = resolve(String(flags.cwd ?? process.cwd()));
      const local = createReadonlyTools(workspace);
      const maxRounds = Math.max(1, Number(flags["max-rounds"] ?? 8));
      let rounds = 0;
      for (;;) {
        rounds++;
        const result = await completeChat({
          gateway, ...coreEnvOptions(), timeoutMs, onSession,
          request: { model, messages, tools: local.definitions, tool_choice: "auto", parallel_tool_calls: true },
        });
        usage = result.usage;
        await deleteAndForget(result.sessionId);
        if (!result.toolCalls) { finalText = result.text; break; }
        if (rounds >= maxRounds) throw new Error(`stopped after ${maxRounds} tool rounds without a final answer`);
        messages.push({ role: "assistant", content: result.text ?? null, tool_calls: result.toolCalls });
        for (const call of result.toolCalls) {
          const name = call.function.name;
          let args;
          try { args = JSON.parse(call.function.arguments || "{}"); } catch { args = {}; }
          if (flags.verbose) process.stderr.write(`[tool ${rounds}] ${name} ${JSON.stringify(args)}\n`);
          let content;
          try { content = await local.execute(name, args); }
          catch (e) { content = `[ERROR] ${e?.message ?? e}`; }
          if (flags.verbose) process.stderr.write(`[tool ${rounds}] ${name} -> ${String(content).length} chars\n`);
          messages.push({ role: "tool", tool_call_id: call.id, name, content });
        }
      }
    } else {
      const result = await completeChat({
        gateway, ...coreEnvOptions(), timeoutMs, onTextDelta, onSession,
        request: { model, messages, response_format: responseFormat },
      });
      usage = result.usage;
      structured = result.structured;
      toolCalls = result.toolCalls;
      await deleteAndForget(result.sessionId);
      finalText = result.text ?? "";
    }
  } finally {
    gateway.close("cli done");
  }

  let outputText;
  if (flags.json) {
    const out = {
      model,
      content: finalText,
      finish_reason: toolCalls?.length ? "tool_calls" : "stop",
      usage,
    };
    if (structured !== undefined) out.structured = structured;
    if (toolCalls?.length) out.tool_calls = toolCalls;
    outputText = JSON.stringify(out, null, 2) + "\n";
  } else {
    const text = finalText !== undefined ? String(finalText) : "";
    if (stream && streamedText) {
      if (text.startsWith(streamedText)) {
        const rest = text.slice(streamedText.length);
        if (rest) process.stdout.write(rest);
      }
      if (!streamedText.endsWith("\n")) process.stdout.write("\n");
      outputText = "";
    } else {
      outputText = text.endsWith("\n") ? text : text + "\n";
    }
  }
  if (flags.output) {
    const target = resolve(String(flags.output));
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.tmp.${process.pid}`;
    writeFileSync(tmp, outputText, { mode: 0o644 });
    renameSync(tmp, target);
  } else if (outputText) {
    process.stdout.write(outputText);
  }
}

async function cmdMedia(kind, flags, positional) {
  const positionalPrompt = positional.join(" ").trim();
  const promptFile = flags["prompt-file"];
  // Only consume stdin when it is the selected prompt source; a prompt file
  // must not wait on (or swallow) piped input.
  const stdin = !positionalPrompt && (promptFile === undefined || promptFile === "-")
    ? await readStdin()
    : "";
  const prompt = resolveMediaPrompt({ positional: positionalPrompt, promptFile, stdin });
  if (!prompt) throw new Error(`No prompt provided. Usage: muse-app ${kind} "prompt" -o output.${kind === "image" ? "png" : kind === "audio" ? "mp3" : "mp4"} (or --prompt-file prompt.txt)`);
  const timeoutMs = flags.timeout === undefined ? undefined : Number(flags.timeout) * 1000;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error("--timeout must be a positive number of seconds");
  }
  const request = buildMediaRequest(kind, flags, prompt);
  const toStdout = assertStdoutMediaOutput(flags.output, {
    json: !!flags.json,
    force: !!flags.force,
    isTTY: !!process.stdout.isTTY,
  });
  assertOutputAvailable(flags.output, !!flags.force);

  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once("SIGINT", onSigint);
  const engine = createEngine({
    clientName: "CLI",
    log: process.env.MUSE_APP_DEBUG === "1"
      ? (tag, data) => process.stderr.write(`[muse-app] ${tag} ${JSON.stringify(data ?? "")}\n`)
      : undefined,
  });
  try {
    process.stderr.write(`Generating ${kind}…\n`);
    const result = await engine.generateMedia(request, { signal: controller.signal, timeoutMs });
    const asset = result.assets.find((item) => item.kind === kind) ?? result.assets[0];
    if (!asset) throw new Error(`Muse did not return a generated ${kind}.`);
    if (toStdout) {
      process.stdout.write(asset.data);
    } else {
      const path = writeMediaAsset(asset, flags.output, { force: !!flags.force });
      const formatWarning = outputFormatWarning(flags.output, asset, path);
      if (formatWarning) process.stderr.write(`${formatWarning}\n`);
      if (flags.json) process.stdout.write(JSON.stringify(mediaMetadata(kind, asset, path), null, 2) + "\n");
      else process.stdout.write(`${path}\n`);
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
    await engine.dispose();
  }
}

async function cmdServe(flags) {
  if (flags.background || flags.daemon) return serveBackground(flags);
  const host = flags.host ?? process.env.MUSE_APP_HOST ?? "127.0.0.1";
  const port = Number(flags.port ?? process.env.MUSE_APP_PORT ?? 18765);
  const apiKey = flags["api-key"] ?? process.env.MUSE_APP_API_KEY ?? "";
  const adminKey = flags["admin-key"] ?? process.env.MUSE_APP_ADMIN_KEY ?? "";
  const debug = process.env.MUSE_APP_DEBUG === "1"
    ? (tag, data) => process.stderr.write(`[muse-app] ${tag} ${JSON.stringify(data)}\n`)
    : undefined;
  const loaded = loadAccounts();
  const usePool = loaded.accounts.length >= 1;
  let accounts = null;
  let gatewayPromise;
  let getGateway;
  if (usePool) {
    if (!loaded.accounts.length) throw new Error(`No accounts found in ${loaded.file}`);
    accounts = new AccountPool({ accounts: loaded.accounts, log: debug });
    getGateway = () => accounts.getGateway();
    void accounts.refreshQuota().catch(() => {});
    void accounts.warmup().catch(() => {});
  } else {
    // No account yet (fresh install or after logout): still serve the
    // dashboard so the user can add one; chat requests fail with a clear
    // message until a login exists. Reload per request so `muse-app login`
    // while the server runs takes effect without a restart.
    getGateway = async () => {
      if (gatewayPromise) {
        const existing = await gatewayPromise.catch(() => undefined);
        if (existing && !existing.closed) return existing;
        gatewayPromise = undefined;
      }
      const cookie = findCookie();
      gatewayPromise = connectGateway(cookie).catch((e) => { gatewayPromise = undefined; throw e; });
      return gatewayPromise;
    };
  }
  const keyStore = new KeyStore();
  // Thread cache is account-affine: a hit routes back to the account that
  // owns its side chat, so multi-account mode keeps the cache enabled.
  const threadCache = undefined;
  const serverInfo = await startGateway({
    host, port, apiKey, adminKey, keyStore, db: openDb(),
    accounts: accounts ?? undefined,
    getGateway,
    threadCache,
    sessionLedger: new DbSessionLedger(),
    log: debug,
  });
  const authNote = apiKey || keyStore.size > 0 || process.env.MUSE_APP_API_KEYS
    ? "API key required"
    : "open (no API key — create one: muse-app keys create)";
  process.stdout.write([
    `muse-app ${VERSION} — Your Muse Agent, Everywhere`,
    "",
    `  Gateway    ${serverInfo.url}/v1  (OpenAI-compatible, model ${DEFAULT_MODEL})`,
    `  Dashboard  ${serverInfo.url}/admin  (password: admin until changed in Settings)`,
    `  Accounts   ${loaded.accounts.length ? `${loaded.accounts.length} loaded from database` : "none — run `muse-app login` or add one in the dashboard"}`,
    `  Auth       ${authNote}`,
    "",
    "  Press Ctrl+C to stop. Background: muse-app serve --background",
    "",
  ].join("\n"));
  const shutdown = async () => {
    serverInfo.server.close();
    try { await serverInfo.dispose(); } catch { /* ignore */ }
    try { accounts?.close("shutdown"); } catch { /* ignore */ }
    try { const gw = await gatewayPromise; gw?.close("shutdown"); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await new Promise(() => {});
}

function cmdKeys(flags, positional) {
  const store = new KeyStore();
  const action = positional[0] ?? "list";
  if (action === "list") {
    if (flags.json) {
      process.stdout.write(JSON.stringify({ object: "list", data: store.list() }, null, 2) + "\n");
    } else if (!store.list().length) {
      process.stdout.write("No API keys. Create one with: muse-app keys create <name>\n");
    } else {
      for (const k of store.list()) process.stdout.write(`${k.id}\t${k.prefix}…\t${k.name || "(unnamed)"}\tcreated ${k.createdAt}\n`);
    }
    return;
  }
  if (action === "create") {
    const created = store.create(positional.slice(1).join(" "));
    if (flags.json) process.stdout.write(JSON.stringify(created, null, 2) + "\n");
    else { done(`API key created (${created.id})`); process.stdout.write(`\n  ${created.key}\n\n  Store it now; it is shown only once.\n`); }
    return;
  }
  if (action === "revoke" || action === "delete") {
    const id = positional[1];
    if (!id) throw new Error("Usage: muse-app keys revoke <id>");
    if (!store.revoke(id)) throw new Error(`No key with id ${id}`);
    done(`Revoked API key ${id}`);
    return;
  }
  throw new Error(`Unknown keys action ${JSON.stringify(action)}. Use list, create or revoke.`);
}

async function cmdUpdate(flags) {
  const current = VERSION;
  let check;
  try {
    const channel = resolveUpdateChannel({ current, channel: flags.channel });
    check = await checkForUpdate({ current, channel });
  } catch (error) { throw new Error(error?.message ?? "Could not check for updates."); }
  const channelLabel = check.channel === "dev" ? "dev" : "latest";
  const daemonPid = readPid();
  const wasRunning = pidAlive(daemonPid);
  const daemonMeta = wasRunning ? readDaemonMeta(daemonPid) : null;
  const daemonVersion = wasRunning ? await fetchDaemonVersion({ flags, meta: daemonMeta }) ?? daemonMeta?.version ?? null : null;
  const restartRequired = Boolean(daemonVersion && daemonVersion !== current);
  const daemon = { running: wasRunning, version: daemonVersion, restartRequired };
  if (flags.check) {
    if (flags.json) process.stdout.write(JSON.stringify({ ...check, daemon }, null, 2) + "\n");
    else if (check.updateAvailable) process.stdout.write(`Update available (${channelLabel}): v${current} → v${check.latest}\n`);
    else if (restartRequired) process.stdout.write(`muse-app v${current} is installed and up to date (${channelLabel} v${check.latest}), but the gateway is still running v${daemonVersion}. Run: muse-app update\n`);
    else process.stdout.write(`muse-app v${current} is up to date (${channelLabel} v${check.latest}).\n`);
    return;
  }
  if (!check.updateAvailable) {
    if (restartRequired) {
      if (!flags.json) process.stdout.write(`muse-app v${current} is already installed; restarting the gateway still running v${daemonVersion}…\n`);
      await daemonRestart(flags, { quiet: Boolean(flags.json) });
      if (flags.json) process.stdout.write(JSON.stringify({ ...check, updated: false, upToDate: true, daemon, restartedDaemon: true }, null, 2) + "\n");
      else done(`Gateway restarted on v${current}`);
      return;
    }
    if (flags.json) process.stdout.write(JSON.stringify({ ...check, updated: false, upToDate: true, daemon }, null, 2) + "\n");
    else process.stdout.write(`muse-app v${current} is up to date (${channelLabel} v${check.latest}).\n`);
    return;
  }
  if (!flags.json) process.stdout.write(`Updating muse-app v${current} → v${check.latest} (${channelLabel})…\n`);
  const result = await step(`Installing muse-app@${channelLabel}`, () => updatePackage({ current, latest: check.latest, channel: channelLabel }), { quiet: Boolean(flags.json) });
  if (!flags.json) done(`Updated muse-app to v${result.latest ?? check.latest}`);
  if (wasRunning) {
    await daemonRestart(flags, { quiet: Boolean(flags.json) });
  } else if (!flags.json) {
    process.stdout.write("Start or restart the gateway to use the new version: muse-app serve --background\n");
  }
  if (flags.json) process.stdout.write(JSON.stringify({ ...result, updated: true, restartScheduled: wasRunning, restartedDaemon: wasRunning, daemon }, null, 2) + "\n");
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length) return await serveBackground({ openDashboard: true });
  if (argv[0] === "-h" || argv[0] === "--help") { process.stdout.write(HELP); return; }
  if (argv[0] === "--version" || argv[0] === "version") { process.stdout.write(`${VERSION}\n`); return; }
  const [command, ...rest] = argv;
  const { flags, positional } = parseArgs(rest);
  if (flags.help) { process.stdout.write(HELP); return; }
  if (flags.version) { process.stdout.write(`${VERSION}\n`); return; }
  try {
    if (command !== "logout") migrateLegacyState();
    switch (command) {
      case "login": return await cmdLogin(flags);
      case "logout": return cmdLogout();
      case "whoami": return await cmdWhoami(flags);
      case "quota": return await cmdQuota(flags);
      case "models": return cmdModels(flags);
      case "ask": return await cmdAsk(flags, positional);
      case "image": return await cmdMedia("image", flags, positional);
      case "video": return await cmdMedia("video", flags, positional);
      case "audio":
      case "speech": return await cmdMedia("audio", flags, positional);
      case "serve": return await cmdServe(flags);
      case "status": return await daemonStatus();
      case "stop": return await daemonStop();
      case "restart":
        if (flags.delay !== undefined) await sleep(Math.max(0, Math.min(10000, Number(flags.delay) || 0)));
        return await daemonRestart(flags);
      case "logs": return daemonLogs(flags);
      case "update": return await cmdUpdate(flags);
      case "mcp": return await serveMcp();
      case "install": return await runInstall(positional[0], { local: !!flags.local, channel: flags.channel, dryRun: !!flags["dry-run"] });
      case "keys": return cmdKeys(flags, positional);
      case "reset-admin-password": {
        const generated = !positional[0];
        const password = positional[0] || randomBytes(14).toString("base64url");
        const result = resetPassword(password, openDb());
        if (!result.ok) return fail(result.error);
        process.stdout.write(generated ? `Dashboard password reset. New password: ${password}\n` : "Dashboard password reset.\n");
        return;
      }
      default: return fail(`Unknown command ${JSON.stringify(command)}. Run muse-app --help.`);
    }
  } catch (e) {
    if (e?.name === "AbortError") return fail("Aborted", 130);
    const message = e instanceof MuseAuthError || e instanceof MuseGatewayError || e instanceof MuseReplyError || e?.name === "MuseAuthError"
      ? e.message
      : e?.message ?? String(e);
    return fail(message);
  }
}

await main();
