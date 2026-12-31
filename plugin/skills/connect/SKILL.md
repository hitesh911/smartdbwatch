---
name: connect
description: Connect SchemaWatch to this project's database, save the project context for the reviewer and open the live diagram. Use when the user asks to connect, watch, visualise or track the database of the project they are coding.
---

1. Call `connect_database` with no arguments. It finds the database in the project's own .env.
   - Several found: ask the user which one, then pass its `envFile` and `envVar` from the choices.
   - The user names a variable (for example `MCP_HUB_DATABASE_URL`): pass it as `envVar`. It is read from the project's .env files.
   - "needs approval": the database is not on this computer. Tell the user which host it is, and that only its structure is read, inside a read-only session. Pass `allowRemote: true` only after a clear yes.
   - Nothing found: ask the user to run `node "${CLAUDE_PLUGIN_ROOT}/dist/schemawatch.mjs" connect --url <address>` in their own terminal. Never ask for a password in chat.
2. Learn the project: CLAUDE.md, README, docs, route files, models, and `get_schema`.
3. Call `save_project_context`: what the product does, its modules and their tables, the business rules you found evidence for, the tenant column, the money type. Then show the user the business rules in a short list and ask what is missing or wrong. The reviewer depends on these.
4. Offer `audit_schema` for problems that are already there.
5. Give the user the panel address.
