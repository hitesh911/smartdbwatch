import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectTargets, introspect, isLocal, label, listSettings, resolveConnection, targetFromUrl, type Target } from './db';
import { describe, diffItems, neighbours, searchTables, tableIndex, toSnapshot, undoPlan } from './schema';
import { needsReview, runRules } from './rules';
import { findUsages, gitInfo, openUrl, Store } from './project';
import type { AuditFinding, AuditState, Change, Connection, Finding, Level, ProjectContext, Severity, Snapshot } from './types';
import { auditInstructions, reviewInstructions } from './reviewer';
import { auditRules, fixRequest, mergeAudit } from './audit';

export const VERSION = '0.1.6';
const UI = process.env.SCHEMAWATCH_UI ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');

class HttpError extends Error { constructor(readonly status: number, m: string) { super(m); } }

const describeConnection = (c: Connection) =>
    [c.envVar, c.fields && `variables ${Object.entries(c.fields).filter(([k]) => k !== 'engine').map(([, v]) => v).join(', ')}`, c.envFile && `in ${c.envFile}`].filter(Boolean).join(' ');
const NOT_FOUND_HELP = 'Find out which settings the app really uses: read the code that opens its database connection (config or settings files, ORM setup, docker-compose), and call list_database_settings to see the variable names (values are hidden). Then call connect_database again with envVar for a variable that holds the whole address, or with fields for separate host, port, user, password and database variables. Pass names, never values.';

export async function startDaemon(root: string) {
    const store = new Store(root);
    store.init();
    let target: Target | undefined, status = 'not connected', error: string | undefined;
    let candidate: string | undefined; // a changed schema must look the same twice before it is logged
    let pausedUntil = 0; // a migration is running: do not log a half-built schema
    let failures = 0, lastSeen = Date.now();
    const clients = new Set<http.ServerResponse>();
    const emit = (type: string, data: unknown = {}) => clients.forEach((c) => c.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));

    // One job at a time: checks, reports and reviews all rewrite the same small files.
    let chain: Promise<unknown> = Promise.resolve();
    const locked = <T>(fn: () => Promise<T>): Promise<T> => {
        const p = chain.then(fn, fn);
        chain = p.catch(() => {});
        return p;
    };

    const resolveTarget = (): Target | undefined => {
        if (store.localUrl) return targetFromUrl(store.localUrl, 'local.json', root);
        return resolveConnection(root, store.config.connection ?? {});
    };

    const take = async (t: Target, id: string): Promise<Snapshot> => {
        const { type, metadata } = await introspect(t);
        return toSnapshot({ type, metadata, id, projectId: store.projectId, name: store.config.name ?? path.basename(root), ignore: store.config.ignoreTables });
    };

    /** Reads the database; if it differs from the last snapshot, logs a change. */
    const check = (trigger: Change['trigger'], settle = false) =>
        locked(async (): Promise<Change | undefined> => {
            target = resolveTarget();
            if (!target) {
                const c = store.config.connection;
                status = 'not connected';
                error = c?.envVar || c?.envFile || c?.fields ? `The saved settings (${describeConnection(c)}) no longer give a usable database address. Call list_database_settings and connect again.` : undefined;
                return;
            }
            if (!isLocal(target) && !store.config.connection?.allowRemote) { status = 'needs approval'; error = `${label(target)} is not a local database.`; return; }
            const all = store.latest ? store.snapshot(store.latest) : undefined;
            const id = `s${Date.now().toString(36)}`;
            let snap: Snapshot;
            try {
                snap = await take(target, id);
                if (status !== 'connected') { status = 'connected'; error = undefined; failures = 0; emit('state'); }
            } catch (e) {
                failures++;
                const m = (e as Error).message;
                if (status !== 'error' || m !== error) { status = 'error'; error = m; emit('state'); }
                return;
            }
            if (!all) { store.saveSnapshot(snap); store.setLatest(id); emit('schema'); return; }
            if (snap.fingerprint === all.fingerprint) { candidate = undefined; return; }
            if (settle && candidate !== snap.fingerprint) { candidate = snap.fingerprint; return; }
            candidate = undefined;
            const items = diffItems(all, snap);
            if (!items.length) { store.saveSnapshot(snap); store.setLatest(id); return; }
            const changes = store.changes();
            const seq = (changes[0]?.seq ?? 0) + 1;
            const cache = new Map<string, string[]>();
            for (const i of items) {
                if (i.kind === 'table.removed') cache.set(i.table, await findUsages(root, i.table));
                if (i.kind === 'column.removed') cache.set(`${i.table}|${i.name}`, await findUsages(root, i.table, i.name));
            }
            const findings = runRules({ before: all, after: snap, items, context: store.context, usages: (t, c) => cache.get(c ? `${t}|${c}` : t) ?? [] });
            const change: Change = {
                id: `c${String(seq).padStart(4, '0')}`, seq, at: snap.at, before: all.id, after: id, items, trigger,
                git: await gitInfo(root), findings, undo: undoPlan(items, all, snap, target.engine), asked: {},
            };
            store.saveSnapshot(snap);
            store.saveChange(change);
            store.setLatest(id);
            emit('change', { id: change.id });
            return change;
        });

    const brief = (c: Change) => {
        const before = store.snapshot(c.before)!, after = store.snapshot(c.after)!;
        const tables = [...new Set(c.items.map((i) => i.table))];
        const near = neighbours(after, tables).filter((t) => !tables.includes(t));
        const levels = store.config.reviewer.levels;
        // Only the modules this change touches, in full; the others by name. A large app's context can be long.
        const ctx = store.context, touches = (m: { tables?: string[] }) => !m.tables?.length || m.tables.some((t) => tables.includes(t) || near.includes(t));
        return {
            changeId: c.id,
            instructions: reviewInstructions((Object.keys(levels) as Level[]).filter((l) => levels[l])),
            projectContext: ctx ? { ...ctx, modules: ctx.modules?.filter(touches), otherModules: ctx.modules?.filter((m) => !touches(m)).map((m) => m.name) } : 'Not saved yet. Read CLAUDE.md / README / docs before judging business logic.',
            report: c.report ?? 'The coding agent has not said which feature this belongs to.',
            trigger: c.trigger,
            changedFiles: c.git.files.slice(0, 25),
            changes: c.items.map((i) => i.text),
            alreadyFoundByRules: c.findings.filter((f) => f.source === 'rules').map((f) => `[${f.severity}] ${f.title}`),
            schemaBefore: describe(before, tables) || '(tables did not exist)',
            schemaAfter: describe(after, tables) || '(tables were dropped)',
            // A hub table such as shops links to most of the schema: name the linked tables, do not print them.
            linkedTables: near.length ? `${tableIndex(after, near, 30)}\nCall get_schema with table names for the columns of any of these.` : undefined,
            undo: c.undo,
            recentChanges: store.changes().filter((x) => x.seq < c.seq).slice(0, 5).map((x) => `${x.id}: ${x.report?.feature ?? x.items[0]?.text}`),
        };
    };

    /** The rule audit of the whole database, saved for the panel. Keeps the user's earlier decisions. */
    const runAudit = () => locked(async (): Promise<AuditState> => {
        if (!store.latest) throw new HttpError(409, `No schema yet: ${error ?? status}`);
        const s = store.snapshot(store.latest)!;
        const engine = target?.engine ?? (/mysql|maria/.test(String(s.diagram.databaseType)) ? 'mysql' : String(s.diagram.databaseType));
        const next = { ...mergeAudit(store.audit, 'rules', auditRules(s, store.context, engine)), rulesAt: new Date().toISOString() };
        store.saveAudit(next); emit('audit');
        return next;
    });

    /** What the reviewer agent gets for a whole-database audit: a map, not every column, and what the rules already found. */
    const auditBrief = () => {
        if (!store.latest) throw new HttpError(409, `No schema yet: ${error ?? status}`);
        const s = store.snapshot(store.latest)!;
        const rules = store.audit.findings.filter((f) => f.source === 'rules');
        return {
            changeId: 'audit',
            instructions: auditInstructions,
            projectContext: store.context ?? 'Not saved yet. Read CLAUDE.md / README / docs before judging business logic.',
            schemaMap: `${s.diagram.tables?.length ?? 0} tables. Call get_schema with table names for columns.\n${tableIndex(s)}`,
            alreadyFoundByRules: rules.length ? rules.map((f) => `[${f.severity}] ${f.title}`) : 'Rules not run yet.',
        };
    };

    const saveReviewerAudit = (b: Record<string, any>) => {
        const sev: Severity[] = ['critical', 'high', 'medium', 'low'], lev = ['technical', 'structural', 'business', 'future', 'normalization'];
        const fresh: AuditFinding[] = (b.findings ?? []).slice(0, 12).map((f: Record<string, any>) => {
            const tables: string[] = Array.isArray(f.tables) ? f.tables.map(String) : f.table ? [String(f.table)] : [];
            return {
                id: '', key: `reviewer|${String(f.title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 60)}`, source: 'reviewer' as const,
                severity: sev.includes(f.severity) ? f.severity : 'medium', level: lev.includes(f.level) ? f.level : 'structural',
                title: String(f.title ?? 'Finding'), detail: String(f.detail ?? ''), consequence: f.consequence, suggestion: f.suggestion,
                where: f.column && tables.length === 1 ? [`${tables[0]}.${f.column}`] : tables, tables,
                path: Array.isArray(f.path) ? f.path.map(String).slice(0, 8) : [], status: 'open' as const,
            };
        });
        const next = { ...mergeAudit(store.audit, 'reviewer', fresh), reviewerAt: new Date().toISOString(), reviewerSummary: String(b.summary ?? ''), request: undefined };
        store.saveAudit(next); emit('audit');
        return { ok: true, verdict: b.verdict, findings: fresh.length };
    };

    /** Whether the reviewer agent should look at this change. */
    const wantsReview = (c: Change) => { const r = store.config.reviewer; return r.enabled && !c.review && (r.scope === 'all' || needsReview(c.items, c.findings)); };
    const row = (c: Change) => ({ ...c, tables: [...new Set(c.items.map((i) => i.table))], reviewNeeded: wantsReview(c) });
    const need = (id: unknown) => { const c = store.change(String(id)); if (!c) throw new HttpError(404, `No change ${id}`); return c; };
    const state = () => {
        const s = store.latest ? store.snapshot(store.latest) : undefined;
        const cfg = store.config;
        return {
            version: VERSION, project: cfg.name ?? path.basename(root), projectId: store.projectId, root, status, error,
            database: target ? label(target) : undefined, source: target?.origin,
            choices: status === 'connected' ? undefined : detectTargets(root).map((t) => ({ envFile: t.envFile, envVar: t.envVar, database: label(t), local: isLocal(t) })),
            reviewer: cfg.reviewer, hasContext: !!store.context,
            tables: s?.diagram.tables?.length ?? 0, relationships: s?.diagram.relationships?.length ?? 0, snapshot: s?.id,
        };
    };
    const openFindings = (c: Change) => c.findings.filter((f) => f.status === 'open');

    const api: Record<string, (b: Record<string, any>, q: URLSearchParams) => Promise<unknown> | unknown> = {
        'GET /api/state': state,
        'GET /api/diagram': () => { if (!store.latest) throw new HttpError(404, 'No schema yet'); const s = store.snapshot(store.latest)!; return { snapshot: s.id, diagram: s.diagram }; },
        'GET /api/schema': (_b, q) => {
            if (!store.latest) throw new HttpError(409, `No schema yet: ${error ?? status}`);
            const s = store.snapshot(store.latest)!, total = s.diagram.tables?.length ?? 0;
            const named = q.get('tables')?.split(',').map((x) => x.trim()).filter(Boolean);
            const search = q.get('search')?.trim();
            const only = named?.length ? named : search ? searchTables(s, search) : undefined;
            if (only && !only.length) return { text: 'No matching tables.' };
            // The whole schema of a large app runs to tens of thousands of tokens. Give the map, and columns on request.
            if (only ? only.length <= 25 : total <= 30) return { text: describe(s, only) || 'No matching tables.' };
            return { text: `${only ? only.length : total} tables. Columns are shown for up to 25 at a time: call again with tables (or a narrower search).\n${tableIndex(s, only)}` };
        },
        'GET /api/changes': (_b, q) => store.changes().slice(0, Number(q.get('limit') ?? 100)).map(row),
        'GET /api/change': (_b, q) => { const c = need(q.get('id')); return { change: row(c), before: store.snapshot(c.before)?.diagram, after: store.snapshot(c.after)?.diagram }; },
        'GET /api/brief': (_b, q) => (q.get('id') === 'audit' ? auditBrief() : brief(need(q.get('id') ?? store.changes()[0]?.id))),
        'GET /api/audit/state': () => store.audit,
        'POST /api/audit/run': () => runAudit(),
        // From the panel: ask the reviewer agent for a whole-database review. It reaches the agent through the hooks.
        'POST /api/audit/request': () => locked(async () => {
            const a = store.audit;
            if (a.request) return a;
            store.saveFeedback([...store.feedback, { id: `f${Date.now().toString(36)}`, at: new Date().toISOString(), changeId: 'audit', kind: 'audit-request', delivered: false,
                text: 'The user asked, from the SchemaWatch panel, for a full review of the database design. Start the schemawatch:db-reviewer agent with the task "audit" instead of a change id, and do not steer it. When it finishes, tell the user in two or three lines; every finding, with a Fix button, appears in the panel\'s Audit tab.' }]);
            const next = { ...a, request: { at: new Date().toISOString(), status: 'waiting' as const } };
            store.saveAudit(next); emit('audit');
            return next;
        }),
        'GET /api/context': () => store.context ?? {},
        'GET /api/candidates': () => listSettings(root),
        'POST /api/connect': async (b) => {
            const cfg = store.config, found = detectTargets(root);
            if (b.url) { if (!targetFromUrl(b.url, 'local.json', root)) throw new HttpError(400, 'Use a postgres://, mysql:// or sqlite: address'); store.saveLocalUrl(b.url); }
            else {
                const envFile = typeof b.envFile === 'string' && b.envFile ? b.envFile.replace(/\\/g, '/').replace(/^\.\//, '') : undefined;
                let conn: Connection | undefined;
                if (b.fields) {
                    // The model read the code and names the variables that make up the address.
                    if (!['postgresql', 'mysql', 'sqlite'].includes(b.fields.engine) || typeof b.fields.database !== 'string') throw new HttpError(400, 'fields needs engine (postgresql, mysql or sqlite) and database');
                    conn = { envFile, fields: b.fields };
                } else if (b.envVar) {
                    conn = { envFile, envVar: String(b.envVar) };
                } else {
                    const matches = found.filter((t) => !envFile || t.envFile === envFile);
                    if (matches.length !== 1) return { ...state(), message: matches.length > 1 ? 'Several databases found. If the code shows which one the app uses, pick that one; otherwise ask the user. Then call again with its envFile and envVar.' : `No database address found in the .env values. ${NOT_FOUND_HELP}` };
                    conn = { envFile: matches[0].envFile, envVar: matches[0].envVar };
                }
                const t = resolveConnection(root, conn);
                if (!t) return { ...state(), message: `${describeConnection(conn)} does not give a usable database address. ${NOT_FOUND_HELP} If nothing works, have the user run "schemawatch connect --url ..." in their own terminal.` };
                store.clearLocalUrl();
                cfg.connection = { ...conn, envFile: conn.envFile ?? t.envFile };
            }
            cfg.connection = { ...cfg.connection, allowRemote: !!b.allowRemote };
            if (b.name) cfg.name = String(b.name);
            store.saveConfig(cfg);
            const first = !store.latest;
            const change = await check({ source: 'agent' });
            emit('state');
            // First connection in this project: show the user the diagram without making them ask. Not when a panel
            // is already open, and never in tests or headless runs (SCHEMAWATCH_NO_OPEN=1).
            const opened = first && status === 'connected' && clients.size === 0 && !process.env.SCHEMAWATCH_NO_OPEN && b.open !== false;
            if (opened) openUrl(`http://127.0.0.1:${port}/`);
            return { ...state(), change: change?.id, panelOpened: opened };
        },
        'POST /api/pause': () => { pausedUntil = Date.now() + 300e3; return { ok: true }; },
        'POST /api/check': async (b) => {
            pausedUntil = 0;
            const trigger = { source: b.source ?? 'agent', command: b.command?.slice(0, 300), agent: b.agent } as Change['trigger'];
            const c = await check(trigger);
            // A slow migration can be noticed by the background watch before the command returns.
            // Credit it to the command that just finished; for agents without hooks, list it as unreported.
            const window = b.source === 'hook' ? 120e3 : 1800e3;
            const missed = await locked(async () => {
                const m = store.changes().slice(0, 10).filter((x) => x.id !== c?.id && x.trigger.source === 'watch' && !x.trigger.agent && !x.report && Date.now() - Date.parse(x.at) < window);
                if (b.source === 'hook') for (const x of m) { x.trigger = trigger; store.saveChange(x); emit('change', { id: x.id }); }
                return m;
            });
            return { changes: [...(c ? [c] : []), ...missed].map(row), status, error, reviewer: store.config.reviewer };
        },
        'POST /api/report': (b) => locked(async () => {
            const c = need(b.changeId);
            c.report = { feature: b.feature, changeType: b.changeType ?? 'other', reason: b.reason ?? '', module: b.module, files: b.files, at: new Date().toISOString() };
            store.saveChange(c); emit('change', { id: c.id });
            return { ok: true, openFindings: openFindings(c).map(({ id, severity, title, suggestion }) => ({ id, severity, title, suggestion })), reviewNeeded: wantsReview(c) };
        }),
        'POST /api/review': (b) => locked(async () => {
            if (b.changeId === 'audit') return saveReviewerAudit(b);
            const c = need(b.changeId);
            const sev: Severity[] = ['critical', 'high', 'medium', 'low'], lev: Level[] = ['technical', 'structural', 'business', 'future'];
            const prev = c.findings.filter((f) => f.source !== 'reviewer');
            const fresh: Finding[] = (b.findings ?? []).map((f: Partial<Finding>, n: number) => ({
                id: `a${n + 1}`, source: 'reviewer' as const, status: 'open' as const,
                level: lev.includes(f.level!) ? f.level! : 'technical', severity: sev.includes(f.severity!) ? f.severity! : 'medium',
                title: String(f.title ?? 'Finding'), detail: String(f.detail ?? ''), table: f.table, column: f.column, consequence: f.consequence, suggestion: f.suggestion, action: f.action,
            }));
            c.findings = [...fresh, ...prev].sort((x, y) => sev.indexOf(x.severity) - sev.indexOf(y.severity));
            c.review = { verdict: b.verdict, summary: b.summary ?? '', reviewer: b.reviewer ?? 'reviewer agent', at: new Date().toISOString() };
            store.saveChange(c); emit('change', { id: c.id });
            return { ok: true, verdict: c.review.verdict, findings: c.findings };
        }),
        // The user's decision from the panel, or the main agent saying how it dealt with a finding.
        'POST /api/decide': (b) => locked(async () => {
            if (b.changeId === 'audit') {
                const a = store.audit, f = a.findings.find((x) => x.id === b.findingId);
                if (!f) throw new HttpError(404, `No audit finding ${b.findingId}. Run the audit again.`);
                if (b.action === 'fix') {
                    store.saveFeedback([...store.feedback, { id: `f${Date.now().toString(36)}`, at: new Date().toISOString(), changeId: 'audit', text: fixRequest(f, b.note), delivered: false }]);
                    f.status = 'sent';
                } else if (b.action === 'dismiss' || b.action === 'resolve') { f.status = b.action === 'dismiss' ? 'dismissed' : 'resolved'; f.note = b.note; }
                else throw new HttpError(400, 'Unknown action');
                store.saveAudit(a); emit('audit');
                return { ok: true };
            }
            const c = need(b.changeId);
            const f = b.findingId ? c.findings.find((x) => x.id === b.findingId) : undefined;
            if (b.findingId && !f) throw new HttpError(404, `No finding ${b.findingId} in ${c.id}`);
            if (b.action === 'dismiss' || b.action === 'resolve') {
                if (!f) throw new HttpError(400, 'findingId is required');
                f.status = b.action === 'dismiss' ? 'dismissed' : 'resolved'; f.note = b.note;
            } else {
                const name = c.report?.feature ?? c.items[0].text;
                let text: string;
                if (b.action === 'undo') text = `The user wants database change ${c.id} ("${name}") UNDONE. Do it with a proper rollback or new migration in the project's own migration tool, not raw SQL, and revert the code that depends on it. Inverse SQL for reference:\n${c.undo.sql.join('\n')}${c.undo.dataLoss.length ? `\nTell the user about data loss before running it: ${c.undo.dataLoss.join(' ')}` : ''}`;
                else if (f) text = `The user wants finding ${f.id} of database change ${c.id} ("${name}") handled:\n[${f.severity}] ${f.title}. ${f.detail}${f.consequence ? ` Consequence: ${f.consequence}` : ''}${f.suggestion ? `\nSuggested: ${f.suggestion}` : ''}`;
                else throw new HttpError(400, 'Unknown action');
                if (b.note) text += `\nUser's note: ${b.note}`;
                store.saveFeedback([...store.feedback, { id: `f${Date.now().toString(36)}`, at: new Date().toISOString(), changeId: c.id, text, delivered: false }]);
                if (f) f.status = 'sent';
            }
            store.saveChange(c); emit('change', { id: c.id });
            return { ok: true };
        }),
        'POST /api/feedback/take': () => locked(async () => {
            const all = store.feedback, mine = all.filter((f) => !f.delivered);
            if (mine.length) { store.saveFeedback(all.map((f) => ({ ...f, delivered: true }))); emit('state'); }
            // The panel says "handed to the agent" once the audit request has actually reached it.
            const a = store.audit;
            if (mine.some((f) => f.kind === 'audit-request') && a.request) { a.request.status = 'sent'; store.saveAudit(a); emit('audit'); }
            return mine;
        }),
        /** What the agent still owes the log. Each change is raised once, so nobody gets nagged in a loop. */
        'POST /api/pending': (b) => locked(async () => {
            const r = store.config.reviewer;
            const mine = store.changes().slice(0, 20).filter((c) => c.trigger.source !== 'watch' || c.trigger.agent || c.report);
            const report = mine.filter((c) => !c.report && !c.asked.report), review = mine.filter((c) => wantsReview(c) && !c.asked.review);
            const blocking = r.enabled && r.mode === 'gate' ? mine.slice(0, 5).flatMap((c) => c.findings.filter((f) => f.status === 'open' || f.status === 'sent').filter((f) => f.severity === 'critical' || f.severity === 'high').map((f) => `${c.id}/${f.id} [${f.severity}] ${f.title}`)) : [];
            if (b.mark) for (const c of new Set([...report, ...review])) { if (report.includes(c)) c.asked.report = true; if (review.includes(c)) c.asked.review = true; store.saveChange(c); }
            return { report: report.map((c) => c.id), review: review.map((c) => c.id), blocking };
        }),
        'POST /api/context': (b) => { store.saveContext({ ...(b as ProjectContext), updatedAt: new Date().toISOString() }); emit('state'); return { ok: true }; },
        'POST /api/settings': (b) => {
            const c = store.config;
            if (typeof b.enabled === 'boolean') c.reviewer.enabled = b.enabled;
            if (typeof b.guard === 'boolean') c.guard = b.guard;
            if (b.mode === 'advise' || b.mode === 'gate') c.reviewer.mode = b.mode;
            if (b.scope === 'risky' || b.scope === 'all') c.reviewer.scope = b.scope;
            if (b.levels) for (const k of Object.keys(c.reviewer.levels) as Level[]) if (typeof b.levels[k] === 'boolean') c.reviewer.levels[k] = b.levels[k];
            store.saveConfig(c); emit('state');
            return { ...c.reviewer, guard: c.guard };
        },
        // For the agent: runs the rule audit (the panel shows it too) and returns it compact, without the fix paths.
        'GET /api/audit': async () => {
            const a = await runAudit();
            return {
                findings: a.findings.filter((f) => f.status === 'open').map((f) => ({
                    id: f.id, source: f.source, severity: f.severity, level: f.level, title: f.title, detail: f.detail, suggestion: f.suggestion,
                    count: f.where.length, where: f.where.length > 12 ? [...f.where.slice(0, 12), `...and ${f.where.length - 12} more`] : f.where,
                })),
                note: 'Each finding has a non-breaking fix path in the panel\'s Audit tab, where the user can send it to you with Fix.',
            };
        },
    };

    const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.wasm': 'application/wasm', '.ico': 'image/x-icon' };
    let port = 0;
    const server = http.createServer(async (req, res) => {
        lastSeen = Date.now();
        const send = (code: number, v: unknown) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(v)); };
        try {
            // Only this machine's own pages may talk to us: blocks DNS rebinding and other sites' scripts.
            const okHost = [`127.0.0.1:${port}`, `localhost:${port}`];
            if (!okHost.includes(req.headers.host ?? '')) throw new HttpError(403, 'Bad host');
            if (req.headers.origin && !okHost.some((h) => req.headers.origin === `http://${h}`)) throw new HttpError(403, 'Bad origin');
            const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`);
            if (url.pathname === '/api/events') {
                res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
                res.write('retry: 2000\n\n');
                clients.add(res); req.on('close', () => clients.delete(res));
                return;
            }
            if (url.pathname.startsWith('/api/')) {
                const h = api[`${req.method} ${url.pathname}`];
                if (!h) throw new HttpError(404, 'Not found');
                let body = {};
                if (req.method === 'POST') {
                    if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'JSON only');
                    const parts: Buffer[] = []; let n = 0;
                    for await (const p of req) { n += (p as Buffer).length; if (n > 2e6) throw new HttpError(413, 'Too large'); parts.push(p as Buffer); }
                    try { body = JSON.parse(Buffer.concat(parts).toString() || '{}'); } catch { throw new HttpError(400, 'Bad JSON'); }
                }
                return send(200, (await h(body, url.searchParams)) ?? null);
            }
            let file = path.join(UI, path.normalize(decodeURIComponent(url.pathname)));
            if (file !== UI && !file.startsWith(UI + path.sep)) throw new HttpError(403, 'No');
            if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(UI, 'index.html');
            if (!fs.existsSync(file)) throw new HttpError(404, 'The diagram UI is not built');
            res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': file.endsWith('.html') ? 'no-store' : 'max-age=86400' });
            fs.createReadStream(file).pipe(res);
        } catch (e) {
            if (!res.headersSent) send(e instanceof HttpError ? e.status : 500, { error: (e as Error).message });
            else res.end();
        }
    });

    const listen = (p: number) => new Promise<void>((ok, no) => { server.once('error', no); server.listen(p, '127.0.0.1', () => { server.off('error', no); ok(); }); });
    // A steady port per project keeps bookmarks and saved table positions working.
    const base = 4800 + (parseInt(store.projectId.slice(2, 8), 16) % 900);
    for (let i = 0; ; i++) {
        try { await listen(i < 10 ? base + i : 0); break; } catch (e) { if ((e as { code?: string }).code !== 'EADDRINUSE' || i > 10) throw e; }
    }
    port = (server.address() as { port: number }).port;
    const info = path.join(store.dir, 'daemon.json');
    fs.writeFileSync(info, JSON.stringify({ port, pid: process.pid, version: VERSION }));

    const stop = () => {
        try { if (JSON.parse(fs.readFileSync(info, 'utf8')).pid === process.pid) fs.rmSync(info); } catch { /* already gone */ }
        process.exit(0);
    };
    process.on('SIGTERM', stop); process.on('SIGINT', stop);
    api['POST /api/stop'] = () => { setTimeout(stop, 50); return { ok: true }; };

    const loop = async () => {
        if (clients.size) lastSeen = Date.now();
        if (Date.now() - lastSeen > 6 * 3600e3) stop(); // nobody has used it for six hours
        try { if (Date.now() > pausedUntil) await check({ source: 'watch' }, true); } catch (e) { status = 'error'; error = (e as Error).message; }
        clients.forEach((c) => c.write(': ping\n\n'));
        setTimeout(loop, Math.max(2, store.config.pollSeconds) * 1000 * Math.min(8, 1 + failures));
    };
    void loop();
    return { port, stop };
}
