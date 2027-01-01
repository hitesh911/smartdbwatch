---
name: audit
description: Check the whole existing database for design problems, including normal forms. Use when the user asks to review, audit or improve their current database design rather than one change.
---

1. Call `audit_schema`. It runs the rule checks (keys, types, indexes, normal forms) and shows them in the panel's Audit tab too.
2. For a deeper review of business logic and normal forms, start the `schemawatch:db-reviewer` agent with the task "audit". Its findings, each with a non-breaking fix path, appear in the Audit tab.
3. Give the user the few problems that matter most, in a few lines, and point them to the Audit tab, where each finding has a Fix button. Change nothing until they choose.
