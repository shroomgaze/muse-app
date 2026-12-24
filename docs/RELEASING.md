# Releasing

How versions, channels, and publishing work. Agents: never push, tag,
release, or publish without the owner's explicit go for that action.

> **Contributors: this is all you need.**
>
> - Do not bump any version number in a regular change or PR.
> - Do not add a version entry to `CHANGELOG.md`.
> - The maintainer bumps once, writes one changelog entry, and
>   releases. Everything below is the maintainer's checklist.

## Version policy

- **Commit every completed change.** Logical, split commits, one
  concern each.
- **Bump the version once per release, not per commit.** A version
  identifies a published artifact; bumping per local commit creates
  phantom versions that never exist on npm and splits the changelog
  into noise.
- A push that is only a backup (no release) needs no bump either.
  The version in the repo simply stays at the next release's number
  until that release is prepared.
- When preparing a release: one bump, one `CHANGELOG.md` entry
  summarizing the whole batch since the last release, then tag,
  GitHub release, and publish that version.

## Packages and channels

Four npm packages, always version-synced:

- `muse-app` (repo root)
- `pi-muse-app` (built into `.packages/pi-muse-app`)
- `opencode-muse-app` (built into `.packages/opencode-muse-app`)
- `mcp-muse-app` (built into `.packages/mcp-muse-app`)

The Antigravity bundle (`agy-muse-app`) ships as a plugin bundle, not
an npm package, but its manifest version stays in sync.

Channels are npm dist-tags:

- `dev` — where new versions are published first.
- `latest` — promoted from `dev` once the version is verified.

Publishing a GitHub release also triggers
`.github/workflows/publish-packages.yml`, which publishes
`@shroomgaze/muse-app` to GitHub Packages. That is separate from the
public npm publish below.

## Preparing a release

1. Make sure `main` contains everything meant for the release and
   `npm test` passes fully offline.
2. Bump the version in all five places:

   - `package.json`
   - `extensions/pi/package.json`
   - `extensions/opencode/package.json`
   - `extensions/mcp/package.json`
   - `extensions/antigravity/plugin.json`

3. Add one `CHANGELOG.md` entry for the new version summarizing the
   batch (bullet list, user-facing). A test enforces the entry
   exists; the dashboard shows entries between the old and new
   version after an update.
4. Commit the bump + changelog, push, and create the GitHub release.

## Release notes format

`CHANGELOG.md` is the single source; do not write separate notes.

- Tag and release title: `v<version>` (for example `v0.17.14`).
- Release body: the changelog bullets for that version, copied as a
  bullet list, then one update line:

  > Update from the dashboard, or run `muse-app update`.

- No auto-generated notes: releases are cut from direct commits, so
  GitHub's generated list adds noise the changelog already covers.

## Publishing to npm

Publishing is done by the maintainer only, with the local
`.tools/publish-npm.sh` helper (gitignored, not part of the public
repo; it needs an interactive npm login / 2FA). Contributors never
publish: changes land through pull requests, and the maintainer
cuts releases.

```sh
.tools/publish-npm.sh dev      # build extensions, publish all four to @dev
.tools/publish-npm.sh stable   # promote the verified @dev version to @latest
```

What the script guarantees:

- Refuses to run with a dirty working tree.
- Verifies all four package versions match the root version before
  publishing anything.
- Skips packages already tagged `dev` at this version, refuses to
  retag an existing version automatically, and stops if a version is
  staged awaiting 2FA approval (approve/reject it, then rerun).
- Polls the registry until each `@dev` tag actually shows the new
  version (propagation can lag minutes).
- `stable` requires all four `@dev` tags to already be at the
  version and asks for typed confirmation before promoting to
  `latest`.

Known npm trap: a version can be reserved by an invisible staged
publish (publish fails with E409 "previously staged version" while
`npm stage list` shows nothing). That version is unusable — bump all
five files, commit, push, and rerun. The script stops before
publishing the remaining packages so versions never skew.

## After publishing

- Verify all four packages on npm: `latest` and `dev` both show the
  released version (`npm view <pkg> dist-tags`).
- Verify the GitHub release and tag exist and point at the release
  commit.
- Smoke-check one install path end to end (for example the Pi or
  OpenCode update flow from the dashboard Connect page).
- Report exactly what was published where; never claim a version is
  live from the publish exit code alone.
