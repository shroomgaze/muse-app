// MCP stdio server: exposes Muse as tools for MCP hosts (Antigravity and
// any other MCP client). Newline-delimited JSON-RPC 2.0, zero dependencies.
// Tools run over the in-process engine, so side chats are ledgered and
// cleaned up exactly like every other frontend.
import { createInterface } from "node:readline";
import { accessTokenFor } from "./core/auth.mjs";
import { fetchQuota, formatQuota } from "./core/quota.mjs";
import { DEFAULT_MODEL, VERSION } from "./config.mjs";
import { ensureMuseLogin } from "./cookies.mjs";
import { createEngine } from "./engine.mjs";

const TOOLS = [
  {
    name: "ask_muse",
    description: "Ask your Muse personal agent. Use for heavy reasoning, long-context review, research, or a second opinion. Pass the same session value to continue one conversation while its pinned side chat is cached (thread TTL, 10 minutes by default; expiry or eviction starts a fresh conversation, and system instructions apply from the first call of a session); omit it for a one-shot question whose side chat is deleted afterwards.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The question or task for Muse" },
        system: { type: "string", description: "Optional system instructions" },
        session: { type: "string", description: "Optional stable session name to continue a conversation" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "muse_quota",
    description: "Check your Muse weekly usage quota (used %, reset time, additional tokens).",
    inputSchema: { type: "object", properties: {} },
  },
];

/**
 * options: engine? (injectable, tests), quota? async () => string
 * Returns { handle(message) -> response|null } for one JSON-RPC message.
 */
export function createMcpHandler(options = {}) {
  let engine = options.engine;
  const getEngine = () => (engine ??= createEngine({ clientName: "MCP" }));
  const resolveLogin = options.ensureLogin ?? ensureMuseLogin;
  const getAccessToken = options.accessTokenFor ?? accessTokenFor;
  const getQuota = options.fetchQuota ?? fetchQuota;
  const quota = options.quota ?? (async () => {
    const login = await resolveLogin();
    const cookie = typeof login === "string" ? login : login?.cookie;
    return formatQuota(await getQuota(await getAccessToken(cookie)));
  });

  async function callTool(name, args = {}) {
    if (name === "ask_muse") {
      const prompt = String(args.prompt ?? "").trim();
      if (!prompt) throw new Error("ask_muse requires a prompt");
      const messages = [];
      if (args.system) messages.push({ role: "system", content: String(args.system) });
      messages.push({ role: "user", content: prompt });
      const result = await getEngine().complete(
        { model: DEFAULT_MODEL, messages },
        { sessionKey: args.session ? `mcp:${args.session}` : null, pinWithoutTools: Boolean(args.session), clientSessionId: args.session ? String(args.session) : null },
      );
      return result.text ?? "";
    }
    if (name === "muse_quota") return quota();
    throw new Error(`Unknown tool ${JSON.stringify(name)}`);
  }

  async function handle(message) {
    const { id, method, params } = message ?? {};
    if (id === undefined || id === null) return null; // notification
    const reply = (result) => ({ jsonrpc: "2.0", id, result });
    const fail = (code, text) => ({ jsonrpc: "2.0", id, error: { code, message: text } });
    try {
      switch (method) {
        case "initialize":
          return reply({
            protocolVersion: params?.protocolVersion ?? "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "muse-app", version: VERSION },
          });
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: TOOLS });
        case "tools/call": {
          try {
            const text = await callTool(params?.name, params?.arguments ?? {});
            return reply({ content: [{ type: "text", text }], isError: false });
          } catch (error) {
            return reply({ content: [{ type: "text", text: error?.message ?? String(error) }], isError: true });
          }
        }
        default:
          return fail(-32601, `Method not found: ${method}`);
      }
    } catch (error) {
      return fail(-32603, error?.message ?? String(error));
    }
  }

  return { handle, dispose: async () => { await engine?.dispose(); } };
}

/** Serve MCP over stdio until stdin closes. */
export async function serveMcp(options = {}) {
  const handler = createMcpHandler(options);
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let message;
    try { message = JSON.parse(trimmed); } catch { continue; }
    const response = await handler.handle(message);
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  }
  await handler.dispose().catch(() => {});
}
