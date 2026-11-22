/// <reference lib="webworker" />
/**
 * Worker do gerador de vídeo: recebe um trecho já medido (dados), desenha e codifica num OffscreenCanvas
 * e devolve o MP4. Vários Workers geram vários trechos ao mesmo tempo (um por núcleo do processador),
 * e a página continua leve enquanto isso.
 */
import { fontSet } from '../canvas';
import { loadCustomFonts } from '../storage/media';
import { renderClip, type ClipJob } from './clip';
import { ExportAbort } from './encode';

export interface FontSpec {
  family: string;
  src: string;
  weight: string;
  style: string;
  unicodeRange?: string;
}

export type ToWorker = { type: 'clip'; id: number; job: ClipJob; fonts: FontSpec[] } | { type: 'abort'; id: number };
export type FromWorker =
  | { type: 'progress'; id: number; f: number }
  | { type: 'done'; id: number; blob: Blob; durationMs: number }
  | { type: 'error'; id: number; message: string; abort?: boolean };

const added = new Set<string>();
const aborts = new Map<number, AbortController>();

async function ensureFonts(specs: FontSpec[], job: ClipJob) {
  const set = fontSet();
  for (const f of specs) {
    const k = `${f.family}|${f.weight}|${f.style}|${f.src}`;
    if (added.has(k)) continue;
    added.add(k);
    try {
      set.add(new FontFace(f.family, f.src, { weight: f.weight, style: f.style, ...(f.unicodeRange ? { unicodeRange: f.unicodeRange } : {}) }));
    } catch {
      /* descrição de fonte inválida: o navegador usa a substituta */
    }
  }
  await loadCustomFonts().catch(() => undefined);
  // carrega só o que este trecho usa (as outras ficam declaradas, sem baixar)
  const fonts = new Map<string, string>();
  for (const w of job.scene.words) fonts.set(w.font, (fonts.get(w.font) ?? '') + w.text);
  await Promise.all([...fonts].map(([font, text]) => set.load(font, text).catch(() => [])));
}

const post = (m: FromWorker) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data;
  if (m.type === 'abort') {
    aborts.get(m.id)?.abort();
    return;
  }
  const ac = new AbortController();
  aborts.set(m.id, ac);
  try {
    await ensureFonts(m.fonts, m.job);
    let last = 0;
    const r = await renderClip(m.job, {
      signal: ac.signal,
      onProgress: (f) => {
        const now = performance.now();
        if (now - last > 120 || f >= 1) {
          last = now;
          post({ type: 'progress', id: m.id, f });
        }
      },
    });
    post({ type: 'done', id: m.id, blob: r.blob, durationMs: r.durationMs });
  } catch (err) {
    post({ type: 'error', id: m.id, message: err instanceof Error ? err.message : String(err), abort: err instanceof ExportAbort });
  } finally {
    aborts.delete(m.id);
  }
};
