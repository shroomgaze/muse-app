# pi-muse-app

Native Pi provider for [muse-app](https://github.com/shroomgaze/muse-app):
talk to your Muse personal agent from Pi through Pi's provider protocol.
The extension runs the shared Muse core in-process; it does not require
`muse-app serve`.

One Pi session maps to one Muse side chat. The chat is recorded in the
session ledger before first use and deleted on expiry, eviction, or Pi
shutdown, so chats do not pile up in your Muse chat list. Auxiliary
one-shot calls are ephemeral.

## Install

```sh
pi install git:github.com/shroomgaze/muse-app
# or from a checkout:
pi install /path/to/muse-app/extensions/pi
```

Then `/login` (or just be signed in at muse.ai in your browser; the
cookie is detected) and pick the `muse-app/muse-spark-1.3` model.

State and settings are shared with the gateway and CLI
(`~/.config/muse-app`, `MUSE_APP_*` environment variables). Pi keeps its own
in-process cache and session manager.

## Gateway endpoint (OpenAI-compatible)

Pi can also connect through a running gateway using its built-in
OpenAI-compatible provider. This uses the gateway's HTTP API instead of the
native Muse provider extension. Configure base URL
`http://127.0.0.1:18765/v1`, API key (if enabled), and model
`muse-spark-1.3` in Pi's OpenAI-compatible provider settings. The gateway then
owns the cache and session lifecycle for those requests.
