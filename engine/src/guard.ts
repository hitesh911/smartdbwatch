import fs from 'node:fs';
import path from 'node:path';
import { gitInfo } from './project';

const COMMANDS: [RegExp, string][] = [
    [/\bartisan\s+(migrate:(fresh|reset|refresh)|db:wipe)\b/, 'drops every table and rebuilds the database. All local data is lost'],
    [/\bprisma\s+migrate\s+reset\b|\bprisma\s+db\s+push\b.*--(accept-data-loss|force-reset)/, 'can drop tables and data'],
    [/\b(rails|rake)\s+db:(drop|reset|schema:load)\b|\bmanage\.py\s+(flush|reset_db)\b|\bsequelize\b.*db:(drop|migrate:undo:all)|\btypeorm\b.*schema:drop/, 'drops tables or data'],
    [/\bdropdb\b|\bmysqladmin\b.*\bdrop\b/i, 'drops the whole database'],
    [/\b(psql|mysql|mariadb|sqlite3)\b[\s\S]*\b(drop\s+(table|column|database|schema)|truncate)\b/i, 'removes tables, columns or rows directly'],
];
const MIGRATE = /\bartisan\s+migrate(\s|$)|\bprisma\s+migrate\s+(dev|deploy)\b|\bdrizzle-kit\s+(push|migrate)\b|\bknex\s+migrate:(latest|up)\b|\b(rails|rake)\s+db:migrate\b|\bmanage\.py\s+migrate\b|\balembic\s+upgrade\b|\btypeorm\b.*migration:run|\bsequelize\b.*db:migrate(\s|$)/;
const DROPS = /dropColumn\s*\(\s*\[?[^)]*|dropIfExists\s*\([^)]*|Schema::drop\s*\([^)]*|\bdrop_column\s+[^\n]*|\bdrop_table\s+[^\n]*|op\.drop_(?:column|table)\([^)]*|DROP\s+(?:TABLE|COLUMN)\s+[^;\n]*|migrations\.(?:RemoveField|DeleteModel)\([^)]*/gi;

/** The part of a migration that runs forward; the rollback half is expected to drop things. */
const forward = (src: string) => {
    const down = src.search(/function\s+down\s*\(|exports\.down\b|async\s+down\s*\(|def\s+down(grade)?\b/);
    const up = src.search(/function\s+up\s*\(|exports\.up\b|async\s+up\s*\(|def\s+up(grade)?\b/);
    if (down < 0) return src;
    return up > down ? src.slice(up) : src.slice(0, down);
};

export const touchesSchema = (command: string) => MIGRATE.test(command) || COMMANDS.some(([re]) => re.test(command));

export async function inspect(root: string, command: string): Promise<string | undefined> {
    for (const [re, why] of COMMANDS) if (re.test(command)) return `This command ${why}. Confirm this is not a database you need.`;
    if (!MIGRATE.test(command) || /--pretend\b|--dry-run\b|migrate:status/.test(command)) return;
    const { files } = await gitInfo(root);
    const hits: string[] = [];
    for (const f of files.filter((x) => /migrat|versions\//i.test(x)).slice(0, 30)) {
        let src: string;
        try { src = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
        const m = forward(src).match(DROPS);
        if (m) hits.push(`${path.basename(f)}: ${[...new Set(m.map((x) => x.replace(/\s+/g, ' ').replace(/(\([^)]*)$/, '$1)').slice(0, 80)))].slice(0, 3).join('; ')}`);
    }
    if (hits.length) return `Uncommitted migrations remove data when they run. ${hits.slice(0, 4).join(' | ')}. Undo can bring back the column or table, but not its data.`;
}
