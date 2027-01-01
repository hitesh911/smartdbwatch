---
name: reviewer
description: Turn the database reviewer agent on or off, make it strict so the agent must handle serious findings, or choose whether it reviews risky changes only (default, fewer tokens) or every change
argument-hint: on | off | advise | strict | risky | all
disable-model-invocation: true
allowed-tools: Bash(node *)
---

!`node --no-warnings "${CLAUDE_PLUGIN_ROOT}/dist/schemawatch.mjs" reviewer $ARGUMENTS`

Tell the user the current setting in one line. Do nothing else.
