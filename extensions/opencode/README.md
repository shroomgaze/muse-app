<p align="center">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/banner-opencode-muse-app.webp" alt="opencode-muse-app — Muse as a native OpenCode provider" width="960">
</p>

# opencode-muse-app

Native OpenCode provider for [muse-app](https://github.com/shroomgaze/muse-app):
talk to your Muse personal agent from OpenCode through its provider protocol.
The provider runs the shared Muse core in-process; it does not require
`muse-app serve`.

OpenCode V2 loads the `./server` entrypoint (`server.mjs`), which registers a
`muse-app` provider backed by a token-authenticated loopback bridge inside the
OpenCode server. OpenCode V1 loads the package root (`index.mjs`) and receives
the same model and OpenAI-compatible adapter through plugin hooks. Both paths
share the muse-app SQLite database and settings.

Side chats are recorded in the session ledger before first use and deleted
on expiry or eviction, so chats do not pile up in your Muse chat list.
Auxiliary one-shot calls are ephemeral.

## Native provider (in-process)

Install the standalone native plugin with OpenCode's package manager:

```sh
opencode plugin add opencode-muse-app
# test the dev channel:
opencode plugin add opencode-muse-app@dev
```

The equivalent convenience command is
`muse-app install opencode`, which delegates to `opencode plugin add` and uses
the channel selected by `MUSE_APP_UPDATE_CHANNEL` (default `latest`). From a
checkout, add `--local` to install the local `extensions/opencode` directory.
Restart OpenCode if it is already running.

The native provider uses the shared core directly. Sign in at muse.ai in your
browser (the cookie is detected), or run `muse-app login` once. State and
settings are shared with the gateway and CLI (`~/.config/muse-app`,
`MUSE_APP_*` environment variables). Use the same `MUSE_APP_DATA_DIR` for
OpenCode and other muse-app clients when overriding the default path. Select
`muse-app/muse-spark-1.3` in OpenCode.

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

## Uninstall

```sh
opencode plugin remove opencode-muse-app
```

Or use the Uninstall button on the muse-app dashboard Connect page.
See the [main README](https://github.com/shroomgaze/muse-app#readme) for
setup, login, and the other integrations.
