# Muse App Bridge routing

- For heavy reviews, long-context analysis, or an independent second
  opinion, delegate to the `muse-worker` subagent or call `ask_muse`
  directly with the relevant context included in the prompt.
- Never send secrets, tokens, or `.env` contents to Muse.
- Use `muse_quota` when the user asks about Muse usage.
