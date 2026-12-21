---
name: agy-muse-app
description: Ask the user's Muse personal agent for heavy reasoning, reviews, and second opinions via ask_muse, and check usage via muse_quota.
---

# Muse App Bridge

- `ask_muse` sends a prompt to the user's Muse personal agent and returns
  its reply. Include all needed context in the prompt; Muse cannot see
  this workspace. Never include secrets or `.env` contents.
- Omit `session` for one-shot questions (the side chat is deleted after
  the reply). Pass the same `session` value to continue a conversation.
- `muse_quota` reports weekly usage, reset time, and extra tokens.
- On auth failure, tell the user to run `muse-app login` or sign in at
  muse.ai in their browser, then retry.
