# Contributing to muse-app

Thanks for helping. muse-app is one shared core with native frontends
(Pi, OpenCode, Antigravity/MCP) plus an OpenAI-compatible gateway and
CLI. Contributions of any size are welcome: bug reports, docs, tests,
new frontends.

AI coding agents: start with [AGENTS.md](AGENTS.md). Everyone: see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the system fits
together and [docs/RELEASING.md](docs/RELEASING.md) for versioning
and publishing.

## Quick start

Requirements: Node.js >= 22. There are **zero runtime dependencies**;
please keep it that way.

```sh
git clone https://github.com/shroomgaze/muse-app.git
cd muse-app
npm test            # full offline suite, no account needed
npm run build:extensions -- --clean  # standalone packages in .packages/
npm run pack:extensions              # build and npm pack tarballs
node bin/muse-app.mjs --help
```

To try it against a real Muse account:

```sh
node bin/muse-app.mjs login   # saves the login; browser sign-in alone is not read
node bin/muse-app.mjs ask "hello"
MUSE_APP_LIVE=1 node scripts/live-check.mjs   # real account; explicit go only
```

Never commit cookies, tokens, `.env`, or anything from
`~/.config/muse-app`. Test fixtures must use fake values only. Do not read or
print `.env`, the app database, browser cookie stores, or saved credentials
merely to inspect the repo. Do not run the live check, use a real account, or
install/update/uninstall against real Pi/OpenCode/Antigravity configuration
in tests without explicit go; use a temporary `HOME`, `MUSE_APP_DATA_DIR`,
and ports where possible, and delete test artifacts afterwards.

## Architecture map

```text
src/core/        transport, protocol, session manager, completion engine
                 (imports only node: builtins and sibling core modules;
                 enforced by test/core-boundary.test.mjs)
src/engine.mjs   in-process engine shared by native frontends
src/gateway.mjs  OpenAI-compatible HTTP gateway (adapter over the core)
src/mcp.mjs      MCP stdio server (ask_muse, muse_quota)
src/db.mjs       SQLite state (settings, accounts, keys, admin, usage) via node:sqlite
src/db-ledger.mjs session ledger over SQLite (side-chat cleanup)
src/dashboard.html admin dashboard (overview, accounts, connect, activity, settings)
CHANGELOG.md       user-facing release notes shown after dashboard updates
bin/             muse-app CLI (login, ask, serve, mcp, quota, keys, install, update; see --help)
extensions/pi/         native Pi provider (pi-muse-app)
extensions/opencode/   native OpenCode provider (opencode-muse-app)
extensions/mcp/        MCP stdio package (mcp-muse-app)
extensions/antigravity/ Antigravity plugin bundle over the MCP server
skills/                 client-agnostic skills (muse-app-media); the
                        Antigravity-specific agy-muse-app skill stays in
                        the bundle under extensions/antigravity/skills/
scripts/          package builders, import-closure tracer, live check
fixtures/contract/     shared protocol contract cases (JSON)
test/            offline tests (node:test, fake gateways)
docs/ROADMAP.md  design rules and phase history
```

## Design rules (please preserve)

1. **No chat pile-up.** Every created Muse side chat is recorded in the
   session ledger before first use and deleted when it ends, expires,
   or is evicted. Auxiliary one-shot calls are ephemeral. Chats must
   not accumulate on Muse web.
2. **Session identity over inference.** A stable harness session ID is
   pinned to one side chat and only deltas are sent; prefix matching is
   the fallback for stateless HTTP clients.
3. **Safe tool batches.** Parallel tool calls only for parallel-safe
   read/search/list tools; mutating or unknown tools are barriers.
4. **No protocol leaks.** Malformed model envelopes go through bounded
   repair and never reach the client as raw JSON.
5. **Quiet by default.** Fast turns produce no thinking/status block.
6. **Core boundary.** `src/core/` must not import config or frontend
   code, and owns no paths. Inject options and state locations
   instead (the runtime session ledger lives in `src/db-ledger.mjs`).
7. **Harness-agnostic.** Prefer solutions that work across Pi,
   OpenCode, Antigravity, and plain HTTP clients over harness-specific
   hacks.

## Making a change

1. Fork, branch from `main` (`fix/...`, `feat/...`, `docs/...`).
2. For non-trivial features, open an issue first so we can agree on the
   approach before you invest in code.
3. Add or update tests. Protocol behaviour changes belong in
   `fixtures/contract/*.json` so every frontend inherits them.
4. Run `npm test` — it must pass fully offline. Do not bump the
   version in a regular change: versions bump once per release, not
   per commit, with one `CHANGELOG.md` entry summarizing the batch
   (a test enforces the entry exists; the dashboard shows entries
   between the old and new version after an update). See
   [docs/RELEASING.md](docs/RELEASING.md).
5. Keep commits logical and split (one concern per commit), with plain
   imperative subjects. No conventional-commit prefix is required.
6. Open a pull request against `main`. CI must pass and a maintainer
   must approve before merge. `main` is protected: no direct pushes,
   no force pushes.

## Style

- Plain ESM (`.mjs`), Node >= 22, no runtime dependencies. Running from a checkout needs no build step; standalone extension packages are built with `npm run build:extensions`.
- Match the surrounding code: small functions, comments that explain
  *why*, errors with actionable messages.
- User-facing text and docs are part of the change; update the README
  or extension README when behaviour changes.

## Reporting bugs

Use the bug report template. Include your OS, Node version, frontend
(gateway / CLI / Pi / OpenCode / Antigravity), and exact steps.
**Redact cookies and tokens** from logs before posting.

Security issues: see [SECURITY.md](SECURITY.md) — do not open a public
issue.

## License

By contributing, you agree your contributions are licensed under the
MIT License (see [LICENSE](LICENSE)).
