# muse-app agent setup

You are a coding agent setting up muse-app for the user who pasted the setup
prompt. Follow this guide exactly, in order. It is idempotent: running it
again updates what it safely can, preserves the user's channel, and stops
on conflicts instead of overwriting or adding a second conflicting entry.

## Rules

- The paste prompt is the user's permission to run the install commands in
  this guide. Install only what this agent needs; do not set up other agents,
  a gateway, or a dashboard unless the user asks.
- Never ask for cookies, passwords, or tokens, and never read `.env` files,
  browser cookie stores, or the muse-app database. Login is a user action.
- Never overwrite existing configuration. If a step would replace a config
  file or an existing entry you cannot merge into safely, stop and report
  what you found instead.
- Never use `sudo`. If a global npm install fails on permissions, stop and
  report the error; do not work around it with elevated privileges.
- Preserve the user's update channel. An existing dev install must never be
  replaced with stable (see step 3), and the integration installed in step 5
  must run on that same channel.

## 1. Check prerequisites

Run `node --version` and `npm --version`. muse-app needs Node.js 22 or newer.
If Node is missing or older, or npm is missing, stop and tell the user what
to install; do not install Node yourself.

## 2. Detect this agent

Work out which agent you are from your own identity first, then confirm with
the signals below. Pick exactly one branch:

- **Pi** — you are Pi, or `pi` is on PATH and `~/.pi/agent/settings.json`
  or `./.pi/settings.json` exists
- **OpenCode** — you are OpenCode, or `opencode` is on PATH and
  `${XDG_CONFIG_HOME:-~/.config}/opencode` exists
- **Antigravity** — you are Antigravity, or `agy` is on PATH
- **MCP client** — you have no shell or skills support, or the user
  explicitly wants the `ask_muse` MCP tools. Merely supporting MCP does
  not make you this branch: shell agents that also support MCP (Claude
  Code, Codex, Cursor, OpenBot, and similar) are the next branch.
- **Other shell agent** — anything else with shell access (the default);
  the media skill in step 6 is the integration, no MCP config merge

## 3. Install or update muse-app (channel-preserving)

- If `muse-app` is not on PATH: `npm install -g muse-app@latest`, then
  run `muse-app --version` to confirm the global bin directory is on PATH.
  If the command is still not found, stop and report that npm's global bin
  (`npm prefix -g` plus `/bin`, or the Windows equivalent) is not on PATH;
  do not edit shell configuration or use `sudo` to work around it.
  Remember `channel: latest` and `updated: fresh` for the report.
- If it is installed: run `muse-app update --json` with **no** `--channel`
  flag. It infers the channel from the installed version (a dev prerelease
  such as `0.24.0-dev.3` stays on `dev`; a clean version stays on `latest`),
  installs only when a newer version exists on that channel, and reports
  `current`, `latest`, `channel`, and `updated` as JSON. Remember the
  reported `channel`; step 5 uses it. Updating may restart a running
  background gateway; remember `restartedDaemon` for the report. If the
  update check itself fails because the npm registry is unreachable but
  `muse-app --version` works, continue with the installed version, infer
  the channel as above (dev prerelease or dev signal means `dev`, else
  `latest`), and note the failed check in the report; an install failure
  is still a hard stop.
- Never run `npm install -g muse-app` (that means `@latest`) or pass
  `--channel latest` for an existing install — that would move a dev user
  back to stable.
- One exception: a clean version right after a stable release looks the same
  on both channels. Before updating, check for dev signals —
  `MUSE_APP_UPDATE_CHANNEL=dev` in the environment, or an existing
  `pi-muse-app@dev` / `opencode-muse-app@dev` install spec in the agent's
  config (`~/.pi/agent/settings.json`, `./.pi/settings.json`, or
  `${XDG_CONFIG_HOME:-~/.config}/opencode/opencode.json` / `.jsonc`; read
  only those spec strings, nothing else from those files). If
  you find one and the installed version is clean, run
  `muse-app update --channel dev --json` instead. With no signal, `latest`
  is the right default.
- If update fails with a local checkout or linked install error, stop and
  report it; do not replace it with a global install. Note that a local
  checkout that is already up to date passes the update check silently, so
  if `command -v muse-app` resolves into a source checkout rather than
  npm's global directory, stop and report that too.

## 4. Check login

Run `muse-app whoami --json`. If it succeeds, continue. If it fails
because there is no saved login or the saved login is invalid or expired,
stop and ask the user to run `muse-app login` themselves (it imports a
signed-in browser session or walks them through sign-in), then re-run
this setup. Do not ask them to paste a cookie or password to you. If it
fails for another reason (network, timeout, workspace lookup), stop and
report the exact error as blocked; do not tell the user to log in for a
failure that is not an auth failure.

## 5. Install this agent's integration

Use the channel from step 3 (`latest` for a fresh install). Before
installing, check for an existing muse-app integration spec in this
agent's config (Pi `packages`, OpenCode `plugin` / `plugins` /
`providers`, or the MCP `muse-app` server entry; read only those spec
strings). If one exists on a different channel, pinned to a version, or
pointing at a local path or git source, stop and report the conflict; do
not add a second entry and do not silently replace it. If it already
matches the channel, still run the installer below, but remember that
some installers no-op when already configured (OpenCode especially), so
step 7 must verify the configured spec, not just the exit code.

- **Pi**: `muse-app install pi --channel <channel>`
- **OpenCode**: `muse-app install opencode --channel <channel>`
- **Antigravity**: `muse-app install antigravity --channel <channel>` (the
  bundle includes the `agy-muse-app` skill; the `muse-app-media` skill is
  installed separately in step 6, like every other branch). The bundle
  installs from GitHub `main`
  with `mcp-muse-app@latest` as its repo default; the installer then sets
  the installed bundle's MCP server to `mcp-muse-app@<channel>` and logs
  that it did. If that log line is missing or the installer errors, stop
  and report it instead of claiming the channel was preserved.
- **MCP client**: run `muse-app install mcp --channel <channel>` and merge
  the printed `muse-app` server entry into your MCP config without removing
  or replacing existing entries. An existing `muse-app` entry on another
  channel is the conflict case above: stop and report it, never leave it
  in place and claim the channel was preserved. If you do not know your
  config file's location or format, stop and show the user the snippet
  instead.
- **Other shell agent**: no provider install; the media skill in step 6 is
  the integration.

## 6. Install the media skill

This step applies to every branch, Antigravity included. First confirm
the installed CLI actually has the media commands: `muse-app
--help` must list `image`, `video`, and `audio`. If it does not, the
installed version is too old for the skill; skip this step and report the
media skill as skipped with that reason instead of installing a skill
that calls commands that do not exist.

Then install for this agent only:

```sh
npx skills add shroomgaze/muse-app --skill muse-app-media -g -a <agent> -y
```

Use your skills-CLI agent id for `<agent>` (for example `-a claude-code`).
If you do not know your id, run the same command without `-a` and without
`-y` and let the user pick this agent only; auto-detect with `-y` can
install the skill for every detected agent, which breaks the install-only-
what-this-agent-needs rule. The skill teaches the agent to generate
images, video, and audio through the `muse-app` CLI and to chain edits
through the previous output file. Installing the skill does not install
muse-app — that is step 3.

## 7. Verify and report

- `muse-app --version` prints the installed version.
- `muse-app whoami --json` succeeds.
- The integration installer from step 5 exited successfully, and the
  configured integration spec actually names the channel from step 3
  (`pi-muse-app@<channel>`, `opencode-muse-app@<channel>`, or
  `muse-app@<channel>` in the MCP entry). For Antigravity, the installer
  output must include the line setting its MCP server to
  `mcp-muse-app@<channel>`. An installer exit code alone is not verification,
  because an already-configured integration can no-op.
- The skills CLI reported `muse-app-media` installed for this agent
  (where applicable), and `muse-app --help` lists the media commands.

Then report in exactly this shape:

```text
muse-app setup: done | blocked (<reason>)
- version: <version> (channel: <channel>, updated: fresh|yes|no,
  update check: ok|failed-continued, gateway restarted: yes|no|not running)
- agent: <branch from step 2>
- integration: <what was installed and its configured spec, or the snippet
  shown; for Antigravity include its mcp-muse-app@<channel> MCP runtime>
- media skill: installed | skipped (<reason>)
- next: restart this agent / start a new session so it loads the
  integration and skill, then select muse-app/muse-spark-1.3 (Pi/OpenCode),
  delegate to the muse-worker subagent or call ask_muse (Antigravity/MCP),
  or ask for an image, video, or audio file (media skill)
```

If any step blocked, say which step, show the exact error, and name the one
thing the user needs to do. Do not claim setup is done when login, an
install, or verification did not complete.
