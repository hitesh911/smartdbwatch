// End-to-end check on a throwaway SQLite project: node test.mjs
import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const bin = path.resolve(import.meta.dirname, '../plugin/dist/schemawatch.mjs');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-')));
const env = { ...process.env, CLAUDE_PROJECT_DIR: root, SCHEMAWATCH_NO_OPEN: '1' };
const sw = (args, input = '') => execFileSync('node', ['--no-warnings', bin, ...args], { cwd: root, env, input, encoding: 'utf8' });
const hook = (e, v = {}) => { const o = sw(['hook', e], JSON.stringify(v)); return o ? JSON.parse(o) : null; };
const bash = (command) => ({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command } });
execFileSync('git', ['init', '-q', root]);
fs.mkdirSync(path.join(root, 'app')); fs.mkdirSync(path.join(root, 'migrations'));
fs.writeFileSync(path.join(root, '.env'), 'DB_CONNECTION=sqlite\nDB_DATABASE=app.sqlite\n');
fs.writeFileSync(path.join(root, 'app/Customer.js'), 'db.customers.select("phone")');
const db = new DatabaseSync(path.join(root, 'app.sqlite'));
db.exec('create table customers(id integer primary key, name text not null, phone text)');
try {
    assert.equal(hook('start'), null, 'silent before connecting');
    assert.match(sw(['connect']), /Connected to sqlite: app\.sqlite: 1 tables/);
    assert.match(hook('start').hookSpecificOutput.additionalContext, /SchemaWatch watches this database/);
    assert.equal(hook('post', bash('ls')), null, 'silent when nothing changed');
    db.exec('alter table customers drop column phone; create table bills(id integer primary key, customer_id integer not null references customers(id), total float not null)');
    const msg = hook('post', bash('migrate')).hookSpecificOutput.additionalContext;
    for (const want of [/New table bills/, /Code still uses customers\.phone/, /bills\.total stores money as float/, /db-reviewer/]) assert.match(msg, want);
    const port = JSON.parse(fs.readFileSync(path.join(root, '.schemawatch/daemon.json'))).port;
    const post = (u, b, h = {}) => fetch(`http://127.0.0.1:${port}/api/${u}`, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(b) });
    assert.equal((await post('settings', { enabled: false }, { origin: 'http://evil.example' })).status, 403, 'other sites are refused');
    // Windows used to abort in libuv when a hook exited with sockets still closing (exit 3221226505).
    for (let n = 0; n < 12; n++) {
        const r = spawnSync('node', ['--no-warnings', bin, 'hook', n % 2 ? 'prompt' : 'post'], { cwd: root, env, input: JSON.stringify(bash('ls')), encoding: 'utf8' });
        assert.equal(r.status, 0, `hook exits cleanly: ${r.stderr}`);
    }
    assert.equal(hook('stop').decision, 'block', 'asks for the report and review once');
    assert.equal(hook('stop'), null, 'and does not nag');
    await post('decide', { changeId: 'c0001', action: 'undo' });
    assert.match(hook('prompt').hookSpecificOutput.additionalContext, /UNDONE/);
    db.exec('create index bills_total on bills(total)');
    const low = hook('post', bash('migrate')).hookSpecificOutput.additionalContext;
    assert.match(low, /added index/); assert.doesNotMatch(low, /db-reviewer/, 'a plain index does not cost a reviewer run');
    assert.equal(hook('prompt'), null, 'feedback is delivered once');
    fs.writeFileSync(path.join(root, 'migrations/2_drop.php'), "function up(){ $t->dropColumn('name'); } function down(){ Schema::dropIfExists('x'); }");
    assert.equal(hook('pre', bash('php artisan migrate')).hookSpecificOutput.permissionDecision, 'ask');
    assert.equal(hook('pre', bash('php artisan migrate --pretend')), null);
    assert.equal(hook('pre', bash('php artisan migrate:fresh')).hookSpecificOutput.permissionDecision, 'ask');
} finally {
    sw(['stop']); db.close(); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch (e) { console.warn(`cleanup: ${e.code} ${root}`); }
}

// Found by its value, not its name: an odd variable name with a SQLAlchemy driver in the scheme,
// next to a test database that must not be offered and a secret that must never be returned.
const root2 = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sw-')));
const sw2 = (args) => execFileSync('node', ['--no-warnings', bin, ...args], { cwd: root2, env: { ...process.env, CLAUDE_PROJECT_DIR: root2, SCHEMAWATCH_NO_OPEN: '1' }, encoding: 'utf8' });
execFileSync('git', ['init', '-q', root2]);
fs.writeFileSync(path.join(root2, '.env'), 'HUB_STORE=sqlite+aiosqlite:///./hub.db\nTEST_DATABASE_URL=sqlite:///./test.db\nREDIS_URL=redis://localhost:6379\nHUB_DB_FILE=hub.db\nHUB_SECRET=s3cr3t-value\n');
const db2 = new DatabaseSync(path.join(root2, 'hub.db'));
db2.exec('create table servers(id integer primary key)');
try {
    assert.match(sw2(['connect']), /Connected to sqlite: hub\.db: 1 tables/, 'any variable whose value is an address');
    const api = async (m, u, b) => { const port = JSON.parse(fs.readFileSync(path.join(root2, '.schemawatch/daemon.json'))).port; try { return await (await fetch(`http://127.0.0.1:${port}/api/${u}`, { method: m, headers: b ? { 'content-type': 'application/json' } : {}, body: b && JSON.stringify(b) })).json(); } catch (e) { throw new Error(`${m} /api/${u} on port ${port}: ${e.cause?.code ?? e.message}`); } };
    const list = await api('GET', 'candidates');
    assert.deepEqual(list.databases.map((d) => d.envVar), ['HUB_STORE'], 'the test database is left out');
    assert.ok(list.files[0].variables.includes('HUB_SECRET') && !JSON.stringify(list).includes('s3cr3t'), 'names are listed, values never');
    const byFields = await api('POST', 'connect', { fields: { engine: 'sqlite', database: 'HUB_DB_FILE' } });
    assert.equal(byFields.status, 'connected'); assert.equal(byFields.database, 'sqlite: hub.db', 'separate variables named by the model');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root2, '.schemawatch/config.json'))).connection.fields, { engine: 'sqlite', database: 'HUB_DB_FILE' });
    assert.match((await api('POST', 'connect', { envVar: 'NOPE' })).message, /list_database_settings/, 'a wrong name says what to do');
    assert.match((await api('POST', 'connect', { envFile: '../../outside/.env', envVar: 'HUB_STORE' })).message, /does not give/, 'only the project\'s own .env files are read');
    assert.match(sw2(['connect', '--env-var', 'HUB_STORE']), /Connected to sqlite: hub\.db/, 'the named variable is read from .env');
    // A large schema: a map instead of every column, a search, and audit findings grouped rather than repeated.
    for (let n = 0; n < 35; n++) db2.exec(`create table shop${n}(id integer primary key, total float)`);
    await api('POST', 'check', { source: 'agent' });
    const map = (await api('GET', 'schema')).text;
    assert.match(map, /^36 tables\./); assert.match(map, /\nshop7 \(2\)\n/); assert.doesNotMatch(map, /total float/);
    assert.match((await api('GET', 'schema?search=servers')).text, /table servers/);
    const audit = await api('GET', 'audit'), money = audit.findings.find((g) => /Floating point/.test(g.detail));
    assert.equal(money.count, 35); assert.equal(money.where.length, 13, 'twelve places, then a count');
    assert.equal(money.title, '35 money columns are stored as floating point');

    // The panel's Audit tab: normal-form checks, Fix with a safe path, and a reviewer audit asked for by the user.
    db2.exec(`create table customers(id integer primary key, name text, email text);
        create table orders(id integer primary key, customer_id integer references customers(id), customer_name text, phone1 text, phone2 text, tag_ids text)`);
    await api('POST', 'check', { source: 'agent' });
    const run = await api('POST', 'audit/run', {});
    const find = (re) => run.findings.find((f) => re.test(f.title));
    assert.ok(find(/orders repeats phone in phone1, phone2/), '1NF: numbered columns');
    assert.ok(find(/orders\.tag_ids holds a list/), '1NF: a list in one column');
    assert.ok(find(/orders\.customer_name copies customers\.name/), '3NF: a copied value');
    assert.ok(find(/customers\.email is not unique/), 'natural key');
    const copied = find(/copies customers\.name/);
    assert.ok(copied.path.length >= 2 && copied.tables.includes('orders'));
    await api('POST', 'decide', { changeId: 'audit', findingId: copied.id, action: 'fix', note: 'keep old names on old orders' });
    const fixText = (await api('POST', 'feedback/take', {})).map((f) => f.text).join('\n');
    for (const want of [/Non-breaking path:\n1\./, /keep old names on old orders/, /resolve_finding with changeId "audit"/]) assert.match(fixText, want);
    assert.equal((await api('POST', 'audit/run', {})).findings.find((f) => f.key === copied.key).status, 'sent', 'a re-run keeps what the user decided');
    assert.equal((await api('POST', 'audit/request', {})).request.status, 'waiting');
    assert.match((await api('POST', 'feedback/take', {}))[0].text, /schemawatch:db-reviewer agent with the task "audit"/);
    assert.equal((await api('GET', 'audit/state')).request.status, 'sent', 'the panel sees the request reach the agent');
    const ab = await api('GET', 'brief?id=audit');
    assert.match(ab.instructions, /NORMAL FORMS/); assert.match(ab.schemaMap, /orders \(6\) -> customers/);
    await api('POST', 'review', { changeId: 'audit', verdict: 'approve_with_notes', summary: 'Mostly sound.', findings: [{ level: 'normalization', severity: 'high', title: 'Order totals are stored twice', detail: 'd', tables: ['orders'], path: ['Add', 'Backfill', 'Switch', 'Drop later'] }] });
    const after = await api('GET', 'audit/state');
    assert.equal(after.request, undefined); assert.equal(after.reviewerSummary, 'Mostly sound.');
    const rev = after.findings.find((f) => f.source === 'reviewer');
    assert.equal(rev.path.length, 4); assert.ok(after.findings.some((f) => f.source === 'rules'), 'rule findings stay');
    await api('POST', 'decide', { changeId: 'audit', findingId: rev.id, action: 'resolve', note: 'done' });
    assert.equal((await api('GET', 'audit/state')).findings.find((f) => f.id === rev.id).status, 'resolved');
    // Last: it swaps the daemon on the same port, and fetch's pooled sockets to the old one would then be dead.
    const info = path.join(root2, '.schemawatch/daemon.json'), old = JSON.parse(fs.readFileSync(info));
    fs.writeFileSync(info, JSON.stringify({ ...old, version: '0.0.0' }));
    sw2(['status']);
    assert.notEqual(JSON.parse(fs.readFileSync(info)).pid, old.pid, 'a daemon from an older version is replaced');
    console.log('All checks passed');
} finally {
    sw2(['stop']); db2.close(); try { fs.rmSync(root2, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch (e) { console.warn(`cleanup: ${e.code} ${root2}`); }
}
