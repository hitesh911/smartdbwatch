import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { call, ensure, readInfo } from './client';
import { VERSION } from './daemon';

export async function mcp(root: string) {
    const server = new McpServer({ name: 'schemawatch', version: VERSION }, {
        instructions: `SchemaWatch shows the user what happens to their database while you code.
- First time in a project: connect_database, then save_project_context after reading the project's docs.
- Before designing tables: get_schema with the table names or a search word, not the whole schema.
- After any migration or DDL: check_changes, then report_change with the feature and the reason.
- Only for changes marked reviewNeeded: get_review_brief, review as a separate agent if you can, then submit_review. Handle findings, then resolve_finding.
- get_feedback returns what the user sent from the panel. Check it when you start and before you finish.
Never ask the user to paste a password in chat, and never read or print .env files: use list_database_settings, which hides the values.`,
    });
    const api = async (m: 'GET' | 'POST', u: string, b?: unknown) => { await ensure(root); return call(root, m, u, b); };
    // Compact JSON without nulls: indentation alone costs the agent about a quarter more tokens.
    const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v, (_k, x) => (x === null ? undefined : x)) }] });
    const tool = (name: string, description: string, shape: z.ZodRawShape, readOnly: boolean, fn: (a: any) => Promise<unknown>) =>
        server.registerTool(name, { description, inputSchema: shape, annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false } }, async (a: any) => {
            try { return text(await fn(a)); } catch (e) { return { ...text(`Failed: ${(e as Error).message}`), isError: true }; }
        });
    const panel = () => `http://127.0.0.1:${readInfo(root)!.port}/`;
    const slim = (c: any) => ({ id: c.id, at: c.at, feature: c.report?.feature, reason: c.report?.reason, trigger: c.trigger?.command ?? c.trigger?.source, changes: c.items.length > 30 ? [...c.items.slice(0, 30).map((i: any) => i.text), `...and ${c.items.length - 30} more`] : c.items.map((i: any) => i.text), findings: c.findings.filter((f: any) => f.status === 'open').map(({ id, severity, level, title, detail, suggestion }: any) => ({ id, severity, level, title, detail, suggestion })), verdict: c.review?.verdict, reviewNeeded: c.reviewNeeded || undefined });

    const brief = (s: any) => ({ status: s.status, error: s.error, message: s.message, database: s.database, tables: s.tables, relationships: s.relationships, choices: s.choices, reviewer: s.reviewer && { enabled: s.reviewer.enabled, mode: s.reviewer.mode, scope: s.reviewer.scope ?? 'risky' }, hasContext: s.hasContext, change: s.change, panel: panel(), panelOpened: s.panelOpened || undefined });
    tool('get_status', 'Connection status, table count, reviewer settings and the live diagram address.', {}, true, async () => brief(await api('GET', '/api/state')));
    tool('connect_database', 'Connect to the database this project already uses. With no arguments it uses the one database address found among the .env values. Otherwise name where the settings are: envVar for one variable holding the whole address, or fields for separate variables. Pass variable NAMES only, never values; SchemaWatch reads the values itself and never returns the password. Set allowRemote only after the user clearly says yes to connecting to that non-local database.', {
        envFile: z.string().optional().describe('The .env file, relative to the project, as listed by list_database_settings'),
        envVar: z.string().optional().describe('Name of the variable holding the whole address, e.g. MCP_HUB_DATABASE_URL'),
        fields: z.object({
            engine: z.enum(['postgresql', 'mysql', 'sqlite']).describe('mysql also covers MariaDB'),
            host: z.string().optional().describe('Variable name for the host (default 127.0.0.1)'), port: z.string().optional().describe('Variable name for the port'),
            user: z.string().optional().describe('Variable name for the user'), password: z.string().optional().describe('Variable name for the password'),
            database: z.string().describe('Variable name for the database name, or for the file path with sqlite'),
        }).optional().describe('Variable names, when the app builds its address from separate variables'),
        allowRemote: z.boolean().optional(), name: z.string().optional().describe('Project name to show'),
    }, false, async (a) => brief(await api('POST', '/api/connect', a)));
    tool('list_database_settings', 'What the project\'s .env files hold, without any value: each database address found (engine, database, host, never the user or password) and every variable name per file. Use it with the code that opens the connection to decide what to pass to connect_database. Do not read .env files yourself.', {}, true, () => api('GET', '/api/candidates'));
    tool('get_schema', 'Tables with columns, keys, links and indexes. Pass the table names you need, or a search word. Without either, a large schema comes back as a one-line-per-table map.', {
        tables: z.array(z.string()).optional(), search: z.string().optional().describe('Part of a table or column name, e.g. "invoice"'),
    }, true, async (a) => (await api('GET', `/api/schema?tables=${encodeURIComponent((a.tables ?? []).join(','))}&search=${encodeURIComponent(a.search ?? '')}`)).text);
    tool('check_changes', 'Read the database now and log any structure change. Returns new and still unreported changes, with rule findings.', { command: z.string().optional().describe('The command or migration that you just ran') }, false, async (a) => { const r = await api('POST', '/api/check', { source: 'agent', ...a }); return { status: r.status, error: r.error, reviewerOn: r.reviewer.enabled, changes: r.changes.map(slim) }; });
    tool('report_change', 'Tell the user which feature a logged database change belongs to and why it was needed. Write for the person, in plain words.', {
        changeId: z.string(), feature: z.string().describe('Short name, e.g. "Batch-wise stock"'), changeType: z.enum(['new_feature', 'update', 'fix', 'refactor', 'undo', 'other']), reason: z.string().describe('One to three sentences: what the feature needs and why the database had to change'), module: z.string().optional(), files: z.array(z.string()).optional().describe('Code files that caused or depend on this change'),
    }, false, (a) => api('POST', '/api/report', a));
    tool('list_changes', 'Recent database changes, newest first.', { limit: z.number().int().min(1).max(50).optional() }, true, async (a) => (await api('GET', `/api/changes?limit=${a.limit ?? 10}`)).map(slim));
    tool('get_review_brief', 'Everything a reviewer needs: for a change id, the change, schema before and after, context and rule findings; for "audit", instructions and a map for reviewing the whole database design.', { changeId: z.string().optional().describe('A change id, "audit" for a whole-database review, or empty for the latest change') }, true, (a) => api('GET', `/api/brief${a.changeId ? `?id=${encodeURIComponent(a.changeId)}` : ''}`));
    tool('submit_review', 'Save a review. It appears in the panel (a change, or the Audit tab for "audit") and is returned to the main agent.', {
        changeId: z.string().describe('The change id, or "audit"'), verdict: z.enum(['approve', 'approve_with_notes', 'needs_changes', 'undo']), summary: z.string().describe('One or two plain sentences for the user'), reviewer: z.string().optional(),
        findings: z.array(z.object({
            level: z.enum(['technical', 'structural', 'business', 'future', 'normalization']), severity: z.enum(['critical', 'high', 'medium', 'low']), title: z.string(), detail: z.string(),
            table: z.string().optional(), column: z.string().optional(), tables: z.array(z.string()).optional().describe('Audit: every table involved'),
            consequence: z.string().optional(), suggestion: z.string().optional(), action: z.enum(['undo', 'redo', 'improve', 'accept']).optional(),
            path: z.array(z.string()).max(8).optional().describe('Audit: non-breaking steps from today\'s schema to the better one'),
        })).max(12),
    }, false, async (a) => { const r = await api('POST', '/api/review', a); return { ok: r.ok, verdict: r.verdict, findings: typeof r.findings === 'number' ? r.findings : r.findings?.length ?? 0 }; });
    tool('resolve_finding', 'Mark a finding as handled and say how. Use action "dismiss" only when the user agreed that it does not apply.', { changeId: z.string().describe('The change id, or "audit" for an audit finding (u1, u2...)'), findingId: z.string(), action: z.enum(['resolve', 'dismiss']), note: z.string().describe('What was done, or why it does not apply') }, false, (a) => api('POST', '/api/decide', a));
    tool('get_feedback', 'Requests the user sent from the panel (fix this, undo this). Each is returned once.', {}, false, async () => { const f = await api('POST', '/api/feedback/take', {}); return f.length ? f.map((x: any) => x.text).join('\n\n') : 'Nothing waiting.'; });
    tool('get_project_context', 'The saved project overview, modules, business rules and database conventions.', {}, true, () => api('GET', '/api/context'));
    tool('save_project_context', 'Save what the reviewer needs to judge business logic. Read CLAUDE.md, README, docs, routes and models first. Only write rules you found evidence for or that the user told you. Replaces the saved context.', {
        overview: z.string(), stack: z.string().optional(), modules: z.array(z.object({ name: z.string(), purpose: z.string(), tables: z.array(z.string()).optional() })).optional(), businessRules: z.array(z.string()).optional(),
        conventions: z.object({ tenantColumn: z.string().nullable().optional().describe('Column that separates businesses, or null if the app is single-tenant'), moneyType: z.string().optional(), notes: z.array(z.string()).optional() }).optional(),
    }, false, (a) => api('POST', '/api/context', a));
    tool('audit_schema', 'Run the rule checks on the whole existing database. Findings come grouped by problem, with the tables each applies to.', {}, true, () => api('GET', '/api/audit'));
    await server.connect(new StdioServerTransport());
}
