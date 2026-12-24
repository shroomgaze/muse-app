# Security Policy

## Reporting a vulnerability

Do **not** open a public issue for security problems.

Use GitHub's private vulnerability reporting:
**Security tab → Report a vulnerability** on
https://github.com/shroomgaze/muse-app

Include what you found, how to reproduce it, and the impact. This is a
small maintainer-run project, so responses are best-effort and there is no
guaranteed response time. Please give a reasonable window to fix before
public disclosure.

## Scope notes

- muse-app authenticates with your muse.ai browser cookie. Treat it
  like a password: never paste it into issues, logs, or pull requests.
  If you exposed one, sign out at muse.ai to invalidate the session,
  then run `muse-app login` again.
- Saved state lives in `~/.config/muse-app` by default. The database file is
  set to `0600` where the platform supports it, but keep the whole data
  directory private: the database, its `-wal`/`-shm` files, backups, legacy
  JSON files, and any `.env` or cookie file can contain credentials. Review
  diagnostics, settings, and request exports before sharing them; diagnostics
  can include the absolute database path and configuration.
- Reports about credential leakage, gateway auth bypass, or session
  ledger/cleanup failures that leak chats are in scope.
- This is an unofficial interoperability project; see DISCLAIMER.md.
  Vulnerabilities in Muse itself should go to Meta.

## Supported versions

Only the latest published release (npm `latest` and the matching GitHub
release) receives fixes. Unreleased commits on `main` and older versions are
not supported.


## Dashboard security

- The gateway binds to loopback by default, but loopback is not
  authentication. Set an API key on shared machines and before exposing the
  gateway beyond loopback; without one, local processes or users may be able
  to use the connected Muse account.
- The first-run dashboard password is `admin`; remote binds require changing it before other admin access.
- Login attempts are throttled, dashboard sessions use HttpOnly SameSite=Strict cookies, and cookie-authenticated mutations reject cross-site requests.
- Use TLS or a trusted reverse proxy before exposing the gateway beyond a trusted network.
- Reset a forgotten dashboard password locally with `muse-app reset-admin-password`.
