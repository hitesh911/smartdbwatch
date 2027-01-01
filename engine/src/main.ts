import { spawn } from 'node:child_process';
import { call, ensure, readInfo } from './client';
import { startDaemon } from './daemon';
import { hook } from './hook';
import { mcp } from './mcp';
import { findRoot } from './project';

const args = process.argv.slice(2);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const cmd = args[0];
const start = opt('project') ?? process.env.SCHEMAWATCH_PROJECT ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
const HELP = `schemawatch <command> [--project <folder>]
  connect [--env-file .env | --env-var NAME | --url <address>] [--allow-remote]
  open | status | check | log | stop
  reviewer on|off|advise|strict       guard on|off
  mcp       run as an MCP server (Claude Code, Codex, Antigravity...)`;

async function main() {
    if (cmd === 'hook') {
        // A watcher must never break the session it watches: swallow errors, and let the process end by itself.
        // process.exit() here, while sockets were still closing, crashed Node on Windows. The unref'd timer is
        // only a backstop in case something is left open.
        try { await hook(args[1]); } catch { /* ignore */ }
        process.exitCode = 0;
        setTimeout(() => process.exit(0), 5000).unref();
        return;
    }
    if (cmd === 'mcp') return mcp(findRoot(start));
    if (cmd === 'daemon') { await startDaemon(opt('project')!); return; }
    const root = findRoot(start);
    const url = () => `http://127.0.0.1:${readInfo(root)!.port}/`;
    if (cmd === 'stop') { try { await call(root, 'POST', '/api/stop', {}); console.log('Stopped.'); } catch { console.log('Not running.'); } return; }
    if (!['connect', 'open', 'status', 'check', 'log', 'reviewer', 'guard'].includes(cmd)) return console.log(HELP);
    await ensure(root);
    if (cmd === 'connect') {
        const s = await call(root, 'POST', '/api/connect', { envFile: opt('env-file'), envVar: opt('env-var'), url: opt('url'), allowRemote: args.includes('--allow-remote') });
        if (s.status === 'connected') console.log(`Connected to ${s.database}: ${s.tables} tables, ${s.relationships} links.\nPanel: ${url()}`);
        else { console.log(s.message ?? s.error ?? s.status); s.choices?.forEach((c: any) => console.log(`  --env-file ${c.envFile}${c.envVar ? ` --env-var ${c.envVar}` : ''}   ${c.database}${c.local ? '' : '   (not local: add --allow-remote)'}`)); process.exitCode = 1; }
    } else if (cmd === 'reviewer' || cmd === 'guard') {
        const v = args[1];
        const body = cmd === 'guard' ? { guard: v === 'on' } : v === 'on' || v === 'off' ? { enabled: v === 'on' } : v === 'gate' || v === 'strict' || v === 'advise' ? { mode: v === 'advise' ? v : 'gate', enabled: true } : {};
        const r = await call(root, 'POST', '/api/settings', body);
        console.log(`Reviewer: ${r.enabled ? `on (${r.mode === 'gate' ? 'strict: sends the agent back to handle serious findings' : 'advises only'})` : 'off'}. Guard: ${r.guard ? 'on' : 'off'}.`);
    } else if (cmd === 'check') {
        const r = await call(root, 'POST', '/api/check', { source: 'agent' });
        console.log(r.changes.length ? r.changes.map((c: any) => `${c.id}\n${c.items.map((i: any) => '  ' + i.text).join('\n')}`).join('\n') : `No change. ${r.error ?? r.status}`);
    } else if (cmd === 'log') {
        for (const c of await call(root, 'GET', '/api/changes?limit=30')) console.log(`${c.id}  ${c.at.slice(0, 16).replace('T', ' ')}  ${c.report?.feature ?? '(not reported)'}\n${c.items.map((i: any) => '    ' + i.text).join('\n')}`);
    } else {
        const s = await call(root, 'GET', '/api/state');
        console.log(`${s.project}: ${s.status}${s.database ? ` (${s.database})` : ''}, ${s.tables} tables. Reviewer ${s.reviewer.enabled ? 'on' : 'off'}.${s.error ? `\n${s.error}` : ''}\nPanel: ${url()}`);
        if (cmd === 'open') {
            const [c, ...a] = process.platform === 'darwin' ? ['open', url()] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url()] : ['xdg-open', url()];
            spawn(c, a, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
        }
    }
}
main().catch((e) => { console.error((e as Error).message); process.exitCode = 1; });
