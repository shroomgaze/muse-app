# Roadmap: one core, every harness

This project is moving to a single shared core with thin per-harness
frontends, so the same Muse connection works natively inside coding
agents and as a standalone gateway for everything else.

## Target layout

```text
src/core/          transport, envelope protocol, session lifecycle,
                   ledger cleanup, attachments, quota
src/gateway/       OpenAI-compatible HTTP API, accounts, admin, CLI

extensions/pi/         native Pi provider (in-process, no server)
extensions/opencode/   native OpenCode provider (in-process, no server)
extensions/cli/        standalone CLI

scripts/           per-package build and release checks
```

Each frontend is published as its own package with the core bundled in,
so users install only what their harness needs:

| Audience | Install | Server needed |
| --- | --- | --- |
| Pi | `pi install npm:pi-muse-app` | No |
| OpenCode | `opencode plugin add opencode-muse-app` | No |
| Any OpenAI-compatible client | run the gateway (`muse-app`) | Yes, local |
| Terminal | `muse-app ask` | No |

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

The gateway and CLI are usable today. All phases are done: contract
fixtures in `fixtures/contract/`; transport, protocol, session manager,
and completion engine in `src/core/` with no imports outside the core;
Pi and OpenCode extensions in `extensions/` over the in-process engine.
 Package names above are reserved
targets; until they are published, install from source.
