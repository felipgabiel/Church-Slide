/**
 * Quadros de um vídeo de fundo, em sequência, para o gerador de vídeo.
 *
 * Antes, cada quadro exportado mandava o <video> "pular" para o instante certo; cada pulo faz o navegador
 * decodificar de novo desde o último quadro-chave (às vezes dezenas de quadros) e era isso que deixava a
 * exportação com fundo em vídeo muito lenta. Aqui o arquivo MP4/MOV é lido direto (WebCodecs): os quadros
 * são decodificados uma vez, em ordem, e cada quadro do vídeo final pega o que estiver valendo naquele
 * instante. Funciona também dentro de um Worker. Formatos que não dá para ler assim (WebM, HEVC, vídeo girado,
 * MP4 fragmentado…) devolvem null e o gerador volta ao jeito antigo.
 */

interface Sample {
  offset: number;
  size: number;
  /** instante de exibição, em µs (o primeiro quadro em 0) */
  ts: number;
  key: boolean;
}

interface Track {
  codec: string;
  description: Uint8Array;
  width: number;
  height: number;
  samples: Sample[];
  /** duração de uma volta, em µs */
  duration: number;
}

const u32 = (b: DataView, o: number) => b.getUint32(o);
const hex2 = (n: number) => n.toString(16).padStart(2, '0');
const type4 = (b: DataView, o: number) => String.fromCharCode(b.getUint8(o), b.getUint8(o + 1), b.getUint8(o + 2), b.getUint8(o + 3));

/** Caixas filhas de [start, end). */
function* boxes(b: DataView, start: number, end: number): Generator<{ type: string; start: number; body: number; end: number }> {
  let o = start;
  while (o + 8 <= end) {
    let size = u32(b, o);
    const type = type4(b, o + 4);
    let body = o + 8;
    if (size === 1) {
      size = Number(b.getBigUint64(o + 8));
      body = o + 16;
    } else if (size === 0) size = end - o;
    if (size < 8 || o + size > end) return;
    yield { type, start: o, body, end: o + size };
    o += size;
  }
}

const child = (b: DataView, start: number, end: number, type: string) => {
  for (const x of boxes(b, start, end)) if (x.type === type) return x;
  return null;
};

/** Nome do codec (RFC 6381) e configuração (avcC) a partir da entrada de amostra H.264. */
function codecOf(b: DataView, entry: { type: string; body: number; end: number }): { codec: string; description: Uint8Array } | null {
  if (entry.type !== 'avc1' && entry.type !== 'avc3') return null;
  // VisualSampleEntry: 78 bytes antes das caixas de configuração
  const c = child(b, entry.body + 78, entry.end, 'avcC');
  if (!c) return null;
  const d = new Uint8Array(b.buffer, b.byteOffset + c.body, c.end - c.body).slice();
  return { codec: `${entry.type}.${hex2(d[1])}${hex2(d[2])}${hex2(d[3])}`, description: d };
}

/** Lê a primeira trilha de vídeo de um MP4/MOV (não fragmentado). */
export function parseMp4(buf: ArrayBuffer): Track | null {
  const b = new DataView(buf);
  const moov = child(b, 0, b.byteLength, 'moov');
  if (!moov) return null;
  for (const trak of boxes(b, moov.body, moov.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(b, trak.body, trak.end, 'mdia');
    const hdlr = mdia && child(b, mdia.body, mdia.end, 'hdlr');
    if (!mdia || !hdlr || type4(b, hdlr.body + 8) !== 'vide') continue;
    // vídeo girado (celular em pé): o <video> gira sozinho, aqui não; fica para o jeito antigo
    const tkhd = child(b, trak.body, trak.end, 'tkhd');
    if (tkhd) {
      const v = b.getUint8(tkhd.body);
      const m = tkhd.body + (v === 1 ? 52 : 40);
      if (b.getInt32(m) !== 0x10000 || b.getInt32(m + 4) !== 0 || b.getInt32(m + 12) !== 0 || b.getInt32(m + 16) !== 0x10000) return null;
    }
    const mdhd = child(b, mdia.body, mdia.end, 'mdhd')!;
    const timescale = b.getUint8(mdhd.body) === 1 ? u32(b, mdhd.body + 20) : u32(b, mdhd.body + 12);
    const minf = child(b, mdia.body, mdia.end, 'minf');
    const stbl = minf && child(b, minf.body, minf.end, 'stbl');
    if (!stbl || !timescale) return null;
    const get = (t: string) => child(b, stbl.body, stbl.end, t);
    const stsd = get('stsd');
    if (!stsd) return null;
    const entry = boxes(b, stsd.body + 8, stsd.end).next().value;
    if (!entry) return null;
    const cfg = codecOf(b, entry);
    if (!cfg) return null;
    const width = b.getUint16(entry.body + 24);
    const height = b.getUint16(entry.body + 26);

    // tamanhos
    const stsz = get('stsz');
    if (!stsz) return null;
    const fixed = u32(b, stsz.body + 4);
    const n = u32(b, stsz.body + 8);
    const sizes = new Array<number>(n);
    for (let i = 0; i < n; i++) sizes[i] = fixed || u32(b, stsz.body + 12 + i * 4);
    // posição de cada pedaço (chunk) no arquivo
    const stco = get('stco');
    const co64 = get('co64');
    const chunkOffsets: number[] = [];
    if (stco) for (let i = 0, c = u32(b, stco.body + 4); i < c; i++) chunkOffsets.push(u32(b, stco.body + 8 + i * 4));
    else if (co64) for (let i = 0, c = u32(b, co64.body + 4); i < c; i++) chunkOffsets.push(Number(b.getBigUint64(co64.body + 8 + i * 8)));
    else return null;
    const stsc = get('stsc');
    if (!stsc) return null;
    const runs: { first: number; per: number }[] = [];
    for (let i = 0, c = u32(b, stsc.body + 4); i < c; i++) runs.push({ first: u32(b, stsc.body + 8 + i * 12) - 1, per: u32(b, stsc.body + 12 + i * 12) });
    const offsets = new Array<number>(n);
    let s = 0;
    for (let r = 0; r < runs.length && s < n; r++) {
      const last = r + 1 < runs.length ? runs[r + 1].first : chunkOffsets.length;
      for (let ch = runs[r].first; ch < last && s < n; ch++) {
        let o = chunkOffsets[ch];
        for (let k = 0; k < runs[r].per && s < n; k++) {
          offsets[s] = o;
          o += sizes[s++];
        }
      }
    }
    if (s < n) return null;
    // tempos: decodificação (stts) + deslocamento de exibição (ctts)
    const stts = get('stts');
    if (!stts) return null;
    const dts = new Array<number>(n);
    const durs = new Array<number>(n);
    let t = 0;
    s = 0;
    for (let i = 0, c = u32(b, stts.body + 4); i < c && s < n; i++) {
      const count = u32(b, stts.body + 8 + i * 8);
      const delta = u32(b, stts.body + 12 + i * 8);
      for (let k = 0; k < count && s < n; k++) {
        dts[s] = t;
        durs[s++] = delta;
        t += delta;
      }
    }
    if (s < n) return null;
    const cts = dts.slice();
    const ctts = get('ctts');
    if (ctts) {
      const v1 = b.getUint8(ctts.body) === 1;
      s = 0;
      for (let i = 0, c = u32(b, ctts.body + 4); i < c && s < n; i++) {
        const count = u32(b, ctts.body + 8 + i * 8);
        const off = v1 ? b.getInt32(ctts.body + 12 + i * 8) : u32(b, ctts.body + 12 + i * 8);
        for (let k = 0; k < count && s < n; k++) cts[s++] += off;
      }
    }
    const stss = get('stss');
    const keys = new Set<number>();
    if (stss) for (let i = 0, c = u32(b, stss.body + 4); i < c; i++) keys.add(u32(b, stss.body + 8 + i * 4) - 1);
    const t0 = Math.min(...cts);
    const end = Math.max(...cts.map((c, i) => c + durs[i]));
    const samples: Sample[] = sizes.map((size, i) => ({ offset: offsets[i], size, ts: Math.round(((cts[i] - t0) * 1e6) / timescale), key: stss ? keys.has(i) : true }));
    if (!samples.length || !samples[0].key) return null;
    return { ...cfg, width, height, samples, duration: Math.round(((end - t0) * 1e6) / timescale) };
  }
  return null;
}

export class SeqVideo {
  private decoder: VideoDecoder | null = null;
  private next = 0;
  /** quadros já decodificados, em ordem de exibição */
  private ready: VideoFrame[] = [];
  private current: VideoFrame | null = null;
  private failure: Error | null = null;
  private waiters: (() => void)[] = [];

  private constructor(
    private buf: ArrayBuffer,
    private track: Track,
    private config: VideoDecoderConfig,
  ) {}

  /** Abre o vídeo para leitura em sequência; null se este arquivo/navegador não der (o gerador usa o <video>). */
  static async open(blob: Blob): Promise<SeqVideo | null> {
    if (typeof VideoDecoder === 'undefined' || blob.size > 600 * 1024 * 1024) return null;
    try {
      const buf = await blob.arrayBuffer();
      const track = parseMp4(buf);
      // só H.264 (o formato da maioria dos fundos em vídeo), conferido quadro a quadro contra o <video>.
      // HEVC/VP9/AV1 podem sair com cores diferentes (HDR, faixa de cor): ficam no caminho antigo.
      if (!track) return null;
      const config: VideoDecoderConfig = { codec: track.codec, codedWidth: track.width, codedHeight: track.height, description: track.description };
      if (!(await VideoDecoder.isConfigSupported(config)).supported) return null;
      const v = new SeqVideo(buf, track, config);
      v.start();
      return v;
    } catch (err) {
      console.warn('[export] vídeo de fundo lido do jeito antigo:', err);
      return null;
    }
  }

  get duration() {
    return this.track.duration / 1e6;
  }
  get width() {
    return this.current?.displayWidth ?? this.track.width;
  }
  get height() {
    return this.current?.displayHeight ?? this.track.height;
  }

  private start() {
    this.decoder?.close();
    this.ready.forEach((f) => f.close());
    this.ready = [];
    this.next = 0;
    this.decoder = new VideoDecoder({
      output: (f) => {
        // a saída já vem em ordem de exibição
        this.ready.push(f);
        this.wake();
      },
      error: (e) => {
        this.failure = e instanceof Error ? e : new Error(String(e));
        this.wake();
      },
    });
    this.decoder.configure(this.config);
  }

  private wake() {
    const w = this.waiters;
    this.waiters = [];
    w.forEach((f) => f());
  }

  private wait() {
    return new Promise<void>((r) => this.waiters.push(r));
  }

  /** Quadro que está na tela no instante `t` (segundos, 0 ≤ t < duração). Voltar no tempo recomeça do início. */
  async frameAt(t: number): Promise<VideoFrame | null> {
    const us = Math.max(0, Math.round(t * 1e6));
    if (this.current && us < this.current.timestamp) {
      this.current.close();
      this.current = null;
      this.start();
    }
    const d = this.decoder!;
    const s = this.track.samples;
    for (;;) {
      if (this.failure) throw this.failure;
      // descarta o que já passou e guarda o último que vale para `t`
      while (this.ready.length && this.ready[0].timestamp <= us) {
        this.current?.close();
        this.current = this.ready.shift()!;
      }
      if (this.ready.length) return this.current ?? this.ready[0];
      if (this.next >= s.length) {
        if (d.state === 'configured' && (d.decodeQueueSize > 0 || this.next === s.length)) {
          this.next++; // só uma vez: esvazia o decodificador no fim do arquivo
          await d.flush().catch(() => undefined);
          continue;
        }
        return this.current;
      }
      // alimenta alguns quadros e espera a saída
      while (this.next < s.length && d.decodeQueueSize < 8) {
        const x = s[this.next++];
        d.decode(new EncodedVideoChunk({ type: x.key ? 'key' : 'delta', timestamp: x.ts, data: new Uint8Array(this.buf, x.offset, x.size) }));
      }
      await Promise.race([this.wait(), new Promise((r) => setTimeout(r, 50))]);
    }
  }

  close() {
    this.current?.close();
    this.current = null;
    this.ready.forEach((f) => f.close());
    this.ready = [];
    try {
      this.decoder?.close();
    } catch {
      /* já fechado */
    }
  }
}
