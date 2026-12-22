# opencode-muse-app

Native OpenCode provider for [muse-app](https://github.com/shroomgaze/muse-app):
talk to your Muse personal agent from OpenCode, in-process, no HTTP server.

Side chats are recorded in the session ledger before first use and deleted
on expiry or eviction, so chats do not pile up in your Muse chat list.
Auxiliary one-shot calls are ephemeral.

## Configure

Clone [muse-app](https://github.com/shroomgaze/muse-app) and point OpenCode
at the extension in the checkout:

```jsonc
// opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "muse-app": {
      "name": "Muse App (Muse Web)",
      "package": "file:///path/to/muse-app/extensions/opencode/index.mjs",
      "models": {
        "muse-spark-1.3": { "name": "Muse Spark 1.3" }
      }
    }
  }
}
```

Be signed in at muse.ai in your browser (the cookie is detected), or run
`muse-app login` once. State and config are shared with the gateway and
CLI (`~/.config/muse-app`, `MUSE_APP_*` environment variables).
