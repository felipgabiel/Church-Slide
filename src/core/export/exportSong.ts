import { resolveBackground, slideText } from '../defaults';
import { slideHasText } from '../present/playlist';
import { loadCustomFonts } from '../storage/media';
import { ASPECT_RATIOS, type Project, type Slide } from '../types';
import { renderClip, type ClipJob } from './clip';
import { ExportAbort } from './encode';
import { canUseWorkers, ClipPool, poolSize } from './pool';
import { measureScene } from './scene';
import { buildZip } from './zip';
import { tr } from '../i18n';

export type Quality = 'high' | 'medium' | 'low';

export interface ExportSettings {
  /** altura do vídeo: 720, 1080 ou 2160 (a largura sai da proporção do projeto) */
  height: number;
  fps: 30 | 60;
  /** tempo com a letra parada (e o fundo animado) depois da animação de entrada, em segundos */
  holdSec: number;
  quality: Quality;
  /** ids dos trechos a exportar, na ordem do louvor */
  slideIds: string[];
}

export const DEFAULT_SETTINGS: Omit<ExportSettings, 'slideIds'> = { height: 1080, fps: 30, holdSec: 5, quality: 'medium' };

/** Bits por pixel por quadro: fundo escuro e texto grande comprimem muito bem. */
const BPP: Record<Quality, number> = { high: 0.16, medium: 0.09, low: 0.05 };

/** Largura e altura PARES (exigência do H.264), na proporção do projeto. */
export function videoSize(project: Pick<Project, 'aspect'>, height: number): { width: number; height: number } {
  const h = Math.round(height / 2) * 2;
  return { width: Math.round((h * ASPECT_RATIOS[project.aspect]) / 2) * 2, height: h };
}

export const bitrateFor = (w: number, h: number, fps: number, q: Quality) => Math.round(w * h * fps * BPP[q]);

/** Trechos que viram vídeo: os que têm texto visível (vazios são pulados, como na apresentação). */
export const exportableSlides = (p: Project): Slide[] => p.slides.filter(slideHasText);

const clean = (s: string) =>
  s
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** "03 - vem sobre mim SENHOR.mp4": número = ordem na música, para o Holyrics/explorador ordenarem certo. */
export function clipFileName(index: number, total: number, slide: Slide): string {
  const digits = Math.max(2, String(total).length);
  const num = String(index + 1).padStart(digits, '0');
  const words = clean(slideText(slide).replace(/\n+/g, ' ')).split(' ').slice(0, 6).join(' ');
  return `${num} - ${(words || slide.label || tr('trecho')).slice(0, 48).trim()}.mp4`;
}

export interface ClipResult {
  slideId: string;
  index: number;
  name: string;
  blob: Blob;
  durationMs: number;
}

/** Andamento geral: trechos prontos, a soma do andamento dos que estão sendo gerados e o último que começou. */
export interface ExportStatus {
  done: number;
  total: number;
  /** soma das frações (0–1) dos trechos em andamento */
  running: number;
  name: string;
  /** trechos sendo gerados agora (id → fração) */
  active: Record<string, number>;
}

export interface ExportHooks {
  onStatus?: (s: ExportStatus) => void;
  onClip?: (clip: ClipResult) => void;
  signal?: AbortSignal;
}

/**
 * Gera um MP4 por trecho. A medição da letra é feita na página (usa o mesmo componente do editor); o desenho
 * e a codificação vão para Workers, vários trechos ao mesmo tempo. Trecho com vídeo de fundo que só o <video>
 * da página toca (WebM…), ou qualquer trecho cujo Worker falhe, é gerado na própria página, como antes.
 */
export async function exportClips(project: Project, s: ExportSettings, hooks: ExportHooks = {}): Promise<ClipResult[]> {
  const chosen = new Set(s.slideIds);
  const all = exportableSlides(project);
  const slides = all.filter((x) => chosen.has(x.id));
  if (!slides.length) throw new Error(tr('Nenhum trecho com texto para exportar.'));
  const { width, height } = videoSize(project, s.height);
  await loadCustomFonts().catch(() => undefined);
  const bitrate = bitrateFor(width, height, s.fps, s.quality);

  const status: ExportStatus = { done: 0, total: slides.length, running: 0, name: '', active: {} };
  const fractions = new Map<number, number>();
  const report = () => {
    status.running = [...fractions.values()].reduce((a, b) => a + b, 0);
    status.active = Object.fromEntries([...fractions].map(([i, f]) => [slides[i].id, f]));
    hooks.onStatus?.({ ...status });
  };

  const jobs = slides.map((slide) => ({ slide, background: resolveBackground(slide, project.theme) }));
  const pool = canUseWorkers() ? new ClipPool(poolSize(jobs.length), hooks.signal) : null;
  const out: ClipResult[] = [];
  // a página gera um trecho por vez (o que sobra para ela); os Workers, vários
  let pageChain: Promise<unknown> = Promise.resolve();
  const onPage = <T,>(fn: () => Promise<T>): Promise<T> => {
    const p = pageChain.then(fn);
    pageChain = p.catch(() => undefined);
    return p;
  };

  try {
    const tasks = jobs.map(async ({ slide, background }, i) => {
      if (hooks.signal?.aborted) throw new ExportAbort();
      // a numeração acompanha a posição entre TODOS os trechos com texto (não some se você desmarcar um)
      const name = clipFileName(all.indexOf(slide), all.length, slide);
      // medir usa o DOM: um trecho por vez, na ordem
      const scene = await onPage(() => measureScene(project, slide, width, height));
      const job: ClipJob = { width, height, fps: s.fps, holdSec: s.holdSec, bitrate, scene, background };
      const progress = (f: number) => {
        fractions.set(i, Math.min(1, f));
        report();
      };
      const start = () => {
        status.name = name;
        progress(0);
      };
      let r: { blob: Blob; durationMs: number } | null = null;
      if (pool) {
        try {
          r = await pool.run(job, (f) => {
            if (!fractions.has(i)) start();
            progress(f);
          });
        } catch (err) {
          if (err instanceof ExportAbort || hooks.signal?.aborted) throw new ExportAbort();
          // vídeo de fundo que só o <video> da página toca (WebM…), ou o Worker falhou: gera aqui
          if ((err as Error)?.message !== 'page-only') console.warn('[export] trecho gerado na página (o Worker falhou):', err);
        }
      }
      if (!r) {
        r = await onPage(() => {
          if (hooks.signal?.aborted) throw new ExportAbort();
          start();
          return renderClip(job, { signal: hooks.signal, onProgress: progress });
        });
      }
      fractions.delete(i);
      status.done++;
      const clip: ClipResult = { slideId: slide.id, index: i, name, blob: r.blob, durationMs: r.durationMs };
      out.push(clip);
      report();
      hooks.onClip?.(clip);
    });
    const results = await Promise.allSettled(tasks);
    const failed = results.find((x): x is PromiseRejectedResult => x.status === 'rejected');
    if (failed) throw hooks.signal?.aborted ? new ExportAbort() : failed.reason;
  } finally {
    pool?.close();
  }
  return out.sort((a, b) => a.index - b.index);
}

export async function zipClips(clips: ClipResult[]): Promise<Blob> {
  return buildZip(clips.map((c) => ({ name: c.name, data: c.blob })));
}

export const zipFileName = (project: Project) => `${clean(project.name) || tr('louvor')} - ${tr('videos')}.zip`;
