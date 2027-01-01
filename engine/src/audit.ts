import type { DBTable } from '@/lib/domain/db-table';
import type { AuditFinding, AuditState, Finding, ProjectContext, Severity, Snapshot } from './types';
import { diffItems, fkEnds, tname } from './schema';
import { runRules, tenantColumn } from './rules';

const FRAMEWORK = /^(migrations|jobs|job_batches|failed_jobs|cache|cache_locks|sessions|password_reset_tokens|password_resets|personal_access_tokens|telescope_.*|_prisma_migrations|knex_.*|django_.*|schema_migrations)$/;
const TEXTISH = /char|text|json|clob|\[\]|array|set/i;
const rank: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

type Kind =
    | 'money-float' | 'missing-fk' | 'fk-type' | 'fk-index' | 'no-pk' | 'tenant' | 'timestamps' | 'naming' | 'tenant-unique' | 'dup-index'
    | 'repeating-group' | 'multi-valued' | 'copied-column' | 'natural-key';

/** Which rule a finding from runRules came from. */
const kindOf = (f: Finding): Kind | undefined => {
    if (/Floating point/.test(f.detail)) return 'money-float';
    if (/there is no foreign key/.test(f.detail)) return 'missing-fk';
    if (/have different types/.test(f.title)) return 'fk-type';
    if (/no index starts with it/.test(f.detail)) return 'fk-index';
    if (/No column identifies a row/.test(f.detail)) return 'no-pk';
    if (/must be unique across all businesses/.test(f.title)) return 'tenant-unique';
    if (/Most tables carry/.test(f.detail)) return 'tenant';
    if (/has no created_at/.test(f.title)) return 'timestamps';
    if (/naming style/.test(f.title)) return 'naming';
    if (/two indexes on the same columns/.test(f.title)) return 'dup-index';
    return undefined;
};

const many: Record<Kind, (n: number) => string> = {
    'money-float': (n) => `${n} money columns are stored as floating point`,
    'missing-fk': (n) => `${n} id columns have no foreign key`,
    'fk-type': (n) => `${n} foreign keys do not match the type they point to`,
    'fk-index': (n) => `${n} foreign keys have no index`,
    'no-pk': (n) => `${n} tables have no primary key`,
    tenant: (n) => `${n} tables do not carry the business column`,
    timestamps: (n) => `${n} tables have no created_at`,
    naming: (n) => `${n} tables break the naming style`,
    'tenant-unique': (n) => `${n} unique rules ignore which business a row belongs to`,
    'dup-index': (n) => `${n} tables have duplicate indexes`,
    'repeating-group': (n) => `${n} tables repeat the same fact in numbered columns`,
    'multi-valued': (n) => `${n} columns hold a list of values`,
    'copied-column': (n) => `${n} columns copy a value from the table they link to`,
    'natural-key': (n) => `${n} natural keys are not unique`,
};

/** Steps that fix a problem while the app keeps running: expand, backfill, switch, then contract in a later release. */
function pathFor(kind: Kind, engine: string, tenant?: string): string[] {
    const pg = engine === 'postgresql', my = engine === 'mysql';
    const onlineIndex = pg ? 'CREATE INDEX CONCURRENTLY (outside a transaction, so it does not lock writes)' : my ? 'ALTER TABLE ... ADD INDEX ..., ALGORITHM=INPLACE, LOCK=NONE' : 'CREATE INDEX';
    const expand = (what: string) => [
        `Add ${what} as a new nullable column next to the old one. Nothing reads it yet, so nothing breaks.`,
        'Backfill it from the old column in batches of a few thousand rows, so no long lock is taken.',
        'Make the code write both columns, then switch reads to the new one. Release and watch.',
        'In a later release, once nothing reads the old column (search the code), drop it and rename the new one if needed.',
    ];
    switch (kind) {
        case 'money-float': return expand('a decimal column (the project\'s money type)');
        case 'fk-type': return expand('a column of the referenced key\'s type');
        case 'missing-fk': return [
            'Find orphan rows first: LEFT JOIN the parent and select rows whose parent is missing.',
            'Fix or clear them with the user\'s agreement: they are real data problems today.',
            pg ? 'Add the foreign key with NOT VALID (instant), then VALIDATE CONSTRAINT in a separate migration (no write lock).' : 'Add the foreign key in a quiet period: on large tables it takes a short lock.',
            `Index the column if it has none (${onlineIndex}).`,
        ];
        case 'fk-index': return [`Create the index with ${onlineIndex}.`, 'One index per migration on large tables, busiest tables first.', 'No code change is needed.'];
        case 'no-pk': return [
            'Check whether a column or column pair is already unique per row; if so, make that the primary key.',
            pg ? 'Otherwise add a bigint identity column. On a large table this rewrites it: do it in a quiet period, or add it nullable, backfill from a sequence, then add the key.' : 'Otherwise add an auto-increment id column in a quiet period.',
            'Nothing in the code has to change until it starts using the key.',
        ];
        case 'tenant': return [
            `Add ${tenant ?? 'the business column'} as a nullable column with an index (${onlineIndex}).`,
            'Backfill it through the parent row it already links to, in batches.',
            'Make every insert set it, and add it to queries and row-level security policies.',
            pg ? 'Add a NOT NULL check as NOT VALID, VALIDATE it, then SET NOT NULL and add the foreign key.' : 'Once no row is empty, make it required and add the foreign key.',
        ];
        case 'tenant-unique': return [
            `Create the new unique index on (${tenant ?? 'business column'}, ...) with ${onlineIndex.replace('INDEX', 'UNIQUE INDEX')}.`,
            'Switch any ON CONFLICT / upsert clauses in the code to the new columns.',
            'Drop the old unique index in the next migration.',
        ];
        case 'timestamps': return ['Add created_at (and updated_at) as nullable with a default of now(). Cheap, and old rows stay empty.', 'Let the ORM fill them from now on.'];
        case 'naming': return ['Rename the table in a release where the code uses the new name.', pg ? 'Meanwhile a view with the old name can keep old readers working.' : 'Search the code and raw SQL for the old name first.'];
        case 'dup-index': return [`Drop the redundant index${pg ? ' with DROP INDEX CONCURRENTLY' : ''}. Check that no query hint names it first.`];
        case 'repeating-group': return [
            'Create a child table (parent id, value, position or type) with a foreign key and index.',
            'Backfill it from the numbered columns.',
            'Make the code write the child table as well, then read from it. Release and watch.',
            'In a later release, stop writing the old columns and drop them.',
        ];
        case 'multi-valued': return [
            'Create a link table (this row\'s id, the other id) with a foreign key on both sides and a unique pair.',
            'Backfill it by splitting the stored list, and report values that point nowhere.',
            'Write both, then switch reads to the link table. Release and watch.',
            'Drop the list column in a later release.',
        ];
        case 'copied-column': return [
            'Decide first: if it is a snapshot on purpose (the name or price at the time of sale), keep it and note that in the project context, then dismiss this.',
            'Otherwise switch reads to a join on the linked table, and stop writing the copy.',
            'Drop the copy in a later release.',
        ];
        case 'natural-key': return [
            `Find duplicates first (GROUP BY the column${tenant ? ` and ${tenant}` : ''} HAVING count(*) > 1) and merge them with the user.`,
            `Add a unique index${tenant ? ` on (${tenant}, column)` : ''} with ${onlineIndex.replace('INDEX', 'UNIQUE INDEX')}.`,
            'Handle the unique error in the code that creates these rows.',
        ];
    }
}

interface Raw { kind: Kind; severity: Severity; level: AuditFinding['level']; title: string; detail: string; consequence?: string; suggestion?: string; where: string; table: string }

/** Normal-form and integrity checks that the per-change rules do not cover. */
function normalForms(s: Snapshot, tenant?: string): Raw[] {
    const out: Raw[] = [];
    const tables = (s.diagram.tables ?? []).filter((t) => !t.isView && !FRAMEWORK.test(t.name));
    const byName = new Map(tables.map((t) => [tname(t), t]));
    const links = (s.diagram.relationships ?? []).map((r) => fkEnds(s.diagram, r.id));
    const uniqueOn = (t: DBTable, col: string) => t.fields.find((f) => f.name === col)?.unique || t.indexes.some((i) => i.unique && i.fieldIds.some((id) => t.fields.find((f) => f.id === id)?.name === col));
    for (const t of tables) {
        const T = tname(t);
        // 1NF: phone1, phone2, phone_3 ... hold one repeated fact.
        const groups = new Map<string, string[]>();
        for (const f of t.fields) {
            const m = /^(.*?[a-z])_?(\d{1,2})$/i.exec(f.name);
            if (m && !/^(address_line|line|address|utm|sha|md)$/i.test(m[1])) groups.set(m[1], [...(groups.get(m[1]) ?? []), f.name]);
        }
        for (const [base, cols] of groups)
            if (cols.length >= 2)
                out.push({ kind: 'repeating-group', severity: 'medium', level: 'normalization', table: T, where: `${T}: ${cols.join(', ')}`, title: `${T} repeats ${base} in ${cols.join(', ')}`, detail: 'First normal form: one fact spread over numbered columns.', consequence: `A ${cols.length + 1}th ${base} needs a migration, and every search has to check each column.`, suggestion: `Move ${base} to a child table of ${T}.` });
        for (const f of t.fields) {
            // 1NF: a list of ids or tags in one column.
            if (/(_ids|_list|_csv)$|^(tags|categories)$/i.test(f.name) && TEXTISH.test(f.type.name))
                out.push({ kind: 'multi-valued', severity: 'medium', level: 'normalization', table: T, where: `${T}.${f.name}`, title: `${T}.${f.name} holds a list in one column`, detail: `First normal form: ${f.type.name} with several values.`, consequence: 'No foreign key can check the values, searching them needs string or JSON matching, and removing one means rewriting the list.', suggestion: 'Use a link table with one row per value.' });
            // Natural keys that should not repeat.
            if (/^(email|sku|barcode|slug|gstin|username|code)$/i.test(f.name) && !f.primaryKey && !/(_log|_logs|_history|_audit|audit_)/.test(T) && !uniqueOn(t, f.name))
                out.push({ kind: 'natural-key', severity: 'low', level: 'technical', table: T, where: `${T}.${f.name}`, title: `${T}.${f.name} is not unique`, detail: 'It looks like a natural key, but nothing stops duplicates.', consequence: 'Two rows with the same value appear, and lookups pick one at random.', suggestion: `Add a unique index${tenant && t.fields.some((x) => x.name === tenant) ? ` on (${tenant}, ${f.name})` : ''}, or dismiss if repeats are allowed.` });
        }
        // 3NF: customer_id plus customer_name, where customers.name exists, copies a fact that depends on the key.
        for (const l of links.filter((x) => x.table === T)) {
            const prefix = l.column.replace(/_id$/, '');
            const parent = byName.get(l.refTable);
            if (!parent || prefix === l.column) continue;
            for (const f of t.fields) {
                if (!f.name.startsWith(`${prefix}_`) || f.name === l.column || /_(type|id)$/.test(f.name)) continue;
                const c = f.name.slice(prefix.length + 1);
                if (parent.fields.some((p) => p.name === c))
                    out.push({ kind: 'copied-column', severity: 'low', level: 'normalization', table: T, where: `${T}.${f.name}`, title: `${T}.${f.name} copies ${l.refTable}.${c}`, detail: `Third normal form: it depends on ${l.column}, not on the ${T} row.`, consequence: `When ${l.refTable}.${c} changes, old ${T} rows keep the old value.`, suggestion: 'Read it through the link, unless it is a snapshot on purpose.' });
            }
        }
    }
    return out;
}

/** The rule audit of the whole database, one finding per problem with every place it applies to. */
export function auditRules(s: Snapshot, context: ProjectContext | undefined, engine: string): AuditFinding[] {
    const empty = { ...s, id: 'empty', diagram: { ...s.diagram, tables: [], relationships: [] } };
    const tenant = tenantColumn(s, context);
    const raw: Raw[] = [];
    for (const f of runRules({ after: s, items: diffItems(empty, s), context, usages: () => [] })) {
        const kind = kindOf(f);
        if (kind) raw.push({ kind, severity: f.severity, level: f.level, title: f.title, detail: f.detail, consequence: f.consequence, suggestion: f.suggestion, table: f.table ?? '', where: f.column ? `${f.table}.${f.column}` : (f.table ?? '') });
    }
    raw.push(...normalForms(s, tenant));
    const groups = new Map<string, Raw[]>();
    for (const r of raw) groups.set(`${r.kind}|${r.severity}`, [...(groups.get(`${r.kind}|${r.severity}`) ?? []), r]);
    return [...groups.entries()]
        .map(([key, rs]) => {
            const one = rs[0], n = rs.length;
            return {
                id: '', key, source: 'rules' as const, severity: one.severity, level: one.level,
                title: n === 1 ? one.title : many[one.kind](n),
                detail: one.detail, consequence: one.consequence,
                suggestion: n === 1 ? one.suggestion : one.suggestion?.replace(/\b[\w.]+\(\w+\)|\b\w+\.\w+\b/g, 'each one'),
                where: rs.map((r) => r.where), tables: [...new Set(rs.map((r) => r.table))],
                path: pathFor(one.kind, engine, tenant), status: 'open' as const,
            };
        })
        .sort((a, b) => rank[a.severity] - rank[b.severity] || b.where.length - a.where.length);
}

/** Replaces one source's findings, keeping what the user already decided about the same problems. */
export function mergeAudit(state: AuditState, source: 'rules' | 'reviewer', fresh: AuditFinding[]): AuditState {
    const old = new Map(state.findings.filter((f) => f.source === source).map((f) => [f.key, f]));
    const kept = state.findings.filter((f) => f.source !== source);
    const next = fresh.map((f) => {
        const o = old.get(f.key);
        return o && o.status !== 'open' && o.status !== 'resolved' ? { ...f, status: o.status, note: o.note } : f;
    });
    const all = [...kept, ...next].sort((a, b) => rank[a.severity] - rank[b.severity]);
    let n = 0;
    return { ...state, findings: all.map((f) => ({ ...f, id: `u${++n}` })) };
}

/** What the main agent gets when the user clicks Fix: the problem, the reviewer's reasoning and the safe path. */
export function fixRequest(f: AuditFinding, note?: string): string {
    const where = f.where.length > 30 ? [...f.where.slice(0, 30), `...and ${f.where.length - 30} more`] : f.where;
    return [
        `The user wants this database problem fixed (audit finding ${f.id}, from ${f.source === 'reviewer' ? 'the reviewer agent' : 'the SchemaWatch rules'}), without breaking the running app:`,
        `[${f.severity}] ${f.title}`,
        `${f.detail}${f.consequence ? ` Consequence: ${f.consequence}` : ''}`,
        f.suggestion ? `Suggested: ${f.suggestion}` : '',
        `Where: ${where.join('; ')}`,
        `Non-breaking path:\n${f.path.map((p, i) => `${i + 1}. ${p}`).join('\n')}`,
        note ? `User's note: ${note}` : '',
        `Work in the project's own migration tool, one step per migration where a release must happen in between. ${f.where.length > 5 ? 'Do it in batches, busiest tables first, and tell the user the plan before starting. ' : ''}Call report_change after each migration. When done, call resolve_finding with changeId "audit" and findingId "${f.id}". If the finding is wrong for this project, tell the user instead of changing anything.`,
    ].filter(Boolean).join('\n');
}
