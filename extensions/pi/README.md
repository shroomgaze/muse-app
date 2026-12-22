# pi-muse-app

Native Pi provider for [muse-app](https://github.com/shroomgaze/muse-app):
talk to your Muse personal agent from Pi, in-process, no HTTP server.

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

State and config are shared with the gateway and CLI
(`~/.config/muse-app`, `MUSE_APP_*` environment variables).
