---
provider: claude/claude-opus-5-6
# xhigh, by decision (2026-09-23): planning is where depth pays for itself.
# Pinned explicitly because the default moves with the model -- opus-5-5
# defaults to medium where opus-5 defaulted to high.
# Opus 5.6 since 2026-12-22 (moved up from 5.5). It is declared through
# `additionalModels` in ~/.paseo/config.json, with the xhigh level.
thinking: xhigh
description: Root-cause analysis, design, planning. Reads a lot before concluding.
---
