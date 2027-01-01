import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { AuditState, Change, Config, Feedback, ProjectContext, Snapshot } from './types';

/** Opens a page in the user's default browser. Fails silently: a missing browser must not break anything. */
export function openUrl(url: string) {
    const [c, ...a] = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url];
    try { spawn(c, a, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref(); } catch { /* no browser */ }
}

const run = promisify(execFile);
const DIR = '.schemawatch';
const DEFAULTS: Config = {
    reviewer: { enabled: true, mode: 'advise', levels: { technical: true, structural: true, business: true, future: true } },
    guard: true,
    pollSeconds: 4,
    ignoreTables: [],
};

/** Nearest folder that already uses SchemaWatch, else the git root, else the folder itself. */
export function findRoot(start: string): string {
    let git: string | undefined;
    for (let d = path.resolve(start); ; d = path.dirname(d)) {
        if (fs.existsSync(path.join(d, DIR, 'config.json'))) return d;
        if (!git && fs.existsSync(path.join(d, '.git'))) git = d;
        if (path.dirname(d) === d) return git ?? path.resolve(start);
    }
}

export class Store {
    readonly dir: string;
    readonly projectId: string;
    constructor(readonly root: string) {
        this.dir = path.join(root, DIR);
        this.projectId = 'sw' + crypto.createHash('sha1').update(root).digest('hex').slice(0, 10);
    }
    init() {
        fs.mkdirSync(path.join(this.dir, 'snapshots'), { recursive: true });
        fs.mkdirSync(path.join(this.dir, 'changes'), { recursive: true });
        const gi = path.join(this.dir, '.gitignore');
        if (!fs.existsSync(gi)) fs.writeFileSync(gi, '# Local history. config.json and context.json are safe to commit.\n*\n!.gitignore\n!config.json\n!context.json\n');
        if (!fs.existsSync(path.join(this.dir, 'config.json'))) this.saveConfig(DEFAULTS);
    }
    private read<T>(f: string): T | undefined {
        try {
            return JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')) as T;
        } catch {
            return undefined;
        }
    }
    private write(f: string, v: unknown, mode = 0o644) {
        const p = path.join(this.dir, f), tmp = `${p}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n', { mode });
        fs.renameSync(tmp, p);
    }
    get config(): Config {
        const c = this.read<Partial<Config>>('config.json') ?? {};
        return { ...DEFAULTS, ...c, reviewer: { ...DEFAULTS.reviewer, ...c.reviewer, levels: { ...DEFAULTS.reviewer.levels, ...c.reviewer?.levels } } };
    }
    saveConfig(c: Config) { this.write('config.json', c); }
    /** Connection string typed by the user on the command line. Never committed, never sent to a model. */
    get localUrl(): string | undefined { return this.read<{ url: string }>('local.json')?.url; }
    saveLocalUrl(url: string) { this.write('local.json', { url }, 0o600); }
    clearLocalUrl() { fs.rmSync(path.join(this.dir, 'local.json'), { force: true }); }
    get context(): ProjectContext | undefined { return this.read('context.json'); }
    saveContext(c: ProjectContext) { this.write('context.json', c); }
    get audit(): AuditState { return this.read('audit.json') ?? { findings: [] }; }
    saveAudit(a: AuditState) { this.write('audit.json', a); }
    get feedback(): Feedback[] { return this.read('feedback.json') ?? []; }
    saveFeedback(f: Feedback[]) { this.write('feedback.json', f.slice(-200)); }
    get latest(): string | undefined { return this.read<{ id: string }>('latest.json')?.id; }
    setLatest(id: string) { this.write('latest.json', { id }); }
    snapshot(id: string): Snapshot | undefined { return this.read(`snapshots/${path.basename(id)}.json`); }
    saveSnapshot(s: Snapshot) { this.write(`snapshots/${s.id}.json`, s); }
    changes(): Change[] {
        let names: string[] = [];
        try { names = fs.readdirSync(path.join(this.dir, 'changes')); } catch { /* none yet */ }
        return names.filter((f) => /^c\d+\.json$/.test(f)).map((f) => this.read<Change>(`changes/${f}`)).filter((c): c is Change => !!c).sort((a, b) => b.seq - a.seq);
    }
    change(id: string) { return this.read<Change>(`changes/${path.basename(id)}.json`); }
    saveChange(c: Change) { this.write(`changes/${c.id}.json`, c); }
}

const git = async (root: string, ...args: string[]) => {
    try {
        return (await run('git', ['-C', root, ...args], { maxBuffer: 1 << 24, timeout: 8000 })).stdout.trim();
    } catch {
        return '';
    }
};

export async function gitInfo(root: string) {
    const [branch, commit, status] = await Promise.all([
        git(root, 'rev-parse', '--abbrev-ref', 'HEAD'),
        git(root, 'rev-parse', '--short', 'HEAD'),
        git(root, '-c', 'core.quotepath=off', 'status', '--porcelain', '-uall'),
    ]);
    const files = status.split('\n').filter(Boolean).map((l) => l.replace(/^.{1,2}\s+/, '').replace(/^.* -> /, '').replace(/^"|"$/g, ''));
    // Schema-looking files first: they are the likeliest cause.
    const score = (f: string) => (/migrat|schema|\.sql$|prisma/i.test(f) ? 0 : /model|entit/i.test(f) ? 1 : 2);
    return { branch: branch || undefined, commit: commit || undefined, files: files.filter((f) => !f.startsWith(DIR)).sort((a, b) => score(a) - score(b)).slice(0, 60) };
}

const studly = (t: string) => t.replace(/(^|_)([a-z])/g, (_, __, c: string) => c.toUpperCase());
const singular = (w: string) => w.replace(/ies$/, 'y').replace(/(ss|us|is)$/, '$1#').replace(/(x|ch|sh)es$/, '$1').replace(/s$/, '').replace('#', '');

/** Files that mention a table, or a column together with its table or model. Migrations do not count as usage. */
export async function findUsages(root: string, table: string, column?: string): Promise<string[]> {
    const t = table.split('.').pop()!;
    const grep = async (words: string[]) => {
        const out = await git(root, 'grep', '-l', '-w', '-I', '-F', '--untracked', ...words.flatMap((w) => ['-e', w]), '--', '.', ':!*migrat*', ':!.schemawatch', ':!*.lock', ':!*lock.json', ':!*.md', ':!*.sql');
        return out.split('\n').filter(Boolean);
    };
    const owners = await grep([t, studly(singular(t))]);
    if (!column) return owners;
    const set = new Set(owners);
    return (await grep([column])).filter((f) => set.has(f));
}
