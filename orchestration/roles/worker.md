---
provider: claude/sonnet@latest
# The newest Sonnet the host lists, by decision (2026-12-30; before that each
# generation was moved to by hand). A host whose list lags runs an older one.
# Thinking pinned to high: defaults differ between models (5.5 medium), and a
# swap must not lower the depth unnoticed.
thinking: high
description: Everyday execution -- edits, tests, mechanical work with a clear spec. Calls that name neither a role nor a provider run as this one.
---
