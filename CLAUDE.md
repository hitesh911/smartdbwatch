# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

SchemaWatch is a Claude Code plugin (also usable as a plain MCP server from Codex, Antigravity, etc.) that watches a project's database (PostgreSQL, MySQL 8, MariaDB, SQLite), shows it as a live ChartDB diagram, logs every structure change, and runs rule checks plus a separate reviewer agent on each change. Requires Node.js 22.5+ (uses `node:sqlite`). Licence is AGPL-3.0 because it bundles ChartDB.

## Build and test

- `./build.sh` rebuilds everything (needs Node 22+, git, and bash; on Windows use Git Bash). It clones ChartDB into `./chartdb` at a pinned commit (`CHARTDB_COMMIT` in build.sh) and applies `chartdb-live-panel.patch` if `./chartdb` doesn't exist yet. Then it runs a vite build into `plugin/ui` and builds the engine into `plugin/dist/schemawatch.mjs`.
- Engine only: `cd engine && node build.mjs` (esbuild). **This needs `../chartdb` to exist** (or `CHARTDB_DIR` set), because the engine imports ChartDB source through the `@/` alias.
- Type-check: `cd engine && npx tsc` (`noEmit`; it also resolves types from `../chartdb`).
- Test: `node engine/test.mjs`. This is the only test. It is an end-to-end script that runs against the **built** `plugin/dist/schemawatch.mjs`, so rebuild first. It creates a throwaway SQLite project in the OS temp folder, starts the daemon, drives the hooks with JSON on stdin, and checks the output. There is no runner and no way to pick single tests: comment out assertions in the `try` block if you need to isolate one.
- `plugin/ui` and `plugin/dist` are build output but are committed, because the plugin is installed straight from this folder. Don't hand-edit them.

## Architecture

One bundled binary, `plugin/dist/schemawatch.mjs`, with subcommands routed in `engine/src/main.ts`:

- **`daemon`** (`daemon.ts`): a long-lived HTTP server per project on 127.0.0.1 that owns all state. It polls the DB every `pollSeconds` (backing off on failures), serves the ChartDB UI from `plugin/ui`, exposes `/api/*` JSON endpoints, and pushes SSE events on `/api/events`. All writes go through one promise chain (`locked`) because checks, reports and reviews rewrite the same files. A changed schema has to be seen twice in a row before it is logged (`candidate`), and polling pauses while a migration runs (`/api/pause`, called from the pre hook), so a half-applied schema is never logged. Requests that carry a foreign `Origin` header are refused.
- **`hook <start|prompt|pre|post|stop>`** (`hook.ts`): Claude Code hooks, wired in `plugin/hooks/hooks.json`. They talk to the daemon over HTTP. They print nothing in projects that never connected (no `.schemawatch/config.json`), and `main.ts` swallows every hook error: a hook must never break the session. `pre` can return `permissionDecision: 'ask'` through `guard.ts` for destructive migrations. `stop` blocks once to ask for missing `report_change` calls and reviews, and blocks for open serious findings in strict mode.
- **`mcp`** (`mcp.ts`): a stdio MCP server whose tools are thin wrappers over the daemon API. It starts the daemon on demand with `client.ensure()`.
- **CLI** (`connect`, `open`, `status`, `check`, `log`, `reviewer`, `guard`, `stop`): also thin daemon clients.

`client.ts` finds the daemon through `.schemawatch/daemon.json` (port and pid). It starts the daemon detached, using `start.lock` so that two sessions don't both start one.

Core logic:
- `db.ts`: finds connections in the project's `.env` files (up to two folders down). It judges each **value**, not the variable's name, and also understands Laravel `DB_*`. It introspects inside a read-only session, **using ChartDB's own metadata queries**. Connecting splits the work: when auto-detection is ambiguous, the agent reads the app's code and passes only variable **names** (`envVar`, or `fields` for separate host/user/password variables, listed by `list_database_settings`). `resolveConnection` reads the values fresh on every poll. `readEnv` refuses any path that isn't one of the project's own `.env` files.
- `schema.ts`: turns the metadata into a ChartDB `Diagram` snapshot (`loadFromDatabaseMetadata`), diffs snapshots with **ChartDB's `generateDiff`**, and builds the readable change items, the schema text for the model, and the undo SQL plan. The undo SQL is only shown, never run.
- `rules.ts`: the instant rule checks (e.g. money stored as float, a dropped column the code still uses, the tenant column).
- `reviewer.ts`: the instructions given to the reviewer agent.
- `project.ts`: `findRoot` (nearest folder with `.schemawatch/config.json`, else the git root), `Store` (JSON files in `<project>/.schemawatch/`, written atomically through a temp file and rename), git info, and a code-usage search.
- `types.ts`: the shared shapes (Snapshot, Change, Finding, Review, Config, ProjectContext).

Plugin surface in `plugin/`: `skills/*/SKILL.md` (the slash commands `connect`, `open`, `reviewer`, `audit`, plus the model-invoked `schema-changes`), `agents/db-reviewer.md` (a read-only reviewer that calls `get_review_brief` and `submit_review`), `.mcp.json`, and `hooks/hooks.json`. If you rename an MCP tool, also update the `mcp__plugin_schemawatch_schemawatch__*` names in the agent's `tools:` list, the skills, and the `instructions` text in `mcp.ts`.

The UI's live panel is ChartDB code: the Changes tab (change log, findings, undo/fix buttons) and the Audit tab (`live-audit.tsx`). It lives only in `chartdb-live-panel.patch` (`src/live/*` plus router and editor changes). To change it, edit inside `./chartdb`, check it with `npx tsc --noEmit -p tsconfig.app.json` and `npx eslint src/live` there, then regenerate the patch with `git -C chartdb add -N src/live && git -C chartdb diff > chartdb-live-panel.patch`. The `add -N` matters, because the `src/live` files are new. Its TypeScript types (`live-client.ts`) mirror `engine/src/types.ts`, so keep the two in sync.

**Read-only canvas and speed.** `ChartDBProvider readonly` (in `editor-page.tsx`) turns off editing and dragging, and the in-app storage writes that come with them. Measure the panel on a 200+ table schema before and after canvas changes. A headless Chromium with Playwright and a `PerformanceObserver('longtask')` works well, and a CPU profile through CDP finds the hot spots. The fixes so far each stop one large-schema cascade:
- Each table node subscribes only to its own highlighted edges, through a per-edges-array cache (`table-node.tsx`).
- Fields batch `updateNodeInternals` to once per table per frame (`table-node-field.tsx`).
- Hover no longer writes canvas context in read-only mode.
- The live panel never uses `forceUpdateStorage`.
- Keep `onlyRenderVisibleElements`: rendering every table blocked the page for 40+ s.

**Focus.** `focusTables` in `live-panel.tsx` zooms to and selects tables, and the selection highlights their links. It fires on a new change (including the tables on the other end of added or removed links), on a new reviewer verdict (the tables its findings name), on a finished deep review (switching to the Audit tab), and on clicking a finding title.

**Panel → agent.** The browser cannot start an agent. Every panel button that needs the agent (Fix, undo, Deep review) queues a `Feedback` item. The hooks deliver it: `prompt` with the user's next message, `post` at the agent's next tool step, and `stop` before it finishes. Codex and other hookless clients get it from `get_feedback`. An idle session gets nothing until the user types, and the panel says so.

**Audit** (`audit.ts`): `auditRules` groups the per-change rules over the whole schema and adds normal-form checks (numbered columns, list columns, copied columns, natural keys without a unique index). Every finding gets a non-breaking `path` (expand, backfill, switch reads, drop later), tuned to the engine (`CONCURRENTLY` / `NOT VALID` on Postgres, `ALGORITHM=INPLACE` on MySQL). A deep review runs the db-reviewer agent with the task `"audit"` (`get_review_brief` / `submit_review` with changeId `"audit"`). `mergeAudit` keeps the user's dismiss and sent decisions across re-runs. Fix sends `fixRequest()` to the agent. It resolves with `resolve_finding` and changeId `"audit"`. State lives in `.schemawatch/audit.json`.

## Token budget

Everything SchemaWatch returns lands in an agent's context, so outputs are kept small on purpose. Check sizes on a large schema (200+ tables) when you change an output.
- `get_schema` with no arguments on more than 30 tables returns `tableIndex` (one line per table), and columns for at most 25 named or searched tables.
- `brief()` prints only the changed tables in full, names the linked tables, and includes only the project-context modules the change touches.
- `/api/audit` groups findings by problem and caps the list of places.
- MCP replies are compact JSON with nulls dropped.
- The reviewer agent is the biggest cost: `needsReview` (`rules.ts`) decides which changes get one, unless `reviewer.scope` is `all`.

## Invariants to keep

- Read structure and approximate row counts only, never row data, always in a read-only session. Never run the undo SQL.
- Never return DB passwords to the model or log them. A URL typed on the command line goes in `.schemawatch/local.json` (mode 0600, ignored by git).
- A non-local database needs explicit `allowRemote`.
- `.schemawatch/.gitignore` ignores everything in that folder except `config.json` and `context.json`.
- Rename detection is impossible: a rename shows as drop + add.
