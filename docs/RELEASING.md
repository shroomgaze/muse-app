# Releasing

How versions, channels, and publishing work. Agents: never push, tag,
release, or publish without the owner's explicit go for that action.

> **Contributors: this is all you need.**
>
> - Do not bump any version number in a regular change or PR.
> - Do not add a version entry to `CHANGELOG.md`.
> - The maintainer bumps once per published artifact, writes one
>   changelog entry per stable release, and releases. Everything below
>   is the maintainer's checklist.

## Version policy

- **Commit every completed change.** Logical, split commits, one
  concern each.
- **Version format routes the channel.** There is one version line on
  `main`, no `dev` branch:

  - `X.Y.Z-dev.N` is a dev prerelease of the next stable version. It
    publishes to the npm `dev` dist-tag only; `latest` never moves.
  - `X.Y.Z` is stable. It publishes to `dev` first, then `latest`
    moves to the same version, so a permanent `dev` install is never
    stranded behind stable.

- **Bump once per published artifact, not per commit.** A version
  identifies a published artifact; bumping per local commit creates
  phantom versions that never exist on npm. A push that is only a
  backup (no publish) needs no bump either: ordinary pushes whose
  version is already on its channel publish nothing.
- **Dev cycle:** prepare `X.Y.Z-dev.1`, push with the owner's go, and
  dogfood the real published packages from `dev`. Fixes bump to
  `-dev.2`, `-dev.3`, and so on. Stable stays untouched the whole
  cycle, and a failed dev build burns only that prerelease number.
- **Stable:** when the dev cycle passes, bump to clean `X.Y.Z`,
  finalize the changelog entry, and make that bump the HEAD commit
  titled exactly `Release X.Y.Z`. Pushing it (owner's go) publishes
  stable. A clean version under any other commit title is refused, so
  stable can never slip out as a side effect of an ordinary push.
- After stable verifies on npm, create the tag and GitHub release.
  Do not announce on GitHub before npm users can install it.

## Packages and channels

Four npm packages, always version-synced:

- `muse-app` (repo root)
- `pi-muse-app` (built into `.packages/pi-muse-app`)
- `opencode-muse-app` (built into `.packages/opencode-muse-app`)
- `mcp-muse-app` (built into `.packages/mcp-muse-app`)

The Antigravity bundle (`agy-muse-app`) ships as a plugin bundle, not
an npm package, but its manifest version stays in sync.

Channels are npm dist-tags, and dev and stable are separate live
versions during a dev cycle:

- `dev` — `X.Y.Z-dev.N` prereleases while the next stable is being
  tested, then the clean `X.Y.Z` once it releases.
- `latest` — the last clean `X.Y.Z` stable release.

Publishing a GitHub release also triggers
`.github/workflows/publish-packages.yml`, which publishes
`@shroomgaze/muse-app` to GitHub Packages. That is separate from the
public npm publish below, and is another reason to create the GitHub
release only after npm publishing succeeds: a staged/E409 npm failure
can burn the version, and GitHub should not already have a tag, release,
and Packages artifact for it.

## Preparing a dev prerelease

1. Make sure `main` contains everything meant for the prerelease, the
   working tree is clean, local `main` is not behind or diverged from
   `origin/main`, and `npm test` passes fully offline.
2. Bump the version in all six places:

   - `package.json`
   - `extensions/pi/package.json`
   - `extensions/opencode/package.json`
   - `extensions/mcp/package.json`
   - `extensions/antigravity/plugin.json`
   - `src/core/constants.mjs`

3. The leading `CHANGELOG.md` entry must carry the same version. One
   entry serves the whole dev cycle: rename its heading on each
   `-dev.N` bump instead of adding an entry per prerelease, and keep
   the notes current as fixes land. A test enforces the heading
   matches the version.
4. Inspect the package contents before pushing the bump
   (`npm pack --dry-run` for the root package and the built extension
   packages). The root package includes `docs/` wholesale, so check
   for local/private files that are gitignored but present on disk.
5. Commit the bump + changelog (for example
   `chore(release): prepare 0.24.0-dev.1`) and, with the owner's go,
   push. Pushing to `main` triggers the **Publish npm** workflow,
   which runs the tests on that exact commit and then publishes the
   prerelease to npm `dev` automatically.
6. Verify the `dev` tags moved and `latest` did not, update the
   permanent dev install, and dogfood it like a full release. Fixes
   repeat from step 1 with the next `-dev.N`.

## Preparing a stable release

1. The dev cycle for `X.Y.Z` has passed on the published packages.
2. Bump all six places from `X.Y.Z-dev.N` to clean `X.Y.Z`, rename
   the changelog heading to `X.Y.Z` with the final date, and make
   sure the notes summarize the whole batch since the last stable.
3. Inspect package contents as above, then commit the bump +
   changelog as the HEAD commit titled exactly `Release X.Y.Z`.
   Nothing else may sit on top of it when it is pushed.
4. With the owner's go, push. The workflow tests that exact commit,
   publishes `X.Y.Z` to `dev`, then moves `latest` to `X.Y.Z` for all
   four packages and verifies both tags.
5. Only after npm `latest` and `dev` are verified, create the tag and
   GitHub release. Publishing that release triggers the GitHub
   Packages workflow; verify it afterwards.

## Release notes format

`CHANGELOG.md` is the single source; do not write separate notes.
Each version entry groups its bullets under `### Features`,
`### Improvements`, `### Fixes`, and `### Docs` headings, in that
order, skipping groups with nothing in them. The dashboard "What's
new" dialog renders the same groups.

- Tag and release title: `v<version>` (for example `v0.24.0`).
  Prereleases get no tag and no GitHub release.
- Release body: that version's grouped changelog sections, copied
  as-is, then one update line:

  > Update from the dashboard, or run `muse-app update`.

- No auto-generated notes: releases are cut from direct commits, so
  GitHub's generated list adds noise the changelog already covers.

## Publishing to npm

Both channels publish without an npm token or interactive 2FA,
through npm trusted publishing (OIDC) from GitHub Actions. There is
no separate promotion step and no local publish helper: the version
format plus, for stable, the `Release X.Y.Z` commit title are the
gates. Contributors never publish: changes land through pull
requests, and the maintainer cuts releases.

One-time setup, in the npm settings of each of the four packages
(`muse-app`, `pi-muse-app`, `opencode-muse-app`, `mcp-muse-app`),
under Trusted Publisher, add a GitHub Actions publisher:

- Organization or user: `shroomgaze`
- Repository: `muse-app`
- Workflow filename: `publish-npm-dev.yml` (the filename is the
  trusted-publishing identity and stays stable even though the
  workflow now publishes both channels)
- Environment: leave blank
- Allowed actions: allow direct `npm publish` **and** `npm dist-tag`
  for this workflow. The dist-tag permission is what lets a stable
  release move `latest`; without it, dev prereleases still publish,
  but the stable run stops at its permission preflight before
  publishing anything.

For each publish, pushing the bump commit to `main` runs the
**Publish npm** workflow (`.github/workflows/publish-npm-dev.yml`)
automatically: a test job must pass on that exact commit before the
publish job runs, and the version and SHA are taken from the push
itself. A push whose version is already on its channel skips all
four packages, so ordinary pushes publish nothing; only a version
bump publishes. Manual dispatch from `main` remains available for a
`dry_run` check or a retry, with the `X.Y.Z` or `X.Y.Z-dev.N`
version and the full commit SHA as inputs.

What the publish guarantees (`scripts/publish-npm.mjs`, run by the
workflow):

- Runs from `main` only (push or manual dispatch), for the exact
  commit checked out; refuses a dirty working tree or a commit other
  than the expected SHA.
- Accepts only `X.Y.Z` and `X.Y.Z-dev.N` versions, synced in all six
  places plus the leading `CHANGELOG.md` entry, and verifies every
  manifest repository matches this repo (trusted-publishing
  provenance checks it).
- Preflights all four packages on the registry before publishing
  anything. Moves are forward-only: a tag never moves to an older
  version, and `dev` is never pulled back behind a newer prerelease.
- Dev prereleases publish to `dev` only, then verify `latest` did not
  move. An existing prerelease is never retagged; a burned `-dev.N`
  is replaced by `-dev.N+1`.
- Stable additionally requires the HEAD commit subject to be exactly
  `Release X.Y.Z` whenever anything would move. Before publishing,
  it proves the dist-tag permission with a no-op re-add of each
  package's current `dev` tag, so a missing permission stops the
  release with nothing changed. It then publishes all four packages
  to `dev` before moving `latest` for any of them.
- Checks every tarball (`npm pack --dry-run`) for required files and
  forbidden paths (`.env`, cookies, databases, `scripts/`, tests)
  before publishing anything, and strips any token-shaped
  environment so it cannot silently become a token publish.
- Polls the registry until the tags reach the target state and
  reports the final `dev`/`latest` pair per package.

Known npm trap: a version can be reserved by an invisible staged
publish (publish fails with E409 "previously staged version" while
`npm stage list` shows nothing). That version is unusable — for a
prerelease, bump to the next `-dev.N`; for stable, the clean version
is burned and the target moves up. The script stops before
publishing the remaining packages so versions never skew.

If publishing stops partway or dist-tags skew, do not create the
GitHub release. Record which packages and tags actually moved, fix
the cause, and rerun the same version and commit: packages already
on target skip, an existing clean version is retagged forward only
when the registry shows it was published from that exact commit
(`gitHead`), and the rest publish normally. Never claim the release
is live from a partial publish.

## After publishing

- Dev prerelease: verify all four `dev` tags show the prerelease and
  `latest` still shows the last stable (`npm view <pkg> dist-tags`).
- Stable: verify all four packages on npm show the released version
  on both `latest` and `dev`, then verify the GitHub release and tag
  exist and point at the release commit, and that the GitHub
  Packages workflow published the same version.
- Smoke-check one install path end to end (for example the Pi or
  OpenCode update flow from the dashboard Connect page). A
  `-dev.N` build tracks the `dev` channel automatically; the clean
  release that follows is offered to it as an update.
- Report exactly what was published where; never claim a version is
  live from the publish exit code alone.
