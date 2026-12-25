<p align="center">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/banner-mcp-muse-app.webp" alt="mcp-muse-app — Ask Muse from any MCP client" width="960">
</p>

# mcp-muse-app

Standalone MCP stdio server for [muse-app](https://github.com/shroomgaze/muse-app). Exposes `ask_muse` and `muse_quota` over the in-process muse-app core, using the account saved by `muse-app login` or the dashboard.

## Usage

```json
{
  "mcpServers": {
    "muse-app": {
      "command": "npx",
      "args": ["-y", "mcp-muse-app"]
    }
  }
}
```

If you are signed in at https://muse.ai/ in a local browser, the server imports that session automatically on first use, validates it, and saves it in the same SQLite account database as the gateway; otherwise sign in once with `muse-app login` (or import a browser session in the dashboard). Override the data directory with `MUSE_APP_DATA_DIR`; set the same value for the gateway and MCP host.

Tools:

- `ask_muse` — ask Muse a question; pass `session` to continue one conversation.
- `muse_quota` — show weekly Muse quota usage.

Needs Node.js 22 or newer.

## Uninstall

Delete the `muse-app` entry from your MCP client config. Nothing is
installed globally; `npx` caches the package, and the shared muse-app
account database stays untouched. See the
[main README](https://github.com/shroomgaze/muse-app#readme) for setup,
login, and the other integrations.
