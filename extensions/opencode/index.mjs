// opencode-muse-app: AI SDK provider package over the shared muse-app
// core. In-process, no HTTP server. Configure in opencode.jsonc:
//   "providers": { "muse-app": { "name": "Muse App (Muse Web)",
//     "package": "opencode-muse-app",
//     "models": { "muse-spark-1.3": { "name": "Muse Spark 1.3" } } } }
import { createEngine } from "../../src/engine.mjs";

let engine;
const getEngine = () => (engine ??= createEngine({ clientName: "OpenCode" }));

/** AI SDK prompt -> OpenAI-shaped request for the shared core. */
export function toRequest(modelId, options) {
  const messages = [];
  for (const message of options.prompt ?? []) {
    if (message.role === "system") {
      messages.push({ role: "system", content: message.content });
    } else if (message.role === "user") {
      const parts = [];
      for (const part of message.content ?? []) {
        if (part.type === "text") parts.push({ type: "text", text: part.text });
        else if (part.type === "file" && String(part.mediaType ?? "").startsWith("image/")) {
          const data = typeof part.data === "string" ? part.data : Buffer.from(part.data).toString("base64");
          parts.push({ type: "image_url", image_url: { url: `data:${part.mediaType};base64,${data}` } });
        }
      }
      messages.push({ role: "user", content: parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts });
    } else if (message.role === "assistant") {
      const text = (message.content ?? []).filter((p) => p.type === "text").map((p) => p.text).join("\n");
      const toolCalls = (message.content ?? [])
        .filter((p) => p.type === "tool-call")
        .map((p) => ({
          id: p.toolCallId, type: "function",
          function: { name: p.toolName, arguments: typeof p.input === "string" ? p.input : JSON.stringify(p.input ?? {}) },
        }));
      messages.push({ role: "assistant", content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
    } else if (message.role === "tool") {
      for (const part of message.content ?? []) {
        if (part.type !== "tool-result") continue;
        const output = part.output ?? {};
        const content = output.type === "json" || output.type === "error-json"
          ? JSON.stringify(output.value)
          : String(output.value ?? "");
        messages.push({ role: "tool", tool_call_id: part.toolCallId, content });
      }
    }
  }
  const tools = (options.tools ?? [])
    .filter((tool) => tool.type === "function")
    .map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description ?? "", parameters: tool.inputSchema ?? { type: "object", properties: {} } },
    }));
  let toolChoice = "auto";
  if (options.toolChoice?.type === "none") toolChoice = "none";
  else if (options.toolChoice?.type === "required") toolChoice = "required";
  else if (options.toolChoice?.type === "tool") toolChoice = { type: "function", function: { name: options.toolChoice.toolName } };
  return {
    model: modelId,
    messages,
    ...(tools.length ? { tools, tool_choice: toolChoice, parallel_tool_calls: true } : {}),
  };
}

const usageOf = (result) => ({
  inputTokens: result.usage?.prompt_tokens ?? 0,
  outputTokens: result.usage?.completion_tokens ?? 0,
  totalTokens: result.usage?.total_tokens ?? 0,
});

const contentOf = (result) => result.toolCalls?.length
  ? result.toolCalls.map((call) => ({
      type: "tool-call", toolCallId: call.id, toolName: call.function.name, input: call.function.arguments,
    }))
  : [{ type: "text", text: result.text ?? "" }];

function languageModel(modelId) {
  return {
    specificationVersion: "v2",
    provider: "muse-app",
    modelId,
    supportedUrls: {},
    async doGenerate(options) {
      const result = await getEngine().complete(toRequest(modelId, options), { signal: options.abortSignal });
      return {
        content: contentOf(result),
        finishReason: result.toolCalls?.length ? "tool-calls" : "stop",
        usage: usageOf(result),
        warnings: [],
      };
    },
    async doStream(options) {
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          try {
            let reasoningId = null;
            const onStatus = (line) => {
              if (!reasoningId) {
                reasoningId = "reasoning-0";
                controller.enqueue({ type: "reasoning-start", id: reasoningId });
              }
              controller.enqueue({ type: "reasoning-delta", id: reasoningId, delta: `${line}\n` });
            };
            const result = await getEngine().complete(toRequest(modelId, options), {
              signal: options.abortSignal, onStatus,
            });
            if (reasoningId) controller.enqueue({ type: "reasoning-end", id: reasoningId });
            if (result.toolCalls?.length) {
              for (const call of result.toolCalls) {
                controller.enqueue({ type: "tool-input-start", id: call.id, toolName: call.function.name });
                controller.enqueue({ type: "tool-input-delta", id: call.id, delta: call.function.arguments });
                controller.enqueue({ type: "tool-input-end", id: call.id });
                controller.enqueue({
                  type: "tool-call", toolCallId: call.id, toolName: call.function.name, input: call.function.arguments,
                });
              }
            } else {
              const text = result.text ?? "";
              controller.enqueue({ type: "text-start", id: "text-0" });
              if (text) controller.enqueue({ type: "text-delta", id: "text-0", delta: text });
              controller.enqueue({ type: "text-end", id: "text-0" });
            }
            controller.enqueue({
              type: "finish",
              finishReason: result.toolCalls?.length ? "tool-calls" : "stop",
              usage: usageOf(result),
            });
          } catch (error) {
            controller.enqueue({ type: "error", error });
          }
          controller.close();
        },
      });
      return { stream };
    },
  };
}

export function createMuseApp() {
  return {
    specificationVersion: "v2",
    languageModel,
    textEmbeddingModel() { throw new Error("muse-app does not provide embeddings"); },
    imageModel() { throw new Error("muse-app does not provide image generation"); },
  };
}

export default createMuseApp;
