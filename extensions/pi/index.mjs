// pi-muse-app: native Pi provider over the shared muse-app core.
// In-process, no HTTP server: Pi session -> one Muse side chat, ledgered
// before first use and deleted on expiry/eviction/shutdown.
import { createAssistantMessageEventStream, createProvider, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { readBrowserCookie } from "../../src/browser-cookies.mjs";
import { DEFAULT_MODEL, MODEL_CONTEXT_WINDOW, MODEL_MAX_OUTPUT_TOKENS, MODEL_NAME } from "../../src/config.mjs";
import { detectMuseLogin, parseCookieInput, saveCookie } from "../../src/cookies.mjs";
import { accessTokenFor } from "../../src/core/auth.mjs";
import { createEngine } from "../../src/engine.mjs";

let engine;
let currentSessionKey = `pi:${process.pid}`;
let currentSessionId = null;
const getEngine = () => (engine ??= createEngine({ clientName: "Pi" }));

const textOf = (content) => {
  if (typeof content === "string") return content;
  return (content ?? []).filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n");
};

/** Pi context -> OpenAI-shaped request for the shared core. */
export function toRequest(model, context, options = {}) {
  const messages = [];
  const systemPrompt = getCurrentSystemPrompt(context.messages ?? []);
  const tools = getCurrentTools(context.messages ?? []);
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  for (const message of context.messages ?? []) {
    if (message.role === "user") {
      const parts = [];
      const blocks = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content ?? [];
      for (const block of blocks) {
        if (block?.type === "text") parts.push({ type: "text", text: block.text ?? "" });
        else if (block?.type === "image") {
          parts.push({ type: "image_url", image_url: { url: `data:${block.mimeType ?? "image/png"};base64,${block.data}` } });
        }
      }
      messages.push({ role: "user", content: parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts });
    } else if (message.role === "assistant") {
      const toolCalls = (message.content ?? [])
        .filter((b) => b?.type === "toolCall")
        .map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.arguments ?? {}) } }));
      messages.push({
        role: "assistant",
        content: textOf(message.content) || null,
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
    } else if (message.role === "toolResult") {
      messages.push({ role: "tool", tool_call_id: message.toolCallId, content: textOf(message.content) });
      const images = (message.content ?? []).filter((b) => b?.type === "image");
      if (images.length) {
        messages.push({
          role: "user",
          content: images.map((b) => ({ type: "image_url", image_url: { url: `data:${b.mimeType ?? "image/png"};base64,${b.data}` } })),
        });
      }
    }
  }
  const requestTools = (options.toolChoice === "none" ? [] : tools).map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.parameters ?? { type: "object", properties: {} },
    },
  }));
  return {
    model: model.id,
    messages,
    ...(requestTools.length ? { tools: requestTools, tool_choice: "auto", parallel_tool_calls: true } : {}),
  };
}

function streamMuse(model, context, options = {}) {
  const stream = createAssistantMessageEventStream();
  (async () => {
    const output = {
      role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "pending", timestamp: Date.now(),
    };
    let thinkIdx = -1;
    const onStatus = (line) => {
      if (thinkIdx < 0) {
        output.content.push({ type: "thinking", thinking: "" });
        thinkIdx = output.content.length - 1;
        stream.push({ type: "thinking_start", contentIndex: thinkIdx, partial: output });
      }
      const delta = (output.content[thinkIdx].thinking ? "\n" : "") + line;
      output.content[thinkIdx].thinking += delta;
      stream.push({ type: "thinking_delta", contentIndex: thinkIdx, delta, partial: output });
    };
    const endThinking = () => {
      if (thinkIdx < 0) return;
      stream.push({ type: "thinking_end", contentIndex: thinkIdx, content: output.content[thinkIdx].thinking, partial: output });
      thinkIdx = -1;
    };
    try {
      let request = toRequest(model, context, options);
      const replacement = await options.onPayload?.(request, model);
      if (replacement !== undefined) request = replacement;
      stream.push({ type: "start", partial: output });
      let textIndex = -1;
      const result = await getEngine().complete(request, {
        sessionKey: options.sessionId ?? currentSessionKey,
        clientSessionId: options.sessionId ?? currentSessionId,
        signal: options.signal,
        onStatus: async (line) => {
          onStatus(line);
          await options.onProviderStreamEvent?.({ type: "status", text: line }, model);
        },
        onTextDelta: (delta) => {
          if (textIndex < 0) {
            textIndex = output.content.length;
            output.content.push({ type: "text", text: "" });
            stream.push({ type: "text_start", contentIndex: textIndex, partial: output });
          }
          output.content[textIndex].text += delta;
          stream.push({ type: "text_delta", contentIndex: textIndex, delta, partial: output });
        },
      });
      await options.onResponse?.({ status: 200, headers: {} }, model);
      await options.onProviderStreamEvent?.({ type: "muse.reply", text: result.rawReply ?? result.text ?? "", stopReason: result.finishReason }, model);
      endThinking();
      output.usage.input = result.usage?.prompt_tokens ?? 0;
      output.usage.output = result.usage?.completion_tokens ?? 0;
      // prompt_tokens counts only the delta sent this turn; the cached
      // remainder is still part of the context Pi meters against.
      output.usage.cacheRead = result.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      output.usage.totalTokens = (result.usage?.total_tokens ?? 0) + output.usage.cacheRead;
      if (result.toolCalls?.length) {
        for (const call of result.toolCalls) {
          const args = JSON.parse(call.function.arguments || "{}");
          const idx = output.content.length;
          output.content.push({ type: "toolCall", id: call.id, name: call.function.name, arguments: {} });
          stream.push({ type: "toolcall_start", contentIndex: idx, partial: output });
          output.content[idx].arguments = args;
          stream.push({ type: "toolcall_delta", contentIndex: idx, delta: JSON.stringify(args), partial: output });
          stream.push({ type: "toolcall_end", contentIndex: idx, toolCall: { type: "toolCall", id: call.id, name: call.function.name, arguments: args }, partial: output });
        }
        output.stopReason = "toolUse";
      } else {
        const text = result.text ?? "";
        if (textIndex < 0) {
          textIndex = output.content.length;
          output.content.push({ type: "text", text: "" });
          stream.push({ type: "text_start", contentIndex: textIndex, partial: output });
          if (text) {
            output.content[textIndex].text = text;
            stream.push({ type: "text_delta", contentIndex: textIndex, delta: text, partial: output });
          }
        }
        stream.push({ type: "text_end", contentIndex: textIndex, content: output.content[textIndex].text, partial: output });
        output.stopReason = "stop";
      }
      stream.push({ type: "done", reason: output.stopReason, message: output });
    } catch (error) {
      endThinking();
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error?.message ?? String(error);
      stream.push({ type: "error", reason: output.stopReason, error: output });
    }
    stream.end();
  })();
  return stream;
}

const abortError = () => {
  const error = new Error("Muse login cancelled.");
  error.name = "AbortError";
  return error;
};

/** Build the Pi auth handler; dependencies are injectable for offline tests. */
export function createMuseAuth(deps = {}) {
  const detect = deps.detectLogin ?? detectMuseLogin;
  const readBrowser = deps.readBrowserCookie ?? ((options) => readBrowserCookie(options));
  const parse = deps.parseCookieInput ?? parseCookieInput;
  const validate = deps.validateCookie ?? accessTokenFor;
  const save = deps.saveCookie ?? saveCookie;
  const notify = (interaction, event) => interaction?.notify?.(event);
  const throwIfAborted = (signal) => { if (signal?.aborted) throw abortError(); };

  return {
    apiKey: {
      name: "Muse account (muse.ai)",
      check: async () => {
        const found = detect();
        return found ? { type: "api_key", source: found.source ?? "muse-app shared login" } : undefined;
      },
      resolve: async () => {
        const found = detect();
        return found ? { auth: { apiKey: "cookie" }, source: found.source ?? "muse-app shared login" } : undefined;
      },
      async login(interaction = {}) {
        const { signal } = interaction;
        throwIfAborted(signal);
        notify(interaction, { type: "info", message: "Looking for a signed-in muse.ai browser session..." });
        let found;
        try {
          found = await readBrowser({ refresh: true });
        } catch (e) {
          if (e?.name === "AbortError") throw e;
        }
        throwIfAborted(signal);
        if (found?.cookie) {
          try {
            const cookie = parse(found.cookie);
            await validate(cookie, { force: true, signal });
            save(cookie);
            notify(interaction, { type: "info", message: `Muse login imported from ${found.source ?? "your browser"}.` });
            return { type: "api_key", key: "cookie" };
          } catch (e) {
            if (e?.name === "AbortError" || signal?.aborted) throw e;
            notify(interaction, { type: "info", message: "The browser login was not accepted by Muse. You can paste a fresh cookie instead." });
          }
        }
        throwIfAborted(signal);
        notify(interaction, {
          type: "info",
          message: "Sign in at https://muse.ai/ in your browser, then paste your hatch_sess cookie (or a cookie file path) below.",
          links: [{ url: "https://muse.ai/", label: "Open muse.ai" }],
        });
        const pasted = await interaction.prompt({
          type: "secret",
          message: "Paste your Muse hatch_sess cookie or cookie file path",
        });
        throwIfAborted(signal);
        const cookie = parse(pasted);
        await validate(cookie, { force: true, signal });
        save(cookie);
        notify(interaction, { type: "info", message: "Muse login saved." });
        return { type: "api_key", key: "cookie" };
      },
    },
  };
}

export const museAuth = createMuseAuth();

export default function (pi) {
  pi.registerProvider(createProvider({
    id: "muse-app",
    name: "Muse App (Muse Web)",
    baseUrl: "muse-app://cookie",
    auth: museAuth,
    models: [{
      id: DEFAULT_MODEL, name: MODEL_NAME, api: "muse-app", provider: "muse-app", baseUrl: "muse-app://cookie",
      reasoning: true, input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: MODEL_CONTEXT_WINDOW, maxTokens: MODEL_MAX_OUTPUT_TOKENS,
    }],
    api: { stream: streamMuse, streamSimple: streamMuse },
  }));
  pi.on("session_start", async (_event, ctx) => {
    currentSessionId = ctx.sessionManager?.getSessionId?.() ?? null;
    currentSessionKey = ctx.sessionManager?.getSessionFile?.() ?? currentSessionId ?? `pi:${process.pid}`;
  });
  pi.on("session_shutdown", async () => {
    await engine?.dispose().catch(() => {});
    engine = undefined;
  });
}
