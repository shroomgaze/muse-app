# Changelog

## 0.24.0-dev.5 — 2027-01-02

### Features

- New `muse-app image` and `muse-app video` CLI commands generate media to a local file without running the gateway, with `-o/--output`, `--size`, `--format`, `--seconds`, `--force`, `--json`, and `--timeout` options. Edits attach the previous output file with `-i` (up to 8 references for image, 1 for video), so edits chain through local files instead of Muse workspace media IDs. A bundled `muse-app-media` client skill routes agent media work to these commands.
- Audio speech generation joins image and video: `POST /v1/audio/speech` (alias `POST /v1/audio/generations`) accepts `input` plus optional `voice`, `instructions`, `speed`, and `response_format` hints and returns binary audio directly without storing it, and the CLI gains `muse-app audio` (alias `muse-app speech`) with matching options.
- MCP `ask_muse` calls that pass the same `session` name now pin to one side chat and send only the next prompt while the pin stays cached, with session isolation so one session never inherits or evicts another's chat; omitting `session` keeps the call one-shot, and `system` instructions apply from a session's first call.
- Pinned tool conversations are kept across head-only context changes: when only the head mutated and the tail is intact, the pinned side chat continues with a delta instead of rotating, and every turn reports its `cacheOutcome` on the result and in gateway request-log metadata.
- CLI media commands gain `-a/--aspect-ratio` hints for image and video (`1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `4:5`, `5:4`, `21:9`; not combined with `--size`), a `-r/--reference` alias for `-i/--image` reference files, and `-o -` to pipe raw media bytes to stdout (refused with `--json`, `--force`, or a terminal).
- CLI media commands gain `--prompt-file <path>` to read a long prompt or audio text from a UTF-8 file instead of the command line (`-` reads stdin; not combined with a positional prompt, and the 8,000-character prompt cap still applies), so agents never inline long prompts into shell commands.

### Improvements

- `muse-app install` now infers the channel the same way `muse-app update` does (explicit `--channel`, then `MUSE_APP_UPDATE_CHANNEL`, then a dev prerelease version stays on `dev`), so a dev CLI no longer installs stable Pi/OpenCode plugins or a stable MCP snippet by default. Installing Antigravity through muse-app also sets the installed bundle's MCP server to the CLI's channel (`mcp-muse-app@dev` or `@latest`), and integration inspection reads that spec back so updates preserve it; a direct `agy plugin install` keeps the bundle's `@latest` default.
- npm distribution now routes by version format: `X.Y.Z-dev.N` prereleases publish to the `dev` dist-tag only while `latest` stays on the last stable, and clean `X.Y.Z` releases publish to `dev` first and then move `latest` to the same version, gated on an exact `Release X.Y.Z` commit. A permanent `dev` install can dogfood every real published prerelease and is never stranded behind stable.
- Advertised model limits are now a conservative client budget (256,000 context tokens, 32,768 output tokens) so clients compact client-side instead of relying on overflow archiving; overflow remains a fallback with its default threshold raised to 900,000 characters and `maxPromptChars` to 1,000,000. OpenCode config merging now refreshes the canonical model's capability fields so a stale persisted limit cannot override the current budget.

### Fixes

- Media generation now waits through pending or promise replies for late delivery instead of giving up before the generated file arrives.
- A gateway left running an old version after the package was updated outside muse-app is now detected: the dashboard offers **Restart gateway** instead of reinstalling, `muse-app status` warns about the mismatch, and `muse-app update` restarts the stale background gateway even when the installed package is already current.
- Tool-call replies preceded by a status preamble line are now parsed instead of leaking or failing, including truncated envelopes after a status line, which go through repair rather than reaching the client as plain text; quoted envelope examples in prose stay plain text.
- The "at the moment" wording of Muse's canned failure message is now retried once, like the existing "right now" wording.
- Upstream Muse status narration is suppressed during tool turns, so internal record-queue framing no longer leaks to clients as progress; locally synthesized progress lines still stream, and non-tool turns keep forwarding upstream activity.
- Overflow history is now marked as attached to the message itself, so the agent reads the attachment instead of looking for `conversation_history.txt` on the filesystem.
- CLI media output now honors its filename: a known image extension selects the format hint like audio already did (`-o kdb.png` asks for PNG), and if Muse returns a different container the file is saved with the corrected extension (for example `kdb.webp`) with the actual path printed, instead of writing WebP bytes under a `.png` name.

### Docs

- Documented the CLI media commands, the audio speech endpoint, named MCP session pinning, and thread-cache continuity in the README, Architecture, and Antigravity guides, and recorded the Conventional Commits title format in `AGENTS.md`.
- Added a single paste-to-your-agent setup gate: the README prompt points at `docs/agent-setup.md`, an idempotent procedure that detects the agent, installs or updates muse-app without replacing a dev install with stable, installs only that agent's integration plus the `muse-app-media` skill, and stops for login or config overwrites instead of asking for secrets. The README also documents installing both client skills with `npx skills add shroomgaze/muse-app --skill <name> -g`.
- Added `skills.sh.json` for skill discovery and moved the client-agnostic `muse-app-media` skill to the repo-root `skills/` directory; the Antigravity-specific `agy-muse-app` skill stays in the bundle, and the agent-setup guide now installs the media skill separately on every branch, Antigravity included.

## 0.23.0 — 2027-01-02

### Improvements

- Tool-calling prompts are now framed as producing the next record for a client-side task queue (`[RECORD SCHEMA]`, available tasks, and a closing `[NEXT RECORD]` reminder) instead of an assistant following a tool protocol. The JSON envelope, parsing, and client behaviour are unchanged, prompts without tools are unchanged, and the widget, missing-context, and background-task guardrails are retained. Thanks to Marius Durbaca (#4).
- Pushing a version bump to `main` now publishes all four packages to npm `dev` automatically through trusted publishing, after tests on that exact commit; ordinary pushes whose version is already on `dev` publish nothing, and promotion to `latest` remains a separate maintainer step.

## 0.22.0 — 2026-12-31

### Features

- The gateway and dashboard now also ship as a container image, `ghcr.io/shroomgaze/muse-app` (multi-arch `linux/amd64` + `linux/arm64`, with SBOM and build provenance attestations). Stable releases move `latest` and the version tags; `nightly` tracks `main`. The image is smoke-tested before publishing, and `DOCKER.md` is included in the npm package.

### Improvements

- npm `dev` releases now publish through GitHub Actions trusted publishing (OIDC), with no npm token or interactive 2FA. Pushing a version bump to `main` publishes all four packages to `dev` only, after tests, version-sync, registry, and tarball checks (manual dispatch remains for dry runs and retries); promotion to `latest` remains a separate maintainer step.
- Container changes are validated on pull requests with a build and smoke test that pushes nothing, and release tags are checked against the package version.

### Docs

- Added `DOCKER.md` with container run/Compose examples, data-volume and credential notes, and the image tag scheme, and documented the trusted-publishing release flow in `docs/RELEASING.md`.

## 0.21.0 — 2026-12-28

### Features

- Gateway adds OpenAI-compatible image generation and editing (`POST /v1/images/generations`, `POST /v1/images/edits` with JSON or multipart reference images) and in-memory media retrieval (`GET /v1/media/:id`), including `b64_json` responses.
- Gateway adds asynchronous video generation (`POST /v1/videos`, `GET /v1/videos`, `GET /v1/videos/:id`, `GET /v1/videos/:id/content`, `DELETE /v1/videos/:id`) with task progress, cancellation, TTL expiry, and an optional single reference image.
- Media requests run in an ephemeral, ledgered Muse side chat; results are extracted from presentation events or assistant resources, and both the side chat and generated workspace files are deleted after each request.
- Media requests validate prompts, `n` (must be 1), sizes, video `seconds`, and raster reference images (up to 8 per image, 1 per video), and reject unsupported `mask` with explicit OpenAI-shaped errors. `size`, `seconds`, and `output_format` are hints; generated bytes and video tasks stay in bounded in-memory stores until their TTL.

### Docs

- Documented the media endpoints, request examples, in-memory retention, cleanup behavior, and agent-mediated limits in README and Architecture.

## 0.20.1 — 2026-12-28

### Features

- Tool definitions are rendered in the prompt as compact signatures with required/optional markers, enums, ranges, nested types, and parameter notes; full JSON Schemas still validate arguments locally, so large tool sets use far fewer prompt bytes.
- Tool replies are salvaged from fenced JSON (including rendered language labels), bare `{name, arguments}` payloads, inline-code `tool_calls` wrappers, XML `<tool_call>` blocks, and JSON-string arguments. Schema validation and bounded repair still apply, and malformed envelopes never leak as plain text.
- Deferred tool calls now route through a single compatible dispatcher tool (for example `tool_call` with a `calls` schema) when the model names an unlisted tool directly. Unknown-tool batches remain barriers, and ambiguous or incompatible dispatchers keep the existing validation error.
- Account cooldowns are now type-aware: rejected logins wait for revalidation, quota exhaustion waits for the reset or about an hour, and transient timeouts or network errors retry immediately. Runtime turn failures feed back into the pool, and successful turns clear the cooldown.

### Docs

- Documented compact tool signatures, reply salvage and dispatcher fallback, and type-aware account cooldowns.

All notable changes to muse-app are listed here, newest first. The admin
dashboard shows the entries between your previous version and the new one
after a successful update.

## 0.19.1 — 2026-12-28

### Fixes

- Dashboard agent updates now force package managers to refresh registry metadata and verify the installed version actually changed. A stale npm cache can no longer make a Pi update fail or silently reinstall the old version.
- Antigravity update detection now compares the installed bundle against the newest version known from the running gateway and checked channels, so dev-first releases show the update before the `latest` tag moves.

## 0.19.0 — 2026-12-28

### Features

- Long conversations no longer truncate old history once the prompt passes the previous cap. Past the overflow threshold, older turns are attached as `conversation_history.txt` and recent turns stay inline, and an oversized latest turn or tool result is attached as `prompt_context.txt` or `latest_turn.txt` with a bounded head/tail preview inline.
- Overflow turns use a fresh Muse side chat and delete the old cached chat once the turn succeeds, so archived history cannot mix into a delta update.
- Settings → Gateway behavior → Limits exposes the overflow threshold (default 350,000 characters) and how much recent context stays inline (default 120,000 characters). Set the threshold to 0 to disable overflow; `maxPromptChars` stays as a hard safety cap and now defaults to 650,000 characters.

### Docs

- Documented long-context overflow attachments, the new limits, and how overflow affects token usage reporting.

## 0.17.17 — 2026-12-25

### Features

- Fresh standalone installs just work when you are signed in at muse.ai in a local browser: Pi, OpenCode, and MCP/Antigravity import that browser session automatically on first use, validate it with Muse, and save it to the shared account database. No separate `muse-app login` step is needed anymore.
- Pi now has a real `/login` flow for the Muse provider: it imports the browser session first and falls back to pasting a `hatch_sess` cookie. The model also shows as available in Pi when only a browser login exists.

### Fixes

- Missing-login errors now say what to do: sign in at muse.ai, use `/login` in Pi, or run `muse-app login` / `npx -y muse-app login`.

### Docs

- Corrected the install guides that said being signed in in the browser was not enough by itself.

## 0.17.16 — 2026-12-25

### Improvements

- Dashboard updates now live in a dedicated Settings → Updates section: the sidebar Review button opens it, and it shows the installed version, channel, last-checked time, and state (update available, up to date, checks disabled, or check failed).
- Clicking Update now shows that version's release notes before installing. Notes for versions newer than the installed changelog are fetched on demand from GitHub; if unavailable, the dialog falls back to a plain confirmation and notes open after updating.

### Fixes

- Fixed the dashboard `Cannot read properties of null (reading 'textContent')` error when confirming Update now, Reset behavior settings, or Delete all side chats. The handlers reused the event's button reference after awaiting confirmation, when it had become null.

## 0.17.15 — 2026-12-25

### Fixes

- Muse's canned "Sorry, I can't help you with this request right now" reply is retried up to 2 times in the same side chat before being surfaced as final text. Streaming holds the sentence back until the retry settles, and the retry progress line goes through the normal status gate.
- Collapsed tool envelopes like `{"type":"todowrite","arguments":{...}}` are accepted as `tool_calls` instead of leaking to the client as raw JSON, and other malformed tool-envelope shapes go through repair rather than plain-text output.

## 0.17.14 — 2026-12-25

### Improvements

- Agent cards now show one main button (Install, Check for updates, or Update) so cards stay aligned whether one, two, or all three integrations are installed; Uninstall is now a trash icon at the top-right of each installed card, "Refresh status" is a visible bordered button, and the link under each card reads "Manual install guide" and opens the extension folder on GitHub.
- After client compaction, edits, or a restart, a pinned session rotates to a fresh Muse side chat with the current context and the old chat is deleted once the turn succeeds, so pre-compaction turns cannot leak back in. Prompts also state that only the client-supplied conversation counts as context.
- Release notes are grouped under Features, Fixes, and Improvements headings, in the changelog, the GitHub release, and the dashboard "What's new" dialog.

### Fixes

- Usage now reports the full uncapped context size, so client token meters keep moving in long sessions instead of freezing once the history passes the prompt cap.
- Updating the OpenCode integration from Connect actually updates now: the plugin entry is removed, its npm cache cleared, and it is re-added, because `opencode plugin add` alone no-ops on an already-configured plugin and remove+add reused the cached build while OpenCode's background service was running.
- Connect agent cards no longer trust an arbitrarily old cached channel version: a normal Connect load rechecks once the cache passes its TTL, so an extension installed as `@dev` stops hiding its update behind a stale `dev` version while the gateway sits on `latest`.

### Docs

- Added contributor, architecture, and releasing guides, tightened the issue and pull request templates, and corrected the docs on login detection, passive update checks, dev channel behaviour, loopback authentication, and where secrets are stored.

## 0.17.9 — 2026-12-24

- Tool progress thinking lines no longer carry a step counter: "Checking the command output · 605" is now just "Checking the command output". Agent clients already show each tool call running, so the count was noise.

## 0.17.8 — 2026-12-24

- Agent cards on Connect (and in setup) now show the installed extension version. When the Pi, OpenCode, or Antigravity integration is behind its own channel (a copy installed as `@dev` tracks dev, even when the gateway is on latest), the card shows an amber ↑ badge and an "Update to v…" button that reinstalls that channel's build through the agent's own command. Local-path, git, and legacy installs are shown but never offered an in-place update, since they refresh with muse-app itself.

## 0.17.7 — 2026-12-24

- Agent cards on Connect (and in setup) now use one button: it reads "Install to …" when the integration is missing and flips to a red-outlined "Uninstall from …" once installed, instead of a greyed-out "Installed" button plus a separate Uninstall button. A green ✓ badge in the card header shows the integration is installed.

## 0.17.6 — 2026-12-24

- After a successful dashboard update and gateway restart, a "What's new" dialog now shows the changelog for every version you skipped. Clicking the version in the sidebar reopens the latest notes.

## 0.17.5 — 2026-12-24

- "Check for updates" now reports its result on the button itself (spinning while checking, then green "Up to date", amber "Update available", or red "Check failed") instead of a bottom-right toast that was easy to miss.

## 0.17.4 — 2026-12-24

- Fixed the dashboard "Refresh quota" button, which previously did nothing when clicked. It now fetches live quota, reloads the Overview and Accounts views, and reports the real error if the check fails. The same button is also on Accounts → Saved accounts.

## 0.17.3 — 2026-12-24

- Update checks now allow slow registry connections (10 second timeout plus one retry) instead of failing after 2 seconds on healthy networks.
- Update check and install failures are logged to the gateway log, and the dashboard shows the real error instead of a generic failure message.

## 0.17.2 — 2026-12-24

- Token usage on cached turns now counts only the new delta actually sent to Muse, with the history already in the side chat reported as `cached_tokens`. This stops client token meters from pinning at about 1.0M (95%+) after a few dozen turns.

## 0.17.1 — 2026-12-24

- Internal Muse widget placeholders (for example `[[hatch_widget:...]]`) no longer leak into client replies, and Muse is instructed to write choices as plain text lists instead of interactive widgets clients cannot render.
