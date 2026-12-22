<p align="center">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/mascot.webp" alt="muse-app mascot" width="420">
</p>

<h1 align="center">Your Muse Agent, Everywhere</h1>

<p align="center">
  <strong>Use your personal <a href="https://muse.ai">Muse</a> web agent in any harness.</strong>
</p>

<p align="center">
  Native providers for <a href="https://pi.dev">Pi</a> and
  <a href="https://opencode.ai">OpenCode</a> ·
  <a href="https://antigravity.google">Antigravity</a> plugin over
  <a href="https://modelcontextprotocol.io">MCP</a> ·
  standalone CLI ·
  <a href="https://platform.openai.com/docs/api-reference">OpenAI-compatible</a>
  gateway for everything else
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

> [!IMPORTANT]
> Unofficial project, not affiliated with Muse. It talks to Muse's
> internal web protocol with your own signed-in cookie, so it can break
> when that protocol changes. A dedicated Muse account for API use is
> recommended. See [DISCLAIMER.md](DISCLAIMER.md) and
> [Important limits](#important-limits).

## Contents

- [Quick start](#quick-start)
- [Choose your frontend](#choose-your-frontend)
- [Install](#install)
- [How to use](#how-to-use)
- [Admin dashboard](#admin-dashboard)
- [How sessions work](#how-sessions-work)
- [Features](#features)
- [Login](#login)
- [Gateway API](#gateway-api)
- [Configuration](#configuration)
- [Security notes](#security-notes)
- [Troubleshooting](#troubleshooting)
- [Important limits](#important-limits)
- [Development](#development)
- [License](#license)

## Quick start

```bash
npm install -g muse-app
muse-app
# The local gateway starts in the background and the dashboard opens.
# First visit shows the setup wizard; connect Muse, then configure a harness.
muse-app ask "Say hello in one sentence"
```

Run the gateway for any OpenAI-compatible client:

```bash
muse-app serve
```

- **Base URL:** `http://127.0.0.1:18765/v1`
- **Model:** `muse-spark-1.3`
- **Dashboard:** `http://127.0.0.1:18765/admin`
- **Server controls:** `muse-app status`, `muse-app logs`, `muse-app stop`, or `muse-app restart`

## Choose your frontend

One codebase, five ways in. The gateway and native Pi/OpenCode providers
share core code and SQLite-backed login/settings. Each running process owns
its own live prompt cache and session manager; SQLite session records let
cleanup coordinate across processes, but do not make the live caches shared.

| Frontend | Integration path | Muse-side tool behavior | Session/cache ownership |
|---|---|---|---|
| **Gateway client** | OpenAI-compatible HTTP; requires `muse-app serve` | Client runs returned tool calls; gateway validates them | Gateway process owns cache; sessions are account-affine |
| **CLI** | Native command-line client; no server | Optional sandboxed, read-only local tools | CLI engine and SQLite ledger; one-shot chats are cleaned up |
| **Pi** | Native Pi provider (in-process), or built-in OpenAI-compatible provider through gateway | Pi runs tools returned in provider-native tool-call events | Native mode: Pi process; endpoint mode: gateway cache |
| **OpenCode** | Built-in OpenAI-compatible provider through gateway (recommended now); native provider code also exists | OpenCode runs tools returned by AI SDK tool-call events | Endpoint mode: gateway cache; native process has its own cache |
| **Antigravity** | MCP plugin / stdio; no gateway required | Antigravity calls Muse as an MCP tool and controls delegation | MCP session key is optional |

### Gateway endpoint or native integration?

Pi and OpenCode can also call the gateway as an ordinary OpenAI-compatible
provider. That path is useful when you already run `muse-app serve` or want
multiple OpenAI-compatible clients to use one gateway process. Configure the
base URL as `http://127.0.0.1:18765/v1`, the model as `muse-spark-1.3`, and
send a gateway API key if authentication is enabled.

A generic endpoint does not install a Pi or OpenCode integration. The harness
uses its standard OpenAI-compatible protocol and handles its own tools. The Pi
extension translates Pi's provider protocol to the shared Muse core. OpenCode's
current recommended path is its built-in OpenAI-compatible provider calling the
gateway. The repository also contains an in-process OpenCode provider, but its
package integration and installer need correction before it is a reliable
default.

Antigravity is different: its integration is MCP, not an OpenAI-compatible
chat endpoint. Use the Antigravity plugin or another MCP host configuration.

Rule of thumb:

- Use the **native Pi extension** when you want Pi's provider integration
  without managing a gateway process.
- Use the **gateway endpoint** for OpenCode today, or when you want one shared
  running service for multiple OpenAI-compatible clients.
- Use the **CLI** for scripts and terminal questions.
- Use **Antigravity/MCP** when Muse should be a delegate, not the driver.

## Install

| Frontend | Install | Then |
|---|---|---|
| Gateway and CLI | `npm install -g muse-app` | Run `muse-app` to start the gateway and open the dashboard setup wizard, or `muse-app ask "…"` for CLI use |
| Pi | `muse-app install pi` | `/login` in Pi, pick `muse-app/muse-spark-1.3` |
| OpenCode | Manual gateway provider setup; see [`extensions/opencode/README.md`](extensions/opencode/README.md) | Start `muse-app serve`, then select `muse-app/muse-spark-1.3` |
| Antigravity | `muse-app install antigravity` | Ask for `muse-worker`, or call `ask_muse` |
| Any MCP host | `muse-app install mcp` | Tools: `ask_muse`, `muse_quota` |

From a checkout:

```bash
git clone https://github.com/shroomgaze/muse-app.git
cd muse-app
npm link
npm test
```

Install commands run the harness installer for you:

- `--local` uses this checkout instead of the published package.
- `--dry-run` prints the plan without changing anything.

## How to use

### 1. Log in once

```bash
muse-app login
muse-app whoami
muse-app quota
```

The login is shared by every frontend. See [Login](#login) for how the
cookie is found and stored.

### 2. Ask from the terminal

```bash
muse-app ask "Explain this repo in one paragraph"
cat error.log | muse-app ask "What went wrong?"
muse-app ask --tools readonly "Where is auth handled?"
muse-app ask "Describe this screenshot" -i ./shot.png
muse-app ask "Summarize this PDF" -f ./report.pdf
```

More CLI examples:

```bash
muse-app ask -m muse-spark-1.3 -s "Be concise." "Explain Noise XX in two sentences"
muse-app ask --system-file prompts/reviewer.txt "Review this module"
muse-app ask "Return JSON with color blue" \
  --schema '{"type":"object","properties":{"color":{"type":"string"}},"required":["color"]}'
muse-app ask --tools readonly --cwd . --verbose "Read package.json and tell me the package name"
muse-app ask "Transcribe or describe this audio" -f ./clip.mp3
muse-app ask "Describe this video" -f ./clip.mp4
muse-app ask "Summarize this file" -f ./notes.md --json
muse-app ask --no-stream -o review.md "Write a short review"
muse-app models
muse-app keys list
muse-app keys create laptop
muse-app keys revoke key_xxxxxxxxxxxx
```

### 3. Serve any OpenAI-compatible client

```bash
muse-app serve
```

```bash
curl http://127.0.0.1:18765/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"muse-spark-1.3","messages":[{"role":"user","content":"hello"}]}'
```

Point your client at:

- **Base URL:** `http://127.0.0.1:18765/v1` (keep the `/v1` suffix)
- **Model:** `muse-spark-1.3`
- **API key:** any value when no key is configured; a real key once you create one

### 4. Use a coding agent

For Pi, install the native extension and select `muse-app/muse-spark-1.3`.
For OpenCode, start the gateway and use the built-in OpenAI-compatible
provider configuration in [`extensions/opencode/README.md`](extensions/opencode/README.md).
In Antigravity, delegate to the bundled `muse-worker` subagent or call
`ask_muse` directly.

## Admin dashboard

Open `http://127.0.0.1:18765/admin` while the gateway is serving.

<p align="center">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/dashboard.webp" alt="muse-app admin dashboard" width="760">
</p>

Login is password-only. The first run seeds the default password
**`admin`**:

- On loopback, the dashboard warns until you change it.
- On a non-loopback bind or remote forwarded request, changing it is required first.
- Forgot it? Run `muse-app reset-admin-password` on the machine.

Five real pages, so refresh, back/forward, and bookmarks work:

- **Overview** — setup checklist, health, quota, and attention items
- **Activity** — usage summary, request search and filters, live tail, CSV export
- **Accounts** — import, rename, enable/disable, revalidate, and remove Muse accounts
- **API keys** — create, expire, disable, rotate, and revoke client keys
- **Settings** — grouped behavior settings, diagnostics, backup guidance, and side-chat cleanup

## How sessions work

Muse is a stateful web agent, so every conversation needs a side chat
on your Muse account. muse-app manages those chats so they neither pile
up nor lose context:

- **Recorded before use.** Every side chat is written to the SQLite
  session ledger before the first message is sent, with its owning
  account, last-used time, and delete state. A crash cannot orphan a
  chat silently.
- **Delta turns.** When a request starts with the exact messages of a
  previous request, the same side chat is reused and only the new
  messages are sent.
- **Persistent cache.** Cache metadata (hashes and counts only, never
  raw prompts) is stored in SQLite, so exact-turn continuity survives a
  restart or crash. Turn it off with the `persistThreads` setting.
- **Account affinity.** A cached chat lives on one Muse account, so
  cache hits route back to that account. Multi-account mode keeps the
  cache enabled; if the owning account is unavailable, the full context
  is replayed into a fresh chat on another account.
- **Self-healing.** Cached chats are validated before a delta is sent.
  If a chat was deleted outside muse-app, it is recreated once with the
  full context instead of failing the turn.
- **Subscribe before send.** The reply subscription opens before the
  turn is sent, so no delta or completion event can slip in between.
- **Warm connections.** Enabled accounts pre-connect in the background
  on `serve`, so the first request does not pay token, VM wake,
  WebSocket, and handshake latency.
- **No pile-up.** At most `threadCacheMax` chats (default 24) exist at
  once. Idle chats expire after `threadTtlMs` (default 10 minutes),
  evicted chats are deleted, and failed deletions are retried by a
  cleanup sweep with attempts and last error visible in Settings.
- **Safe cleanup.** An instance lease with heartbeat plus atomic delete
  claims stop two processes from racing the same chat. Staleness means
  idle time, so a long conversation used a minute ago is never swept.
- **Ephemeral auxiliaries.** Structured-output one-shot calls (titles,
  memory extraction, evaluation) are never cached and are deleted as
  soon as the reply lands. Other no-tool calls use the short
  `oneshotTtlMs` lifetime instead of the full thread TTL.
- **Recognizable titles.** Cached chats are titled
  `<client> session: <DB session id>` in Muse (for example
  `OpenBot session: 4e371514-…`). Client name, client session id, and
  title are recorded in SQLite, so dashboard activity matches the Muse
  chat list.
- **Session pinning.** Clients that send an explicit session id
  (`x-session-id` or `x-conversation-id` header, or
  `metadata.session_id` / `session_id` in the body) pin their tool
  conversation to one side chat, even after history compaction. Pinned
  turns are serialized, and no-tool auxiliary calls never pin.

Enable `keepThreads` only for debugging; it opts out of deletion.

## Features

### Gateway

- `GET /v1/models` and `GET /v1/models/:id`
- `POST /v1/chat/completions` (streaming SSE and non-streaming)
- `POST /v1/responses` (streaming and non-streaming, `previous_response_id`)
- `GET /healthz` and `GET /readyz`
- Tool calling emulation with JSON Schema validation and bounded repair
- Structured outputs with validation and bounded repair
- OpenAI-shaped errors and estimated token usage
- API keys with expiry, disable/enable, rotation, and one-time secret display

### Model

One model ID is exposed: `muse-spark-1.3`, display name **Muse Spark 1.3**.

- Context window: 1,048,576 tokens
- Max output: 131,072 tokens
- Input modalities: text, image, audio, video, PDF
- Output modality: text
- Reasoning: one fixed effort (`medium`) is advertised so clients render
  progress; Muse decides effort server-side and `reasoning_effort` is ignored

The gateway accepts the `model` field for client compatibility and echoes
it back, but every request runs on the same upstream agent.

### Tools and structured output

- Send OpenAI `tools`; receive `tool_calls` with `finish_reason: "tool_calls"`
- Execute tools locally, then send back the assistant `tool_calls`
  message followed by `role: "tool"` messages
- `tool_choice`: `"none"`, `"required"`, or a named tool
- Parallel tool calls return together, with stable streaming indices
- `response_format`: `{"type":"json_object"}` or
  `{"type":"json_schema", "json_schema": {"name": …, "schema": …}}`
- Invalid replies trigger up to 2 repair prompts before an error is returned
- Malformed tool envelopes never leak to the user as raw text

### Multimodal inputs

- Chat Completions parts: `text`, `image_url`, `file`, `input_audio`
- Responses parts: `input_text`, `input_image`, `input_file`,
  `input_audio`, `video_url` / `input_video`
- Inline attachments use data URLs (`data:<mime>;base64,…`) or raw
  base64 with a filename and MIME type
- Attachments up to `inlineFileMaxBytes` (default 9 MiB) ride inline
- Larger files (up to 100 MB) upload in chunks to the Muse VM workspace
- Each attachment is capped at 100 MB; 16 attachments per request
- Remote HTTP(S) attachment URLs are not fetched; inline data is required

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

### Streaming

- Chat Completions streams `chat.completion.chunk` events ending with
  `data: [DONE]`; `stream_options.include_usage` is supported
- Responses streams typed `event:` and `data:` SSE frames
- Plain-text replies stream incrementally from Muse subscription deltas
- Muse activity streams as `reasoning_content` progress, buffered by
  `statusDelayMs` so fast turns produce no thinking block
- Tool-call and structured-output replies are completed and validated
  first, because their output must be parsed before it can be sent

### Accounts and quota

- Multiple Muse accounts in SQLite, added from the dashboard or imported
  from a legacy `accounts.json`
- Quota-aware routing: healthy accounts first, tight and exhausted
  accounts later, additional-token balances respected
- Least-recently-used rotation with per-account weights
- Cooldown for accounts that fail to connect, with fallthrough to the next
- Per-account access-token caching with singleflight de-duplication
- Background pre-connect on `serve` and quota refresh on startup
- Admin responses never include cookies or tokens

### State and dashboard

- SQLite state via built-in `node:sqlite`, zero dependencies
- Settings, accounts, session ledger, API keys, usage history, and
  admin login in one database file
- API keys stored as SHA-256 hashes only; secrets shown once
- Activity ranges (1/7/14/30 days), zero-filled daily charts,
  error/cache rates, p50/p95 latency, request filters, live tail, CSV export
- Password-only admin login with throttling, CSRF/Origin checks,
  secure cookies over HTTPS, and mandatory default-password change for
  remote binds
- Legacy `MUSE_APP_ADMIN_KEY` Bearer still works for scripts

### CLI

- Commands: `login`, `logout`, `whoami`, `quota`, `models`, `ask`,
  `serve`, `status`, `logs`, `stop`, `restart`, `mcp`, `install`, `keys`,
  `reset-admin-password`
- `ask` streams plain text by default
- `ask` options: `-m/--model`, `-s/--system`, `--system-file`,
  `--schema`, `--json`, `-o/--output`, `--stream` / `--no-stream`,
  `-f/--file`, `-i/--image`, `--timeout`
- `ask --tools readonly` enables sandboxed local read-only tools
  (`read`, `ls`, `find`, `grep`) with `--cwd`, `--max-turns`, `--verbose`

### Direct protocol implementation

- Noise `XX_25519_AESGCM_SHA256` handshake
- Protobuf envelopes and chunked transport frame reassembly
- WebSocket upgrade and framing
- VM lookup, wake, and retry
- NDJSON chat subscription and history
- No browser automation, no sidecar, no runtime dependencies

```text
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

## Login

Muse does not offer an OAuth or device-code flow; the web app
authenticates with the `hatch_sess` cookie. `muse-app login` validates a
login with Muse and saves it as the default account in
`~/.config/muse-app/muse-app.db` (mode `0600`).

```bash
muse-app login
muse-app login --browser
muse-app login --cookie /path/to/cookie.txt
```

How login finds the cookie:

1. `--cookie` or `MUSE_COOKIE` (value or file path), when supplied.
2. A best-effort import from a signed-in local browser cookie store
   (Chromium-family profiles, Firefox, Safari), read locally and never
   sent anywhere until validated with Muse.
3. On an interactive terminal, an offer to open `https://muse.ai/`;
   after you sign in, press Enter and the cookie imports automatically,
   with a paste fallback.
4. Piped stdin can supply a cookie or cookie file path.

Saved cookies are detected automatically by every command, in this
order: `MUSE_COOKIE`, then the database. Use `muse-app logout` to remove
the saved cookie; browser stores themselves are never modified.

Accepted cookie formats:

- Cookie header (`hatch_sess=…; …`)
- Bare `hatch_sess` value
- JSON (`{"cookies":{…}}` or a flat object)
- Netscape cookie jar (`muse.ai` / `.muse.ai` rows, including `#HttpOnly_`)

Add more accounts in the dashboard (Accounts → Add account), or seed
them from a legacy `accounts.json` in the data directory, imported into
SQLite on first load:

```json
{
  "accounts": [
    { "id": "primary", "label": "Primary", "cookie": "hatch_sess=…" },
    { "id": "backup", "label": "Backup", "cookie": "hatch_sess=…", "enabled": true }
  ]
}
```

## Gateway API

```bash
MUSE_APP_API_KEY=my-key muse-app serve --port 18765
```

- If no API key is configured, requests are accepted with any or no key.
- Once an env key or stored key exists, `/v1/*` requires
  `Authorization: Bearer <key>`.

```bash
curl -N http://127.0.0.1:18765/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"muse-spark-1.3","stream":true,"messages":[{"role":"user","content":"Hello"}]}'
```

```bash
curl http://127.0.0.1:18765/v1/responses \
  -H 'Content-Type: application/json' \
  -d '{"model":"muse-spark-1.3","instructions":"Be brief.","input":"Say hello"}'
```

Responses support `input` (string or item array), `instructions`,
`tools`, `tool_choice`, `text.format`, `stream`, `store`, and
`previous_response_id`. Stored responses live in memory for follow-ups
(default TTL 1 hour, max 100) and do not persist across restarts.

> [!TIP]
> When adding muse-app as a custom provider in another client, keep the
> `/v1` suffix: clients probe `<baseUrl>/models`. If you added the
> provider before upgrading, edit or re-detect it so the client picks up
> the reasoning effort, context window, and image/PDF inputs.

### Admin API

Dashboard pages are real URLs; JSON endpoints live under `/admin/api/*`
(the previous `/admin/*` JSON paths remain as compatibility aliases).

| Endpoint | Description |
|---|---|
| `GET /admin`, `/admin/overview`, `/admin/activity`, `/admin/accounts`, `/admin/keys`, `/admin/settings` | Dashboard pages |
| `POST /admin/api/login` / `POST /admin/api/logout` | Dashboard session |
| `POST /admin/api/change-password` | Change admin password |
| `GET /admin/api/status` | Version, uptime, bind, auth state, cache/session counts |
| `GET /admin/api/diagnostics` | Version, bind, database file/size, settings, counts |
| `GET /admin/api/requests?limit=200` | Recent request log, newest first |
| `GET /admin/api/accounts` | Accounts with quota/health, no secrets |
| `POST /admin/api/accounts` | Add an account (`{"label":"Main","cookie":"hatch_sess=…"}`) |
| `PATCH /admin/api/accounts/:id` | Rename, enable/disable, or change weight |
| `POST /admin/api/accounts/:id/revalidate` | Validate the saved cookie with Muse |
| `DELETE /admin/api/accounts/:id` | Remove an account |
| `POST /admin/api/accounts/quota` | Refresh cached quota for all accounts |
| `GET /admin/api/usage?days=14` | Usage totals, daily series, percentiles, breakdowns |
| `GET /admin/api/sessions` | Session ledger rows with account, state, last used |
| `POST /admin/api/sessions/cleanup` | Delete stale side chats |
| `DELETE /admin/api/sessions` / `DELETE /admin/api/sessions/:id` | Delete all or one side chat |
| `GET` / `PUT /admin/api/settings` | Read/update validated database settings |
| `GET /admin/api/keys` | List stored API keys, prefix and metadata only |
| `POST /admin/api/keys` | Create a key (`{"name":"laptop","expiresInDays":90}`); secret returned once |
| `PATCH /admin/api/keys/:id` | Rename, enable/disable, or change expiry |
| `POST /admin/api/keys/:id/rotate` | Replace the secret; new secret returned once |
| `DELETE /admin/api/keys/:id` | Revoke a stored key |

## Configuration

All frontends share one state directory (`~/.config/muse-app`) and one
SQLite database (`muse-app.db`). Legacy `config.json`, `sessions.json`,
`keys.json`, and `accounts.json` are imported once and left in place.

Environment variables are bootstrap/deployment only: where state lives,
where the gateway binds, and secrets injected by a deployment. Behavior
settings live in SQLite and are edited in the dashboard.

| Variable | Default | Meaning |
|---|---|---|
| `MUSE_COOKIE` | — | Cookie value or file path override |
| `MUSE_APP_DATA_DIR` | `~/.config/muse-app` | State directory |
| `MUSE_APP_HOST` / `MUSE_APP_PORT` | `127.0.0.1` / `18765` | Gateway bind address |
| `MUSE_APP_API_KEY` | empty | Require this Bearer key on `/v1/*` |
| `MUSE_APP_API_KEYS` | empty | Comma-separated extra Bearer keys |
| `MUSE_APP_ADMIN_KEY` | empty | Legacy Bearer alternative for `/admin/api/*` |
| `MUSE_APP_NO_ENV_FILE` | `0` | Set `1` to skip loading variables from `.env` |
| `MUSE_APP_NO_BROWSER_COOKIE` | `0` | Set `1` to disable browser cookie import |
| `MUSE_APP_DEBUG` | `0` | Log link and HTTP events to stderr |

Dashboard settings (SQLite `settings` table):

| Setting | Default | Meaning |
|---|---|---|
| `threadCache` | on | Reuse one side chat per conversation, send only new messages |
| `persistThreads` | on | Restore cached side chats after a restart or crash |
| `threadCacheMax` | `24` | Maximum cached side chats at once |
| `threadTtlMs` | `600000` | Idle side chats are deleted after this long |
| `oneshotTtlMs` | `60000` | Lifetime for auxiliary chats; `0` deletes immediately |
| `keepThreads` | off | Keep side chats after use (debugging) |
| `titleThreads` | on | Title cached side chats `<client> session: <DB session id>` |
| `reasoningStatus` | on | Stream activity as reasoning progress |
| `statusDelayMs` | `2500` | Quiet period before progress lines stream |
| `replyTimeoutSeconds` | `240` | Seconds to wait for a Muse reply |
| `maxPromptChars` | `180000` | Transcript cap with explicit truncation marker |
| `inlineFileMaxBytes` | `9437184` | Attachments above this upload to the Muse workspace |
| `maxBodyBytes` | `33554432` | Gateway HTTP request body limit |

Settings marked restart-required in the dashboard take effect on the
next `serve` or frontend start. The rest apply immediately.

## Security notes

- The gateway binds `127.0.0.1` by default. Before exposing it
  (`--host 0.0.0.0`, LAN, tunnel), set an API key. The dashboard forces
  a default-password change for remote binds, but that is not a
  substitute for TLS or a trusted reverse proxy.
- Your Muse cookie is a full account credential. It is stored only in
  the data directory (mode `0600`), never returned by the admin API,
  and never logged. Treat backups of the data directory as secrets.
- Stored API keys are SHA-256 hashes. Environment keys are never
  written to disk.
- Admin sessions use an HttpOnly, SameSite=Strict cookie, with `Secure`
  added over HTTPS. Passwords are scrypt-hashed, logins are throttled,
  and cookie-authenticated mutations reject cross-site requests.
- Persisted thread-cache rows contain hashes and counts only, never raw
  prompts or messages.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `401` / auth errors | Cookie expired: run `muse-app login` again |
| Model missing in client | Base URL must end in `/v1`; re-detect the provider after upgrading |
| No thinking block | Expected on fast turns; set `statusDelayMs` to `0` to always show activity |
| Chats piling up | Check `keepThreads` is off; orphaned chats are swept on next start |
| Conversation lost context | The owning account may be disabled; check Accounts, then retry |
| Dashboard account missing | Restart `serve` once so the default account seeds into SQLite |
| Forgot dashboard password | Run `muse-app reset-admin-password` on the machine |
| Port in use | `muse-app serve --port 18766` |

Update and uninstall:

```bash
npm install -g muse-app@latest
npm uninstall -g muse-app
```

Removing `~/.config/muse-app` also deletes the saved login and database.

## Important limits

- Muse Web is a **personal cloud agent**, not a stateless
  foundation-model endpoint. Its system prompt, persona, and
  account-level memories can still affect replies. A dedicated Muse
  account is recommended for API use.
- Muse has no native function-calling or JSON-schema guarantees. Tool
  calls and structured output are **prompt-emulated**, validated
  locally, with at most 2 repair nudges.
- Sampling parameters (`temperature`, `top_p`, `max_tokens`) are ignored.
- Token usage is estimated from character counts, not reported by Muse.
- Responses `previous_response_id` state is in-memory only and resets
  when the server restarts. Thread-cache state persists in SQLite.
- This uses an unofficial internal protocol and may break if Muse
  changes its gateway.

## Development

```bash
npm test
```

Offline tests use Node's test runner (114 tests) and cover:

- Contract fixtures and the core import boundary
- Cookie parsing and browser import
- Schema validation, reply parsing, and prompt serialization
- Read-only tools and repair loops
- Thread cache, session pinning, persistence, and self-healing
- Streaming, Chat Completions, and Responses endpoints
- Tool loops and multi-account affinity routing
- SQLite state, dashboard, and admin API
- MCP server and install plans

An opt-in live acceptance script runs against your saved login:

```bash
MUSE_APP_LIVE=1 node scripts/live-check.mjs
```

Architecture and roadmap: [docs/ROADMAP.md](docs/ROADMAP.md). One shared
core (`src/core/`) with thin frontends: gateway and CLI, Pi and OpenCode
in-process providers (or the gateway endpoint when configured manually),
and an Antigravity MCP plugin.

## License

MIT. Not affiliated with Muse.

## Contributing

Contributions welcome:

- Setup, architecture, and design rules: [CONTRIBUTING.md](CONTRIBUTING.md)
- Community expectations: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- Private vulnerability reporting: [SECURITY.md](SECURITY.md)
