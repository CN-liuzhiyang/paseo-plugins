---
provider: claude/claude-sonnet-5-6[1m]
# Sonnet 5.6, by decision (2026-12-22, moving up from 5.5, which was chosen
# 2026-10-16 over Sonnet 5). 5.6 is not in the fork's model manifest yet, so it
# is listed through `additionalModels` in ~/.paseo/config.json, which records
# no context size for it; the explicit [1m] id is the one known to be 1M.
# Switch to the plain id once the manifest lists it with contextWindowMaxTokens.
# Thinking pinned to high: defaults differ between models (5.5 medium), and a
# swap must not lower the depth unnoticed.
thinking: high
description: Everyday execution -- edits, tests, mechanical work with a clear spec. Calls that name neither a role nor a provider run as this one.
---
