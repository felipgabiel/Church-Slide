import type { Background } from '../types';
import { BackgroundPainter } from './background';
import { createCompositor } from './compose';
import { encodeMp4 } from './encode';
import type { Scene } from './scene';

/** Tudo o que é preciso para gerar o vídeo de um trecho: só dados, pode ir para um Worker. */
export interface ClipJob {
  width: number;
  height: number;
  fps: number;
  holdSec: number;
  bitrate: number;
  scene: Scene;
  background: Background;
}

/** Duração do vídeo de um trecho: animação + tempo com a letra parada. */
export const clipDurationMs = (animMs: number, holdSec: number) => animMs + Math.max(0.5, holdSec) * 1000;

/** Desenha e codifica um trecho (na página ou num Worker: o mesmo código). */
export async function renderClip(job: ClipJob, o: { signal?: AbortSignal; onProgress?: (f: number) => void } = {}): Promise<{ blob: Blob; durationMs: number }> {
  const comp = createCompositor(job.scene);
  const bg = await BackgroundPainter.create(job.background, job.width, job.height);
  const durationMs = clipDurationMs(comp.animMs, job.holdSec);
  // letra parada + fundo parado: depois do primeiro quadro igual, os seguintes nem são redesenhados
  const still = bg.isStill;
  let sameFrom = Infinity;
  try {
    const blob = await encodeMp4({
      width: job.width,
      height: job.height,
      fps: job.fps,
      durationMs,
      bitrate: job.bitrate,
      signal: o.signal,
      onProgress: o.onProgress,
      unchanged: (t) => t > sameFrom,
      renderFrame: async (ctx, tMs) => {
        await bg.draw(ctx, tMs / 1000);
        comp.draw(ctx, tMs);
        if (still && tMs >= comp.animMs && sameFrom === Infinity) sameFrom = tMs;
      },
    });
    return { blob, durationMs };
  } finally {
    bg.dispose();
  }
}
