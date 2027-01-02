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
  pass the same `session` to continue a conversation while its pin stays
  cached (thread TTL, 10 minutes by default; expiry or eviction starts
  fresh, and `system` applies from the session's first call).
- `muse_quota` — weekly usage, reset time, extra tokens.

Plus a bundled `muse-worker` subagent for delegating reviews. The client-agnostic `muse-app-media` skill lives at the repository root (`skills/muse-app-media`) and is installed separately with `npx skills add shroomgaze/muse-app --skill muse-app-media -g`; it routes image/video/audio generation and edits to the `muse-app image` / `muse-app video` / `muse-app audio` CLI commands, chaining edits through the previous output file.

Side chats are deleted on expiry or eviction, so they do not pile up in
your Muse chat list.

## Install

```sh
agy plugin install https://github.com/shroomgaze/muse-app/tree/main/extensions/antigravity
```

Requires Node.js >= 22. Installed directly with `agy plugin install` as
above, the bundle runs the standalone MCP server with
`npx -y mcp-muse-app@latest`. Installing through
`muse-app install antigravity` instead sets the installed bundle's MCP
server to the muse-app CLI's channel (`mcp-muse-app@dev` on dev,
`@latest` on stable), so the MCP runtime matches the rest of the install.

If you are signed in at https://muse.ai/ in a local browser, the MCP
server imports that session automatically on first use, validates it, and
saves it in muse-app's shared account database; otherwise sign in once with
`muse-app login`.

## Uninstall

```sh
agy plugin uninstall agy-muse-app
```

Or use the Uninstall button on the muse-app dashboard Connect page.
See the [main README](https://github.com/shroomgaze/muse-app#readme) for
setup, login, and the other integrations.
