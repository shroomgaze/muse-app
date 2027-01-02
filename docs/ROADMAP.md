# Roadmap: one core, every harness

Historical design and phase record. The shared-core work below is complete;
for the current implementation, read [ARCHITECTURE.md](ARCHITECTURE.md).
The same Muse connection now works natively inside coding agents and as a
standalone gateway for everything else.

## Current layout

```text
src/core/              transport, envelope protocol, session lifecycle,
                       ledger cleanup, attachments, quota
src/                   gateway, dashboard, accounts, database, CLI support
bin/muse-app.mjs       standalone CLI and gateway entry point

extensions/pi/         native Pi provider (in-process, no server)
extensions/opencode/   native OpenCode provider (in-process, no server)
extensions/mcp/        standalone MCP server
extensions/antigravity/ Antigravity MCP plugin bundle
skills/                 client-agnostic skills (muse-app-media); the
                        Antigravity-specific agy-muse-app skill stays in
                        the bundle under extensions/antigravity/skills/

scripts/               per-package build and release checks
```

Each frontend is published as its own package with the core bundled in,
so users install only what their harness needs:

| Audience | Install | Server needed |
| --- | --- | --- |
| Pi | `pi install npm:pi-muse-app` | No |
| OpenCode | `opencode plugin add opencode-muse-app` | No |
| Any OpenAI-compatible client | run the gateway (`muse-app`) | Yes, local |
| Terminal | `muse-app ask` | No |
| MCP client | `npx -y mcp-muse-app` | No |
| Antigravity | install the bundle in `extensions/antigravity/` | No |

The gateway remains the tier for multi-account pooling, API keys,
request logs, and admin. Native extensions talk to Muse directly and
map one harness session to one Muse side chat.

## Design rules

- **No chat pile-up.** Every created Muse side chat is recorded in a
  persistent ledger before first use and deleted when its session ends,
  expires, or is evicted. Auxiliary one-shot calls (titles, memory,
  evaluation) are ephemeral and deleted immediately after replying.
- **Session identity over inference.** Where a harness exposes a stable
  session id, pin to it and send only deltas. Prefix matching is the
  fallback for stateless HTTP clients.
- **Safe tool batches.** Parallel tool calls are limited to
  parallel-safe read/search/list tools; mutating or unknown tools are
  barriers and never run inside a multi-call batch.
- **No protocol leaks.** Replies are classified and validated before
  emission; malformed tool envelopes go through bounded repair instead
  of reaching the user as raw text.
- **Quiet by default.** Fast turns produce no thinking block; progress
  is shown only when a turn actually runs long, and can be disabled.

## Phases

1. ✅ Contract fixtures: shared offline tests for the wire protocol and
   envelope cases, run by every frontend (`fixtures/contract/`).
2. ✅ Extract transport (auth, link, encryption, quota) into the core
   (`src/core/`, boundary enforced by `test/core-boundary.test.mjs`).
3. ✅ Extract protocol (prompt building, reply parsing, schema validation,
   repair loop, parallel-tool rules) into the core (`src/core/protocol.mjs`
   plus prompt/reply/schema/attachments).
4. ✅ Session manager: open/pin/reattach, auxiliary-ephemeral calls,
   TTL sweep, exact-turn restore (`src/core/session-manager.mjs` over
   thread cache + session ledger).
5. ✅ Slim frontends: Pi (`extensions/pi`) and OpenCode
   (`extensions/opencode`) extensions plus the gateway are adapters over
   the session manager, via the in-process engine (`src/engine.mjs`) and
   the shared-core completion engine (`src/core/complete-chat.mjs`).
6. ✅ Acceptance tests: fresh-session hello, auxiliary cleanup, idle
   release and resume, parallel sessions, compaction resync
   (`test/acceptance.test.mjs`).
7. ✅ Unified state and config with one-time migration from existing
   per-frontend locations (`DATA_DIR/config.json`, `src/migrate.mjs`).

## Status

All phases are done: contract fixtures in `fixtures/contract/`; transport,
protocol, session manager, and completion engine in `src/core/`; gateway and
CLI over the shared engine; Pi, OpenCode, MCP, and Antigravity frontends in
`extensions/`. The four npm packages (`muse-app`, `pi-muse-app`,
`opencode-muse-app`, and `mcp-muse-app`) are published with synchronized
versions. Current architecture and limits live in
[ARCHITECTURE.md](ARCHITECTURE.md); release mechanics live in
[RELEASING.md](RELEASING.md).
