<p align="center">
  <img src="https://raw.githubusercontent.com/shroomgaze/muse-app/main/docs/assets/banner-opencode-muse-app.webp" alt="opencode-muse-app — Muse as a native OpenCode provider" width="960">
</p>

# opencode-muse-app

Native OpenCode provider for [muse-app](https://github.com/shroomgaze/muse-app):
talk to your Muse personal agent from OpenCode through its provider protocol.
The provider runs the shared Muse core in-process; it does not require
`muse-app serve`.

Side chats are deleted on expiry or eviction, so they do not pile up in your
Muse chat list.

## Install

```sh
opencode plugin add opencode-muse-app
```

Restart OpenCode if it is already running. If you are signed in at
https://muse.ai/ in a local browser, the provider imports that session
automatically on first use, validates it, and saves it in muse-app's shared
SQLite database; otherwise run `muse-app login` once first. State and
settings are shared with the gateway and CLI (`~/.config/muse-app`); use the
same `MUSE_APP_DATA_DIR` for every frontend when overriding the default path.
Select `muse-app/muse-spark-1.3` in OpenCode.

## Uninstall

```sh
opencode plugin remove opencode-muse-app
```

Or use the Uninstall button on the muse-app dashboard Connect page.
See the [main README](https://github.com/shroomgaze/muse-app#readme) for
setup, login, and the other integrations.
