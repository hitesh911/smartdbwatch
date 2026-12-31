---
name: reviewer
description: Turn the database reviewer agent on or off, or make it strict so the agent must handle serious findings
argument-hint: on | off | advise | strict
disable-model-invocation: true
allowed-tools: Bash(node *)
---

!`node --no-warnings "${CLAUDE_PLUGIN_ROOT}/dist/schemawatch.mjs" reviewer $ARGUMENTS`

Tell the user the current setting in one line. Do nothing else.
