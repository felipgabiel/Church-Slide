import { tr } from '../i18n';
import { readSetting } from '../settings';
import type { ClipJob } from './clip';
import { ExportAbort } from './encode';
import type { FontSpec, FromWorker, ToWorker } from './worker';

declare const __EXPORT_WORKER__: string | undefined;

/** Endereço do Worker do gerador (definido no build; ausente nos testes, que geram tudo na página). */
const workerUrl = (): string | null => (typeof __EXPORT_WORKER__ !== 'undefined' && __EXPORT_WORKER__ ? __EXPORT_WORKER__ : null);

/** Configurações → Vídeos → "Gerar vários trechos ao mesmo tempo" (ligado por padrão). */
export const PARALLEL_SETTING = 'export-parallel';

export function canUseWorkers(): boolean {
  return readSetting(PARALLEL_SETTING, true) && !!workerUrl() && typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined' && typeof document !== 'undefined';
}

/** Quantos trechos ao mesmo tempo: um por núcleo, deixando um para a página (no máximo 4: codificadores de vídeo têm limite). */
export function poolSize(jobs: number): number {
  const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
  return Math.max(1, Math.min(jobs, 4, cores - 1));
}

/** As @font-face da página (fontes embutidas), com endereço absoluto, para o Worker declarar as mesmas. */
export function pageFontSpecs(): FontSpec[] {
  const out: FontSpec[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    const base = sheet.href ?? document.baseURI;
    for (const r of Array.from(rules)) {
      if (!(r instanceof CSSFontFaceRule)) continue;
      const st = r.style;
      const family = st.getPropertyValue('font-family').trim().replace(/^["']|["']$/g, '');
      const src = st.getPropertyValue('src').replace(/url\((["']?)([^"')]+)\1\)/g, (_m, _q, u: string) => `url("${new URL(u, base).href}")`);
      if (!family || !src) continue;
      out.push({ family, src, weight: st.getPropertyValue('font-weight') || 'normal', style: st.getPropertyValue('font-style') || 'normal', unicodeRange: st.getPropertyValue('unicode-range') || undefined });
    }
  }
  return out;
}

interface Task {
  id: number;
  job: ClipJob;
  onProgress: (f: number) => void;
  resolve: (r: { blob: Blob; durationMs: number }) => void;
  reject: (e: Error) => void;
}

/**
 * Grupo de Workers que geram trechos em paralelo. `run` devolve uma promessa por trecho; se um Worker
 * falhar por um motivo que não seja cancelamento, a promessa é rejeitada e quem chamou gera aquele
 * trecho na página.
 */
export class ClipPool {
  private workers: { w: Worker; busy: Task | null }[] = [];
  private queue: Task[] = [];
  private seq = 0;
  private fonts = pageFontSpecs();
  private closed = false;

  constructor(size: number, signal?: AbortSignal) {
    const url = new URL(workerUrl()!, document.baseURI);
    for (let i = 0; i < size; i++) {
      const w = new Worker(url, { type: 'module', name: `cs-export-${i + 1}` });
      const slot = { w, busy: null as Task | null };
      w.onmessage = (e: MessageEvent<FromWorker>) => this.onMessage(slot, e.data);
      w.onerror = (e) => {
        e.preventDefault();
        const t = slot.busy;
        slot.busy = null;
        t?.reject(new Error(e.message || tr('O gerador em segundo plano parou.')));
        this.next(slot);
      };
      this.workers.push(slot);
    }
    signal?.addEventListener('abort', () => this.close(), { once: true });
  }

  run(job: ClipJob, onProgress: (f: number) => void): Promise<{ blob: Blob; durationMs: number }> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new ExportAbort());
      this.queue.push({ id: ++this.seq, job, onProgress, resolve, reject });
      const idle = this.workers.find((s) => !s.busy);
      if (idle) this.next(idle);
    });
  }

  private next(slot: { w: Worker; busy: Task | null }) {
    if (this.closed || slot.busy) return;
    const t = this.queue.shift();
    if (!t) return;
    slot.busy = t;
    const msg: ToWorker = { type: 'clip', id: t.id, job: t.job, fonts: this.fonts };
    slot.w.postMessage(msg);
  }

  private onMessage(slot: { w: Worker; busy: Task | null }, m: FromWorker) {
    const t = slot.busy;
    if (!t || t.id !== m.id) return;
    if (m.type === 'progress') return t.onProgress(m.f);
    slot.busy = null;
    if (m.type === 'done') t.resolve({ blob: m.blob, durationMs: m.durationMs });
    else t.reject(m.abort ? new ExportAbort() : new Error(m.message === 'page-only' ? m.message : tr(m.message)));
    this.next(slot);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const s of this.workers) {
      s.busy?.reject(new ExportAbort());
      s.w.terminate();
    }
    for (const t of this.queue) t.reject(new ExportAbort());
    this.queue = [];
  }
}
