import { build } from 'esbuild';
import path from 'node:path';
const chartdb = path.resolve(process.env.CHARTDB_DIR ?? '../chartdb');
await build({
    entryPoints: ['src/main.ts'], outfile: '../plugin/dist/schemawatch.mjs', bundle: true, platform: 'node', target: 'node22', format: 'esm', minify: true, legalComments: 'none',
    alias: { '@': path.join(chartdb, 'src') }, nodePaths: [path.resolve('node_modules'), path.join(chartdb, 'node_modules')],
    define: { window: 'undefined', localStorage: '__ls', 'import.meta.env': '{}' }, loader: { '.png': 'empty', '.svg': 'empty' }, external: ['pg-native', 'cloudflare:sockets'],
    banner: { js: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);const __ls={getItem:()=>null,setItem(){}};" }, logLevel: 'info', metafile: true,
}).then((r) => { const o = Object.values(r.metafile.outputs)[0]; console.log(Object.entries(o.inputs).sort((a, b) => b[1].bytesInOutput - a[1].bytesInOutput).slice(0, 8).map(([k, v]) => `${(v.bytesInOutput / 1024) | 0}K ${k}`).join('\n')); });
