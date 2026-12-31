import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getPostgresQuery } from '@/lib/data/import-metadata/scripts/postgres-script';
import { getMySQLQuery } from '@/lib/data/import-metadata/scripts/mysql-script';
import { mariaDBQuery } from '@/lib/data/import-metadata/scripts/maria-script';
import { getSQLiteQuery } from '@/lib/data/import-metadata/scripts/sqlite-script';
import { DatabaseType } from '@/lib/domain/database-type';
import type { DatabaseMetadata } from '@/lib/data/import-metadata/metadata-types/database-metadata';
import pg from 'pg';
import mysql from 'mysql2/promise';

export type Engine = 'postgresql' | 'mysql' | 'sqlite';
export interface Target {
    engine: Engine;
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database: string;
    ssl?: boolean;
    origin: string; // where the settings came from, never the secret itself
    envFile?: string;
    envVar?: string;
}

const SKIP = new Set(['node_modules', 'vendor', '.git', 'dist', 'build', '.next', 'storage', '.schemawatch', '.claude']);

export function parseEnv(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
        if (!m) continue;
        let v = m[2].trim();
        const q = /^(["'])(.*?)\1/.exec(v);
        if (q) v = q[2];
        else v = v.replace(/\s+#.*$/, '').trim();
        out[m[1]] = v.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, k) => out[k] ?? '');
    }
    return out;
}

const engineOf = (s?: string): Engine | undefined => {
    const v = (s ?? '').toLowerCase();
    if (/^(pgsql|postgres|postgresql)/.test(v)) return 'postgresql';
    if (/^(mysql|mariadb)/.test(v)) return 'mysql';
    if (/^(sqlite|file)/.test(v)) return 'sqlite';
    return undefined;
};

export function targetFromUrl(url: string, origin: string, baseDir: string): Target | undefined {
    // SQLAlchemy and friends name the driver in the scheme: postgresql+asyncpg://, mysql+pymysql://, sqlite+aiosqlite:///
    url = url.trim().replace(/^([a-z][a-z0-9]*)\+[a-z0-9_]+:/i, '$1:');
    const engine = engineOf(url);
    if (!engine) return undefined;
    if (engine === 'sqlite') {
        // sqlite:///app.db is relative (SQLAlchemy), sqlite:////abs/app.db and sqlite:///C:/app.db are absolute.
        const p = url.replace(/^sqlite:\/\/\//i, '').replace(/^(sqlite|file):(\/\/)?/i, '').replace(/\?.*$/, '');
        return { engine, database: path.resolve(baseDir, p), origin };
    }
    let u: URL;
    try {
        u = new URL(url);
    } catch {
        return undefined;
    }
    return {
        engine,
        host: u.hostname.replace(/^\[|\]$/g, ''),
        port: u.port ? Number(u.port) : undefined,
        user: decodeURIComponent(u.username),
        password: decodeURIComponent(u.password),
        database: decodeURIComponent(u.pathname.slice(1)),
        ssl: /(sslmode|ssl)=(require|verify|true)/i.test(u.search),
        origin,
    };
}

/** DATABASE_URL, DB_URL, POSTGRES_URL, and prefixed names such as MCP_HUB_DATABASE_URL or APP_DB_DSN. */
const URL_KEY = /(^|_)(DATABASE|DB|POSTGRES|POSTGRESQL|PG|MYSQL|MARIADB|SQLITE)_(URL|URI|DSN)$/i;
const SIDE_KEY = /(^|_)(TEST|TESTING|SHADOW)_/i;

function targetsFromEnv(env: Record<string, string>, file: string, root: string): Target[] {
    const dir = path.dirname(file);
    const rel = path.relative(root, file) || '.env';
    const out: Target[] = [];
    for (const [key, value] of Object.entries(env)) {
        if (!URL_KEY.test(key) || !value) continue;
        const t = targetFromUrl(value, rel, dir);
        if (t) out.push({ ...t, envFile: rel, envVar: key });
    }
    const main = out.filter((t) => !SIDE_KEY.test(t.envVar!));
    if (main.length) return main; // a test or shadow database is only offered when it is all there is
    if (out.length) return out;
    const engine = engineOf(env.DB_CONNECTION || env.DB_ENGINE || env.DB_DRIVER || env.DB_DIALECT);
    if (!engine) return [];
    if (engine === 'sqlite') {
        const p = env.DB_DATABASE || 'database/database.sqlite';
        return [{ engine, database: path.resolve(dir, p), origin: rel, envFile: rel }];
    }
    const database = env.DB_DATABASE || env.DB_NAME;
    if (!database) return [];
    return [{
        engine,
        host: env.DB_HOST || '127.0.0.1',
        port: env.DB_PORT ? Number(env.DB_PORT) : undefined,
        user: env.DB_USERNAME || env.DB_USER,
        password: env.DB_PASSWORD || env.DB_PASS || '',
        database,
        origin: rel,
        envFile: rel,
    }];
}

/** Finds database settings in the project's own .env files (root and two levels down). */
export function detectTargets(root: string): Target[] {
    const found: Target[] = [];
    const visit = (dir: string, depth: number) => {
        let entries: fs.Dirent[] = [];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const name of ['.env', '.env.local', '.env.development']) {
            if (!entries.some((e) => e.name === name && !e.isDirectory())) continue;
            const file = path.join(dir, name);
            try {
                for (const t of targetsFromEnv(parseEnv(fs.readFileSync(file, 'utf8')), file, root))
                    if (!found.some((f) => label(f) === label(t))) found.push(t);
            } catch {
                /* unreadable file */
            }
        }
        if (depth >= 2) return;
        for (const e of entries)
            if (e.isDirectory() && !SKIP.has(e.name) && !e.name.startsWith('.')) visit(path.join(dir, e.name), depth + 1);
    };
    visit(root, 0);
    return found;
}

/** Safe to show to people and models: no user name or password. */
export const label = (t: Target): string =>
    t.engine === 'sqlite' ? `sqlite: ${path.basename(t.database)}` : `${t.engine}: ${t.database} @ ${t.host}${t.port ? ':' + t.port : ''}`;

/** Local addresses and bare Docker service names. Anything else needs the user's explicit yes. */
export const isLocal = (t: Target): boolean =>
    t.engine === 'sqlite' || !t.host || /^(localhost|127\.\d+\.\d+\.\d+|::1|host\.docker\.internal)$/.test(t.host) || /^[a-z0-9_-]+$/i.test(t.host);

const scrub = (e: unknown, t: Target) => {
    let m = e instanceof Error ? e.message || (e as { code?: string }).code || e.name : String(e);
    if (t.password) m = m.split(t.password).join('***');
    return m;
};

async function withDockerFallback<T>(t: Target, run: (host: string) => Promise<T>): Promise<T> {
    try {
        return await run(t.host!);
    } catch (e) {
        const code = (e as { code?: string }).code;
        // "DB_HOST=mysql" only resolves inside Docker; from the host the port is published on localhost.
        if ((code === 'ENOTFOUND' || code === 'EAI_AGAIN') && !t.host!.includes('.') && t.host !== 'localhost') return run('127.0.0.1');
        throw e;
    }
}

/** Runs ChartDB's own metadata query over a read-only session. */
export async function introspect(t: Target): Promise<{ type: DatabaseType; metadata: DatabaseMetadata }> {
    try {
        if (t.engine === 'postgresql') return await withDockerFallback(t, (h) => introspectPg(t, h));
        if (t.engine === 'mysql') return await withDockerFallback(t, (h) => introspectMysql(t, h));
        return introspectSqlite(t);
    } catch (e) {
        throw new Error(`Could not read ${label(t)}: ${scrub(e, t)}`);
    }
}

async function introspectPg(t: Target, host: string) {
    const client = new pg.Client({
        host,
        port: t.port ?? 5432,
        user: t.user,
        password: t.password,
        database: t.database,
        ssl: t.ssl ? true : undefined,
        connectionTimeoutMillis: 5000,
        statement_timeout: 20000,
        options: '-c default_transaction_read_only=on',
        application_name: 'schemawatch',
    });
    client.on('error', () => {});
    await client.connect();
    try {
        const res = await client.query(getPostgresQuery());
        return { type: DatabaseType.POSTGRESQL, metadata: JSON.parse(res.rows[0].metadata_json_to_import) as DatabaseMetadata };
    } finally {
        await client.end().catch(() => {});
    }
}

/**
 * ChartDB's query is meant to be pasted in by an admin. It reads index sizes from a system table that
 * an app's own user cannot see, and loses an index whose cardinality is still NULL. We need neither value.
 */
const forAppUser = (sql: string) =>
    sql
        .replace(/\(\s*SELECT\s+(?:IFNULL\()?SUM\(stat_value \* @@innodb_page_size\)[^()]*\)?[^()]*?FROM mysql\.innodb_index_stats[\s\S]*?database_name = [\w.`]+\s*\)/gi, '(-1)')
        .replace(/\b(idx|indexes)\.cardinality\b(?=,)/g, 'IFNULL($1.cardinality, 0)');

async function introspectMysql(t: Target, host: string) {
    const conn = await mysql.createConnection({
        host,
        port: t.port ?? 3306,
        user: t.user,
        password: t.password,
        database: t.database,
        connectTimeout: 5000,
        // MySQL 8's default login needs the server's key. Safe to accept over loopback only; elsewhere use TLS.
        ...(/^(localhost|127\.\d+\.\d+\.\d+|::1)$/.test(host) ? { allowPublicKeyRetrieval: true } : {}),
        multipleStatements: true,
        ssl: t.ssl ? {} : undefined,
    });
    try {
        await conn.query('SET SESSION TRANSACTION READ ONLY');
        const [v] = (await conn.query('SELECT VERSION() AS v')) as unknown as [{ v: string }[]];
        const maria = /mariadb/i.test(v[0].v);
        const [out] = await conn.query({ sql: forAppUser(maria ? mariaDBQuery : getMySQLQuery()), rowsAsArray: true });
        const text = lastCell(out);
        return { type: maria ? DatabaseType.MARIADB : DatabaseType.MYSQL, metadata: JSON.parse(text) as DatabaseMetadata };
    } finally {
        await conn.end().catch(() => {});
    }
}

const lastCell = (rows: unknown): string => {
    let v: unknown = rows;
    while (Array.isArray(v)) v = [...v].reverse().find((x) => typeof x === 'string' || (Array.isArray(x) && x.length)) as unknown;
    return typeof v === 'string' ? v : JSON.stringify(v);
};

function introspectSqlite(t: Target) {
    if (!fs.existsSync(t.database)) throw new Error('database file not found');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(t.database, { readOnly: true });
    try {
        const row = db.prepare(getSQLiteQuery().replace(/;\s*$/, '')).get() as Record<string, string>;
        const metadata = JSON.parse(Object.values(row)[0]) as DatabaseMetadata;
        return { type: DatabaseType.SQLITE, metadata };
    } finally {
        db.close();
    }
}
