/**
 * Tela de desenho que funciona na página e dentro de um Worker (OffscreenCanvas). O exportador de vídeo roda
 * nos dois lugares; para o resto do código ela é tratada como um <canvas> comum (mesma API 2D).
 */
export function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const width = Math.max(1, Math.round(w));
  const height = Math.max(1, Math.round(h));
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = width;
    c.height = height;
    return c;
  }
  return new OffscreenCanvas(width, height) as unknown as HTMLCanvasElement;
}

/** Conjunto de fontes da página ou do Worker. */
export const fontSet = (): FontFaceSet => (typeof document !== 'undefined' ? document.fonts : (self as unknown as { fonts: FontFaceSet }).fonts);
