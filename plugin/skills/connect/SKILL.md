---
name: connect
description: Connect SchemaWatch to this project's database, save the project context for the reviewer and open the live diagram. Use when the user asks to connect, watch, visualise or track the database of the project they are coding.
---

1. Call `connect_database` with no arguments. If the project's .env files hold exactly one database address, under any variable name, it connects.
   - Several found, or nothing: work out which settings the app really uses. You find the database, SchemaWatch reads the secret.
     - Read the code that opens the connection: `config/database.php`, `settings.py`, the SQLAlchemy/Prisma/TypeORM/Sequelize/Drizzle setup, `docker-compose*.yml`, `appsettings.json`, and so on. Note which variables it reads, for example `create_async_engine(os.environ["MCP_HUB_DATABASE_URL"])`.
     - Call `list_database_settings` to see the addresses found and every variable name per .env file, with the values hidden. Do not open, cat or grep .env files yourself, because their values would enter this chat.
     - Call `connect_database` again with names only: `envVar` for one variable holding the whole address, or `fields` (engine plus the names of the host, port, user, password and database variables) when the app builds the address from parts. Add `envFile` when the variable is in more than one file.
     - If the code really does use several databases, ask the user which one to watch.
   - The user names a variable: pass it as `envVar`.
   - "needs approval": the database is not on this computer. Tell the user which host it is, and that only its structure is read, inside a read-only session. Pass `allowRemote: true` only after a clear yes.
   - Still nothing (the settings live in a secrets manager, or are hard-coded): ask the user to run `! node "${CLAUDE_PLUGIN_ROOT}/dist/schemawatch.mjs" connect --url <address>` themselves. Never ask for a password in chat.
2. Learn the project, spending as little as you can: CLAUDE.md, README and the docs index first. Call `get_schema` with no arguments for the one-line-per-table map, and with table names only where you need columns. Open a model or migration only to confirm a rule you are unsure of. Do not read every model or route file.
3. Call `save_project_context`, kept short because every review reads it: a one-paragraph overview, modules with their tables, business rules as one line each (at most about 15, only those with evidence), the tenant column and the money type. Then show the user the rules in a short list and ask what is missing or wrong.
4. Offer `audit_schema` for problems that are already there.
5. The first connect opens the panel in the browser (`panelOpened`). Give the user its address in one line, and mention `/schemawatch:open` to bring it back later.
