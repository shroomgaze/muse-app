# Changelog

All notable changes to muse-app are listed here, newest first. The admin
dashboard shows the entries between your previous version and the new one
after a successful update.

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
