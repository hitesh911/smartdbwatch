---
name: audit
description: Check the whole existing database for design problems. Use when the user asks to review, audit or improve their current database design rather than one change.
---

1. Call `audit_schema`, `get_project_context` and `get_schema`.
2. Group the findings by cause. Leave out what the project context says is on purpose.
3. Add business-level problems you can prove from the schema and the code.
4. Give the user the few that matter most, with the consequence and a fix for each. Change nothing until they choose.
