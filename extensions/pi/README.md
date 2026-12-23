<p align="center">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/banner-pi-muse-app.webp" alt="pi-muse-app — Muse as a native Pi provider" width="960">
</p>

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
pi install npm:pi-muse-app
# test the dev channel:
pi install npm:pi-muse-app@dev
# from a checkout:
pi install /path/to/muse-app/extensions/pi
```

The provider reads the Muse account saved in muse-app's SQLite database; no
Pi `/login` step is needed. Sign in once with `muse-app login` or import the
browser session in the admin dashboard, then select
`muse-app/muse-spark-1.3` in Pi. Pi and the gateway share accounts, settings,
and session state from `~/.config/muse-app` (or `MUSE_APP_*` overrides); Pi
keeps its own in-process cache and session manager. Start Pi with the same
`MUSE_APP_DATA_DIR` as the gateway when using a non-default data directory.

## Gateway endpoint (OpenAI-compatible)

Pi can also connect through a running gateway using its built-in
OpenAI-compatible provider. This uses the gateway's HTTP API instead of the
native Muse provider extension. Configure base URL
`http://127.0.0.1:18765/v1`, API key (if enabled), and model
`muse-spark-1.3` in Pi's OpenAI-compatible provider settings. The gateway then
owns the cache and session lifecycle for those requests.

## Uninstall

```sh
pi remove npm:pi-muse-app
```

Or use the Uninstall button on the muse-app dashboard Connect page.
See the [main README](https://github.com/shroomgaze/muse-app#readme) for
setup, login, and the other integrations.
