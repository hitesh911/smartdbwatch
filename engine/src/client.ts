import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VERSION } from './daemon';

const infoFile = (root: string) => path.join(root, '.schemawatch', 'daemon.json');
export const readInfo = (root: string): { port: number; pid: number; version?: string } | undefined => {
    try { return JSON.parse(fs.readFileSync(infoFile(root), 'utf8')); } catch { return undefined; }
};
export async function call<T = any>(root: string, method: 'GET' | 'POST', url: string, body?: unknown, timeout = 30000): Promise<T> {
    const i = readInfo(root);
    if (!i) throw new Error('SchemaWatch is not running');
    const r = await fetch(`http://127.0.0.1:${i.port}${url}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout) });
    const j = await r.json();
    if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
    return j as T;
}
/** True only when the port answers for this very project. */
export const alive = async (root: string) => {
    try { return (await call(root, 'GET', '/api/state', undefined, 1500)).root === root; } catch { return false; }
};
export async function ensure(root: string): Promise<void> {
    if (await alive(root)) {
        if (readInfo(root)?.version === VERSION) return;
        // A daemon left running by an older version of the plugin: replace it so fixes take effect.
        await call(root, 'POST', '/api/stop', {}, 3000).catch(() => {});
        for (let n = 0; n < 25 && (await alive(root)); n++) await new Promise((r) => setTimeout(r, 200));
    }
    const lock = path.join(root, '.schemawatch', 'start.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    let mine = false;
    try { if (fs.existsSync(lock) && Date.now() - fs.statSync(lock).mtimeMs > 15000) fs.rmSync(lock); fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); mine = true; } catch { /* another session is starting it */ }
    try {
        if (mine) {
            const log = fs.openSync(path.join(root, '.schemawatch', 'daemon.log'), 'w');
            spawn(process.execPath, ['--no-warnings', path.join(path.dirname(fileURLToPath(import.meta.url)), 'schemawatch.mjs'), 'daemon', '--project', root], { detached: true, stdio: ['ignore', log, log], windowsHide: true, cwd: root }).unref();
        }
        for (let n = 0; n < 60; n++) { await new Promise((r) => setTimeout(r, 200)); if (await alive(root)) return; }
        throw new Error('SchemaWatch did not start. See .schemawatch/daemon.log');
    } finally { if (mine) fs.rmSync(lock, { force: true }); }
}
