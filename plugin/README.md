# SchemaWatch

See what your AI coding agent does to your database, while it does it.

SchemaWatch connects to the database your project already uses, draws it as a live [ChartDB](https://github.com/chartdb/chartdb) diagram, and logs every structure change with the feature, the reason and the code behind it. A separate reviewer agent checks each change and can send fixes or an undo back to the main agent.

Works with PostgreSQL, MySQL 8, MariaDB and SQLite. Needs **Node.js 22.5 or newer**.

## Install in Claude Code

Unzip this folder somewhere permanent, then inside Claude Code:

    /plugin marketplace add /path/to/schemawatch
    /plugin install schemawatch@schemawatch

Restart Claude Code in your project and run `/schemawatch:connect`. It looks at every value in the project's `.env` files (up to two folders down, so `backend/.env` works) for a database address, whatever the variable is called, and also reads Laravel `DB_*` settings. If that is not enough, Claude reads the code that opens the connection and tells SchemaWatch which variables to use, by name only, so the password never enters the chat. It then saves the project's business rules for the reviewer, and gives you the diagram address.

| Command | What it does |
| --- | --- |
| `/schemawatch:connect` | Connect and learn the project |
| `/schemawatch:open` | Open the diagram and log (the first connect opens it by itself) |
| `/schemawatch:reviewer on`, `off`, `advise`, `strict` | Set the reviewer. Strict sends the agent back once per turn while serious findings are open |
| `/schemawatch:reviewer risky`, `all` | Review only risky changes (default: new or dropped tables, dropped or altered columns, anything the rules flag), or every change |
| `/schemawatch:audit` | Check the whole existing database (also in the panel's Audit tab) |

### The panel

- **Changes**: every structure change with the feature, reason, code, findings, and Undo or Fix buttons.
- **Audit**: **Run checks** is instant and uses no tokens. It checks keys, types, indexes and normal forms (numbered columns, lists in one column, copied values, natural keys that can repeat). **Deep review** asks the reviewer agent to review the whole design against your business rules. Every finding has a safe, non-breaking path and a **Fix** button that sends the problem, the reviewer's notes and the path to the main agent.
- The browser cannot start Claude by itself. Fix and Deep review reach it at its next step, or with your next message in Claude Code. The panel shows when a request is waiting.

## Codex, Antigravity and other MCP clients

They use the same MCP server. In a project already connected, or before connecting, add:

Codex:

    codex mcp add schemawatch -- node --no-warnings /path/to/schemawatch/plugin/dist/schemawatch.mjs mcp --project /path/to/your/project

Antigravity, in `.agents/mcp_config.json` inside your project:

    { "mcpServers": { "schemawatch": { "command": "node", "args": ["--no-warnings", "/path/to/schemawatch/plugin/dist/schemawatch.mjs", "mcp", "--project", "/path/to/your/project"] } } }

These clients do not get the hooks, so the agent is not prompted automatically. Changes are still caught, because SchemaWatch checks the database itself every few seconds. Add this to the project's `AGENTS.md`:

    The database is watched by SchemaWatch. Call get_schema before designing tables.
    After every migration call check_changes, then report_change. If the reviewer is on, call
    get_review_brief, review the change critically, and call submit_review.
    Call get_feedback at the start and before you finish.

## How it works

1. A small local service reads the structure with ChartDB's own query and compares it with the last snapshot using ChartDB's own diff.
2. In Claude Code, hooks check after each command, tell the agent what changed, and deliver what you clicked in the panel with your next message or the agent's next step.
3. Rule checks run at once. The reviewer agent then judges technical, structural, business and future risk.
4. Before a command that destroys data (`migrate:fresh`, a migration with `dropColumn`...), you are asked first. To turn this off, for example for unattended runs, run `node /path/to/schemawatch/plugin/dist/schemawatch.mjs guard off` in the project.

## Safety

- It reads structure and approximate row counts, never rows, inside a read-only session. It never runs the undo SQL.
- The password stays in your `.env`. It is not logged and not returned to the model.
- A database that is not on this computer needs your explicit yes.
- The panel listens on 127.0.0.1 only and refuses requests from other websites.
- History is in `.schemawatch/` in your project. Git ignores it, except `config.json` and `context.json`, which are safe to share with the team.

## Limits

- A column rename shows as drop + add, because the database keeps no record of renames.
- Editing the diagram does not change the database.
- Claude on the web cannot connect yet: it needs a hosted server with sign-in.

## Change it

`engine/src` is the service, rules (`rules.ts`), reviewer guide (`reviewer.ts`), hooks and MCP tools. `chartdb-live-panel.patch` is the panel added to ChartDB 1.21.0. `./build.sh` rebuilds everything, and `node engine/test.mjs` checks it.

## Licence

AGPL-3.0, because it contains ChartDB, which is AGPL-3.0. ChartDB is a project of its authors; SchemaWatch is not affiliated with it.
