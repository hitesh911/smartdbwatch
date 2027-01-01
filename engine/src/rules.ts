import type { DBTable } from '@/lib/domain/db-table';
import type { ChangeItem, Finding, ProjectContext, Snapshot } from './types';
import { fkEnds, tname, typeText } from './schema';

export interface RuleInput {
    before?: Snapshot;
    after: Snapshot;
    items: ChangeItem[];
    context?: ProjectContext;
    /** Source files that still mention a table, or a column of that table. */
    usages: (table: string, column?: string) => string[];
}

const TENANT = ['tenant_id', 'company_id', 'organization_id', 'organisation_id', 'org_id', 'workspace_id', 'shop_id', 'store_id'];
const MONEY = /(^|_)(price|amount|total|subtotal|tax|discount|cost|balance|mrp|paid|due|salary|fee|rate)(_|$)/i;
const FLOAT = /^(float|double|real|double precision|float4|float8)$/i;
const NUMERIC_TIGHTER: Record<string, number> = { tinyint: 1, smallint: 2, mediumint: 3, int: 4, integer: 4, bigint: 8 };
const FRAMEWORK = /^(migrations|jobs|job_batches|failed_jobs|cache|cache_locks|sessions|password_reset_tokens|password_resets|personal_access_tokens|telescope_.*|_prisma_migrations|knex_.*|django_.*|schema_migrations)$/;

/** The column most tables carry to say which business a row belongs to. */
export function tenantColumn(s: Snapshot, ctx?: ProjectContext): string | undefined {
    if (ctx?.conventions?.tenantColumn === null) return undefined;
    if (ctx?.conventions?.tenantColumn) return ctx.conventions.tenantColumn;
    const tables = (s.diagram.tables ?? []).filter((t) => !t.isView && !FRAMEWORK.test(t.name));
    if (tables.length < 4) return undefined;
    return TENANT.find((c) => tables.filter((t) => t.fields.some((f) => f.name === c)).length / tables.length >= 0.5);
}

/**
 * Whether a change is worth a reviewer agent, which costs tens of thousands of tokens. New or dropped tables,
 * dropped or altered columns, removed links, checks or unique indexes, and anything the rules flagged above low
 * are. A new nullable column, a plain index or a new link are not: the rules already check those.
 */
export function needsReview(items: ChangeItem[], findings: Finding[]): boolean {
    if (findings.some((f) => f.source === 'rules' && f.status === 'open' && f.severity !== 'low')) return true;
    return items.some((i) =>
        ['table.added', 'table.removed', 'column.removed', 'column.changed', 'fk.removed', 'check.removed', 'index.changed'].includes(i.kind) ||
        (i.kind === 'index.removed' && /^UNIQUE/.test(i.before ?? '')));
}

export function runRules({ before, after, items, context, usages }: RuleInput): Finding[] {
    const out: Finding[] = [];
    let n = 0;
    const add = (f: Omit<Finding, 'id' | 'source' | 'status'>) => out.push({ id: `r${++n}`, source: 'rules', status: 'open', ...f });
    const tables = new Map((after.diagram.tables ?? []).map((t) => [tname(t), t]));
    const oldTables = new Map((before?.diagram.tables ?? []).map((t) => [tname(t), t]));
    const links = (after.diagram.relationships ?? []).map((r) => fkEnds(after.diagram, r.id));
    // Judge a new table by the tables that were there before it.
    const tenant = tenantColumn(before ?? after, context);
    const newTables = new Set(items.filter((i) => i.kind === 'table.added').map((i) => i.table));
    const all = [...tables.values()].filter((t) => !t.isView && !FRAMEWORK.test(t.name));
    const mostHave = (c: string) => all.length > 3 && all.filter((t) => t.fields.some((f) => f.name === c)).length / all.length >= 0.6;
    const list = (f: string[]) => f.slice(0, 5).join(', ') + (f.length > 5 ? ` and ${f.length - 5} more` : '');

    const checkColumn = (t: DBTable, name: string) => {
        const T = tname(t);
        const f = t.fields.find((x) => x.name === name);
        if (!f || t.isView || FRAMEWORK.test(t.name)) return;
        if (MONEY.test(name) && FLOAT.test(f.type.name))
            add({ level: 'technical', severity: 'high', table: T, column: name, action: 'redo', title: `${T}.${name} stores money as ${typeText(f)}`, detail: 'Floating point cannot hold most decimal amounts exactly.', consequence: 'Bill totals, tax and ledger sums drift by small amounts and stop matching.', suggestion: `Use ${context?.conventions?.moneyType ?? 'decimal(12,2)'} for this column.` });
        const link = links.find((l) => l.table === T && l.column === name);
        if (/_id$/.test(name) && !f.primaryKey) {
            const base = name.slice(0, -3);
            const poly = t.fields.some((x) => x.name === `${base}_type`);
            const guess = [...tables.keys()].find((x) => [base, base + 's', base + 'es', base.replace(/y$/, 'ies')].includes(x));
            if (!link && !poly && guess && after.diagram.databaseType !== 'sqlite')
                add({ level: 'structural', severity: 'medium', table: T, column: name, action: 'improve', title: `${T}.${name} is not linked to ${guess}`, detail: 'The name says it points to another table, but there is no foreign key.', consequence: `Rows can point to a ${base} that does not exist, and the diagram cannot show the relation.`, suggestion: `Add a foreign key to ${guess}, or note why it is left out on purpose.` });
        }
        if (link) {
            const a = link.sourceField, b = link.targetField;
            if (a && b && a.type.name.replace(/serial/, 'int') !== b.type.name.replace(/serial/, 'int'))
                add({ level: 'technical', severity: 'high', table: T, column: name, action: 'redo', title: `${T}.${name} and ${link.refTable}.${link.refColumn} have different types`, detail: `${typeText(a)} points to ${typeText(b)}.`, consequence: 'Joins need a cast and may skip the index. Large ids can overflow the smaller type.', suggestion: `Make ${name} ${typeText(b).replace('bigserial', 'bigint').replace(/^serial$/, 'integer')}.` });
            if (!f.primaryKey && !f.unique && !t.indexes.some((i) => i.fieldIds[0] === f.id))
                add({ level: 'technical', severity: 'medium', table: T, column: name, action: 'improve', title: `${T}.${name} has no index`, detail: 'It is a foreign key, but no index starts with it.', consequence: `Listing ${T} by ${name}, and deleting from ${link.refTable}, scans the whole table as it grows.`, suggestion: `Add an index on ${T}(${name}).` });
        }
    };

    for (const i of items) {
        const t = tables.get(i.table);
        const rows = (before ?? after).meta.rows[i.table] ?? 0;
        if (i.kind === 'table.added' && t && !t.isView && !FRAMEWORK.test(t.name)) {
            if (!t.fields.some((f) => f.primaryKey))
                add({ level: 'technical', severity: 'high', table: i.table, action: 'redo', title: `${i.table} has no primary key`, detail: 'No column identifies a row.', consequence: 'Rows cannot be updated or deleted safely, and most ORMs fail on it.', suggestion: 'Add an id column, or a composite key for a pure link table.' });
            // The table the business column points to (shops for shop_id) is the business itself.
            if (tenant && !t.fields.some((f) => f.name === tenant) && !links.some((l) => l.column === tenant && l.refTable === i.table)) {
                const parent = links.find((l) => l.table === i.table && tables.get(l.refTable)?.fields.some((f) => f.name === tenant));
                add({ level: 'business', severity: parent ? 'medium' : 'high', table: i.table, action: 'redo', title: `${i.table} has no ${tenant}`, detail: parent ? `Most tables carry ${tenant}. This one only reaches it through ${parent.refTable}.` : `Most tables carry ${tenant}, and nothing here links back to it.`, consequence: parent ? 'Every query must join to stay inside one business; one missed join shows another customer’s data.' : 'One business could see or change another business’s rows.', suggestion: `Add ${tenant} with a foreign key and index, or confirm this data is shared by everyone.` });
            }
            if (mostHave('created_at') && !t.fields.some((f) => f.name === 'created_at'))
                add({ level: 'structural', severity: 'low', table: i.table, action: 'improve', title: `${i.table} has no created_at`, detail: 'Most other tables have it.', suggestion: 'Add timestamps, unless this is a pure link table.' });
            if (/[A-Z\s-]/.test(t.name) && all.filter((x) => /^[a-z0-9_]+$/.test(x.name)).length / all.length > 0.7)
                add({ level: 'structural', severity: 'low', table: i.table, action: 'improve', title: `${i.table} breaks the naming style`, detail: 'Other tables use snake_case.', suggestion: 'Rename it before code starts to depend on it.' });
            t.fields.forEach((f) => checkColumn(t, f.name));
        }
        if (i.kind === 'column.added' && t) {
            checkColumn(t, i.name!);
            const f = t.fields.find((x) => x.name === i.name)!;
            if (before && !f.nullable && !f.default && !f.increment && !newTables.has(i.table))
                add({ level: 'future', severity: rows > 0 ? 'high' : 'medium', table: i.table, column: i.name, action: 'redo', title: `${i.table}.${i.name} is required but has no default`, detail: `It worked here${rows ? '' : ' because the table is empty'}, but production has rows.`, consequence: 'The migration can fail on the live database, or fill old rows with an empty value.', suggestion: 'Add it as nullable, fill old rows, then make it required.' });
        }
        if (i.kind === 'column.changed' && t && i.attribute !== 'fk rule') {
            const o = oldTables.get(i.table)?.fields.find((f) => f.name === i.name), f = t.fields.find((x) => x.name === i.name);
            if (o && f) {
                if (i.attribute?.includes('type')) {
                    checkColumn(t, i.name!);
                    const a = NUMERIC_TIGHTER[o.type.name], b = NUMERIC_TIGHTER[f.type.name];
                    const shorter = o.characterMaximumLength && f.characterMaximumLength && Number(f.characterMaximumLength) < Number(o.characterMaximumLength);
                    const lessScale = o.scale != null && ((f.scale != null && f.scale < o.scale) || /int/i.test(f.type.name));
                    if ((a && b && b < a) || shorter || (lessScale && (o.scale ?? 0) > 0))
                        add({ level: 'future', severity: 'high', table: i.table, column: i.name, action: 'undo', title: `${i.table}.${i.name} got narrower`, detail: `${typeText(o)} → ${typeText(f)}.`, consequence: 'Values that no longer fit are cut or rejected. Undoing it later will not bring back what was cut.', suggestion: 'Check the largest live value first, or keep the wider type.' });
                }
                if (o.nullable && !f.nullable)
                    add({ level: 'future', severity: 'medium', table: i.table, column: i.name, action: 'improve', title: `${i.table}.${i.name} is now required`, detail: 'It allowed empty values before.', consequence: 'The migration fails on live data if any row is empty, and any code path that skips this field starts to error.', suggestion: 'Fill empty rows in the same migration, before the change.' });
                if (o.unique && !f.unique)
                    add({ level: 'business', severity: 'medium', table: i.table, column: i.name, action: 'undo', title: `${i.table}.${i.name} can now repeat`, detail: 'The unique rule was removed.', consequence: 'Duplicates can enter, and adding the rule back will then fail.', suggestion: 'Confirm duplicates are allowed here.' });
            }
        }
        if (i.kind === 'column.changed' && i.attribute === 'fk rule' && /ON DELETE CASCADE/i.test(i.after ?? ''))
            add({ level: 'future', severity: 'high', table: i.table, column: i.name, action: 'undo', title: `Deleting a parent now deletes ${i.table} rows`, detail: i.after!, consequence: 'One delete can silently remove history such as bills or stock entries.', suggestion: 'Use RESTRICT for business records.' });
        if (i.kind === 'column.removed') {
            const twin = items.find((x) => x.kind === 'column.added' && x.table === i.table && x.after?.split(' ').slice(1, 2).join() === i.before?.split(' ').slice(1, 2).join());
            const used = usages(i.table, i.name);
            if (used.length)
                add({ level: 'technical', severity: 'critical', table: i.table, column: i.name, action: 'undo', title: `Code still uses ${i.table}.${i.name}`, detail: `The column is gone, but these files mention it: ${list(used)}.`, consequence: 'Those screens or APIs fail when they run.', suggestion: 'Update those files, or bring the column back.' });
            if (twin)
                add({ level: 'structural', severity: 'high', table: i.table, column: i.name, action: 'redo', title: `${i.name} → ${twin.name} looks like a rename done as drop + add`, detail: `Both have the same type (${i.before?.split(' ')[1]}).`, consequence: `Old values of ${i.name} are lost instead of moving to ${twin.name}.`, suggestion: `Use a real rename (renameColumn / RENAME COLUMN).` });
            else if (rows > 0)
                add({ level: 'future', severity: 'high', table: i.table, column: i.name, action: 'undo', title: `${i.table}.${i.name} was dropped with data in the table`, detail: `The table had about ${rows} rows.`, consequence: 'Undo can restore the column, but not its values.', suggestion: 'Take a backup before this reaches production, or stop using the column first and drop it in a later release.' });
        }
        if (i.kind === 'table.removed') {
            const used = usages(i.table);
            if (rows > 0) add({ level: 'future', severity: 'critical', table: i.table, action: 'undo', title: `${i.table} was dropped with about ${rows} rows`, detail: 'Undo can restore the table, but not the rows.', consequence: 'Permanent data loss if the same migration runs on production.', suggestion: 'Rename it to an archive table first, and drop it later.' });
            if (used.length) add({ level: 'technical', severity: 'critical', table: i.table, action: 'undo', title: `Code still uses ${i.table}`, detail: `The table is gone, but these files mention it: ${list(used)}.`, consequence: 'Those features fail when they run.', suggestion: 'Update those files, or bring the table back.' });
        }
        if (i.kind === 'fk.removed' && tables.get(i.table)?.fields.some((f) => f.name === i.name))
            add({ level: 'structural', severity: 'high', table: i.table, column: i.name, action: 'undo', title: `${i.table}.${i.name} lost its link to ${i.before}`, detail: 'The column stayed, but the foreign key is gone.', consequence: 'Orphan rows can appear without any error.', suggestion: 'Restore the foreign key unless it was removed on purpose.' });
    }
    // Unique rules in a multi-tenant schema, for new tables and new indexes.
    if (tenant)
        for (const t of tables.values()) {
            const T = tname(t);
            const tf = t.fields.find((f) => f.name === tenant);
            if (!tf || t.isView) continue;
            for (const ix of t.indexes) {
                if (!ix.unique || ix.isPrimaryKey || ix.fieldIds.includes(tf.id)) continue;
                const isNew = newTables.has(T) || items.some((i) => i.table === T && i.name === ix.name && i.kind.startsWith('index.'));
                const names = ix.fieldIds.map((x) => t.fields.find((f) => f.id === x)?.name ?? '?');
                if (!isNew || names.some((x) => /^(uuid|ulid|token|slug_hash)$/.test(x))) continue;
                add({ level: 'business', severity: 'high', table: T, column: names[0], action: 'redo', title: `${T}: ${names.join(' + ')} must be unique across all businesses`, detail: `The unique index leaves out ${tenant}.`, consequence: `Two businesses cannot use the same ${names.join(' + ')}, and the error tells one that the other has it.`, suggestion: `Make it unique on (${tenant}, ${names.join(', ')}).` });
            }
        }
    // Duplicate indexes on touched tables.
    for (const T of new Set(items.filter((i) => i.kind === 'index.added' || i.kind === 'table.added').map((i) => i.table))) {
        const seen = new Map<string, string>();
        for (const ix of tables.get(T)?.indexes ?? []) {
            const k = ix.fieldIds.join();
            if (seen.has(k)) add({ level: 'technical', severity: 'low', table: T, action: 'improve', title: `${T} has two indexes on the same columns`, detail: `${seen.get(k)} and ${ix.name}.`, consequence: 'Slower writes with no benefit.', suggestion: 'Drop one.' });
            seen.set(k, ix.name);
        }
    }
    const rank = { critical: 0, high: 1, medium: 2, low: 3 };
    return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}
