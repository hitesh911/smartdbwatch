import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VERSION } from './daemon';

const infoFile = (root: string) => path.join(root, '.schemawatch', 'daemon.json');
export const readInfo = (root: string): { port: number; pid: number; version?: string } | undefined => {
    try { return JSON.parse(fs.readFileSync(infoFile(root), 'utf8')); } catch { return undefined; }
};
/**
 * Plain node:http with no keep-alive, not fetch. fetch leaves pooled sockets open, and on Windows a short-lived
 * process that exits while they close aborts in libuv ("Assertion failed ... src\win\async.c"), which Claude
 * Code reports as a failed hook. With every socket closed per request, the process can end on its own.
 */
export function call<T = any>(root: string, method: 'GET' | 'POST', url: string, body?: unknown, timeout = 30000): Promise<T> {
    const i = readInfo(root);
    if (!i) return Promise.reject(new Error('SchemaWatch is not running'));
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    return new Promise<T>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: i.port, path: url, method, agent: false, timeout,
            headers: { connection: 'close', ...(data !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
                let j: any;
                try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reject(new Error(`Bad reply from SchemaWatch (HTTP ${res.statusCode})`)); }
                if ((res.statusCode ?? 500) >= 400) return reject(new Error(j?.error ?? `HTTP ${res.statusCode}`));
                resolve(j as T);
            });
            res.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error('SchemaWatch did not answer in time')));
        req.on('error', reject);
        req.end(data);
    });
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
