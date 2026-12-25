<p align="center">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/banner-pi-muse-app.webp" alt="pi-muse-app — Muse as a native Pi provider" width="960">
</p>

# pi-muse-app

Native Pi provider for [muse-app](https://github.com/shroomgaze/muse-app):
talk to your Muse personal agent from Pi through Pi's provider protocol.
The extension runs the shared Muse core in-process; it does not require
`muse-app serve`.

One Pi session maps to one Muse side chat, deleted on expiry or eviction
so chats do not pile up in your Muse chat list.

## Install

```sh
pi install npm:pi-muse-app
# from a checkout:
pi install /path/to/muse-app/extensions/pi
```

Select `muse-app/muse-spark-1.3` in Pi. If you are signed in at
https://muse.ai/ in a local browser, the provider imports that session
automatically on first use, validates it, and saves it in muse-app's shared
SQLite database. Otherwise run `/login` in Pi (browser import, then a paste
fallback), `muse-app login`, or import the browser session in the admin
dashboard. Pi and the gateway share accounts, settings,
and session state from `~/.config/muse-app` (or `MUSE_APP_*` overrides); Pi
keeps its own in-process cache and session manager. Start Pi with the same
`MUSE_APP_DATA_DIR` as the gateway when using a non-default data directory.

## Uninstall

```sh
pi remove npm:pi-muse-app
```

Or use the Uninstall button on the muse-app dashboard Connect page.
See the [main README](https://github.com/shroomgaze/muse-app#readme) for
setup, login, and the other integrations.
