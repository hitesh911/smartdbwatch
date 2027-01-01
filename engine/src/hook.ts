import fs from 'node:fs';
import path from 'node:path';
import { call, ensure, readInfo } from './client';
import { findRoot, Store } from './project';
import { inspect, touchesSchema } from './guard';
import type { Change, Feedback, Finding } from './types';

const line = (f: Finding) => `  - ${f.id} [${f.severity}] ${f.title}${f.suggestion ? ` Fix: ${f.suggestion}` : ''}`;

export async function hook(event: string) {
    let input: Record<string, any> = {};
    try { input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { /* no input */ }
    const root = findRoot(process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
    const store = new Store(root);
    const on = fs.existsSync(path.join(store.dir, 'config.json')) && (store.config.connection || store.localUrl);
    if (!on) return; // silent in projects that never connected a database
    const say = (name: string, text: string) => text && process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext: text } }));
    const feedback = async () => {
        const f = await call<Feedback[]>(root, 'POST', '/api/feedback/take', {});
        return f.length ? `Database feedback from the user, sent from the SchemaWatch panel:\n\n${f.map((x) => x.text).join('\n\n')}\n\nWhen a finding is handled, call resolve_finding with its change id and finding id.` : '';
    };
    const ask = (cs: (Change & { reviewNeeded?: boolean })[]) => {
        const parts = cs.map((c) => {
            const open = c.findings.filter((f) => f.status === 'open');
            return `${c.id}:\n${c.items.slice(0, 15).map((i) => `  ${i.text}`).join('\n')}${c.items.length > 15 ? `\n  ...and ${c.items.length - 15} more` : ''}${open.length ? `\n  Rule checks:\n${open.slice(0, 5).map(line).join('\n')}${open.length > 5 ? `\n  ...and ${open.length - 5} more` : ''}` : ''}`;
        });
        const review = cs.filter((c) => c.reviewNeeded).map((c) => c.id);
        return `SchemaWatch logged a database change.\n${parts.join('\n')}\n\n1. Call report_change for each id (feature, reason).${review.length ? `\n2. When this piece of work is ready, start the schemawatch:db-reviewer agent for ${review.join(', ')}, then act on what it finds or tell the user why not.` : ''}`;
    };

    if (/schemawatch/.test(input.tool_name ?? '')) return;
    if (event === 'pre') {
        const command = String(input.tool_input?.command ?? '');
        if (touchesSchema(command)) await call(root, 'POST', '/api/pause', {}, 1500).catch(() => {});
        if (!store.config.guard) return;
        const why = await inspect(root, command);
        if (why) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: `SchemaWatch: ${why}` } }));
        return;
    }
    await ensure(root);
    if (event === 'start') {
        const s = await call(root, 'GET', '/api/state');
        say('SessionStart', `SchemaWatch watches this database (${s.database ?? s.status}, ${s.tables} tables) and shows changes at http://127.0.0.1:${readInfo(root)!.port}/. Before designing tables, call get_schema (SchemaWatch MCP) with the table names or a search word. Reviewer: ${s.reviewer.enabled ? 'on, when SchemaWatch asks for it' : 'off, do not run it'}.${s.hasContext ? '' : ' No project context saved yet: call save_project_context once you understand the project.'}`);
        return;
    }
    if (event === 'prompt') return void say('UserPromptSubmit', await feedback());
    if (event === 'post') {
        const r = await call(root, 'POST', '/api/check', { source: 'hook', agent: 'Claude Code', command: input.tool_input?.command ?? input.tool_name });
        const fresh = (r.changes as Change[]).filter((c) => !c.report);
        say(input.hook_event_name ?? 'PostToolUse', [fresh.length && input.hook_event_name === 'PostToolUseFailure' ? 'The command failed, but part of it reached the database. Check for a half-applied migration before retrying.' : '', fresh.length ? ask(fresh) : '', await feedback()].filter(Boolean).join('\n\n'));
        return;
    }
    if (event === 'stop') {
        if (input.stop_hook_active) return;
        await call(root, 'POST', '/api/check', { source: 'hook', agent: 'Claude Code' });
        const f = await feedback();
        const p = await call(root, 'POST', '/api/pending', { mark: true });
        const out = [
            p.report.length && `Before you finish: call report_change for ${p.report.join(', ')} (which feature, and why).`,
            p.review.length && `Before you finish: start the schemawatch:db-reviewer agent for ${p.review.join(', ')} and tell the user what it found.`,
            p.blocking.length && `The user set the reviewer to strict: serious findings must be handled before you finish. Fix each one, or ask the user, then call resolve_finding:\n${p.blocking.join('\n')}`,
            f,
        ].filter(Boolean);
        if (out.length) process.stdout.write(JSON.stringify({ decision: 'block', reason: out.join('\n\n') }));
    }
}
