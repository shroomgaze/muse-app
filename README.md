<p align="center">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/mascot.webp" alt="muse-app mascot" width="420">
</p>

<h1 align="center">Your Muse Agent, Everywhere</h1>

<p align="center">
  <strong>Use your personal <a href="https://muse.ai">Muse</a> web agent in any harness.</strong><br>
  Native providers for <a href="https://pi.dev">Pi</a> and
  <a href="https://opencode.ai">OpenCode</a>, an
  <a href="https://antigravity.google">Antigravity</a> plugin over
  <a href="https://modelcontextprotocol.io">MCP</a>, a standalone CLI,<br>
  and an <a href="https://platform.openai.com/docs/api-reference">OpenAI-compatible</a>
  gateway for every other harness and client —
  <a href="https://hermes-agent.nousresearch.com">Hermes</a>,
  <a href="https://openbot.run/">OpenBot</a>,
  <a href="https://openclaw.ai">OpenClaw</a>,
  <a href="https://cline.bot">Cline</a>,
  <a href="https://continue.dev">Continue</a>,
  <a href="https://aider.chat">Aider</a>,
and anything else that speaks OpenAI.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/muse-app"><img src="https://img.shields.io/npm/v/muse-app?label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/muse-app"><img src="https://img.shields.io/npm/dt/muse-app?label=downloads" alt="npm downloads"></a>
  <a href="https://github.com/shroomgaze/muse-app/releases/latest"><img src="https://img.shields.io/github/v/release/shroomgaze/muse-app" alt="GitHub release"></a>
  <a href="https://github.com/shroomgaze/muse-app/actions/workflows/ci.yml"><img src="https://github.com/shroomgaze/muse-app/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/shroomgaze/muse-app/stargazers"><img src="https://img.shields.io/github/stars/shroomgaze/muse-app" alt="GitHub stars"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen" alt="Node >= 22">
  <img src="https://img.shields.io/badge/dependencies-0-blue" alt="Zero dependencies">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT license"></a>
</p>

## Contents

- [Quick start](#quick-start)
- [Choose your frontend](#choose-your-frontend)
- [Install](#install)
- [How to use](#how-to-use)
- [Why](#why)
- [Model](#model)
- [Features](#features)
- [Login](#login)
- [CLI examples](#cli-examples)
- [Gateway](#gateway)
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [Important limits](#important-limits)
- [Tests](#tests)
- [Contributing](#contributing)

## Quick start

```bash
npm install -g muse-app
muse-app login
muse-app ask "Say hello in one sentence"
```

Run the gateway for any OpenAI-compatible client:

```bash
muse-app serve
# or detached: muse-app serve --background  (then: muse-app status | logs | stop)
# OpenAI base URL: http://127.0.0.1:18765/v1
# model: muse-spark-1.3
```

## Choose your frontend

One shared core, five ways in. Every frontend uses the same login,
the same SQLite state (`~/.config/muse-app/muse-app.db`: settings,
accounts, sessions, API keys, usage), and the same no-chat-pile-up
session lifecycle.

| Harness | What it is | Best for | Server | Tools | Streaming | Sessions | Dashboard |
|---|---|---|---|---|---|---|---|
| **[Gateway](https://platform.openai.com/docs/api-reference)** | OpenAI-compatible HTTP server | Any OpenAI client, other apps, LAN sharing | Yes, `muse-app serve` | Emulated + validated | SSE | Prefix cache, one side chat per conversation | Yes, `/admin` |
| **CLI** | `muse-app ask` in your terminal | Scripts, quick questions, pipes | No | `--tools readonly` | Token stream | One-shot, deleted after | — |
| **[Pi](https://pi.dev)** | Native Pi model provider | Coding in Pi with Muse as the model | No, in-process | Pi tools | Yes | One Pi session = one pinned side chat | — |
| **[OpenCode](https://opencode.ai)** | Native OpenCode model provider | Coding in OpenCode with Muse as the model | No, in-process | OpenCode tools | Yes | Prefix cache per conversation | — |
| **[Antigravity](https://antigravity.google)** | Plugin + MCP tools (`ask_muse`, `muse_quota`) | Delegating reviews/second opinions | No, MCP stdio | Muse as a tool result | No | Optional named `session`; one-shot otherwise | — |

All five share the multi-account pool with quota-aware routing.

Via the gateway (OpenAI-compatible, base URL `http://127.0.0.1:18765/v1`):

- [Hermes](https://hermes-agent.nousresearch.com)
- [OpenBot](https://openbot.run/)
- [OpenClaw](https://openclaw.ai)
- [Cline](https://cline.bot)
- [Continue](https://continue.dev)
- [Aider](https://aider.chat)
- Any other OpenAI client

Rule of thumb: use the **native extension** for your coding agent
(no server, pinned sessions), the **gateway** for everything else
that speaks OpenAI, the **CLI** for scripts, and **Antigravity**
when Muse should be a delegate rather than the driver.

## Install

| Frontend | Install | Then |
|---|---|---|
| Gateway + CLI | `npm install -g muse-app` ([npm](https://www.npmjs.com/package/muse-app)) | `muse-app login`, then `muse-app serve` or `muse-app ask "…"` |
| Pi | `muse-app install pi` | `/login` in Pi, pick `muse-app/muse-spark-1.3` |
| OpenCode | `muse-app install opencode` | Pick `muse-app/muse-spark-1.3` |
| Antigravity | `muse-app install antigravity` | Ask for `muse-worker`, or call `ask_muse` |
| Any MCP host | `muse-app install mcp` (prints config) | Tools: `ask_muse`, `muse_quota` |

From a checkout (all frontends):

```bash
git clone https://github.com/shroomgaze/muse-app.git
cd muse-app
npm link          # global `muse-app` command
npm test          # offline suite, no account needed
```

Install commands run the harness installer for you (`--local` uses this checkout, `--dry-run` only prints). OpenCode provider config they write:

```jsonc
// opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "muse-app": {
      "name": "Muse App (Muse Web)",
      "package": "file:///path/to/muse-app/extensions/opencode/index.mjs",
      "models": { "muse-spark-1.3": { "name": "Muse Spark 1.3" } }
    }
  }
}
```

## How to use

**1. Log in once** (shared by every frontend):

```bash
muse-app login     # imports your signed-in muse.ai browser cookie
muse-app whoami
muse-app quota
```

**2a. Terminal:**

```bash
muse-app ask "Explain this repo in one paragraph"
cat error.log | muse-app ask "What went wrong?"
muse-app ask --tools readonly "Where is auth handled?"
```

**2b. Gateway + any OpenAI client:**

```bash
muse-app serve     # http://127.0.0.1:18765/v1, model muse-spark-1.3
curl http://127.0.0.1:18765/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"muse-spark-1.3","messages":[{"role":"user","content":"hello"}]}'
```

Point your client's base URL at `http://127.0.0.1:18765/v1`. Create
API keys in the dashboard if other apps/people connect.

**2c. Dashboard:** open `http://127.0.0.1:18765/admin` while serving.

<p align="center"><img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/dashboard.webp" alt="muse-app admin dashboard" width="760"></p>
Password-only login, default password `admin` (change it in
Settings). The dashboard has five real pages:

- **Overview** — setup, health, quota, and attention items
- **Activity** — usage summary, request filters, live tail, and CSV export
- **Accounts** — import, rename, enable/disable, revalidate, and remove Muse accounts
- **API keys** — create, expire, disable, rotate, and revoke client keys
- **Settings** — grouped behavior settings, backup/diagnostics, and side-chat cleanup

State is stored in SQLite.

**2d. Coding agents:** install the Pi/OpenCode extension above and
select `muse-app/muse-spark-1.3` as the model; in Antigravity, delegate
to the bundled `muse-worker` subagent or call `ask_muse` directly.

## Why

- **No chat pile-up.** Every side chat created on your Muse account is recorded in a persistent ledger and deleted when its session ends or expires. Auxiliary one-shot calls (titles, memory, evaluation) are ephemeral and deleted immediately.
- **Zero runtime dependencies.** Node.js `>= 22` on macOS, Linux, and Windows, pure ESM, no browser automation, no sidecar. The wire protocol (Noise XX, protobuf envelopes, WebSocket transport) is implemented from scratch in `src/`.
- **Real tool calling.** Prompt-emulated, JSON-Schema-validated, with bounded repair. Malformed tool envelopes never leak to the user as raw text.
- **Quiet by default.** Fast turns produce no thinking block; progress appears only when a turn actually runs long, and can be turned off.
- **One core, every harness.** Native Pi/OpenCode providers, an Antigravity MCP plugin, this gateway, and a CLI — all over one shared core. See [docs/ROADMAP.md](docs/ROADMAP.md).

```
OpenAI client / CLI / coding agent
        |               
        v
muse-app (Node.js)
  |- cookie -> auth token
  |- VM lookup -> VM token
  |- WSS Noise channel (Authorization: Bearer header)
  |- Noise XX + protobuf transport (implemented in this package)
  `- chat stream, subscription, history, session delete
        |
        v
Your Muse cloud agent
```

## Model

One model ID is exposed: `muse-spark-1.3`, with display name **Muse Spark 1.3** (`name` and `display_name` in
`GET /v1/models` and `GET /v1/models/:id`), served by your personal Muse web agent. Model metadata also lists
`input_modalities: ["text", "image", "audio", "video", "pdf"]` and `output_modalities: ["text"]`, plus the
capability shapes model-list probes read (`context_length`, `limit`, `top_provider.max_completion_tokens`,
`modalities`, `architecture.input_modalities`, `reasoning.supported_efforts`): a 1,048,576-token context
window, 131,072 max output tokens, and a single fixed reasoning effort (`medium`). Muse has no
thinking-level knob — effort is decided server-side and `reasoning_effort` is ignored — so only one
effort is advertised: enough for clients to register the model as reasoning-capable and
render progress, without offering a fake low/medium/high choice.
The gateway accepts the `model` field for client compatibility and echoes it back, but all requests run on the
same upstream agent.

## Features

- **OpenAI-compatible gateway**
  - `GET /v1/models`
  - `POST /v1/chat/completions` (streaming SSE and non-streaming)
  - `POST /v1/responses` (streaming and non-streaming, `previous_response_id`, text and function-call outputs)
  - `GET /healthz` and `GET /readyz`
  - Tool calling emulation (`tools`, `tool_choice`, `parallel_tool_calls`) with JSON Schema validation and bounded repair prompts
  - Structured outputs (`response_format` on Chat Completions, `text.format` on Responses) with validation and bounded repair
  - OpenAI-shaped errors and estimated token usage
- **Multimodal inputs**
  - Text, images, audio, video, and PDFs are attached inline as data URLs or base64
  - Chat Completions: `text`, `image_url`, `file`, `input_audio`
  - Responses: `input_text`, `input_image`, `input_file`, `input_audio`, `video_url` / `input_video`
  - Small attachments stay inline; files above 9 MiB are uploaded chunked to the Muse VM workspace (up to 100 MB)
  - Remote HTTP(S) attachment URLs are not fetched; inline data is required
- **Streaming**
  - Plain-text replies stream through Muse's `/chat/subscribe` channel as token deltas (SSE `chat.completion.chunk` or Responses events)
  - Tool-call and structured-output modes are buffered, validated, and then emitted in the same SSE format
- **Conversation/prefix cache**
  - Enabled by default in single-account mode: exact message prefixes reuse the same Muse side chat and send only the appended messages
  - Bounded in-memory LRU with TTL; evicted chats are deleted
- **Multi-account pool**
  - Muse accounts saved in SQLite (legacy `accounts.json` imported), quota/health-aware routing, cooldown for failing accounts, and dashboard import/rename/enable/disable/revalidate/remove
- **SQLite state, admin dashboard, and usage**
  - Settings, accounts, session ledger, API keys (SHA-256 hashes only), usage history, and admin login in `muse-app.db` (`node:sqlite`, zero dependencies)
  - Dashboard pages at `/admin/overview`, `/admin/activity`, `/admin/accounts`, `/admin/keys`, and `/admin/settings` (zero external assets, mascot included)
  - Activity ranges, zero-filled daily charts, error/cache rates, p50/p95 latency, request search/filters, live tail, and CSV export
  - API keys with expiry, disable/enable, rotation, duplicate-name protection, and one-time secret display
  - Password-only admin login with throttling, CSRF/Origin checks, secure cookies over HTTPS, and mandatory default-password change for remote binds
  - Legacy `MUSE_APP_ADMIN_KEY` Bearer still works for scripts
- **Standalone CLI**
  - Global command `muse-app`
  - `muse-app login`, `logout`, `whoami`, `quota`, `models`, `ask`, `serve`, `mcp`, `install`, `keys`, `reset-admin-password`
  - `ask` streams plain-text output by default; supports `-m/--model`, `-s/--system`, `--system-file`, `--schema`, `--json`, `-o/--output`, `--stream`/`--no-stream`, `-f/--file`, `-i/--image`, `--timeout`
  - `ask --tools readonly` enables sandboxed local read-only tools (`read`, `ls`, `find`, `grep`) with `--cwd`, `--max-turns`, and `--verbose`
- **Direct protocol implementation**
  - Noise `XX_25519_AESGCM_SHA256`, protobuf envelopes, chunked transport frame reassembly, WebSocket upgrade/framing, wake/retry, NDJSON chat subscription, and gateway requests are implemented from scratch in `src/`.

## Login

Muse does not offer an OAuth or device-code flow; the web app authenticates with the `hatch_sess` cookie.
`muse-app login` validates a login with Muse and saves it as the default account in `~/.config/muse-app/muse-app.db` (mode `0600`):

```bash
muse-app login
muse-app login --browser
muse-app login --cookie /path/to/cookie.txt
```

How login finds the cookie:

1. `--cookie` or `MUSE_COOKIE` (value or file path) when supplied.
2. A best-effort import from a signed-in local browser cookie store (Chromium-family profiles, Firefox, Safari).
   This is read locally and never sent anywhere until validated with Muse.
3. On an interactive terminal, `muse-app login` offers to open `https://muse.ai/`; after you sign in, press Enter
   and it imports the browser cookie automatically, with a paste fallback if the browser store is unavailable.
4. Piped stdin can also supply a cookie or cookie file path.

Saved cookies are detected automatically by every command, in this order: `MUSE_COOKIE`, then
the database. No login step is needed for later `ask`, `quota`, `whoami`, or `serve` commands.
Use `muse-app logout` to remove the saved cookie; browser stores themselves are never modified.

Accepted cookie formats:

- Cookie header (`hatch_sess=...; ...`)
- Bare `hatch_sess` value
- JSON (`{"cookies":{...}}` or flat object)
- Netscape cookie jar (`muse.ai` / `.muse.ai` rows, including `#HttpOnly_`)

## CLI examples

```bash
muse-app ask "Reply with exactly: OK"
muse-app ask -m muse-spark-1.3 -s "Be concise." "Explain Noise XX in two sentences"
muse-app ask --system-file prompts/reviewer.txt "Review this module"
muse-app ask "Return JSON with color blue" \
  --schema '{"type":"object","properties":{"color":{"type":"string"}},"required":["color"]}'
muse-app ask --tools readonly --cwd . --verbose "Read package.json and tell me the package name"
muse-app ask "Describe this screenshot" -i ./shot.png
muse-app ask "Summarize this PDF" -f ./report.pdf
muse-app ask "Transcribe or describe this audio" -f ./clip.mp3
muse-app ask "Describe this video" -f ./clip.mp4
muse-app ask "Summarize this file" -f ./notes.md --json
muse-app ask --no-stream -o review.md "Write a short review"
muse-app quota
muse-app whoami
muse-app models
muse-app keys list
muse-app keys create laptop
muse-app keys revoke key_xxxxxxxxxxxx
```

## Gateway

```bash
MUSE_APP_API_KEY=my-key muse-app serve --port 18765
# OpenAI base URL: http://127.0.0.1:18765/v1
```

If no API key is configured (no env keys and no stored keys), requests are accepted with any or no API key. Once an env key or stored key exists, `/v1/*` requires `Authorization: Bearer <key>`.

```bash
curl http://127.0.0.1:18765/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"muse-spark-1.3","messages":[{"role":"user","content":"Hello"}]}'

curl -N http://127.0.0.1:18765/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"muse-spark-1.3","stream":true,"messages":[{"role":"user","content":"Hello"}]}'
```

### Custom provider clients

When adding muse-app as a custom OpenAI-compatible provider in another client, use base URL
`http://127.0.0.1:18765/v1` (keep the `/v1` suffix: clients probe `<baseUrl>/models`) and model
`muse-spark-1.3`. Clients typically read the model metadata above when the provider is
added/detected and store it; if you added the provider before upgrading muse-app, edit/re-detect it
so the client picks up the reasoning effort, context window, and image/PDF inputs — otherwise it may
register the model as non-reasoning with a small default context window and text-only input, and
streamed `reasoning_content` progress will not render as a thinking block. Some clients only expose
a subset of input modalities (e.g. image, or image/PDF) even though audio/video attachments work
through the API directly.

### Chat Completions tools and structured output

Send OpenAI `tools`. The gateway returns `tool_calls` with `finish_reason: "tool_calls"`. Execute them locally, then send back the assistant `tool_calls` message followed by `role: "tool"` messages. `tool_choice: "none"` disables tools; `"required"` or a named tool forces a tool call and returns an error (`tool_call_required`) if Muse refuses after repairs.

`response_format` supports `{"type":"json_object"}` and `{"type":"json_schema", "json_schema": {"name": ..., "schema": ...}}`. Invalid replies trigger up to 2 repair prompts before an error is returned.

### Multimodal inputs

Chat Completions content parts can include `image_url`, `file`, and `input_audio`; Responses accepts
`input_image`, `input_file`, `input_audio`, and `video_url`/`input_video`. Inline attachments use data URLs
(`data:<mime>;base64,...`) or raw base64 with a filename/MIME type:

```json
{
  "role": "user",
  "content": [
    { "type": "text", "text": "Summarize this PDF and the image." },
    { "type": "file", "file": { "filename": "report.pdf", "file_data": "data:application/pdf;base64,JVBERi0=" } },
    { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAAA" } }
  ]
}
```

Attachments up to the `inlineFileMaxBytes` setting (default 9 MiB) are sent inline with the chat message. Larger
files (up to 100 MB) are uploaded to the Muse VM workspace in 512 KiB chunks and referenced as a file attachment.
Each attachment is capped at 100 MB and 16 attachments are allowed per request. Remote attachment URLs are not
fetched.

The `maxBodyBytes` setting (default 32 MiB) limits the gateway HTTP request body, including
base64 attachment data; raise it for larger inline uploads.

### Responses API

```bash
curl http://127.0.0.1:18765/v1/responses \
  -H "Content-Type: application/json" \
  -d '{"model":"muse-spark-1.3","instructions":"Be brief.","input":"Say hello"}'
```

Supported request fields include `input` (string or item array), `instructions`, `tools` (`{type:"function", name, description, parameters}`), `tool_choice`, `text.format` (`text`, `json_object`, `json_schema`), `stream`, `store`, and `previous_response_id`.

Responses are stored in memory for `previous_response_id` follow-ups when `store` is not `false` (default TTL 1 hour, max 100). They are not persisted across server restarts. Response output items are `message` (`output_text`) or `function_call`; streaming emits standard Responses SSE events (`response.created`, `response.output_text.delta`, `response.function_call_arguments.delta`, `response.completed`, and related events).

### Streaming

Chat Completions streaming uses `chat.completion.chunk` events ending with `data: [DONE]`; `stream_options.include_usage` is supported. Responses streaming uses typed `event:` + `data:` SSE frames.

Plain-text replies stream incrementally from Muse's subscription deltas. Muse activity updates (and commentary narration) are also sent as OpenAI-compatible `reasoning_content` deltas so clients that render reasoning can show progress; tool turns additionally get one synthesized progress line (e.g. "Reviewing list_agents result, planning next step") so a reasoning block exists even when Muse emits no activity. The Responses API streams the same lines as reasoning summary items. Replies that involve tool calls or structured output are completed and validated first because their output must be parsed before it can be sent. Parallel tool calls are returned together in one assistant response, with stable indices in streaming responses.

### Prefix/thread cache

For a single account, requests whose messages start with the exact messages of a previous request reuse that request's Muse side chat and send only the new messages. The cache is in-memory, bounded, and expires after a TTL; expired or evicted chats are deleted. Disable it with the `threadCache` setting in the dashboard.

Clients that send an explicit session id (`x-session-id` / `x-conversation-id` header, or `metadata.session_id` / `session_id` in the body) get session affinity: their tool conversation is pinned to one Muse side chat even if the system prompt changes or history is compacted (the chat is resynced with the full current context), and pinned turns are serialized. No-tool auxiliary calls never pin, so title/memory/evaluation calls cannot pollute the main chat even when they carry the same id.

Agent harnesses also fire auxiliary one-shot calls (chat titles, memory extraction, evaluation) alongside the main tool conversation; each is a separate conversation, so each briefly gets its own side chat. Structured-output no-tool calls are never cached and their side chat is deleted immediately after the reply; other no-tool calls use a short cache TTL (`oneshotTtlMs` setting, default 60s, `0` = delete immediately) instead of the full thread TTL, while the main tool conversation stays cached.

Side chats do not accumulate: at most `threadCacheMax` (default 24) exist at once, each is deleted after the idle TTL, on eviction, or on shutdown, and failed deletions are retried by a periodic cleanup sweep. Every created session id is also recorded in the SQLite session ledger before the first message is sent, with its owning account, last-used time, and delete state/attempts, and removed only after deletion succeeds, so chats orphaned by a gateway crash are swept on the next start instead of piling up in your Muse chat list. Staleness is idle time, so a long conversation used a minute ago is never swept. On `serve`, enabled accounts are pre-connected in the background so the first request does not pay token, VM wake, WebSocket, and handshake latency. Enable the `keepThreads` setting to opt out of deletion entirely (debugging).

In multi-account mode the CLI disables the thread cache because the next request may be routed to a different account.

### Multiple accounts

Add accounts in the dashboard (Accounts → Add account), or seed them
from a legacy `accounts.json` in the data directory, imported into SQLite
on first load:

```json
{
  "accounts": [
    { "id": "primary", "label": "Primary", "cookie": "hatch_sess=..." },
    { "id": "backup", "label": "Backup", "cookie": "hatch_sess=...", "enabled": true }
  ]
}
```

The pool prefers accounts with healthy cached quota, deprioritizes tight and exhausted accounts, rotates by least-recent usage, and cools down accounts that fail to connect. Startup and `POST /admin/api/accounts/quota` refresh quota data. Admin responses never include cookies or tokens.

### API keys, admin API, and browser dashboard

State lives in SQLite (`DATA_DIR/muse-app.db`, built-in `node:sqlite`,
zero dependencies): settings, Muse accounts, the session ledger, API
keys, usage history, and admin users/sessions. Legacy `config.json` /
`sessions.json` / `keys.json` / `accounts.json` are imported once and
left in place; the detected browser cookie is seeded as the default
account so it shows in the dashboard. Environment
variables stay for bootstrap secrets (cookie, bind address, env API
keys) and always win over database settings.

```bash
muse-app serve --port 18765
# open http://127.0.0.1:18765/admin
```

Login is password-only. First run seeds the default password
**`admin`**:

- On loopback, the dashboard warns until you change it in Settings.
- On a non-loopback bind or remote forwarded request, changing it is required before other admin pages/API calls work.
- Failed logins are throttled.
- Cookie-authenticated mutations reject cross-site Origin/`Sec-Fetch-Site` requests.
- Sessions use an HttpOnly, SameSite=Strict cookie, with `Secure` added over HTTPS.
- Passwords are scrypt-hashed.
- Forgot the password? Run `muse-app reset-admin-password` on the machine; omit the password argument to generate one.

Dashboard pages are real URLs (`/admin/overview`, `/admin/activity`,
`/admin/accounts`, `/admin/keys`, `/admin/settings`) so refresh,
back/forward, and bookmarks work. JSON endpoints live under
`/admin/api/*`; the previous `/admin/*` JSON paths remain as
compatibility aliases for scripts. `MUSE_APP_ADMIN_KEY` still works
as a legacy Bearer alternative.

| Endpoint | Description |
|---|---|
| `GET /admin`, `/admin/overview`, `/admin/activity`, `/admin/accounts`, `/admin/keys`, `/admin/settings` | Built-in browser dashboard pages |
| `POST /admin/api/login` / `POST /admin/api/logout` | Dashboard session |
| `POST /admin/api/change-password` | Change admin password |
| `GET /admin/api/status` | Version, uptime, bind, auth state, cache/session counts, key counts |
| `GET /admin/api/diagnostics` | Version, bind, database file/size, settings, and counts |
| `GET /admin/api/requests?limit=200` | Recent request log, newest first |
| `GET /admin/api/accounts` | Accounts with quota/health, no secrets |
| `POST /admin/api/accounts` | Add an account (`{"label":"Main","cookie":"hatch_sess=…"}`) |
| `PATCH /admin/api/accounts/:id` | Rename, enable/disable, or change weight |
| `POST /admin/api/accounts/:id/revalidate` | Validate the saved cookie with Muse |
| `DELETE /admin/api/accounts/:id` | Remove an account |
| `POST /admin/api/accounts/quota` | Refresh cached quota for all accounts |
| `GET /admin/api/usage?days=14` | Usage totals, zero-filled daily series, percentiles, account/key breakdowns |
| `GET /admin/api/sessions` | Session ledger rows |
| `POST /admin/api/sessions/cleanup` | Delete stale side chats |
| `DELETE /admin/api/sessions` / `DELETE /admin/api/sessions/:id` | Delete all or one side chat |
| `GET` / `PUT /admin/api/settings` | Read/update validated database settings |
| `GET /admin/api/keys` | List stored API keys, prefix and metadata only |
| `POST /admin/api/keys` | Create a key (`{"name":"laptop","expiresInDays":90}`); secret returned once |
| `PATCH /admin/api/keys/:id` | Rename, enable/disable, or change expiry |
| `POST /admin/api/keys/:id/rotate` | Replace the secret; new secret returned once |
| `DELETE /admin/api/keys/:id` | Revoke a stored key |

Stored keys live in the database as SHA-256 hashes. Environment keys
(`MUSE_APP_API_KEY`, `MUSE_APP_API_KEYS`) are never written to disk.

## Configuration

All frontends (gateway, CLI, Pi, OpenCode, and Antigravity extensions) share one state
directory (`~/.config/muse-app`) and one SQLite database
(`DATA_DIR/muse-app.db`). Settings use camelCase keys mirroring the
variables below (`threadTtlMs`, `threadCacheMax`, `oneshotTtlMs`,
`statusDelayMs`, `maxPromptChars`, `inlineFileMaxBytes`,
`replyTimeoutSeconds`, `keepThreads`, `threadCache`) and are editable
in the admin dashboard. Environment variables win over the database.
On first run, state from the legacy per-frontend location
(`~/.pi/agent/muse`) is copied in once; existing files are never
overwritten and the legacy copy is kept.

Environment variables are bootstrap/deployment only — where state lives,
where the gateway binds, and secrets injected by a deployment. All
behavior settings live in SQLite and are edited in the admin dashboard
(Settings), shared by gateway, CLI, and extensions.

| Variable | Default | Meaning |
|---|---|---|
| `MUSE_COOKIE` | — | Cookie value or file path override |
| `MUSE_APP_DATA_DIR` | `~/.config/muse-app` | State directory (`muse-app.db`, saved cookie) |
| `MUSE_APP_HOST` / `MUSE_APP_PORT` | `127.0.0.1` / `18765` | Gateway bind address |
| `MUSE_APP_API_KEY` | empty | Require this Bearer key on `/v1/*` |
| `MUSE_APP_API_KEYS` | empty | Comma-separated extra Bearer keys |
| `MUSE_APP_ADMIN_KEY` | empty | Legacy Bearer alternative for `/admin/api/*` scripts |
| `MUSE_APP_NO_ENV_FILE` | `0` | Set `1` to skip loading the variables above from `.env` (cwd, then package root) |
| `MUSE_APP_NO_BROWSER_COOKIE` | `0` | Set `1` to disable local browser cookie import during login |
| `MUSE_APP_DEBUG` | `0` | Log link and HTTP events to stderr |

Dashboard settings (SQLite `settings` table):

| Setting | Default | Meaning |
|---|---|---|
| `threadCache` | on | Reuse side chats across turns (single-account) |
| `threadCacheMax` | `24` | Maximum cached Muse sessions |
| `threadTtlMs` | `600000` | Cached session TTL in milliseconds |
| `oneshotTtlMs` | `60000` | Cache TTL for no-tool one-shot calls; `0` deletes immediately |
| `keepThreads` | off | Keep Muse side chats instead of deleting them (debugging) |
| `titleThreads` | on | Title cached side chats `<client> session: <id>` |
| `reasoningStatus` | on | Stream activity as reasoning; off also stops advertising reasoning efforts |
| `statusDelayMs` | `2500` | Buffer status lines so fast turns finish with no thinking block |
| `replyTimeoutSeconds` | `240` | Seconds to wait for a Muse reply |
| `maxPromptChars` | `180000` | Transcript cap with explicit truncation marker |
| `inlineFileMaxBytes` | `9437184` | Attachments above this upload to the Muse workspace |
| `maxBodyBytes` | `33554432` | Gateway HTTP request body limit |

## Security notes

- The gateway binds `127.0.0.1` by default. Before exposing it
  (`--host 0.0.0.0`, LAN, tunnel), set an API key
  (`MUSE_APP_API_KEY` or dashboard keys). The dashboard also forces
  a default-password change for remote binds, but that is not a
  substitute for TLS or a trusted reverse proxy.
- Your Muse cookie is a full account credential. It is stored only
  in `DATA_DIR` (DB and cookie file, mode `0600`), never returned by
  the admin API, and never logged. Treat backups of `DATA_DIR` as
  secrets.
- Unofficial project, not affiliated with Muse; see
  [DISCLAIMER.md](DISCLAIMER.md). Use a dedicated Muse account for
  API use.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `401` / auth errors | Cookie expired: run `muse-app login` again |
| Model missing in client | Base URL must end in `/v1`; re-detect the provider after upgrading |
| No thinking block | Expected on fast turns; set the `statusDelayMs` setting to `0` to always show activity |
| Chats piling up | Check the `keepThreads` setting is off; orphaned chats are swept on next start |
| Dashboard account missing | Restart `serve` once so the default account seeds into SQLite |
| Forgot dashboard password | Run `muse-app reset-admin-password` on the machine |
| Port in use | `muse-app serve --port 18766` |

Update: `npm install -g muse-app@latest` (Pi: `pi update`).
Uninstall: `npm uninstall -g muse-app`, then remove `~/.config/muse-app`
if you also want the saved login and database gone.

## Important limits

- Muse Web is a **personal cloud agent**, not a stateless foundation-model endpoint. Its system prompt, persona, and **account-level memories** can still affect replies even when instructed not to use memory. A **dedicated Muse account** is recommended for API use.
- Muse has no native function-calling or JSON-schema guarantees. Tool calls and structured output are **prompt-emulated**, validated locally, with at most 2 repair nudges.
- Sampling parameters (`temperature`, `top_p`, `max_tokens`) are ignored.
- Token usage is estimated from character counts, not reported by Muse.
- Responses `previous_response_id` state and the prefix/thread cache are in-memory only and reset when the server restarts.
- This uses an unofficial internal protocol and may break if Muse changes its gateway.

## Tests

```bash
npm test
```

Offline tests use Node's test runner (110 tests) and cover the contract fixtures, core import boundary, cookie parsing, schema validation, reply parsing, prompt serialization, read-only tools, repair loops, thread cache and session acceptance, streaming, Chat Completions and Responses endpoints, tool loops, multi-account routing, SQLite state, dashboard/admin API, MCP server, and install plans.

An opt-in live acceptance script runs against your saved login:

```bash
MUSE_APP_LIVE=1 node scripts/live-check.mjs
```

## Roadmap

One shared core with native frontends for coding-agent harnesses (Pi and OpenCode in-process providers, an Antigravity plugin over the `muse-app mcp` MCP server) plus this gateway for every other client. See [docs/ROADMAP.md](docs/ROADMAP.md). Unofficial project; see [DISCLAIMER.md](DISCLAIMER.md).

## License

MIT. Not affiliated with Muse.

## Contributing

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for setup, architecture, and design rules, [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [SECURITY.md](SECURITY.md) for private vulnerability reporting.
