---
provider: claude/claude-sonnet-5-6
# Sonnet 5.6, by decision (2026-12-22, moving up from 5.5, which was chosen
# 2026-10-16 over Sonnet 5). Like 5.5 its plain id is already 1M tokens, so
# there is no [1m] variant to pick. 5.6 is not in the fork's model manifest yet;
# it is declared through `additionalModels` in ~/.paseo/config.json (with the
# xhigh level, a 1M window and a medium default, as 5.5 has) on every host
# that runs flows -- a host without that entry fails the roster check.
# Thinking pinned to high: defaults differ between models (5.5 medium), and a
# swap must not lower the depth unnoticed.
thinking: high
description: Everyday execution -- edits, tests, mechanical work with a clear spec. Calls that name neither a role nor a provider run as this one.
---
