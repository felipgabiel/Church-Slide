import type { BackgroundDesign, DesignBlend, DesignFill, DesignLayer } from '../types';
import { makeCanvas } from '../canvas';
import { frac, hashString, layerState, rng, twinkleAlpha, type LayerState } from './motion';

/**
 * Desenha um fundo do Estúdio em canvas 2D, como função do TEMPO.
 * É o MESMO código no palco do editor, no telão e no gerador de vídeo: o MP4 sai igual ao que se vê.
 *
 * Cada camada é desenhada sozinha numa tela auxiliar e depois composta na principal com
 * opacidade, modo de mistura e desfoque. A camada anterior fica guardada para servir de
 * máscara ("recortar pela camada de baixo").
 */

const TAU = Math.PI * 2;
const COMPOSITE: Record<DesignBlend, GlobalCompositeOperation> = {
  normal: 'source-over',
  screen: 'screen',
  overlay: 'overlay',
  multiply: 'multiply',
  lighter: 'lighter',
  difference: 'difference',
};

type Ctx = CanvasRenderingContext2D;

/** Quadro atual de uma imagem ou vídeo usado numa camada "Imagem ou vídeo". */
export interface MediaFrame {
  src: CanvasImageSource;
  w: number;
  h: number;
}
/**
 * De onde vêm as imagens e vídeos das camadas. Na tela, os vídeos tocam sozinhos (`render/designMedia.ts`);
 * no gerador de vídeo, cada quadro é buscado no instante exato (`core/design/mediaFrames.ts`).
 */
export interface DesignMediaSource {
  frame(id: string): MediaFrame | null;
}

const canvas = makeCanvas;

function rgbaHex(hex: string, a: number): string {
  const n = parseInt(hex.slice(1, 7), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${Math.max(0, Math.min(1, a)).toFixed(4)})`;
}

function sortedStops(f: DesignFill) {
  const s = [...f.stops].sort((a, b) => a.at - b.at);
  return s.length ? s : [{ color: '#ffffff', at: 0 }];
}

/**
 * Preenchimento dentro de uma caixa centrada na origem (bw × bh).
 * Linear segue o `linear-gradient` do CSS (o ângulo aponta o fim, 0° = para cima).
 */
function makeFill(ctx: Ctx, f: DesignFill, bw: number, bh: number, extraAngle = 0): string | CanvasGradient {
  const stops = sortedStops(f);
  if (f.type === 'solid' || stops.length === 1) return stops[0].color;
  let g: CanvasGradient;
  if (f.type === 'linear') {
    const a = ((f.angle + extraAngle) * Math.PI) / 180;
    const dx = Math.sin(a);
    const dy = -Math.cos(a);
    const len = Math.abs(bw * dx) + Math.abs(bh * dy);
    g = ctx.createLinearGradient((-dx * len) / 2, (-dy * len) / 2, (dx * len) / 2, (dy * len) / 2);
  } else if (f.type === 'radial') {
    g = ctx.createRadialGradient(0, 0, 0, 0, 0, Math.max(1, Math.hypot(bw, bh) / 2));
  } else {
    g = ctx.createConicGradient(((f.angle + extraAngle - 90) * Math.PI) / 180, 0, 0);
  }
  for (const s of stops) g.addColorStop(Math.min(1, Math.max(0, s.at / 100)), s.color);
  if (f.type === 'conic') g.addColorStop(1, stops[0].color); // fecha a volta sem costura
  return g;
}

/** Caminho de uma forma centrada na origem. */
export function shapePath(layer: Pick<DesignLayer, 'shape' | 'radius' | 'sides'>, sw: number, sh: number): Path2D {
  const p = new Path2D();
  const hw = sw / 2;
  const hh = sh / 2;
  switch (layer.shape) {
    case 'circle':
      p.ellipse(0, 0, hw, hh, 0, 0, TAU);
      break;
    case 'rounded':
      p.roundRect(-hw, -hh, sw, sh, (Math.min(sw, sh) * layer.radius) / 100);
      break;
    case 'band':
      p.roundRect(-hw, -hh, sw, sh, Math.min(hw, hh));
      break;
    case 'arch': {
      const r = Math.min(hw, sh / 2);
      p.moveTo(-hw, hh);
      p.lineTo(-hw, -hh + r);
      p.ellipse(0, -hh + r, hw, r, 0, Math.PI, 0);
      p.lineTo(hw, hh);
      p.closePath();
      break;
    }
    case 'polygon': {
      const n = Math.max(3, layer.sides);
      for (let i = 0; i < n; i++) {
        const a = -Math.PI / 2 + (i * TAU) / n;
        const x = Math.cos(a) * hw;
        const y = Math.sin(a) * hh;
        if (i === 0) p.moveTo(x, y);
        else p.lineTo(x, y);
      }
      p.closePath();
      break;
    }
  }
  return p;
}

/** Caixa de uma camada (em pixels), em repouso: usada pelas alças do estúdio. */
export function layerBox(layer: DesignLayer, w: number, h: number) {
  const U = h / 100;
  return { cx: (layer.x / 100) * w, cy: (layer.y / 100) * h, bw: layer.w * U, bh: layer.h * U, rot: layer.rotation };
}

/** Camadas que têm posição e tamanho próprios (dá para arrastar no palco). */
export const isPlaced = (l: DesignLayer) =>
  l.kind === 'shape' || l.kind === 'glow' || l.kind === 'waves' || (l.kind === 'gradient' && l.fill.type !== 'linear') || (l.kind === 'media' && l.fit === 'free');

/** Ids de imagens e vídeos usados pelas camadas de um fundo. */
export const designMediaIds = (d: BackgroundDesign): string[] => [...new Set(d.layers.filter((l) => l.kind === 'media' && l.mediaId).map((l) => l.mediaId!))];

/** Fator de redução para desenhar uma camada desfocada (o desfoque esconde a resolução menor). */
function blurScale(px: number): number {
  if (px <= 2) return 1;
  return px >= 40 ? 8 : px >= 20 ? 4 : 2;
}

/**
 * Resolução em que uma camada é desenhada (1 = tela cheia). Desfocadas e luzes (que são só degradê suave)
 * saem numa tela menor e são ampliadas ao compor: a diferença não aparece e o desenho fica várias vezes mais leve.
 */
function layerScale(layer: DesignLayer, px: number, h: number): number {
  const d = blurScale(px);
  if (layer.kind !== 'glow') return d;
  const size = (Math.min(layer.w, layer.h) / 100) * h;
  return Math.max(d, size >= 0.3 * h ? 4 : size >= 0.08 * h ? 2 : 1);
}

/** Quanto de tela (em pixels) as camadas guardadas podem ocupar: ~3 telas Full HD. */
const CACHE_BUDGET = 1920 * 1080 * 3;

interface Cached {
  key: string;
  cv: HTMLCanvasElement;
  /** o desenho guardado já está desfocado e reduzido (1 = tela cheia, sem desfoque) */
  d: number;
}

export class DesignPainter {
  private a: HTMLCanvasElement;
  private b: HTMLCanvasElement;
  /** telas reduzidas para camadas desfocadas, por fator (2, 4, 8): desenho e desfoque */
  private smalls = new Map<number, [HTMLCanvasElement, HTMLCanvasElement]>();
  private noise: HTMLCanvasElement | null = null;
  /** camadas paradas já desenhadas (por id) e a pilha parada de baixo já composta */
  private cache = new Map<string, Cached>();
  private base: { key: string; cv: HTMLCanvasElement } | null = null;
  /** imagens e vídeos das camadas "Imagem ou vídeo" (sem fonte, elas não aparecem) */
  media: DesignMediaSource | null = null;

  constructor(
    public readonly w: number,
    public readonly h: number,
  ) {
    this.a = canvas(w, h);
    this.b = canvas(w, h);
  }

  private small(d: number): [HTMLCanvasElement, HTMLCanvasElement] {
    let s = this.smalls.get(d);
    if (!s) this.smalls.set(d, (s = [canvas(this.w / d, this.h / d), canvas(this.w / d, this.h / d)]));
    return s;
  }

  /**
   * Chave do desenho de uma camada quando ele não muda de um quadro para o outro (null = muda sempre).
   * Parada = sem movimento; o grão com "cintilar" só troca de desenho 24 vezes por volta.
   * Opacidade e mistura não entram: são aplicadas na hora de compor.
   */
  private stillKey(layer: DesignLayer, st: LayerState): string | null {
    if (layer.clip || layer.kind === 'particles' || layer.kind === 'media') return null;
    const id = JSON.stringify(layer);
    if (!layer.motions.length) return id;
    if (layer.kind === 'texture' && layer.texture === 'grain' && layer.motions.every((m) => m.kind === 'twinkle')) {
      return `${id}|${st.twinkle ? Math.floor(frac(st.twinkle.q) * 24) : 0}`;
    }
    return null;
  }

  /** Desenha `design` no instante `tSec` (segundos desde o início do loop). */
  draw(ctx: Ctx, design: BackgroundDesign, tSec: number): void {
    const { w, h } = this;
    const p = frac(tSec / Math.max(0.5, design.loopSec));
    const layers = design.layers.filter((l) => l.visible && l.opacity > 0);
    const states = layers.map((l) => layerState(l, p));
    const keys = layers.map((l, i) => this.stillKey(l, states[i]));
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    // pilha parada de baixo (cor de base + camadas sem movimento): composta uma vez e reaproveitada.
    // Para antes de uma camada que serve de molde para a próxima ("recortar"), que precisa dela sozinha.
    let run = 0;
    while (run < layers.length && keys[run] !== null && !layers[run].motions.length && !layers[run + 1]?.clip) run++;
    if (run > 0) {
      const key = `${design.base}|${keys.slice(0, run).join('|')}|${states.slice(0, run).map((s) => s.alpha).join(',')}`;
      if (this.base?.key !== key) {
        const cv = this.base?.cv ?? canvas(w, h);
        const bc = cv.getContext('2d')!;
        bc.save();
        bc.fillStyle = design.base;
        bc.fillRect(0, 0, w, h);
        for (let i = 0; i < run; i++) this.layerOnto(bc, layers[i], states[i], p, null, false);
        bc.restore();
        this.base = { key, cv };
      }
      ctx.drawImage(this.base.cv, 0, 0);
    } else {
      this.base = null;
      ctx.fillStyle = design.base;
      ctx.fillRect(0, 0, w, h);
    }

    let mask: HTMLCanvasElement | null = null;
    const used = new Set<string>();
    let budget = CACHE_BUDGET;
    for (let i = run; i < layers.length; i++) {
      const layer = layers[i];
      const st = states[i];
      const feedsClip = !!layers[i + 1]?.clip;
      const key = keys[i];
      if (key !== null) {
        used.add(layer.id);
        let c = this.cache.get(layer.id);
        if (c?.key !== key) {
          const px = (layer.blur / 100) * 0.25 * h;
          // guarda já desfocada, a não ser que sirva de molde (o molde é a camada sem desfoque)
          const d = feedsClip ? 1 : layerScale(layer, px, h);
          const cost = (w / d) * (h / d);
          if (cost <= budget) {
            const cv = c && c.cv.width === Math.max(1, Math.round(w / d)) ? c.cv : canvas(w / d, h / d);
            const cc = cv.getContext('2d')!;
            cc.setTransform(1, 0, 0, 1, 0, 0);
            cc.globalAlpha = 1;
            cc.globalCompositeOperation = 'source-over';
            cc.filter = 'none';
            cc.clearRect(0, 0, cv.width, cv.height);
            this.paintPrepared(cc, layer, st, p, d, px);
            c = { key, cv, d };
            this.cache.set(layer.id, c);
          } else c = undefined;
        }
        if (c) {
          budget -= c.cv.width * c.cv.height;
          this.blit(ctx, c.cv, layer, st, c.d, c.d === 1 ? (layer.blur / 100) * 0.25 * h : 0);
          mask = c.d === 1 ? c.cv : null;
          continue;
        }
      }
      const painted = this.layerOnto(ctx, layer, st, p, mask, feedsClip);
      if (!layer.clip) mask = painted;
    }
    for (const id of this.cache.keys()) if (!used.has(id)) this.cache.delete(id);
    ctx.restore();
  }

  /**
   * Desenha uma camada (com o recorte pelo molde, se pedir) e compõe em `ctx`.
   * Devolve a tela com a camada sem desfoque, quando ela pode servir de molde para a próxima.
   */
  private layerOnto(ctx: Ctx, layer: DesignLayer, st: LayerState, p: number, mask: HTMLCanvasElement | null, feedsClip: boolean): HTMLCanvasElement | null {
    const { w, h } = this;
    const px = (layer.blur / 100) * 0.25 * h;
    const clipped = layer.clip && !!mask;
    const d = clipped || feedsClip ? 1 : layerScale(layer, px, h);
    if (d > 1) {
      // desfocada e sem recorte: desenha direto numa tela menor (bem mais leve) e amplia ao compor
      const [s0] = this.small(d);
      const sc = s0.getContext('2d')!;
      sc.setTransform(1, 0, 0, 1, 0, 0);
      sc.globalAlpha = 1;
      sc.globalCompositeOperation = 'source-over';
      sc.filter = 'none';
      sc.clearRect(0, 0, s0.width, s0.height);
      const out = this.paintPrepared(sc, layer, st, p, d, px);
      this.blit(ctx, out, layer, st, d, 0);
      return null;
    }
    const cv = mask === this.a ? this.b : this.a;
    const lc = cv.getContext('2d')!;
    lc.setTransform(1, 0, 0, 1, 0, 0);
    lc.globalAlpha = 1;
    lc.globalCompositeOperation = 'source-over';
    lc.filter = 'none';
    lc.clearRect(0, 0, w, h);
    this.paintLayer(lc, layer, st, p);
    if (clipped) {
      lc.setTransform(1, 0, 0, 1, 0, 0);
      lc.globalAlpha = 1;
      lc.globalCompositeOperation = 'destination-in';
      lc.drawImage(mask!, 0, 0);
      lc.globalCompositeOperation = 'source-over';
    }
    this.blit(ctx, cv, layer, st, 1, px);
    return cv;
  }

  /**
   * Desenha a camada em `c` (tela 1/d do tamanho) já desfocada. Com d = 1 e desfoque, fica sem desfoque
   * (aplicado ao compor). Devolve a tela com o resultado (pode ser a segunda tela reduzida).
   */
  private paintPrepared(c: Ctx, layer: DesignLayer, st: LayerState, p: number, d: number, px: number): HTMLCanvasElement {
    c.save();
    c.scale(1 / d, 1 / d);
    this.paintLayer(c, layer, st, p);
    c.restore();
    if (d === 1 || px / d < 0.3) return c.canvas;
    // desfoque na tela reduzida: copia para a outra tela do par com o filtro
    const pair = this.small(d);
    const src = c.canvas;
    const dst = src === pair[0] ? pair[1] : src === pair[1] ? pair[0] : null;
    if (!dst) {
      // tela guardada (cache): desfoca no par temporário e copia de volta
      const [t0] = pair;
      const tc = t0.getContext('2d')!;
      tc.setTransform(1, 0, 0, 1, 0, 0);
      tc.filter = 'none';
      tc.clearRect(0, 0, t0.width, t0.height);
      tc.drawImage(src, 0, 0);
      c.setTransform(1, 0, 0, 1, 0, 0);
      c.clearRect(0, 0, src.width, src.height);
      c.filter = `blur(${px / d}px)`;
      c.drawImage(t0, 0, 0);
      c.filter = 'none';
      return src;
    }
    const dc = dst.getContext('2d')!;
    dc.setTransform(1, 0, 0, 1, 0, 0);
    dc.globalAlpha = 1;
    dc.globalCompositeOperation = 'source-over';
    dc.clearRect(0, 0, dst.width, dst.height);
    dc.filter = `blur(${px / d}px)`;
    dc.drawImage(src, 0, 0);
    dc.filter = 'none';
    return dst;
  }

  /** Compõe uma camada pronta (tela cheia, ou reduzida 1/d e já desfocada) com opacidade e mistura. */
  private blit(ctx: Ctx, src: HTMLCanvasElement, layer: DesignLayer, st: LayerState, d: number, px: number) {
    const { w, h } = this;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, (layer.opacity / 100) * st.alpha));
    ctx.globalCompositeOperation = COMPOSITE[layer.blend];
    if (d > 1) {
      // ampliação bilinear: o conteúdo já está desfocado, a qualidade "high" só custaria tempo
      ctx.imageSmoothingQuality = 'low';
      ctx.drawImage(src, 0, 0, w, h);
    } else if (px > 2) {
      // molde desfocado: desfoque em meia resolução, como antes
      const [s0] = this.small(2);
      const sc = s0.getContext('2d')!;
      sc.setTransform(1, 0, 0, 1, 0, 0);
      sc.globalAlpha = 1;
      sc.globalCompositeOperation = 'source-over';
      sc.clearRect(0, 0, s0.width, s0.height);
      sc.filter = `blur(${px / 2}px)`;
      sc.drawImage(src, 0, 0, s0.width, s0.height);
      sc.filter = 'none';
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(s0, 0, 0, w, h);
    } else {
      if (px > 0.3) ctx.filter = `blur(${px}px)`;
      ctx.drawImage(src, 0, 0);
    }
    ctx.restore();
  }

  private paintLayer(c: Ctx, layer: DesignLayer, st: LayerState, p: number) {
    const { w, h } = this;
    const U = h / 100;
    const cx = (layer.x / 100) * w + st.dx * U;
    const cy = (layer.y / 100) * h + st.dy * U;
    const rot = ((layer.rotation + st.rot) * Math.PI) / 180;

    switch (layer.kind) {
      case 'gradient': {
        if (layer.fill.type === 'linear' || layer.fill.type === 'solid') {
          c.translate(w / 2 + st.dx * U, h / 2 + st.dy * U);
          c.fillStyle = makeFill(c, st.fill, w * st.scale, h * st.scale, layer.rotation + st.rot + st.flow * 360);
          c.fillRect(-w, -h, w * 2, h * 2);
        } else {
          c.translate(cx, cy);
          c.rotate(rot + st.flow * TAU);
          const r = (layer.w / 100) * Math.hypot(w, h) * st.scale;
          c.fillStyle = makeFill(c, st.fill, r, r, 0);
          c.fillRect(-w * 2, -h * 2, w * 4, h * 4);
        }
        break;
      }
      case 'shape': {
        const sw = layer.w * U;
        const sh = layer.h * U;
        c.translate(cx, cy);
        c.rotate(rot);
        c.scale(st.scale, st.scale);
        c.fillStyle = makeFill(c, st.fill, sw, sh, st.flow * 360);
        c.fill(shapePath(layer, sw, sh));
        break;
      }
      case 'glow': {
        const rw = (layer.w * U * st.scale) / 2;
        const rh = (layer.h * U * st.scale) / 2;
        if (rw < 0.5 || rh < 0.5) break;
        c.translate(cx, cy);
        c.rotate(rot);
        c.scale(1, rh / rw);
        const g = c.createRadialGradient(0, 0, 0, 0, 0, rw);
        const stops = sortedStops(st.fill);
        // centro forte, queda suave e longa: parece luz, não um disco
        stops.forEach((s, i) => g.addColorStop((i / Math.max(1, stops.length)) * 0.45, rgbaHex(s.color, i === 0 ? 1 : 0.75)));
        const last = stops[stops.length - 1].color;
        g.addColorStop(0.5, rgbaHex(last, 0.5));
        g.addColorStop(0.75, rgbaHex(last, 0.16));
        g.addColorStop(1, rgbaHex(last, 0));
        c.fillStyle = g;
        c.fillRect(-rw, -rw, rw * 2, rw * 2);
        break;
      }
      case 'waves': {
        const n = Math.max(1, layer.count);
        const bandH = layer.h * U * st.scale;
        const amp = layer.amplitude * U * st.scale;
        const span = Math.hypot(w, h) * 1.2;
        const wl = Math.max(40, span / 2.2);
        c.translate(cx, cy);
        c.rotate(rot);
        c.lineWidth = Math.max(0.5, (layer.thickness / 10) * U);
        c.lineCap = 'round';
        c.strokeStyle = makeFill(c, { ...st.fill, type: st.fill.type === 'solid' ? 'solid' : 'linear', angle: 90 }, span, bandH);
        const step = Math.max(4, w / 160);
        for (let j = 0; j < n; j++) {
          const y0 = n === 1 ? 0 : -bandH / 2 + (j * bandH) / (n - 1);
          const ph = j * 0.9;
          c.beginPath();
          for (let x = -span / 2; x <= span / 2 + step; x += step) {
            const y = y0 + amp * Math.sin((TAU * x) / wl + TAU * st.flow + ph) * (0.6 + 0.4 * Math.sin(ph + (TAU * x) / (wl * 2.7)));
            if (x === -span / 2) c.moveTo(x, y);
            else c.lineTo(x, y);
          }
          c.stroke();
        }
        break;
      }
      case 'texture': {
        if (layer.texture === 'stripes') {
          const gap = Math.max(2, layer.scale * U);
          const band = Math.max(1, (gap * layer.thickness) / 100);
          const span = Math.hypot(w, h);
          c.translate(w / 2, h / 2);
          c.rotate(rot);
          c.fillStyle = makeFill(c, st.fill, span, span, 0);
          const off = frac(st.flow) * gap;
          for (let y = -span / 2 - gap + off; y < span / 2 + gap; y += gap) c.fillRect(-span / 2, y, span, band);
        } else {
          const noise = this.grain();
          const k = Math.max(0.5, layer.scale / 4) * (h / 1080) * 2;
          const pat = c.createPattern(noise, 'repeat')!;
          const step = st.twinkle ? Math.floor(frac(st.twinkle.q) * 24) : 0;
          const r = rng(1 + step);
          pat.setTransform(new DOMMatrix().translate(r() * 256, r() * 256).scale(k));
          c.fillStyle = pat;
          c.fillRect(0, 0, w, h);
          c.globalCompositeOperation = 'source-in';
          c.fillStyle = sortedStops(st.fill)[0].color;
          c.fillRect(0, 0, w, h);
        }
        break;
      }
      case 'media': {
        const f = layer.mediaId ? this.media?.frame(layer.mediaId) : null;
        if (!f || !f.w || !f.h) break;
        if (layer.fit === 'free') {
          // caixa própria (arrasta e redimensiona no palco)
          const bw = layer.w * U;
          const bh = layer.h * U;
          c.translate(cx, cy);
          c.rotate(rot);
          c.scale(st.scale, st.scale);
          c.drawImage(f.src, -bw / 2, -bh / 2, bw, bh);
        } else {
          // tela inteira, como uma foto de fundo (object-fit: cover)
          const k = Math.max(w / f.w, h / f.h) * st.scale;
          c.translate(w / 2 + st.dx * U, h / 2 + st.dy * U);
          c.rotate(rot);
          c.drawImage(f.src, (-f.w * k) / 2, (-f.h * k) / 2, f.w * k, f.h * k);
        }
        break;
      }
      case 'particles': {
        const n = Math.max(1, layer.count);
        const r = rng(hashString(layer.id));
        const stops = sortedStops(st.fill);
        // a maior partícula possível (+ o desfoque da camada): a faixa de subida começa e termina fora da
        // tela por essa margem, então ninguém some antes de cruzar a borda (nem nasce já visível)
        const margin = layer.scale * U * 1.5 * st.scale * 0.5 + (layer.blur / 100) * 0.25 * h + 2;
        for (let i = 0; i < n; i++) {
          const sx = r();
          const sy = r();
          const sz = 0.5 + r();
          const seed = r();
          // sobe uma tela inteira por loop: periódico, a partícula que sai em cima reaparece embaixo
          const y = h + margin - frac(sy + p) * (h + 2 * margin);
          const x = (sx + 0.02 * Math.sin(TAU * (p + seed)) + st.dx / 100) * w;
          const rad = (layer.scale * U * sz * st.scale) / 2;
          if (rad < 0.3) continue;
          const col = stops[i % stops.length].color;
          const a = twinkleAlpha(st.twinkle, seed);
          const g = c.createRadialGradient(x, y, 0, x, y, rad);
          g.addColorStop(0, rgbaHex(col, 0.95 * a));
          g.addColorStop(0.55, rgbaHex(col, 0.45 * a));
          g.addColorStop(1, rgbaHex(col, 0));
          c.fillStyle = g;
          c.fillRect(x - rad, y - rad, rad * 2, rad * 2);
        }
        break;
      }
    }
  }

  /** Grão: ruído branco determinístico, gerado uma vez. */
  private grain(): HTMLCanvasElement {
    if (this.noise) return this.noise;
    const n = canvas(256, 256);
    const nc = n.getContext('2d')!;
    const img = nc.createImageData(256, 256);
    const r = rng(7);
    for (let i = 0; i < img.data.length; i += 4) {
      img.data[i] = img.data[i + 1] = img.data[i + 2] = 255;
      img.data[i + 3] = Math.round(r() * r() * 255);
    }
    nc.putImageData(img, 0, 0);
    this.noise = n;
    return n;
  }
}
