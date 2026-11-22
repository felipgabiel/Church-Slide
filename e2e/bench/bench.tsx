// Medição da exportação de vídeo: onde vai o tempo (fundo, letra, codificador). Só para testes.
import { BackgroundPainter } from '../../src/core/export/background';
import { createCompositor } from '../../src/core/export/compose';
import { measureScene } from '../../src/core/export/scene';
import { encodeMp4 } from '../../src/core/export/encode';
import { bitrateFor, videoSize } from '../../src/core/export/exportSong';
import { exportDesignVideo } from '../../src/core/export/loopVideo';
import { defaultBackground, newProject } from '../../src/core/defaults';
import { applyImpactToLayer } from '../../src/core/impact';
import { designBackground } from '../../src/core/design/apply';
import { DesignPainter } from '../../src/core/design/paint';
import { STARTERS } from '../../src/core/design/starters';
import { ANIMATION_PRESETS as PRESETS } from '../../src/core/anim/presets';
import type { Background } from '../../src/core/types';
import { SeqVideo } from '../../src/core/export/videoFrames';
import { addMedia } from '../../src/core/storage/media';
import '../../src/styles/index.css';

const now = () => performance.now();

(window as unknown as { B: unknown }).B = {
  async song(o: { bg: string; preset?: string; height?: number; fps?: 30 | 60; holdSec?: number; encode?: boolean }) {
    const p = newProject('b');
    p.slides[0].layers[0].text = 'Vem sobre mim Senhor\neu quero te adorar';
    applyImpactToLayer(p.slides[0].layers[0]);
    let bg: Background = defaultBackground();
    if (o.bg === 'solid') bg = { ...bg, kind: 'solid', color: '#101018' };
    else if (o.bg.startsWith('anim:')) bg = { ...bg, kind: 'animated', animated: o.bg.slice(5) as Background['animated'] };
    else if (o.bg.startsWith('video:')) {
      const buf = await (await fetch(o.bg.slice(6))).arrayBuffer();
      const rec = await addMedia(new File([buf], 'motion.mp4', { type: 'video/mp4' }));
      bg = { ...bg, kind: 'video', mediaId: rec.id };
    } else if (o.bg.startsWith('design:')) bg = designBackground(STARTERS.find((s) => s.id === o.bg.slice(7))!.make());
    p.theme.background = bg;
    if (o.preset) {
      const pr = PRESETS.find((x) => x.id === o.preset)!;
      p.theme.animation = { ...structuredClone(pr.config), preset: pr.id } as typeof p.theme.animation;
    }
    const slide = p.slides[0];
    await document.fonts.ready;
    const { width, height } = videoSize(p, o.height ?? 1080);
    const fps = o.fps ?? 30;
    let t0 = now();
    const scene = await measureScene(p, slide, width, height);
    const comp = createCompositor(scene);
    const painter = await BackgroundPainter.create(bg, width, height);
    const setup = now() - t0;
    const durationMs = comp.animMs + (o.holdSec ?? 5) * 1000;
    let tBg = 0;
    let tText = 0;
    let frames = 0;
    t0 = now();
    if (o.encode === false) {
      const c = document.createElement('canvas');
      c.width = width;
      c.height = height;
      const ctx = c.getContext('2d', { alpha: false })!;
      for (let t = 0; t < durationMs; t += 1000 / fps) {
        let a = now();
        await painter.draw(ctx, t / 1000);
        tBg += now() - a;
        a = now();
        comp.draw(ctx, t);
        tText += now() - a;
        frames++;
      }
      ctx.getImageData(0, 0, 1, 1);
    } else {
      await encodeMp4({
        width, height, fps, durationMs,
        bitrate: bitrateFor(width, height, fps, 'medium'),
        renderFrame: async (ctx, t) => {
          let a = now();
          await painter.draw(ctx, t / 1000);
          tBg += now() - a;
          a = now();
          comp.draw(ctx, t);
          tText += now() - a;
          frames++;
        },
      });
    }
    const total = now() - t0;
    painter.dispose();
    return { width, height, frames, videoSec: +(durationMs / 1000).toFixed(2), setup: Math.round(setup), total: Math.round(total), perFrame: +(total / frames).toFixed(1), bg: +(tBg / frames).toFixed(1), text: +(tText / frames).toFixed(1), other: +((total - tBg - tText) / frames).toFixed(1), speed: +((durationMs / 1000) / (total / 1000)).toFixed(2) };
  },
  layers(o: { id: string; frames?: number }) {
    const d = STARTERS.find((s) => s.id === o.id)!.make();
    const c = document.createElement('canvas');
    c.width = 1920;
    c.height = 1080;
    const ctx = c.getContext('2d', { alpha: false })!;
    const painter = new DesignPainter(1920, 1080);
    const n = o.frames ?? 40;
    const time = (dd: typeof d) => {
      painter.draw(ctx, dd, 0);
      ctx.getImageData(0, 0, 1, 1);
      const a = now();
      for (let i = 0; i < n; i++) painter.draw(ctx, dd, i / 30);
      ctx.getImageData(0, 0, 1, 1);
      return +((now() - a) / n).toFixed(1);
    };
    const out: Record<string, number> = { all: time(d), none: time({ ...d, layers: [] }) };
    for (const l of d.layers) out[`${l.kind}${l.blur ? ' b' + l.blur : ''}${l.clip ? ' clip' : ''} ${l.name}`] = time({ ...d, layers: d.layers.map((x) => ({ ...x, visible: x.id === l.id || (l.clip && d.layers.indexOf(x) === d.layers.indexOf(l) - 1) })) });
    return out;
  },
  async videoCheck(o: { url: string; times: number[] }) {
    const blob = await (await fetch(o.url)).blob();
    const seq = await SeqVideo.open(blob);
    if (!seq) return 'seq indisponível';
    const v = document.createElement('video');
    v.muted = true;
    v.src = URL.createObjectURL(blob);
    await new Promise((r) => (v.onloadeddata = r));
    const W = 320, H = 180;
    const grab = (src: CanvasImageSource) => {
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const x = c.getContext('2d', { willReadFrequently: true })!;
      x.drawImage(src, 0, 0, W, H);
      return x.getImageData(0, 0, W, H).data;
    };
    const out: string[] = [`dur seq=${seq.duration.toFixed(3)} video=${v.duration.toFixed(3)}`];
    for (const t of o.times) {
      const tt = t % seq.duration;
      const f = await seq.frameAt(tt);
      const a = grab(f!);
      // o <video> mostra o quadro que contém tt; pula para o meio dele
      await new Promise<void>((r) => { v.onseeked = () => r(); v.currentTime = Math.min(v.duration - 0.001, f!.timestamp / 1e6 + 0.004); });
      const b = grab(v);
      let d = 0;
      for (let i = 0; i < a.length; i += 4) d += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      out.push(`t=${t} ts=${(f!.timestamp / 1e6).toFixed(3)} diff=${(d / (W * H * 3)).toFixed(2)}`);
    }
    seq.close();
    return out.join(' | ');
  },
  async loop(o: { id: string; height?: 720 | 1080; fps?: 30 | 60; loopSec?: number }) {
    const d = STARTERS.find((s) => s.id === o.id)!.make();
    if (o.loopSec) d.loopSec = o.loopSec;
    const t0 = now();
    await exportDesignVideo(d, { height: o.height ?? 1080, fps: o.fps ?? 30, quality: 'medium', repeats: 1 });
    const total = now() - t0;
    const frames = d.loopSec * (o.fps ?? 30);
    return { frames, total: Math.round(total), perFrame: +(total / frames).toFixed(1), speed: +(d.loopSec / (total / 1000)).toFixed(2) };
  },
};
