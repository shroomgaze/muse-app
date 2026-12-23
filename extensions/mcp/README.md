# mcp-muse-app

Standalone MCP stdio server for Muse. Exposes `ask_muse` and `muse_quota` over the in-process muse-app core, using the account saved by `muse-app login` or the dashboard.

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

Sign in once with `muse-app login` (or import a browser session in the dashboard). The MCP server reads the same SQLite account database as the gateway. Override the data directory with `MUSE_APP_DATA_DIR`; set the same value for the gateway and MCP host.

Tools:

- `ask_muse` — ask Muse a question; pass `session` to continue one conversation.
- `muse_quota` — show weekly Muse quota usage.

This package has no runtime dependencies and needs Node.js 22 or newer.
