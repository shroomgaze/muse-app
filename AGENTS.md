# AGENTS.md

Guidance for AI coding agents (and humans) working in this repo.
Read this first, then [CONTRIBUTING.md](CONTRIBUTING.md) for the human
contribution flow, [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how
the system fits together, and [docs/RELEASING.md](docs/RELEASING.md)
before touching versions or publishing.

## What this is

muse-app exposes the owner's Muse web agent through several frontends
over one shared core:

- OpenAI-compatible gateway (Chat Completions + Responses) and CLI
- Native Pi provider (`pi-muse-app`)
- Native OpenCode provider (`opencode-muse-app`, V1 and V2)
- Antigravity MCP plugin bundle (`agy-muse-app`) and MCP package
  (`mcp-muse-app`)
- Admin dashboard served by the gateway

It is an unofficial project, not affiliated with Muse. Keep that
notice intact wherever it appears.

## Ground rules

- **Zero runtime dependencies.** Node.js >= 22, plain ESM (`.mjs`).
  Do not add dependencies; use `node:` builtins (state is SQLite via
  built-in `node:sqlite`).
- **Secrets stay local.** Muse cookies/credentials never get printed,
  logged, committed, or sent anywhere. Never commit `.env`, tokens, or
  anything from the app data directory. Test fixtures use fake values.
  Do not read or print `.env`, the app database, browser cookie stores, or
  saved credentials merely to inspect the repo.
- **No chat pile-up.** Chats must not accumulate on Muse web. Every
  created side chat is recorded in the session ledger before first use
  and deleted when it ends, expires, or is evicted. Auxiliary one-shot
  calls are ephemeral. True incognito is not required; not growing the
  chat list is, without trading off safety or result quality.
- **Core boundary.** `src/core/` imports only `node:` builtins and
  sibling core modules (enforced by `test/core-boundary.test.mjs`).
  No config or frontend code in the core, and no paths of its own:
  frontends inject options and state locations (the runtime session
  ledger is `DbSessionLedger` in `src/db-ledger.mjs`, over SQLite).
- **Harness-agnostic.** Prefer solutions that work across Pi,
  OpenCode, Antigravity, and plain HTTP clients over harness-specific
  hacks.
- **Owner gates.** Never push, tag, release, or publish without the
  owner's explicit go for that action. Never post social/launch
  content; drafts only, the owner publishes. If you are not the
  owner (no write access), work on a fork/branch and open a pull
  request instead — never push to `main` directly.

## Commands

```sh
npm test                              # full offline suite, no account needed
node bin/muse-app.mjs --help          # CLI surface
node bin/muse-app.mjs serve           # gateway + dashboard (default 127.0.0.1:18765)
npm run build:extensions -- --clean   # standalone packages in .packages/
npm run pack:extensions               # build + npm pack tarballs
MUSE_APP_LIVE=1 node scripts/live-check.mjs   # real account; explicit owner go only
```

CI (`.github/workflows/ci.yml`) runs on Linux, Node 22 and 24: syntax
check, manifest validation, tests, extension packaging. It installs
`@earendil-works/pi-ai@1.11.0` with `--no-save --ignore-scripts`
because the Pi extension tests need that host package; that is a
test-only host dependency, not a runtime dependency.

## Working conventions

- **Commit every completed change** as a logical, split commit (one
  concern per commit). Contributors commit on their fork/branch for a PR;
  only the maintainer works directly on `main`. Treat commit messages and
  READMEs as publish-public-ready.
- **Commit titles use Conventional Commits**, matching the early
  history: `type(scope): lowercase imperative subject` — scope is
  optional, subject has no trailing period and stays under ~72
  characters. Types in use: `feat`, `fix`, `docs`, `test`, `refactor`,
  `chore`, `ci` (combine as `test,docs:` only when both are the
  change). Scopes name the area, e.g. `cli`, `media`, `mcp`,
  `session`, `admin`, `deps`. Examples: `feat(cli): add image and
  video generation`, `fix(media): wait through pending replies for
  late delivery`, `docs: document commit title format`. Never commit
  with a bare sentence-case title (`Add ...`, `Fix ...`); if an
  unpushed commit has one, reword it before pushing. Stable release
  commits keep the existing `Release X.Y.Z` form (the publish script
  refuses stable under any other title); dev prerelease preparations
  use a Conventional Commit title, e.g.
  `chore(release): prepare X.Y.Z-dev.1`.
- **Do not touch real user configuration in tests.** Do not run the live
  check or use a real Muse account, and do not install/update/uninstall
  against real Pi/OpenCode/Antigravity configuration, without explicit go.
  Use a temporary `HOME`, `MUSE_APP_DATA_DIR`, and ports where possible, and
  delete test artifacts afterwards.
- **Bump the version once per published artifact, not per commit.**
  A version identifies a published artifact. Version format routes
  the npm channel: `X.Y.Z-dev.N` publishes to `dev` only, clean
  `X.Y.Z` publishes stable. See docs/RELEASING.md before touching
  versions or publishing.
- **Review pass after the work.** Re-read your own diff, check for
  leftover instances of anything you renamed or reformatted, and run
  the full test suite before reporting done.
- **Verify UI changes visually.** For dashboard changes, run the
  gateway against a throwaway data dir
  (`MUSE_APP_DATA_DIR=/tmp/... node bin/muse-app.mjs serve --port N`)
  and screenshot the actual rendered page. Do not claim a visual fix
  works from code reading alone, and do not blame caching without
  checking. Delete temp data dirs, screenshots, and helper scripts
  after verification.
- **Tests are offline.** New behaviour needs tests that pass without a
  Muse account or network. Protocol behaviour changes belong in
  `fixtures/contract/*.json` so every frontend inherits them.
- **Docs are part of the change.** Update the README (root or the
  extension's) when behaviour changes. In README/release content use
  bullet-point lists, not `·`-separated inline lists.
- **No third-party project mentions** in code or commit messages,
  including history. Public credit, if any, belongs in the README
  Acknowledgements section only.
- Small, obvious bug fixes can be verified and reported directly.
  Non-trivial features and UI changes: plan first (files, tradeoffs,
  verification), wait for the owner's go, then execute end to end.

## Where things live

```text
bin/muse-app.mjs        CLI entry (login, ask, image, video, audio, serve, mcp,
                        quota, keys, install, update, status; see --help)
src/cli-media.mjs       CLI image/video/audio request building, local reference
                        loading, atomic output writing
src/core/               transport, envelope protocol, session manager,
                        completion engine, ledger, attachments, quota,
                        agent-mediated media generation
src/engine.mjs          in-process engine shared by native frontends
src/gateway.mjs         OpenAI-compatible HTTP gateway over the core
src/media.mjs           gateway media stores, multipart, request shapes
src/responses.mjs       Responses API adapter
src/mcp.mjs             MCP stdio server (ask_muse, muse_quota)
src/db.mjs              SQLite state: settings, accounts, keys, admin
src/config.mjs          bootstrap/deployment config (env); behaviour
                        settings live in SQLite, not env
src/dashboard.html      admin dashboard (single file, inline CSS/JS)
src/integrations.mjs    local agent detect/install/update/uninstall
src/install.mjs         install helpers shared by CLI and dashboard
src/update.mjs          passive version checks, user-triggered updates
extensions/pi/          native Pi provider
extensions/opencode/    native OpenCode provider (V1 + V2 bridge)
extensions/mcp/         MCP package entry
extensions/antigravity/ Antigravity plugin bundle over the MCP server
skills/                 client-agnostic skills (muse-app-media); the
                        Antigravity-specific agy-muse-app skill stays in
                        the bundle under extensions/antigravity/skills/
scripts/                extension package builder, closure tracer,
                        live check
fixtures/contract/      shared protocol contract cases (JSON)
test/                   offline tests (node:test)
docs/ROADMAP.md         design rules and phase history
```

## Gotchas that have bitten before

- **Dashboard agent cards exist twice** in `src/dashboard.html`: once
  in the setup wizard, once on the Connect page. Any card change
  (Pi / OpenCode / Antigravity) must be applied to both copies and
  kept consistent. Each card keeps one main button slot (Install /
  Check for updates / Update to v… / Installed / Unavailable) so
  mixed-state cards align; uninstall is the trash icon at the card's
  top-right, shown only when installed, and always goes through the
  confirmation dialog.
- **Dashboard structure:** sidebar order is Overview, Accounts,
  Connect, Activity, Settings. Settings is a parent with submenu
  sections (`?section=`) and must not itself get the active pill;
  only the selected child is highlighted. `/admin/keys` aliases to
  Connect.
- **Install/update/uninstall actions are local-machine only** and
  blocked for remote requests. Passive npm version checks may run through
  dashboard/status after the cache TTL, but installing is user-triggered;
  there is no silent auto-update and the check sends no
  account/machine/usage payload. `MUSE_APP_NO_UPDATE_CHECK=1` disables
  passive checks. Connect must not trust an arbitrarily old cached channel
  version; it rechecks after the cache TTL.
- **Running version can be stale after an external package update.**
  `VERSION` is fixed at process start, so update/status code reads the
  installed version fresh from `package.json` (`readInstalledVersion`) and
  compares it with the running version; a mismatch is restart-required, not
  an update to reinstall. Registry/channel checks use the installed version.
  `POST /admin/restart` is local-only and daemon-only (foreground gateways
  restart manually). The daemon meta file `serve.json` next to the pid file
  holds only pid/host/port/version/startedAt — never API or admin keys — so
  CLI status/update/restart can probe the running version and preserve
  custom bind settings. No lifecycle script or filesystem watcher: detection
  is explicit on status/dashboard/update checks.
- **Agent setup is one gate.** The README paste prompt points at
  `docs/agent-setup.md`; that guide is the only advertised setup path for
  coding agents (manual commands stay below it in the README). It must stay
  idempotent and channel-preserving: an existing install updates via
  `muse-app update --json` with no `--channel` flag, never a blind
  `npm install -g muse-app` that would replace a dev prerelease with stable.
  `muse-app install` resolves the channel the same way `update` does
  (explicit flag, then `MUSE_APP_UPDATE_CHANNEL`, then dev-prerelease
  inference) via `resolveUpdateChannel`; keep the guide, README, and code in
  sync when channel behaviour changes. The Antigravity bundle's repo default
  is `mcp-muse-app@latest` (direct `agy plugin install` has no channel
  input); installing through muse-app patches the installed copy's
  `mcp_config.json` to the CLI channel, and inspection reads that spec back
  so updates preserve it. The guide never asks for cookies or
  tokens; login stays a user action.
- **OpenCode plugin updates:** `opencode plugin add` no-ops when the
  plugin is already configured, and remove + re-add alone reuses the
  cached build while OpenCode's background service runs. The working
  update path is: remove the configured entry, clear the plugin's npm
  cache under `~/.cache/opencode/npm/opencode-muse-app...`
  (respecting `XDG_CACHE_HOME`), then re-add the channel build. Note
  `opencode plugin list` can still show the old version until the
  background service restarts; restarting it is the user's call.
- **Pi shares the gateway's account database.** Pi auth `check`/`resolve`
  detect a saved/env login or cached browser session side-effect-free;
  `/login` imports the browser session with a paste fallback, and the
  engine (`ensureMuseLogin`) imports + validates + saves a browser login
  lazily on the first real request when none is saved, so fresh standalone
  installs work without the gateway. If `MUSE_APP_DATA_DIR` is overridden,
  Pi and the gateway must use the same directory. Cookie resolution stays
  lazy: providers load before sign-in and a missing login fails the
  request, not loading.
- **OpenCode V2** talks to an authenticated loopback bridge
  (`x-muse-app-bridge-token`, 64 MB body limit, abort-on-disconnect,
  SSE forwarding). Provider id is `muse-app`, model
  `muse-spark-1.3`, virtual base URL `http://muse-app.local/v1`.
- **Declared model limits** are a conservative client budget by default:
  256,000 context / 32,768 output tokens, so clients compact client-side;
  overflow archiving is only a fallback. The `modelContextWindow` setting
  may raise the advertised window to 1,048,576; change the default only
  with long-context evidence.
- **Account labels** auto-name sequentially (`Account N`), re-saving
  preserves labels, and legacy `Default` labels migrate on DB open.
  No known Muse endpoint returns a real account name/email;
  `POST /api/auth/check` returns `access_token`, `viewer_id`,
  `session_binding_id`, `outcome` — `viewer_id` is the planned
  dedupe/fallback-label identifier if identity work resumes.
- **Packaging:** standalone extension packages are built from traced
  runtime import closures (`scripts/build-extensions.mjs`). Tarballs
  must contain only files that extension actually needs — no
  dashboard/gateway/MCP files in a package that does not use them.
  `test/packaging.test.mjs` guards this.
- **README notice:** the unofficial-project `IMPORTANT` block stays
  one block; bold only its lead sentence
  ("Unofficial project, not affiliated with Muse."). Inspiration
  credit stays in Acknowledgements at the bottom, never in the
  header or the Important block.
- **Star/sponsor prompts stay quiet:** dashboard sidebar links and
  terminal `--help`/post-setup only; never in `serve`, chat, or
  update output.
- **Protocol strictness:** invalid or undeclared `tool_choice`,
  unsupported `n`, and malformed `response_format` fail explicitly.
  Malformed model envelopes go through bounded repair and never reach
  the client as raw JSON. Parallel tool calls only for parallel-safe
  read/search/list tools; mutating or unknown tools are barriers.
- **Thread-cache continuity:** reuse is exact-prefix (normalized for volatile injected context such as local-time blocks and regenerated tool-call ids) or pinned-session delta when only the head mutated and the tail is intact; compaction/tail rewrite rotates. Every turn reports `cacheOutcome` (`prefix-hit`, `pinned-delta`, `pinned-rotate`, `miss:<reason>`, `overflow-rotate`, `account-mismatch`, `session-gone*`) on the result and in gateway request-log meta — check it before diagnosing per-step side-chat spawning.
- **Media generation:** agent-mediated via an ephemeral ledgered side
  chat (`src/core/media.mjs`); poll `history()` (not `/chat/subscribe`),
  prefer `delta.presentation`, constrain assets to `workspace/`, then
  delete generated files and the session. Media/task stores are memory
  only; never write generated media to disk or fetch remote reference
  URLs. Audio speech follows the same path and returns bytes directly
  (never stored); its presentation-event shape is not live-verified
  yet, so do not claim `/v1/audio/speech` works end to end until a
  real event fixture or an owner-approved live check confirms it.

## Before you report done

- `npm test` passes fully offline.
- Diff reviewed; no secrets, no temp files, no stray version bumps.
- UI changes screenshot-verified against a throwaway data dir.
- README/CHANGELOG touched only when the change warrants it
  (CHANGELOG entries are written at release time, per
  docs/RELEASING.md).
- State clearly what is committed, what is local-only, and what still
  needs the owner's go (push / release / publish).
