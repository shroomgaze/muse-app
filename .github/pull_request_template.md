## What

<!-- One or two sentences. Link the issue: Fixes #123 -->

## Why

<!-- The problem this solves -->

## How tested

<!-- Beyond npm test: manual checks, screenshot for dashboard/UI changes -->

## Checklist

- [ ] `npm test` passes offline
- [ ] Tests added/updated (protocol changes in `fixtures/contract/`)
- [ ] Design rules preserved: no chat pile-up, core boundary, no protocol leaks (see CONTRIBUTING.md)
- [ ] No cookies/tokens/secrets in code, tests, or logs
- [ ] No version bump and no `CHANGELOG.md` entry (maintainer does both at release, see docs/RELEASING.md)
- [ ] Docs updated if behaviour changed (README / extension README)
- [ ] Screenshot attached for dashboard/UI changes
- [ ] Commits are logical splits, one concern each, plain imperative subjects
