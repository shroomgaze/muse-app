# Security Policy

## Reporting a vulnerability

Do **not** open a public issue for security problems.

Use GitHub's private vulnerability reporting:
**Security tab → Report a vulnerability** on
https://github.com/shroomgaze/muse-app

Include what you found, how to reproduce it, and the impact. You should
hear back within a few days. Please give a reasonable window to fix
before public disclosure.

## Scope notes

- muse-app authenticates with your muse.ai browser cookie. Treat it
  like a password: never paste it into issues, logs, or pull requests.
  If you exposed one, sign out at muse.ai to invalidate the session,
  then run `muse-app login` again.
- Saved state lives in `~/.config/muse-app` with `0600` permissions.
  Reports about credential leakage, gateway auth bypass, or session
  ledger/cleanup failures that leak chats are in scope.
- This is an unofficial interoperability project; see DISCLAIMER.md.
  Vulnerabilities in Muse itself should go to Meta.

## Supported versions

Only the latest release on `main` / npm `latest` receives fixes.


## Dashboard security

- The gateway binds to loopback by default.
- The first-run dashboard password is `admin`; remote binds require changing it before other admin access.
- Login attempts are throttled, dashboard sessions use HttpOnly SameSite=Strict cookies, and cookie-authenticated mutations reject cross-site requests.
- Use TLS or a trusted reverse proxy before exposing the gateway beyond a trusted network.
- Reset a forgotten dashboard password locally with `muse-app reset-admin-password`.
