import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseMp4 } from '../src/core/export/videoFrames';

// MP4 de 1 s, 10 qps, quadros B e quadro-chave a cada 5 (gerado com o ffmpeg)
const buf = readFileSync(new URL('./fixtures/tiny-bframes.mp4', import.meta.url));
const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

test('fundo em vídeo: lê a trilha H.264 do MP4 (amostras, quadros-chave e tempos de exibição)', () => {
  const t = parseMp4(ab);
  assert.ok(t);
  assert.match(t.codec, /^avc1\.[0-9a-f]{6}$/);
  assert.equal(t.width, 64);
  assert.equal(t.height, 36);
  assert.equal(t.samples.length, 10);
  assert.equal(t.duration, 1_000_000);
  // ordem de decodificação ≠ ordem de exibição (quadros B), mas os tempos de exibição são 0, 0,1 s, … 0,9 s
  assert.deepEqual([...t.samples.map((s) => s.ts)].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => i * 100_000));
  assert.notDeepEqual(t.samples.map((s) => s.ts), [...t.samples.map((s) => s.ts)].sort((a, b) => a - b));
  assert.equal(t.samples[0].key, true);
  assert.equal(t.samples.filter((s) => s.key).length, 2);
  // cada amostra aponta para dentro do arquivo
  for (const s of t.samples) assert.ok(s.offset > 0 && s.size > 0 && s.offset + s.size <= ab.byteLength);
});

test('fundo em vídeo: arquivo que não é MP4 (ou cortado) cai no caminho antigo', () => {
  assert.equal(parseMp4(new ArrayBuffer(64)), null);
  assert.equal(parseMp4(ab.slice(0, 200)), null);
});
