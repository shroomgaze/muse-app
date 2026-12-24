<p align="center">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/banner-agy-muse-app.webp" alt="agy-muse-app — Muse for Antigravity via MCP" width="960">
</p>

# agy-muse-app

Use your Muse personal agent inside Antigravity (App, IDE, and `agy`
CLI) through the [muse-app](https://github.com/shroomgaze/muse-app) MCP
server. No gateway server needed.

Tools:

- `ask_muse` — heavy reasoning, reviews, second opinions. Omit
  `session` for one-shot questions (side chat deleted afterwards);
  pass the same `session` to continue a conversation.
- `muse_quota` — weekly usage, reset time, extra tokens.

Plus a bundled `muse-worker` subagent for delegating reviews.

Side chats are deleted on expiry or eviction, so they do not pile up in
your Muse chat list.

## Install

```sh
agy plugin install https://github.com/shroomgaze/muse-app/tree/main/extensions/antigravity
```

Requires Node.js >= 22. The bundle runs the standalone MCP server with
`npx -y mcp-muse-app@latest`.

Sign in once with `muse-app login`. Being signed in at muse.ai in your
browser is not enough by itself because the MCP server reads the saved
muse-app login, not your browser store.

## Uninstall

```sh
agy plugin uninstall agy-muse-app
```

Or use the Uninstall button on the muse-app dashboard Connect page.
See the [main README](https://github.com/shroomgaze/muse-app#readme) for
setup, login, and the other integrations.
