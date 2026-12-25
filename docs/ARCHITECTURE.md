# Architecture

One shared core, thin frontends. Every frontend talks to the same
completion engine, so protocol behaviour is defined once and inherited
everywhere. Design rules and phase history live in
[ROADMAP.md](ROADMAP.md); day-to-day agent guidance in
[../AGENTS.md](../AGENTS.md).

## Shape

```text
                 ┌─ gateway (OpenAI-compatible HTTP + dashboard)
                 ├─ CLI (ask, login, serve, quota, keys, install, …)
  src/core/ ─────┼─ Pi provider        (in-process, no server)
  (transport,    ├─ OpenCode provider  (in-process; V2 via loopback bridge)
   protocol,     ├─ MCP stdio server   (ask_muse, muse_quota)
   sessions)     └─ Antigravity bundle (MCP plugin)
```

- `src/core/` — transport (auth, link, encryption, quota), the
  envelope protocol (prompt building, reply parsing, schema
  validation, repair loop, parallel-tool rules), attachments, the
  session manager and ledger, and the completion engine
  (`complete-chat.mjs`). Imports only `node:` builtins and sibling
  core modules; `test/core-boundary.test.mjs` enforces this. Options
  and state locations are injected by frontends — the core reads no
  config and owns no paths.
- `src/engine.mjs` — in-process engine that wires the core to local
  state for the native frontends.
- `src/gateway.mjs` + `src/responses.mjs` — OpenAI-compatible HTTP
  adapter (Chat Completions and Responses) over the core, plus the
  admin API the dashboard uses.
- `src/mcp.mjs` — MCP stdio server.
- `extensions/*` — per-harness entry points. They stay thin: host
  integration and metadata mapping, no protocol logic of their own.

## Sessions: no chat pile-up

The defining constraint: chats must not accumulate on Muse web.

- A stable harness session ID is pinned to one Muse side chat; only
  deltas are sent. Prefix matching is the fallback for stateless HTTP
  clients. When the client context changes under a pin (compaction,
  edits, restart), the pin rotates to a fresh side chat carrying the
  full current context, and the old chat is deleted after the turn
  succeeds, so stale pre-compaction turns cannot leak back in.
- Every created side chat is recorded in the persistent session
  ledger (`DbSessionLedger`, `src/db-ledger.mjs`, in SQLite) before
  first use and deleted
  when the session ends, expires, or is evicted.
- Auxiliary one-shot calls (titles, memory, evaluation) are ephemeral
  and deleted immediately after replying.
- The session manager (`src/core/session-manager.mjs`) owns
  open/pin/reattach, TTL sweep, exact-turn restore, and compaction
  rotation.

## Protocol

The model is prompted to reply in a structured envelope; replies are
classified and validated before emission.

- Malformed envelopes go through bounded repair and never reach the
  client as raw JSON (no protocol leaks).
- Parallel tool calls are allowed only for parallel-safe
  read/search/list tools; mutating or unknown tools are barriers and
  never run inside a multi-call batch.
- Request validation is strict: invalid or undeclared `tool_choice`,
  unsupported `n`, and malformed `response_format` fail explicitly
  instead of being silently ignored.
- Fast turns produce no thinking/status block (quiet by default);
  progress shows only when a turn runs long and can be disabled.
- Shared behaviour is pinned by contract fixtures in
  `fixtures/contract/*.json`, run by every frontend's tests. Change
  protocol behaviour there first.
- Declared model limits: 1,048,576 context tokens, 131,072 output
  tokens, until real-user feedback justifies changing them.

## State and config

- State is SQLite via built-in `node:sqlite` (`src/db.mjs`):
  settings, accounts, API keys, admin auth, request logs, session
  ledger. Zero dependencies is a hard rule.
- Environment variables are bootstrap/deployment only
  (`src/config.mjs`, `.env.example`). Behaviour settings live in
  SQLite and are edited through the dashboard/CLI, not env.
- `MUSE_APP_DATA_DIR` overrides the data directory. Anything that
  reads accounts (gateway, Pi, OpenCode, MCP) must agree on the
  same directory.
- Account labels auto-name sequentially (`Account N`); re-saving
  preserves labels; legacy `Default` labels migrate on DB open.
- Credentials/cookies stay in the local data directory and are never
  printed, logged, or sent anywhere except to Muse itself.

## Frontends

### Gateway + dashboard

- Default bind `127.0.0.1:18765`; dashboard at `/admin`, API under
  `/v1` (`/v1/chat/completions`, `/v1/responses`).
- Dashboard is one file, `src/dashboard.html`, inline CSS/JS.
  Sidebar: Overview, Accounts, Connect, Activity, Settings (parent
  with `?section=` children; only the selected child is highlighted).
  `/admin/keys` aliases to Connect.
- Agent cards (Pi / OpenCode / Antigravity) appear twice — setup
  wizard and Connect page — and must be kept in sync. One main button
  slot per card; uninstall is the top-right trash icon behind a
  confirmation dialog; the footer link is "Manual install guide ↗"
  to the extension's folder on GitHub.
- Install/update/uninstall actions are local-machine only and
  user-triggered (`src/integrations.mjs`, `src/update.mjs`). Passive npm
  version checks may run through dashboard/status after the cache TTL;
  installing remains user-triggered. No silent auto-update; the check sends
  no account, machine, or usage payload. Cached channel versions are
  rechecked after a TTL so a stale `@dev` install cannot hide an update from
  a `latest` gateway. `MUSE_APP_NO_UPDATE_CHECK=1` disables passive checks.

### Pi (`extensions/pi`, `pi-muse-app`)

- Native provider, in-process, no server. Provider id `muse-app`,
  model `muse-spark-1.3`.
- Shares the account DB. Auth `check`/`resolve` detect a saved/env login or
  a cached local browser session without network or DB writes; `/login`
  imports the browser session (paste fallback), validates it, and saves it.
  Cookie resolution is lazy: the provider loads before sign-in, and the
  engine imports a browser login on the first real request when none is
  saved (`ensureMuseLogin` in `src/cookies.mjs`, also used by MCP quota).
- Honours `toolChoice: "none"`, forwards payload/stream hooks, emits
  streamed text deltas, uses the request `sessionId` when present,
  and supports tool-call/result replay.

### OpenCode (`extensions/opencode`, `opencode-muse-app`)

- Native provider for V1 and V2. V2 uses an authenticated loopback
  bridge (`x-muse-app-bridge-token`, 64 MB body limit,
  abort-on-disconnect, SSE forwarding). Model metadata: provider
  `muse-app`, model `muse-spark-1.3`, virtual base URL
  `http://muse-app.local/v1`, package
  `@opencode/ai/providers/openai-compatible`.
- Updating the installed plugin is not a plain re-add:
  `opencode plugin add` no-ops when already configured, and
  remove + re-add reuses the cached build while the background
  service runs. The update path removes the entry, clears the
  plugin's npm cache (`~/.cache/opencode/npm/opencode-muse-app...`,
  respecting `XDG_CACHE_HOME`), then re-adds the channel build.

### MCP + Antigravity (`extensions/mcp`, `extensions/antigravity`)

- `mcp-muse-app` is the standalone MCP stdio package
  (`ask_muse`, `muse_quota`).
- The Antigravity bundle (`agy-muse-app`) is a plugin manifest +
  MCP config over that server, distributed as a bundle rather than
  an npm package.

## Packaging

Four version-synced npm packages: `muse-app`, `pi-muse-app`,
`opencode-muse-app`, `mcp-muse-app`.

- `scripts/build-extensions.mjs` builds standalone packages into
  `.packages/` from traced runtime import closures
  (`scripts/lib/module-closure.mjs`), so each tarball contains only
  the files that extension actually imports.
- `npm run pack:extensions` builds and packs tarballs.
  `test/packaging.test.mjs` guards tarball contents.
- Release mechanics (version policy, channels, publish script) are
  in [RELEASING.md](RELEASING.md).

## Known limits

- No known Muse endpoint returns a real account name/email.
  `POST /api/auth/check` returns `access_token`, `viewer_id`,
  `session_binding_id`, and `outcome`; `viewer_id` is the planned
  dedupe/fallback-label identifier if account identity work resumes.
- The thinking-level choice is hidden in harnesses that expose it
  (shown as auto only) because the level has no real impact.
