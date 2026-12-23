# agy-muse-app — Muse App Bridge plugin for Antigravity

Use your Muse personal agent inside Antigravity (App, IDE, and `agy`
CLI) through the [muse-app](https://github.com/shroomgaze/muse-app) MCP
server. No gateway server needed: the MCP server runs in-process over
the shared muse-app core.

Tools:

- `ask_muse` — heavy reasoning, reviews, second opinions. Omit
  `session` for one-shot questions (side chat deleted afterwards);
  pass the same `session` to continue a conversation.
- `muse_quota` — weekly usage, reset time, extra tokens.

Plus a bundled `muse-worker` subagent for delegating reviews.

Side chats are recorded in the session ledger before first use and
deleted on expiry or eviction, so they do not pile up in your Muse
chat list. State and config are shared with the gateway, CLI, and the
Pi/OpenCode extensions (`~/.config/muse-app`).

## Install

```sh
agy plugin install https://github.com/shroomgaze/muse-app/tree/main/extensions/antigravity
# local checkout:
agy plugin install ./extensions/antigravity
```

Requires Node.js >= 22. The bundle runs the standalone MCP server with
`npx -y mcp-muse-app@dev`. For stable installs, change the package specifier
to `mcp-muse-app` in `mcp_config.json`. From a local checkout, point the MCP
command at `node /path/to/muse-app/extensions/mcp/index.mjs` instead.

Sign in once with `muse-app login`, or just be signed in at muse.ai
in your browser (the cookie is detected).
