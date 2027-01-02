<div align="center">

<img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/banner-muse-app.webp" alt="muse-app — Your Muse agent, everywhere" width="960">

# Your Muse Agent, Everywhere

**Use your personal [Muse](https://muse.ai) web agent in any harness, with real [tool calling](#tools-and-structured-output).**

Coding agents can read, edit, and run, not just chat. Use **[Pi](https://pi.dev)** and **[OpenCode](https://opencode.ai)** as native providers with no gateway to keep running, delegate tasks from **[Antigravity](https://antigravity.google)** and any **[MCP](https://modelcontextprotocol.io)** client, connect **[OpenBot](https://openbot.run/)**, **[Hermes](https://hermesagent.com/)**, and anything OpenAI-compatible through the local gateway, or use the **CLI and dashboard**. The CLI and gateway also expose image generation, image edits, video generation, and audio speech generation; the gateway uses OpenAI-compatible endpoints.

<a href="https://www.npmjs.com/package/muse-app"><img src="https://img.shields.io/npm/v/muse-app?label=npm" alt="npm version"></a>
<a href="https://www.npmjs.com/package/muse-app"><img src="https://img.shields.io/npm/dm/muse-app" alt="npm downloads"></a>
<a href="https://github.com/shroomgaze/muse-app/releases/latest"><img src="https://img.shields.io/github/v/release/shroomgaze/muse-app" alt="GitHub release"></a>
<a href="https://github.com/shroomgaze/muse-app/actions/workflows/ci.yml"><img src="https://github.com/shroomgaze/muse-app/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
<a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%3E%3D22-brightgreen?logo=node.js&logoColor=white" alt="Node.js 22 or newer"></a>
<img src="https://img.shields.io/badge/dependencies-0-blue" alt="Zero dependencies">
<a href="LICENSE"><img src="https://img.shields.io/github/license/shroomgaze/muse-app" alt="MIT license"></a>

[Getting started](#getting-started) | [Choose an integration](#choose-an-integration) | [Features](#features) | [Gateway API](#gateway-api) | [Important limits](#important-limits)

</div>

> [!IMPORTANT]
> **Unofficial project, not affiliated with Muse.** It uses your signed-in
> cookie against Muse's internal web protocol, which can change and break
> it. Use a dedicated account. See [DISCLAIMER.md](DISCLAIMER.md) and
> [Important limits](#important-limits).

---

## Getting started

Already using a coding agent? Paste this one prompt into it and it sets up
muse-app for itself — CLI, the right integration for that agent, and the
media skill — preserving your existing install and update channel:

```text
Read and follow this guide to install muse-app: https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/agent-setup.md
```

Prefer doing it yourself? You need **Node.js 22 or newer** on macOS, Linux,
or Windows. Install muse-app globally (zero dependencies), then start it:

```sh
npm install -g muse-app
muse-app
```

The gateway starts in the background and the dashboard opens in your browser. On
first visit, use the setup wizard to connect a Muse account and choose an agent
integration. The dashboard is at `http://127.0.0.1:18765/admin`.

<p align="center">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/setup-welcome.webp" alt="Setup wizard welcome step" width="32%">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/setup-account.webp" alt="Setup wizard: connect your Muse account" width="32%">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/setup-connect.webp" alt="Setup wizard: connect an agent" width="32%">
  <br><sub>First-run setup wizard: welcome, connect your Muse account, connect an agent.</sub>
</p>

Once an account is connected, try a terminal request:

```sh
muse-app ask "Say hello in one sentence"
```

Check the gateway with `muse-app status` and stop it with `muse-app stop`.
`muse-app serve` runs it in the foreground instead. Installing an update is
user-triggered (`muse-app update`), but the dashboard/status may make a passive
npm version check at most once an hour and show a notice when a newer release
is available. Set `MUSE_APP_NO_UPDATE_CHECK=1` to disable those passive checks.
Opening the dashboard's Update now prompt shows the target release notes first;
if the target is newer than the installed changelog, the gateway fetches that
version's `CHANGELOG.md` from GitHub on demand (no account, machine, or usage
data).

Updating the package outside muse-app (for example `npm install -g
muse-app@dev`) does not restart a gateway that is already running, so the
running process keeps serving its old version until it restarts. The dashboard
detects the newer installed version and offers **Restart gateway** instead of
reinstalling, `muse-app status` warns about the mismatch, and `muse-app
update` restarts the stale background gateway even when the installed package
is already current. A foreground `muse-app serve` still needs a manual
restart.

### Docker

The gateway and dashboard also run as a container image
(`ghcr.io/shroomgaze/muse-app`, `linux/amd64` + `linux/arm64`), published
on every release and rebuilt nightly from `main`:

```sh
docker run -d \
  --name muse-app \
  --restart unless-stopped \
  -p 127.0.0.1:18765:18765 \
  -v muse-app-data:/data \
  -e MUSE_APP_API_KEY=change-me \
  ghcr.io/shroomgaze/muse-app:latest
```

- Dashboard: `http://127.0.0.1:18765/admin` (default password `admin`,
  change it in Settings), then add a Muse account there
- Gateway: `http://127.0.0.1:18765/v1` with the API key above
- State: the `/data` volume holds `muse-app.db` (saved login, settings,
  API keys) — treat it as a secret
- Tags, Compose example, and security notes: [DOCKER.md](DOCKER.md)

## Choose an integration

Pick one path to start; you can add the others later.

| If you want to… | Choose | First step |
|---|---|---|
| Ask Muse from a terminal or script | **CLI** | `muse-app ask "Your question"` |
| Use Muse as a model in Pi | **Pi provider** | Install it in the setup wizard or on the dashboard Connect page, then select `muse-app/muse-spark-1.3` |
| Use Muse in OpenCode | **OpenCode provider** | Install it in the setup wizard or on the dashboard Connect page, then select `muse-app/muse-spark-1.3` |
| Delegate a task to Muse from Antigravity | **Antigravity** | Install it in the setup wizard or on the dashboard Connect page, then ask for `muse-worker` or call `ask_muse` |
| Ask Muse from another MCP client | **MCP** | Copy the MCP snippet from the dashboard Connect page, then call `ask_muse` |
| Use Muse in OpenBot, Hermes, or another OpenAI-compatible app | **Gateway** | Keep the gateway running with `muse-app`, point the app at `http://127.0.0.1:18765/v1`, and select model `muse-spark-1.3` |

All integrations share one core and account database, so connecting an account
once in the setup wizard is enough; no integration needs a separate login.
Standalone native installs (Pi, OpenCode, MCP/Antigravity) also import a
signed-in local browser session automatically on first use and save it to that
database; in Pi, `/login` does the same import explicitly, with a paste
fallback. Pi
and OpenCode run natively without a gateway, and Antigravity and other MCP
clients spawn the MCP server on demand. Only OpenAI-compatible clients need the
gateway to stay running. When overriding the data directory, use the same
`MUSE_APP_DATA_DIR` for every frontend.

Add integrations later from the dashboard Connect page, or from the terminal:
`muse-app install pi`, `muse-app install opencode`,
`muse-app install antigravity`, or `muse-app install mcp`.
Installer options: `--dry-run` prints the plan without changing files;
`--local` uses the current repository checkout instead of the published package.
Without `--channel`, the installer follows the same channel inference as
`muse-app update`: a dev prerelease CLI installs the `dev` plugin build, a
clean version installs `latest`, and `MUSE_APP_UPDATE_CHANNEL` overrides both.

Standalone packages, if you prefer installing an integration directly:

| Package | Install | Guide |
|---|---|---|
| `pi-muse-app` | `pi install npm:pi-muse-app` | [Pi guide](extensions/pi/README.md) |
| `opencode-muse-app` | `opencode plugin add opencode-muse-app` | [OpenCode guide](extensions/opencode/README.md) |
| `agy-muse-app` | `agy plugin install https://github.com/shroomgaze/muse-app/tree/main/extensions/antigravity` | [Antigravity guide](extensions/antigravity/README.md) |
| `mcp-muse-app` | `npx -y mcp-muse-app` | [MCP guide](extensions/mcp/README.md) |

### Agent skills

Two client skills ship in this repository and can be installed into other
agents with the [skills](https://skills.sh) CLI:

- `muse-app-media` — generate, edit, or animate images and videos, or
  generate spoken audio, as local files through the `muse-app image`,
  `muse-app video`, and `muse-app audio` CLI commands
- `agy-muse-app` — ask Muse for heavy reasoning, reviews, and second
  opinions through the `ask_muse` MCP tool, and check usage with
  `muse_quota`

```sh
# Preview the skills in this repository
npx skills add shroomgaze/muse-app --list

# Install one skill for your user account (all projects)
npx skills add shroomgaze/muse-app --skill muse-app-media -g
npx skills add shroomgaze/muse-app --skill agy-muse-app -g
```

- Omit `-g` to install into the current project instead, and add
  `-a <agent>` (for example `-a claude-code`) to target specific agents
- `muse-app-media` shells out to the `muse-app` CLI, so install muse-app
  and sign in first (see [Getting started](#getting-started))
- `agy-muse-app` expects the `ask_muse` and `muse_quota` MCP tools: the
  Antigravity bundle installs the skill and the MCP server together, while
  other MCP clients need the `mcp-muse-app` server configured first (see
  the [MCP guide](extensions/mcp/README.md))

## Admin dashboard

Open `http://127.0.0.1:18765/admin` while the gateway is serving.

Login is password-only. The first run seeds the default password **`admin`**:

- On loopback, the dashboard warns until you change it.
- On a non-loopback bind or remote forwarded request, changing it is required first.
- Forgot it? Run `muse-app reset-admin-password` on the machine.

<p align="center">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/dashboard.webp" alt="muse-app dashboard with gateway health, account status, and setup checklist" width="760">
</p>

Five real pages, so refresh, back/forward, and bookmarks work. The first-run
setup wizard lives at `/admin/setup` and can be reopened any time:

- **Overview** — setup checklist, health, quota, and attention items
- **Accounts** — import, rename, enable/disable, revalidate, and remove Muse accounts
- **Connect** — install or uninstall integrations; OpenAI-compatible endpoint details; API keys
- **Activity** — usage summary, request search and filters, live tail, CSV export
- **Settings** — Admin access, Gateway behavior, Backup & diagnostics, Side chats

## How sessions work

Muse is a stateful web agent, so every conversation needs a side chat on your
Muse account. muse-app manages those chats so they neither pile up nor lose
context:

- **Delta turns.** When a request starts with the exact messages of a previous
  request, the same side chat is reused and only the new messages are sent.
  Cache metadata (hashes and counts only, never raw prompts) persists in
  SQLite, so continuity survives a restart.
- **No pile-up.** At most `threadCacheMax` chats (default 24) exist at once.
  Idle chats expire after `threadTtlMs` (default 10 minutes), evicted chats
  are deleted, and failed deletions are retried by a cleanup sweep.
- **Account affinity and self-healing.** A cached chat lives on one Muse
  account, so cache hits route back to it. If that account is unavailable or
  the chat was deleted outside muse-app, the full context is replayed into a
  fresh chat instead of failing the turn.
- **Long-context overflow (fallback).** Clients compact against the
  advertised 256,000-token budget, so overflow normally never triggers. Past
  `overflowThresholdChars` (default 900,000 characters) — clients that do not
  compact, or a single oversized turn — older turns are attached as
  `conversation_history.txt` and recent turns stay inline up to
  `overflowKeepRecentChars` (default 120,000). An oversized latest turn or
  tool result is attached as `prompt_context.txt` or `latest_turn.txt` with a
  bounded head/tail preview inline. Overflow sends to a fresh side chat and
  deletes the old cached chat after success. Set `overflowThresholdChars` to
  0 to disable overflow; `maxPromptChars` (default 1,000,000) remains a hard
  safety cap with an explicit truncation marker.
- **Recognizable titles.** Cached chats are titled
  `<client> session: <DB session id>` in Muse, so dashboard activity matches
  the Muse chat list.
- **Session pinning.** Clients that send an explicit session id
  (`x-session-id` or `x-conversation-id` header, or `metadata.session_id` /
  `session_id` in the body) pin their tool conversation to one side chat.
  After history compaction, edits, or a restart, the pin rotates to a
  fresh side chat with the full current context, and the old chat is
  deleted once the turn succeeds, so pre-compaction turns cannot leak
  back in. MCP `ask_muse` calls that pass the same `session` name likewise
  continue one pinned side chat, sending only the next prompt, while that
  pin stays cached (thread TTL, 10 minutes by default; expiry, eviction, or
  an account change starts a fresh conversation with only the next prompt,
  and `system` instructions apply from the first call of a session, so use
  a new session name to change them). Omitting `session` keeps the call
  one-shot.

Enable `keepThreads` in Settings only for debugging; it opts out of deletion.

## Features

### Model

One model ID is exposed: `muse-spark-1.3`, display name **Muse Spark 1.3**.

- Context window: 256,000 tokens by default (conservative client budget,
  so clients compact client-side instead of relying on overflow
  archiving). The `modelContextWindow` dashboard setting can raise the
  advertised window up to 1,048,576 tokens for overflow-backed long
  sessions; restart after changing it so every frontend re-registers the
  model
- Max output: 32,768 tokens
- Input modalities: text, image, audio, video, PDF
- Output modality: text
- Media endpoints: `/v1/images/generations`, `/v1/images/edits`, `/v1/videos*`, and `/v1/audio/speech` use the same agent to generate images, videos, and audio (see [Image, video, and audio generation](#image-video-and-audio-generation))
- Reasoning: one fixed effort (`medium`) is advertised so clients render
  progress; Muse decides effort server-side and `reasoning_effort` is ignored

The gateway accepts the `model` field for client compatibility and echoes it
back, but every request runs on the same upstream agent.

### Tools and structured output

- Send OpenAI `tools`; receive `tool_calls` with `finish_reason: "tool_calls"`
- Execute tools locally, then send back the assistant `tool_calls` message
  followed by `role: "tool"` messages
- `tool_choice`: `"none"`, `"required"`, or a named tool
- Parallel tool calls return together, with stable streaming indices
- `response_format`: `{"type":"json_object"}` or
  `{"type":"json_schema", "json_schema": {"name": …, "schema": …}}`
- Tools are rendered as compact signatures (`name(arg?: type) — description`)
  with required/optional markers, enums, ranges, and parameter notes; full
  JSON Schemas still drive local argument validation
- Replies are salvaged from fenced JSON (including rendered language labels),
  bare `{name, arguments}` payloads, inline-code `tool_calls` wrappers, XML
  `<tool_call>` blocks, and JSON-string arguments; malformed envelopes still
  go through repair and never leak as raw text
- A single compatible dispatcher tool (for example `tool_call` with a `calls`
  schema) wraps one unlisted deferred tool call; unknown-tool batches remain
  barriers and ambiguous or incompatible dispatchers return the unknown-tool
  validation error
- Tool calls and structured output are validated locally; invalid replies
  trigger up to 2 repair prompts before an error is returned
- If Muse answers with its canned "can't help you with this request right
  now" sentence, the turn is retried up to 2 times in the same side chat
  (streaming holds the sentence back until the retry settles); if it
  persists, the sentence is returned as final text

### Multimodal inputs

- Chat Completions parts: `text`, `image_url`, `file`, `input_audio`
- Responses parts: `input_text`, `input_image`, `input_file`, `input_audio`,
  `video_url` / `input_video`
- Inline attachments use data URLs (`data:<mime>;base64,…`) or raw base64
  with a filename and MIME type
- Attachments up to `inlineFileMaxBytes` (default 9 MiB) ride inline; larger
  files (up to 100 MB) upload in chunks to the Muse VM workspace
- Each attachment is capped at 100 MB; only the most recent 16 attachments in a conversation are sent, older ones are omitted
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

### Image, video, and audio generation

- CLI: `muse-app image "a blue cat" -o ./blue-cat.png` and `muse-app video "the blue cat waves" -o ./blue-cat.mp4 --seconds 5`, and `muse-app audio "Hello from Muse" -o ./hello.mp3 --voice alloy` (alias `muse-app speech`) write the generated file locally and print its path; no gateway server is needed
- CLI edits attach the previous output file instead of a Muse workspace media ID: `muse-app image "add a red hat, keep everything else unchanged" -i ./blue-cat.png -o ./blue-cat-hat.png`; image accepts up to 8 `-i`/`-r` references, video at most 1
- CLI options: `--prompt-file <path>` reads a long prompt/text from a UTF-8 file instead of the command line (`-` reads stdin; not with a positional prompt, and the 8,000-character prompt cap still applies), `-o/--output` (use `-o -` to pipe raw media bytes to stdout; not with `--json`, `--force`, or a terminal), `-i/--image` and `-r/--reference`, `-a/--aspect-ratio` (`1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `4:5`, `5:4`, or `21:9`; image/video only, not with `--size`), `--size`, `--format png|jpeg|webp` (image) or `mp3|opus|aac|flac|wav|pcm|ogg|m4a` (audio; a known image/audio output extension also selects it, so `-o kdb.png` asks for PNG, and if Muse returns a different container the CLI saves the file with the corrected extension, e.g. `kdb.webp`, and prints the actual path), `--seconds 1-30` (video), `--voice`, `--instructions`, and `--speed 0.25-4` (audio), `--force` to overwrite an existing output, `--json` for metadata only, and `--timeout`; without `-o`, the generated filename is used in the current directory
- `POST /v1/images/generations` and `POST /v1/images/edits` return one image and accept optional `size` (for example `1024x1024`), `output_format` (`png`, `jpeg`, `webp`), and `response_format` (`url` by default, or `b64_json`)
- `POST /v1/audio/speech` accepts `input` (or `prompt`) plus optional `model`, `voice`, `instructions`, `speed` (0.25-4), and `response_format` (`mp3` by default, or `opus`, `aac`, `flac`, `wav`, `pcm`, `ogg`, `m4a`) and returns binary audio; `/v1/audio/generations` is an alias
- `POST /v1/videos` creates an asynchronous video task; poll `GET /v1/videos/:id`, download finished bytes from `GET /v1/videos/:id/content`, list with `GET /v1/videos`, and cancel with `DELETE /v1/videos/:id`
- Edits accept reference images as JSON data URLs or raw base64 (`image` or `images`) or multipart files (`image`, `image[]`); up to 8 references, raster formats only, remote URLs are not fetched, and `mask` is rejected with `unsupported_parameter`
- Videos accept an optional single reference image (`input_reference`) plus optional `seconds` (1–30) and `size`; `n` must be 1 everywhere and `mask` is unsupported
- `size`, aspect ratio, `seconds`, `output_format`/`response_format`, `voice`, `instructions`, and `speed` are hints to the agent; Muse chooses actual dimensions, duration, voice, and container, so results can differ from the request, while `b64_json`, `/v1/media/:id`, and the audio response `Content-Type` carry the real media type
- Generated images are served from unguessable `GET /v1/media/:id` URLs and kept in memory (default TTL 1 hour, up to 128 entries and 256 MB); `b64_json` returns bytes directly without storing them
- Each request runs in an ephemeral side chat recorded in the session ledger and deleted afterwards; generated workspace files are removed as well
- Requests can take tens of seconds (longer for video and audio); media routes require the same API key as the rest of `/v1/*` when one is configured

### Streaming

- Chat Completions streams `chat.completion.chunk` events ending with
  `data: [DONE]`; `stream_options.include_usage` is supported
- Responses streams typed `event:` and `data:` SSE frames
- Plain-text replies stream incrementally from Muse subscription deltas
- Muse activity streams as `reasoning_content` progress, buffered by
  `statusDelayMs` so fast turns produce no thinking block
- Tool-call and structured-output replies are completed and validated first,
  because their output must be parsed before it can be sent

### Accounts and quota

- Multiple Muse accounts in SQLite, added from the dashboard
- Quota-aware routing: healthy accounts first, tight and exhausted accounts
  later, additional-token balances respected
- Least-recently-used rotation with per-account weights
- Type-aware account cooldowns: rejected logins wait for revalidation, quota
  exhaustion waits for the reset or about an hour, and transient timeouts or
  network errors retry immediately; failures fall through to healthy accounts
- Runtime turn failures feed back into the pool, and successful turns clear
  the account cooldown
- Account and status responses never include Muse cookies or account tokens

### CLI

- Commands: `login`, `logout`, `whoami`, `quota`, `models`, `ask`, `image`,
  `video`, `audio` (alias `speech`), `serve`, `status`, `logs`, `stop`, `restart`, `update`, `mcp`,
  `install`, `keys`, `reset-admin-password`
- `ask` streams plain text by default; options include `-m/--model`,
  `-s/--system`, `--system-file`, `--schema`, `--json`, `-o/--output`,
  `--stream` / `--no-stream`, `-f/--file`, `-i/--image`, `--timeout`
- `ask --tools readonly` enables sandboxed local read-only tools
  (`read`, `ls`, `find`, `grep`) with `--cwd`, `--max-turns`, `--verbose`
- `image`, `video`, and `audio` generate media to a local file without the
  gateway; options include `--prompt-file <path>` for long prompts,
  `-o/--output` (`-o -` pipes raw bytes to stdout),
  `-i/--image` and `-r/--reference` references (image/video),
  `-a/--aspect-ratio` (image/video), `--size`, `--format` (image/audio),
  `--seconds` (video), `--voice`,
  `--instructions`, `--speed` (audio), `--force`, `--json`, `--timeout`.
  The `muse-app-media` client skill in `skills/` routes agent media work
  to these commands and chains edits through the previous output file

## Login

Muse does not offer an OAuth or device-code flow; the web app authenticates
with the `hatch_sess` cookie. The setup wizard and dashboard handle this for
most users. From the terminal:

```bash
muse-app login
muse-app login --browser
muse-app login --cookie /path/to/cookie.txt
```

Login uses `--cookie` or `MUSE_COOKIE` when supplied, otherwise a best-effort
import from a signed-in local browser cookie store (Chromium-family profiles,
Firefox, Safari), read locally and never sent anywhere until validated with
Muse. On an interactive terminal it can open `https://muse.ai/` for you
to sign in, then import automatically, with a paste fallback.

The cookie is saved in `~/.config/muse-app/muse-app.db` (mode `0600` where
the platform supports it), and that saved login is then detected
automatically by every command. Native frontends (Pi, OpenCode,
MCP/Antigravity) import a signed-in local browser session the same way on
first use when no saved login exists, validating it with Muse before saving;
set `MUSE_APP_NO_BROWSER_COOKIE=1` to disable browser import.
`muse-app logout` removes the saved
cookie; browser stores themselves are never modified. Add more accounts in the
dashboard under Accounts → Add account.

## Gateway API

- `GET /v1/models` and `GET /v1/models/:id`
- `POST /v1/chat/completions` (streaming SSE and non-streaming)
- `POST /v1/responses` (streaming and non-streaming, `previous_response_id`)
- `POST /v1/images/generations`, `POST /v1/images/edits` (JSON or multipart), and `GET /v1/media/:id`
- `POST /v1/videos`, `GET /v1/videos`, `GET /v1/videos/:id`, `GET /v1/videos/:id/content`, and `DELETE /v1/videos/:id`
- `POST /v1/audio/speech` (alias `POST /v1/audio/generations`)
- `GET /healthz` and `GET /readyz`
- OpenAI-shaped errors and estimated token usage
- API keys with expiry, disable/enable, rotation, and one-time secret display

```bash
MUSE_APP_API_KEY=my-key muse-app serve --port 18765
```

If no API key is configured, requests are accepted with any or no key. Once an
env key or stored key exists, `/v1/*` requires `Authorization: Bearer <key>`.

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

Responses support `input` (string or item array), `instructions`, `tools`,
`tool_choice`, `text.format`, `stream`, `store`, and `previous_response_id`.
Stored responses live in memory for follow-ups (default TTL 1 hour, max 100)
and do not persist across restarts.

Generate and edit media through the same gateway:

```bash
curl http://127.0.0.1:18765/v1/images/generations \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"A minimal blue circle on a white background","size":"1024x1024"}'

curl http://127.0.0.1:18765/v1/images/edits \
  -F prompt='Make the circle green' \
  -F image=@circle.png

curl http://127.0.0.1:18765/v1/audio/speech \
  -H 'Content-Type: application/json' \
  -d '{"input":"Hello from Muse","voice":"alloy","response_format":"mp3"}' \
  --output hello.mp3

curl http://127.0.0.1:18765/v1/videos \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"A small red ball bouncing once","seconds":"4","size":"1280x720"}'
```

Image responses contain `url` or `b64_json` data items; audio speech returns binary audio directly. Video creation returns
a task object with `status` (`queued`, `in_progress`, `completed`, or `failed`);
poll `GET /v1/videos/:id` until it finishes, then fetch
`GET /v1/videos/:id/content`. The `url` in an image response and the content
URL require the configured Bearer key when one is set. Image and video results
stay in memory until their TTL expires or the gateway restarts; audio speech
is returned directly in the response and is not stored.

> [!TIP]
> When adding muse-app as a custom provider in another client, keep the
> `/v1` suffix: clients probe `<baseUrl>/models`. If you added the provider
> before upgrading, edit or re-detect it so the client picks up the reasoning
> effort, context window, and image/PDF inputs.

Dashboard JSON endpoints live under `/admin/api/*` (for example
`GET /admin/api/status` and `GET /admin/api/diagnostics`); the dashboard is
the supported interface for everything else.

## Configuration

All frontends share one state directory (`~/.config/muse-app`) and one SQLite
database (`muse-app.db`). Legacy `config.json`, `sessions.json`, `keys.json`,
and `accounts.json` are imported once and left in place.

Environment variables are bootstrap/deployment only: where state lives, where
the gateway binds, and secrets injected by a deployment. Behavior settings
live in SQLite and are edited in the dashboard under Settings, which documents
each one.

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
| `MUSE_APP_NO_UPDATE_CHECK` | `0` | Set `1` to disable passive npm update checks |
| `MUSE_APP_UPDATE_CHANNEL` | auto | Update channel: `latest` or `dev`. Auto is `latest` for clean releases and `dev` for semver `-dev.N` prerelease builds |
| `MUSE_APP_DEBUG` | `0` | Log link and HTTP events to stderr |

## Security notes

- The gateway binds `127.0.0.1` by default, but loopback is not
  authentication. If no API key is configured, other local processes or users
  may be able to call the gateway and use the connected Muse account. Set an
  API key on shared machines and before exposing it (`--host 0.0.0.0`, LAN,
  tunnel). The dashboard forces a default-password change for remote binds,
  but that is not a substitute for TLS or a trusted reverse proxy.
- Your Muse cookie is a full account credential. The saved copy lives in the
  SQLite database in the data directory and is not returned by account/status
  APIs or intentionally logged. Copies may also remain in your browser store,
  a `MUSE_COOKIE` file or `.env`, or legacy JSON files left in place after
  import; protect or delete those too. Treat the database, its `-wal`/`-shm`
  files, and backups as secrets, and keep a custom or pre-existing data
  directory private.
- Stored API keys are SHA-256 hashes; secrets are shown once. Environment
  keys are not copied into SQLite, but a `.env` file containing one is still a
  secret on disk.
- Review diagnostics, settings, and request exports before sharing them:
  diagnostics can include the absolute database path and configuration,
  settings exports reveal behavior settings, and request CSVs contain
  operational metadata.
- Attachments above the inline limit are uploaded to the Muse VM workspace
  for that request; do not attach files you would not send to Muse.
- Image, video, and audio prompts, reference images, and any reference files above the
  inline limit are sent to Muse. Generated media is held in gateway memory only,
  while ephemeral side chats and generated workspace files are cleaned up. Do
  not send media or prompts you would not share with Muse.
- `/v1/media/:id` URLs are unguessable but not independently authenticated:
  when an API key is configured, fetching them requires the same Bearer key.
- Admin sessions use an HttpOnly, SameSite=Strict cookie, with `Secure` added
  over HTTPS. Passwords are scrypt-hashed, logins are throttled, and
  cookie-authenticated mutations reject cross-site requests.
- Persisted thread-cache metadata contains hashes, counts, and a generated
  title (client + session id), never raw prompts or messages.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `401` / auth errors | Cookie expired: run `muse-app login` again |
| Model missing in client | Base URL must end in `/v1`; re-detect the provider after upgrading |
| No thinking block | Expected on fast turns; set `statusDelayMs` to `0` in Settings to always show activity |
| Chats piling up | Check `keepThreads` is off in Settings; orphaned chats are swept on next start |
| Conversation lost context | The owning account may be disabled; check Accounts, then retry |
| Dashboard account missing | Restart `serve` once so the default account seeds into SQLite |
| Forgot dashboard password | Run `muse-app reset-admin-password` on the machine |
| Port in use | `muse-app serve --port 18766` |

Update with `muse-app update` or `npm install -g muse-app@latest`; uninstall
with `npm uninstall -g muse-app`. Remove an integration from the dashboard
Connect page, or see the Uninstall section in its guide above. Removing
`~/.config/muse-app` also deletes the saved login and database.

## Important limits

- Muse Web is a **personal cloud agent**, not a stateless foundation-model
  endpoint. Its system prompt, persona, and account-level memories can still
  affect replies. A dedicated Muse account is recommended for API use.
- Muse has no native function-calling or JSON-schema guarantees. Tool calls
  and structured output are **prompt-emulated**, validated locally, with at
  most 2 repair nudges.
- Sampling parameters (`temperature`, `top_p`, `max_tokens`) are ignored.
- Image, video, and audio generation is agent-mediated through Muse's web agent and
  its workspace tools, not a direct media API. Output dimensions, duration,
  voice, format, and prompt adherence are not guaranteed; `size`, `seconds`,
  `output_format`/`response_format`, `voice`, `instructions`, and `speed` are hints, and generation can take tens of seconds.
- Muse returns one image, video, or audio file per request, so `n` must be 1; `mask` is
  unsupported and image edits must describe the change in the prompt.
- Generated media and video tasks are in-memory only (default TTL 1 hour, up
  to 128 entries and 256 MB). Restarting the gateway or letting the TTL expire
  discards them, so download results promptly.
- Only raster reference images are accepted, up to 8 per image request and 1
  per video request (none for CLI audio); remote URLs are not fetched. Generated workspace files are
  cleaned up on a best-effort basis, and media generation uses extra Muse turns
  and quota per request.
- Token usage is estimated from character counts, not reported by Muse. On a
  cached turn `prompt_tokens` counts only the new delta sent to Muse; the
  history already in the side chat is reported as `cached_tokens`. Overflow
  attachments are counted with the normal attachment estimate (file text is
  capped per attachment), while reported context size stays uncapped.
- Responses `previous_response_id` state is in-memory only and resets when
  the server restarts. Thread-cache state persists in SQLite.
- This uses an unofficial internal protocol and may break if Muse changes
  its gateway.

## Development

To run from a source checkout:

```sh
git clone https://github.com/shroomgaze/muse-app.git
cd muse-app
npm test
node bin/muse-app.mjs --help
```

`npm link` is optional and replaces the global `muse-app` command with this
checkout, so only use it when that is what you want.

One shared core (`src/core/`) with thin frontends: gateway and CLI, Pi and
OpenCode in-process providers, and an Antigravity MCP plugin.

- Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- Historical roadmap: [docs/ROADMAP.md](docs/ROADMAP.md)
- Agent guidance: [AGENTS.md](AGENTS.md)
- Releasing: [docs/RELEASING.md](docs/RELEASING.md)
- Setup, design rules, and testing: [CONTRIBUTING.md](CONTRIBUTING.md)

### Dev channel

The next stable version is tested in public as semver prereleases on the
npm `dev` dist-tag: `X.Y.Z-dev.1`, `-dev.2`, and so on, while `latest`
stays on the last clean release. When testing passes, clean `X.Y.Z`
releases to both tags, so `dev` and `latest` meet again until the next
cycle. Dev builds are real published packages, not local builds:

```sh
npm install -g muse-app@dev
```

A `-dev.N` build tracks the `dev` channel automatically, including the
clean release that ends its cycle. Installing `@dev` while it points at a
clean release does not by itself make future checks track `dev`; opt in
with `muse-app update --channel dev` or
`MUSE_APP_UPDATE_CHANNEL=dev muse-app update`. The dashboard shows the update
notice for the active channel. `--channel dev` also applies to
`muse-app install pi`, `muse-app install opencode`,
`muse-app install antigravity`, and the `install mcp` snippet. Antigravity
installs from GitHub `main`; muse-app then sets the installed bundle's MCP
server to `mcp-muse-app@dev` (or `@latest` on stable), matching the CLI
channel. A direct `agy plugin install` of the bundle keeps its repo default,
`mcp-muse-app@latest`. Extension packages can be tested from the dev
tag the same way, for example `pi install npm:pi-muse-app@dev`.

If a dev prerelease is installed and you want stable immediately, reinstall
from `latest` explicitly: `npm install -g muse-app@latest`. That can be a
downgrade; `muse-app update` never downgrades on its own.

## Contributing

Contributions welcome:

- Setup, architecture, and design rules: [CONTRIBUTING.md](CONTRIBUTING.md)
- Community expectations: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- Private vulnerability reporting: [SECURITY.md](SECURITY.md)

## License

[MIT](LICENSE). Unofficial project, not affiliated with or endorsed by Muse.
