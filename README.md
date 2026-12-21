# muse-app

OpenAI-compatible HTTP API and standalone CLI for your personal **muse.ai web agent**.

- Zero runtime dependencies
- Node.js `>= 22`, pure ESM
- No browser automation, no Python sidecar
- Standalone: HTTP server + CLI in one package

```
OpenAI client / CLI
        │
        ▼
muse-app (Node.js)
  ├─ cookie → auth token
  ├─ VM lookup → VM token
  ├─ WSS Noise channel (Authorization: Bearer header)
  ├─ Noise XX + protobuf transport (implemented in this package)
  └─ chat stream, history, session delete
        │
        ▼
Your Muse cloud agent
```

## Features

- **OpenAI-compatible gateway**
  - `GET /v1/models`
  - `POST /v1/chat/completions` (streaming SSE and non-streaming)
  - `GET /healthz` and `GET /readyz`
  - Tool calling emulation (`tools`, `tool_choice`, `parallel_tool_calls`) with JSON Schema validation and bounded repair prompts
  - Structured outputs (`response_format`: `json_object`, `json_schema`) with validation and bounded repair
  - OpenAI-shaped errors and estimated token usage
- **Standalone CLI**
  - `muse-app login`, `logout`, `whoami`, `quota`, `models`, `ask`, `serve`
  - `ask` supports `--schema`, `--json`, `--system`, `-f/--file`, `-i/--image`, `--timeout`
  - `ask --tools readonly` enables sandboxed local read-only tools (`read`, `ls`, `find`, `grep`)
- **Stateless OpenAI semantics**
  - Each HTTP request is answered from its `messages` array only.
  - A fresh Muse side chat is created per request and deleted afterwards (`MUSE_APP_KEEP_THREADS=1` keeps them).
  - To continue a conversation, send prior turns in `messages`, as with OpenAI Chat Completions.
- **Direct protocol implementation**
  - Noise `XX_25519_AESGCM_SHA256`, protobuf envelopes, chunked transport frame reassembly, WebSocket upgrade/framing, wake/retry, and gateway requests are implemented from scratch in `src/`.

## Install and run

From a checkout:

```bash
npm link
# or run directly:
node bin/muse-app.mjs --version
```

Save your Muse cookie (validated before saving, stored with mode `0600`):

```bash
muse-app login
# or:
muse-app login --cookie /path/to/cookie.txt
# or:
MUSE_COOKIE='hatch_sess=...' muse-app ask "Hello"
```

Accepted cookie formats:

- Cookie header (`hatch_sess=...; ...`)
- Bare `hatch_sess` value
- JSON (`{"cookies":{...}}` or flat object)
- Netscape cookie jar (`muse.ai` / `.muse.ai` rows, including `#HttpOnly_`)

## CLI examples

```bash
muse-app ask "Reply with exactly: OK"
muse-app ask "Return JSON with color blue" \
  --schema '{"type":"object","properties":{"color":{"type":"string"}},"required":["color"]}'
muse-app ask "Read package.json and tell me the package name" --tools readonly
muse-app ask "Describe this screenshot" -i ./shot.png
muse-app ask "Summarize this file" -f ./notes.md --json
muse-app quota
muse-app whoami
muse-app models
```

## Gateway

```bash
MUSE_APP_API_KEY=my-key muse-app serve --port 18765
# OpenAI base URL: http://127.0.0.1:18765/v1
```

If `MUSE_APP_API_KEY` is unset, requests are accepted with any or no API key. Set it to require `Authorization: Bearer <key>`.

```bash
curl http://127.0.0.1:18765/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"muse-chat","messages":[{"role":"user","content":"Hello"}]}'

curl -N http://127.0.0.1:18765/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"muse-chat","stream":true,"messages":[{"role":"user","content":"Hello"}]}'
```

### Tool calling

Send OpenAI `tools`. The gateway returns `tool_calls` with `finish_reason: "tool_calls"`. Execute them locally, then send back the assistant `tool_calls` message followed by `role: "tool"` messages. `tool_choice: "none"` disables tools; `"required"` or a named tool forces a tool call and returns an error (`tool_call_required`) if Muse refuses after repairs.

### Streaming

SSE responses use the standard OpenAI `chat.completion.chunk` format, ending with `[DONE]`; `stream_options.include_usage` is supported. Replies are completed and validated before chunks are emitted, because tool calls and structured output require parsing the full reply.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `MUSE_COOKIE` | — | Cookie value or file path override |
| `MUSE_APP_DATA_DIR` | `~/.config/muse-app` | Cookie and state directory |
| `MUSE_APP_HOST` / `MUSE_APP_PORT` | `127.0.0.1` / `18765` | Gateway bind address |
| `MUSE_APP_API_KEY` | empty | Require Bearer key on gateway |
| `MUSE_APP_REPLY_TIMEOUT` | `240` | Seconds to wait for a Muse reply |
| `MUSE_APP_MAX_PROMPT_CHARS` | `180000` | Transcript cap with explicit truncation marker |
| `MUSE_APP_KEEP_THREADS` | `0` | Set `1` to keep created Muse side chats |
| `MUSE_APP_DEBUG` | `0` | Log link and HTTP events to stderr |

## Important limits

- Muse Web is a **personal cloud agent**, not a stateless foundation-model endpoint. Its system prompt, persona, and **account-level memories** can still affect replies even when instructed not to use memory. A **dedicated Muse account** is recommended for API use.
- Muse has no native function-calling or JSON-schema guarantees. Tool calls and structured output are **prompt-emulated**, validated locally, with at most 2 repair nudges.
- Sampling parameters (`temperature`, `top_p`, `max_tokens`) are ignored.
- Token usage is estimated from character counts, not reported by Muse.
- `/v1/responses` returns `501` until implemented; use `/v1/chat/completions`.
- This uses an unofficial internal protocol and may break if Muse changes its gateway.

## Tests

```bash
npm test
```

Offline tests use Node's test runner and cover cookie parsing, schema validation, reply parsing, prompt serialization, read-only tools, repair loops, and the HTTP gateway with a fake Muse gateway.

## License

MIT. Not affiliated with Muse.
