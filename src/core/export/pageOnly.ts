/** O trecho precisa da página (um vídeo que só o <video> consegue tocar): o Worker devolve e a página gera. */
export class PageOnly extends Error {
  constructor() {
    super('page-only');
    this.name = 'PageOnly';
  }
}
