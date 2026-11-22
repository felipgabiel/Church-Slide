// Mede a velocidade da exportação de vídeo:  node e2e/bench.mjs   (BENCH="song:aurora,loop:sunset" para escolher)
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { createRequire } from 'node:module';
import { buildOptions } from '../scripts/options.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const out = mkdtempSync(join(tmpdir(), 'cs-bench-'));
await build({ ...buildOptions, entryPoints: { bench: new URL('./bench/bench.tsx', import.meta.url).pathname }, outdir: out, logLevel: 'error', define: { 'process.env.NODE_ENV': '"production"' } });
writeFileSync(join(out, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="bench.css"><script type="module" src="bench.js"></script>');
const MIME = { '.mp4': 'video/mp4', '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const srv = createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  const f = u.startsWith('/@file/') ? u.slice(6) : join(out, u === '/' ? 'index.html' : u);
  try { res.setHeader('content-type', MIME[extname(f)] ?? 'application/octet-stream'); res.end(readFileSync(f)); } catch { res.statusCode = 404; res.end(); }
}).listen(0);
const browser = await chromium.launch({ args: (process.env.BENCH_ARGS ?? '').split(' ').filter(Boolean) });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('pageerror', (e) => console.log('ERRO', e.message));
await page.goto(`http://127.0.0.1:${srv.address().port}/`);
await page.waitForFunction(() => !!window.B);
const runs = JSON.parse(process.env.BENCH_JSON ?? 'null') ?? [
  ['song', { bg: 'solid', encode: false }],
  ['song', { bg: 'solid' }],
  ['song', { bg: 'gradient' }],
  ['song', { bg: 'anim:aurora' }],
  ['song', { bg: 'anim:bokeh' }],
  ['song', { bg: 'design:sunset' }],
  ['song', { bg: 'design:aurora' }],
  ['song', { bg: 'design:aurora', encode: false }],
  ['loop', { id: 'aurora', loopSec: 6 }],
  ['loop', { id: 'streaks', loopSec: 6 }],
];
for (const [kind, o] of runs) {
  const r = await page.evaluate(([k, x]) => window.B[k](x), [kind, o]);
  console.log(kind, JSON.stringify(o), '→', JSON.stringify(r));
}
await browser.close();
srv.close();
