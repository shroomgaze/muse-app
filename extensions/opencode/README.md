# opencode-muse-app

Native OpenCode provider for [muse-app](https://github.com/shroomgaze/muse-app):
talk to your Muse personal agent from OpenCode through its provider protocol.
The current provider runs the shared Muse core in-process; it does not require
`muse-app serve`.

Side chats are recorded in the session ledger before first use and deleted
on expiry or eviction, so chats do not pile up in your Muse chat list.
Auxiliary one-shot calls are ephemeral.

## Native provider (in-process)

Install from the repository checkout:

```sh
muse-app install opencode --local
```

The native provider uses the shared core directly. Sign in at muse.ai in your
browser (the cookie is detected), or run `muse-app login` once. State and
settings are shared with the gateway and CLI (`~/.config/muse-app`,
`MUSE_APP_*` environment variables). OpenCode keeps its own in-process cache
and session manager.

## Gateway endpoint (OpenAI-compatible)

If you prefer one running gateway process, start it with `muse-app serve` and
add a standard OpenAI-compatible provider to OpenCode. This does not load the
native provider extension; OpenCode uses its built-in OpenAI-compatible
adapter and executes its own tools.

```jsonc
// opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "muse-app": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Muse App Gateway",
      "options": {
        "baseURL": "http://127.0.0.1:18765/v1",
        "apiKey": "YOUR_MUSE_APP_API_KEY"
      },
      "models": {
        "muse-spark-1.3": {
          "name": "Muse Spark 1.3",
          "limit": { "context": 1048576, "output": 131072 }
        }
      }
    }
  }
}
```

Create a key with `muse-app keys create OpenCode`. Treat it as a secret and
store it in OpenCode's protected auth store or an environment variable rather
than committing it in project config. If the gateway has no API key enabled,
the `apiKey` option can be omitted. Select `muse-app/muse-spark-1.3`.
