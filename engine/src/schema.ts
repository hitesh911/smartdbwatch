import crypto from 'node:crypto';
import { loadFromDatabaseMetadata } from '@/lib/data/import-metadata/import';
import { generateDiff } from '@/lib/domain/diff/diff-check/diff-check';
import type { DatabaseMetadata } from '@/lib/data/import-metadata/metadata-types/database-metadata';
import type { DatabaseType } from '@/lib/domain/database-type';
import type { Diagram } from '@/lib/domain/diagram';
import type { DBTable } from '@/lib/domain/db-table';
import type { DBField } from '@/lib/domain/db-field';
import type { ChangeItem, Snapshot, UndoPlan } from './types';

const hid = (...p: string[]) => crypto.createHash('sha1').update(p.join('\u0000')).digest('hex').slice(0, 24);
export const tname = (t: { name: string; schema?: string | null }) =>
    t.schema && !['public', 'main'].includes(t.schema) ? `${t.schema}.${t.name}` : t.name;

export function typeText(f: DBField): string {
    const n = f.type.name;
    const p = f.characterMaximumLength ? `(${f.characterMaximumLength})` : f.precision != null ? `(${f.precision}${f.scale != null ? ',' + f.scale : ''})` : '';
    // Integer precision is storage detail, not something a person wrote.
    return n + (/int|serial|float|double|real|bool|date|time/i.test(n) && !f.characterMaximumLength ? '' : p) + (f.isArray ? '[]' : '');
}
export const columnText = (f: DBField) =>
    `${f.name} ${typeText(f)}${f.primaryKey ? ' PK' : ''}${f.nullable ? '' : ' NOT NULL'}${f.unique && !f.primaryKey ? ' UNIQUE' : ''}${f.default ? ` DEFAULT ${f.default}` : ''}`;

/**
 * ChartDB gives every object a random id. Re-key them by name, so that the same
 * table keeps its id (and its place on the canvas) from one snapshot to the next.
 */
function stabilise(d: Diagram, projectId: string): Diagram {
    const map = new Map<string, string>();
    for (const t of d.tables ?? []) {
        const key = `${t.schema ?? ''}.${t.name}`;
        map.set(t.id, 't' + hid(key));
        for (const f of t.fields) map.set(f.id, 'f' + hid(key, f.name));
    }
    const m = (id: string) => map.get(id) ?? id;
    const tables = (d.tables ?? []).map((t) => {
        const id = m(t.id);
        return {
            ...t,
            id,
            createdAt: 0,
            fields: t.fields.map((f) => ({ ...f, id: m(f.id), createdAt: 0, default: /^null$/i.test(f.default ?? '') ? null : f.default })),
            indexes: t.indexes.map((i) => ({ ...i, id: 'i' + hid(id, i.isPrimaryKey ? '#pk' : i.name), createdAt: 0, fieldIds: i.fieldIds.map(m) })),
            checkConstraints: (t.checkConstraints ?? []).map((c) => ({ ...c, id: 'c' + hid(id, c.expression), createdAt: 0 })),
        } as DBTable;
    });
    const seen = new Set<string>();
    const relationships = (d.relationships ?? [])
        .map((r) => {
            const s = m(r.sourceTableId), sf = m(r.sourceFieldId), t = m(r.targetTableId), tf = m(r.targetFieldId);
            return { ...r, id: 'r' + hid(s, sf, t, tf), sourceTableId: s, sourceFieldId: sf, targetTableId: t, targetFieldId: tf, createdAt: 0 };
        })
        .filter((r) => !seen.has(r.id) && seen.add(r.id));
    const dependencies = (d.dependencies ?? []).map((x) => ({ ...x, id: 'd' + hid(m(x.tableId), m(x.dependentTableId)), tableId: m(x.tableId), dependentTableId: m(x.dependentTableId), createdAt: 0 }));
    const customTypes = (d.customTypes ?? []).map((x) => ({ ...x, id: 'y' + hid(x.schema ?? '', x.name) }));
    return { ...d, id: projectId, tables, relationships, dependencies, customTypes, areas: [], notes: [] };
}

export async function toSnapshot(p: { type: DatabaseType; metadata: DatabaseMetadata; projectId: string; name: string; ignore: string[]; id: string }): Promise<Snapshot> {
    let md = p.metadata;
    // In MySQL a "schema" is the database itself, so naming it on every table says nothing.
    if (/mysql|mariadb/.test(p.type)) {
        const flat = <T extends { schema: string }>(x: T[] | undefined) => (x ?? []).map((r) => ({ ...r, schema: '' }));
        md = { ...md, tables: flat(md.tables), columns: flat(md.columns), indexes: flat(md.indexes), pk_info: flat(md.pk_info), fk_info: flat(md.fk_info).map((r) => ({ ...r, reference_schema: '' })), views: flat(md.views), check_constraints: flat(md.check_constraints) };
    }
    const skip = (t: string) => p.ignore.includes(t);
    const filtered: DatabaseMetadata = {
        ...md,
        tables: md.tables.filter((t) => !skip(t.table)),
        columns: md.columns.filter((t) => !skip(t.table)),
        indexes: md.indexes.filter((t) => !skip(t.table)),
        pk_info: md.pk_info.filter((t) => !skip(t.table)),
        fk_info: md.fk_info.filter((t) => !skip(t.table) && !skip(t.reference_table)),
    };
    const raw = await loadFromDatabaseMetadata({ databaseType: p.type, databaseMetadata: filtered });
    const diagram = { ...stabilise(raw, p.projectId), name: p.name };
    const rows: Record<string, number> = {};
    for (const t of filtered.tables) rows[tname({ name: t.table, schema: t.schema })] = Number(t.rows) || 0;
    const fkRules: Record<string, string> = {};
    for (const fk of filtered.fk_info) {
        const col = `${tname({ name: fk.table, schema: fk.schema })}.${fk.column}`;
        fkRules[col] = fk.fk_def ?? '';
    }
    return { id: p.id, at: new Date().toISOString(), fingerprint: fingerprint(diagram, fkRules), diagram, meta: { rows, fkRules } };
}

export function fingerprint(d: Diagram, fkRules: Record<string, string> = {}): string {
    const canon = (d.tables ?? [])
        .map((t) => [
            t.id,
            t.isView,
            t.fields.map((f) => [f.id, columnText(f), f.increment ?? false]).sort(),
            t.indexes.map((i) => [i.id, i.unique, i.fieldIds]).sort(),
            (t.checkConstraints ?? []).map((c) => c.expression).sort(),
        ])
        .sort();
    return hid(JSON.stringify([canon, (d.relationships ?? []).map((r) => r.id).sort(), Object.entries(fkRules).sort()]));
}

export function diffItems(a: Snapshot, b: Snapshot): ChangeItem[] {
    const { diffMap } = generateDiff({
        diagram: a.diagram,
        newDiagram: b.diagram,
        options: { attributes: { tables: ['name'], fields: ['name', 'type', 'nullable', 'unique', 'primaryKey', 'characterMaximumLength', 'precision', 'scale', 'isArray', 'increment'] } },
    });
    const before = new Map((a.diagram.tables ?? []).map((t) => [t.id, t]));
    const after = new Map((b.diagram.tables ?? []).map((t) => [t.id, t]));
    const tn = (id: string) => tname(after.get(id) ?? before.get(id) ?? { name: '?' });
    const col = (t: DBTable | undefined, id: string) => t?.fields.find((f) => f.id === id);
    const cols = (t: DBTable | undefined, ids: string[]) => ids.map((i) => col(t, i)?.name ?? '?').join(', ');
    const items: ChangeItem[] = [];
    const touched = new Set<string>();

    for (const d of diffMap.values()) {
        if (d.object === 'table' && d.type === 'added') {
            const t = after.get(d.tableAdded.id)!;
            items.push({ kind: 'table.added', table: tname(t), after: t.fields.map(columnText).join('\n'), text: `New ${t.isView ? 'view' : 'table'} ${tname(t)} (${t.fields.length} columns)` });
        } else if (d.object === 'table' && d.type === 'removed') {
            const t = before.get(d.tableId)!;
            items.push({ kind: 'table.removed', table: tname(t), before: t.fields.map(columnText).join('\n'), text: `Dropped ${t.isView ? 'view' : 'table'} ${tname(t)}` });
        } else if (d.object === 'field' && d.type === 'added') {
            const f = col(after.get(d.tableId), d.newField.id)!;
            items.push({ kind: 'column.added', table: tn(d.tableId), name: f.name, after: columnText(f), text: `${tn(d.tableId)}: added ${columnText(f)}` });
        } else if (d.object === 'field' && d.type === 'removed') {
            const f = col(before.get(d.tableId), d.fieldId)!;
            items.push({ kind: 'column.removed', table: tn(d.tableId), name: f.name, before: columnText(f), text: `${tn(d.tableId)}: dropped ${columnText(f)}` });
        } else if (d.object === 'field' && d.type === 'changed') {
            touched.add(`${d.tableId}|${d.newFieldId ?? d.fieldId}`);
        } else if (d.object === 'index') {
            const t = d.tableId;
            if (d.type === 'added') {
                const i = after.get(t)?.indexes.find((x) => x.id === d.newIndex.id);
                if (i && !i.isPrimaryKey) items.push({ kind: 'index.added', table: tn(t), name: i.name, after: `${i.unique ? 'UNIQUE ' : ''}(${cols(after.get(t), i.fieldIds)})`, text: `${tn(t)}: added ${i.unique ? 'unique ' : ''}index on (${cols(after.get(t), i.fieldIds)})` });
            } else if (d.type === 'removed') {
                const i = before.get(t)?.indexes.find((x) => x.id === d.indexId);
                if (i && !i.isPrimaryKey) items.push({ kind: 'index.removed', table: tn(t), name: i.name, before: `${i.unique ? 'UNIQUE ' : ''}(${cols(before.get(t), i.fieldIds)})`, text: `${tn(t)}: dropped ${i.unique ? 'unique ' : ''}index on (${cols(before.get(t), i.fieldIds)})` });
            } else if (d.attribute === 'fieldIds' || d.attribute === 'unique') {
                const i = after.get(t)?.indexes.find((x) => x.id === (d.newIndexId ?? d.indexId));
                if (i && !i.isPrimaryKey) items.push({ kind: 'index.changed', table: tn(t), name: i.name, attribute: d.attribute, text: `${tn(t)}: index ${i.name} changed (${d.attribute === 'unique' ? 'uniqueness' : 'columns'})` });
            }
        } else if (d.object === 'relationship' && d.type !== 'changed') {
            const src = d.type === 'added' ? b : a;
            const id = d.type === 'added' ? d.newRelationship.id : d.relationshipId;
            const r = src.diagram.relationships!.find((x) => x.id === id)!;
            const e = fkEnds(src.diagram, r.id);
            items.push({ kind: d.type === 'added' ? 'fk.added' : 'fk.removed', table: e.table, name: e.column, [d.type === 'added' ? 'after' : 'before']: `${e.refTable}.${e.refColumn}`, text: `${d.type === 'added' ? 'New' : 'Dropped'} link ${e.table}.${e.column} → ${e.refTable}.${e.refColumn}` });
        } else if (d.object === 'checkConstraint' && d.type !== 'changed') {
            const added = d.type === 'added';
            const c = (added ? after : before).get(d.tableId)?.checkConstraints?.find((x) => x.id === (added ? d.newCheckConstraint.id : d.checkConstraintId));
            if (c) items.push({ kind: added ? 'check.added' : 'check.removed', table: tn(d.tableId), name: c.expression, text: `${tn(d.tableId)}: ${added ? 'added' : 'dropped'} check ${c.expression}` });
        }
    }
    // ChartDB's diff has no notion of defaults, so compare those here.
    for (const [id, t] of after)
        for (const f of t.fields) {
            const o = col(before.get(id), f.id);
            if (o && (o.default ?? '') !== (f.default ?? '')) touched.add(`${id}|${f.id}`);
        }
    for (const k of touched) {
        const [tid, fid] = k.split('|');
        const o = col(before.get(tid), fid), n = col(after.get(tid), fid);
        if (!o || !n || columnText(o) === columnText(n)) continue;
        items.push({ kind: 'column.changed', table: tn(tid), name: n.name, attribute: changedAttrs(o, n), before: columnText(o), after: columnText(n), text: `${tn(tid)}.${n.name}: ${columnText(o).slice(o.name.length + 1)} → ${columnText(n).slice(n.name.length + 1)}` });
    }
    // Same link, different ON DELETE / ON UPDATE behaviour.
    for (const [c, def] of Object.entries(b.meta.fkRules))
        if (a.meta.fkRules[c] && a.meta.fkRules[c] !== def) {
            const [table, name] = [c.slice(0, c.lastIndexOf('.')), c.slice(c.lastIndexOf('.') + 1)];
            if (!items.some((i) => i.kind.startsWith('fk.') && i.table === table && i.name === name))
                items.push({ kind: 'column.changed', table, name, attribute: 'fk rule', before: a.meta.fkRules[c], after: def, text: `${c}: link rule changed to ${def}` });
        }
    const order = ['table.removed', 'column.removed', 'table.added', 'column.added', 'column.changed'];
    return items.sort((x, y) => ((order.indexOf(x.kind) + 99) % 99) - ((order.indexOf(y.kind) + 99) % 99) || x.table.localeCompare(y.table));
}

const changedAttrs = (o: DBField, n: DBField) =>
    [typeText(o) !== typeText(n) && 'type', o.nullable !== n.nullable && 'nullable', o.unique !== n.unique && 'unique', o.primaryKey !== n.primaryKey && 'primary key', (o.default ?? '') !== (n.default ?? '') && 'default'].filter(Boolean).join(', ');

export function fkEnds(d: Diagram, relId: string) {
    const r = d.relationships!.find((x) => x.id === relId)!;
    // ChartDB: "source" is the referenced (parent) side, "target" is the table holding the foreign key.
    const parent = d.tables!.find((t) => t.id === r.sourceTableId)!, child = d.tables!.find((x) => x.id === r.targetTableId)!;
    const pf = parent.fields.find((f) => f.id === r.sourceFieldId)!, cf = child.fields.find((f) => f.id === r.targetFieldId)!;
    return { table: tname(child), column: cf?.name, refTable: tname(parent), refColumn: pf?.name, sourceField: cf, targetField: pf };
}

/** Compact, readable schema text for the agent and the reviewer. */
export function describe(s: Snapshot, only?: string[]): string {
    const links = (s.diagram.relationships ?? []).map((r) => fkEnds(s.diagram, r.id));
    return (s.diagram.tables ?? [])
        .filter((t) => !only || only.includes(tname(t)))
        .map((t) => {
            const n = tname(t);
            const fks = links.filter((l) => l.table === n);
            const lines = t.fields.map((f) => {
                const l = fks.find((x) => x.column === f.name);
                const rule = l && /ON (DELETE|UPDATE).*/i.exec(s.meta.fkRules[`${n}.${f.name}`] ?? '')?.[0];
                return `  ${columnText(f)}${l ? ` -> ${l.refTable}.${l.refColumn}${rule ? ` [${rule}]` : ''}` : ''}`;
            });
            const idx = t.indexes.filter((i) => !i.isPrimaryKey).map((i) => `  ${i.unique ? 'unique' : 'index'}(${i.fieldIds.map((x) => t.fields.find((f) => f.id === x)?.name).join(', ')})`);
            const rows = s.meta.rows[n];
            return `${t.isView ? 'view' : 'table'} ${n}${rows > 0 ? `  ~${rows} rows` : ''}\n${[...lines, ...idx].join('\n')}`;
        })
        .join('\n\n');
}

/** One line per table: column count, rows, and what it links to. About a tenth of describe() on a large schema. */
export function tableIndex(s: Snapshot, only?: string[], max = Infinity): string {
    const refs = new Map<string, Set<string>>();
    for (const r of s.diagram.relationships ?? []) {
        const e = fkEnds(s.diagram, r.id);
        if (!refs.has(e.table)) refs.set(e.table, new Set());
        refs.get(e.table)!.add(e.refTable);
    }
    const list = (s.diagram.tables ?? []).filter((t) => !only || only.includes(tname(t)));
    const lines = list.slice(0, max).map((t) => {
        const n = tname(t), rows = s.meta.rows[n], to = refs.get(n);
        return `${t.isView ? 'view ' : ''}${n} (${t.fields.length}${rows > 0 ? `, ~${rows} rows` : ''})${to ? ` -> ${[...to].join(', ')}` : ''}`;
    });
    if (list.length > max) lines.push(`...and ${list.length - max} more`);
    return lines.join('\n');
}

/** Tables whose name, or one of whose columns, contains the text. */
export function searchTables(s: Snapshot, text: string): string[] {
    const q = text.toLowerCase();
    return (s.diagram.tables ?? []).filter((t) => tname(t).toLowerCase().includes(q) || t.fields.some((f) => f.name.toLowerCase().includes(q))).map(tname);
}

export function neighbours(s: Snapshot, tables: string[]): string[] {
    const out = new Set(tables);
    for (const r of s.diagram.relationships ?? []) {
        const e = fkEnds(s.diagram, r.id);
        if (tables.includes(e.table)) out.add(e.refTable);
        if (tables.includes(e.refTable)) out.add(e.table);
    }
    return [...out];
}

/** Inverse SQL for a change. A starting point for a rollback migration; never run by this tool. */
export function undoPlan(items: ChangeItem[], a: Snapshot, b: Snapshot, engine: string): UndoPlan {
    const my = /mysql|maria/.test(engine);
    const q = (s: string) => s.split('.').map((x) => (my ? `\`${x}\`` : `"${x}"`)).join('.');
    const ddl = (f: DBField) => `${q(f.name)} ${typeText(f)}${f.nullable ? '' : ' NOT NULL'}${f.default ? ` DEFAULT ${f.default}` : ''}`;
    const find = (s: Snapshot, t: string) => s.diagram.tables!.find((x) => tname(x) === t);
    const sql: string[] = [], dataLoss: string[] = [];
    const dropped = new Set(items.filter((i) => i.kind === 'table.added').map((i) => i.table));
    for (const i of items) {
        if (dropped.has(i.table) && i.kind !== 'table.added') continue;
        const T = q(i.table), N = i.name ? q(i.name) : '';
        const old = find(a, i.table)?.fields.find((f) => f.name === i.name);
        if (i.kind === 'table.added') {
            sql.push(`DROP TABLE ${T};`);
            if (b.meta.rows[i.table]) dataLoss.push(`Dropping ${i.table} deletes about ${b.meta.rows[i.table]} rows added since.`);
        } else if (i.kind === 'table.removed') {
            const t = find(a, i.table)!;
            const pk = t.fields.filter((f) => f.primaryKey).map((f) => q(f.name));
            sql.push(`CREATE TABLE ${T} (\n  ${[...t.fields.map(ddl), ...(pk.length ? [`PRIMARY KEY (${pk.join(', ')})`] : [])].join(',\n  ')}\n);`);
            dataLoss.push(`${i.table} comes back empty: its ${a.meta.rows[i.table] || 0} rows (approx.) need a backup.`);
        } else if (i.kind === 'column.added') {
            sql.push(`ALTER TABLE ${T} DROP COLUMN ${N};`);
        } else if (i.kind === 'column.removed' && old) {
            sql.push(`ALTER TABLE ${T} ADD COLUMN ${ddl(old)};`);
            if (a.meta.rows[i.table]) dataLoss.push(`${i.table}.${i.name} comes back empty: old values need a backup.`);
        } else if (i.kind === 'column.changed' && old && i.attribute !== 'fk rule') {
            if (my) sql.push(`ALTER TABLE ${T} MODIFY COLUMN ${ddl(old)};`);
            else {
                if (i.attribute?.includes('type')) sql.push(`ALTER TABLE ${T} ALTER COLUMN ${N} TYPE ${typeText(old)} USING ${N}::${typeText(old)};`);
                if (i.attribute?.includes('nullable')) sql.push(`ALTER TABLE ${T} ALTER COLUMN ${N} ${old.nullable ? 'DROP' : 'SET'} NOT NULL;`);
                if (i.attribute?.includes('default')) sql.push(`ALTER TABLE ${T} ALTER COLUMN ${N} ${old.default ? `SET DEFAULT ${old.default}` : 'DROP DEFAULT'};`);
            }
        } else if (i.kind === 'index.added') {
            sql.push(my ? `DROP INDEX ${N} ON ${T};` : `DROP INDEX ${N};`);
        } else if (i.kind === 'index.removed') {
            const m = /^(UNIQUE )?\((.*)\)$/.exec(i.before ?? '');
            if (m) sql.push(`CREATE ${m[1] ?? ''}INDEX ${N} ON ${T} (${m[2].split(', ').map(q).join(', ')});`);
        } else if (i.kind === 'fk.removed') {
            const [rt, rc] = [i.before!.slice(0, i.before!.lastIndexOf('.')), i.before!.slice(i.before!.lastIndexOf('.') + 1)];
            sql.push(`ALTER TABLE ${T} ADD FOREIGN KEY (${N}) REFERENCES ${q(rt)} (${q(rc)});`);
        } else if (i.kind === 'fk.added') {
            const r = b.diagram.relationships!.find((x) => { const e = fkEnds(b.diagram, x.id); return e.table === i.table && e.column === i.name; });
            sql.push(`ALTER TABLE ${T} DROP ${my ? 'FOREIGN KEY' : 'CONSTRAINT'} ${q(r?.name ?? '<constraint>')};`);
        }
    }
    // Constraints first, then columns, then tables.
    const rank = (s: string) => (/DROP (CONSTRAINT|FOREIGN)/.test(s) ? 0 : /^DROP INDEX/.test(s) ? 1 : /^CREATE TABLE/.test(s) ? 2 : /ADD FOREIGN/.test(s) ? 9 : /^DROP TABLE/.test(s) ? 5 : 4);
    return { sql: sql.sort((x, y) => rank(x) - rank(y)), dataLoss };
}
