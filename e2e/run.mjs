// Teste de ponta a ponta (Playwright) do build de produção.
//   npm run build && npm run e2e
// Cobre: criar louvor → editar → persistir → operador → janela do telão (sincronia) →
// tela preta → Motion Blur real → erros de console.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { deflateSync } from 'node:zlib';
import { startPreview } from '../scripts/preview.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const PORT = Number(process.env.E2E_PORT) || 4199;
const BASE = `http://127.0.0.1:${PORT}/`;

const LYRICS = `Grande é o Senhor e muito digno de louvor
Na cidade do nosso Deus

Santo, Santo, Santo
Deus Todo-Poderoso

Eu te louvo, Senhor
Com todo o meu coração`;

const results = [];
const consoleErrors = [];

async function step(name, fn) {
  // E2E_ONLY="regex": roda só as etapas cujo nome bate (para investigar uma falha sem esperar o resto)
  if (process.env.E2E_ONLY && !new RegExp(process.env.E2E_ONLY).test(name)) return;
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✔ ${name} (${Date.now() - t0} ms)`);
  } catch (err) {
    if (process.env.E2E_SHOTS) {
      for (const pg of ctx.pages()) await pg.screenshot({ path: join(process.env.E2E_SHOTS, `${results.length}-${pg.url().split('#')[1]?.replace(/\W+/g, '_') ?? 'x'}.png`) }).catch(() => undefined);
    }
    results.push({ name, ok: false, err });
    console.log(`  ✘ ${name}\n      ${String(err.message ?? err).split("\n").slice(0, process.env.E2E_ONLY ? 8 : 1).join("\n      ")}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const server = await startPreview(PORT);
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, serviceWorkers: 'allow', locale: 'pt-BR' });
// o fluxo todo roda em português, sem a tela de boas-vindas (ela tem uma etapa própria no fim)
const PT = () => {
  if (!localStorage.getItem('cs:lang')) localStorage.setItem('cs:lang', '"pt-BR"');
};
await ctx.addInitScript(PT);

const watch = (page, tag) => {
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`[${tag}] ${m.text()}`);
  });
  page.on('pageerror', (e) => consoleErrors.push(`[${tag}] ${e.message}`));
};

const op = await ctx.newPage();
watch(op, 'operador');
let projectId = '';

console.log('\nChurch Slide · e2e\n');

await step('biblioteca abre vazia e sem erros', async () => {
  await op.goto(BASE);
  await op.getByRole('button', { name: /Novo louvor/i }).first().waitFor();
});

await step('cria um louvor com letra e divide em 3 trechos', async () => {
  await op.getByRole('button', { name: /Novo louvor/i }).first().click();
  await op.locator('dialog input').first().fill('Grande é o Senhor');
  await op.locator('dialog textarea').first().fill(LYRICS);
  await op.getByRole('button', { name: /Criar e abrir/i }).click();
  await op.waitForURL(/#\/edit\//);
  projectId = op.url().split('/edit/')[1];
  await op.getByRole('list', { name: 'Trechos do louvor' }).waitFor();
  const n = await op.getByRole('list', { name: 'Trechos do louvor' }).locator('li').count();
  assert(n === 3, `esperava 3 trechos, veio ${n}`);
});

await step('editar o texto salva automaticamente e sobrevive ao recarregar', async () => {
  const box = op.getByRole('textbox', { name: /Texto da camada/ });
  await box.fill('Texto editado no e2e');
  await op.getByText('Salvo', { exact: false }).first().waitFor();
  await op.waitForTimeout(900); // debounce do autosave
  await op.reload();
  await op.getByRole('list', { name: 'Trechos do louvor' }).waitFor();
  const txt = await op.getByRole('textbox', { name: /Texto da camada/ }).inputValue();
  assert(txt === 'Texto editado no e2e', `texto não persistiu: "${txt}"`);
});

await step('desfazer reverte a edição', async () => {
  await op.getByRole('textbox', { name: /Texto da camada/ }).fill('Outra edição');
  await op.waitForTimeout(500);
  await op.getByRole('button', { name: /Desfazer/i }).click();
  const txt = await op.getByRole('textbox', { name: /Texto da camada/ }).inputValue();
  assert(txt !== 'Outra edição', 'desfazer não reverteu');
});

await step('operador abre e mostra 1/3', async () => {
  await op.goto(`${BASE}#/present/${projectId}`);
  const count = op.locator('.op-count');
  await count.waitFor();
  assert((await count.getAttribute('aria-label')) === 'Trecho 1 de 3', 'contador inicial errado');
});

const out = await ctx.newPage();
watch(out, 'telão');

await step('janela do telão carrega o mesmo louvor', async () => {
  await out.goto(`${BASE}#/output`);
  await out.locator('.stage').first().waitFor({ timeout: 8000 });
  await out.waitForFunction(() => document.querySelectorAll('[data-unit]').length > 0, null, { timeout: 8000 });
});

const outText = () => out.evaluate(() => [...document.querySelectorAll('.out [data-unit]')].map((e) => e.textContent).join(' ').replace(/\s+/g, ' ').trim());

await step('avançar no operador atualiza o telão (BroadcastChannel)', async () => {
  const before = await outText();
  // instala coletor de Motion Blur ANTES de avançar
  await out.evaluate(() => {
    window.__blur = { max: 0, filtered: 0, samples: 0 };
    const tick = () => {
      window.__blur.samples++;
      document.querySelectorAll('.stage-filters feGaussianBlur').forEach((n) => {
        const v = (n.getAttribute('stdDeviation') || '0 0').split(' ').map(Number);
        window.__blur.max = Math.max(window.__blur.max, ...v);
      });
      document.querySelectorAll('[data-unit]').forEach((u) => {
        if (u.style.filter && u.style.filter.includes('url(')) window.__blur.filtered++;
      });
      if (window.__blur.samples < 120) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await op.locator('.op').click({ position: { x: 5, y: 5 } });
  await op.keyboard.press('ArrowRight');
  await op.waitForFunction(() => document.querySelector('.op-count')?.getAttribute('aria-label') === 'Trecho 2 de 3');
  await out.waitForFunction((b) => ![...document.querySelectorAll('.out [data-unit]')].map((e) => e.textContent).join(' ').includes(b), before.slice(0, 12), { timeout: 4000 });
  const after = await outText();
  assert(after !== before, 'telão não mudou de trecho');
  assert(/Santo/.test(after), `trecho 2 esperado no telão, veio: "${after}"`);
});

await step('Motion Blur real: desfoque direcional aplicado durante o movimento', async () => {
  await out.waitForTimeout(1800);
  const b = await out.evaluate(() => window.__blur);
  assert(b.max > 0, `stdDeviation máximo ${b.max} (esperava > 0) em ${b.samples} quadros`);
});

await step('em repouso o filtro é removido das palavras (custo zero)', async () => {
  await out.waitForTimeout(1200);
  const stuck = await out.evaluate(() => [...document.querySelectorAll('[data-unit]')].filter((u) => u.style.filter && u.style.filter.includes('url(')).length);
  assert(stuck === 0, `${stuck} unidades ainda com filtro em repouso`);
});

await step('voltar (←) e tela preta (B) refletem no telão', async () => {
  await op.keyboard.press('ArrowLeft');
  await op.waitForFunction(() => document.querySelector('.op-count')?.getAttribute('aria-label') === 'Trecho 1 de 3');
  await op.keyboard.press('b');
  await out.waitForFunction(() => document.querySelector('.stage-black')?.getAttribute('data-on') === '1', null, { timeout: 3000 });
  await op.keyboard.press('b');
  await out.waitForFunction(() => document.querySelector('.stage-black')?.getAttribute('data-on') === '0', null, { timeout: 3000 });
});

await step('telão aberto DEPOIS recebe o estado atual (localStorage)', async () => {
  await op.keyboard.press('ArrowRight');
  await op.waitForFunction(() => document.querySelector('.op-count')?.getAttribute('aria-label') === 'Trecho 2 de 3');
  const late = await ctx.newPage();
  watch(late, 'telão-tardio');
  await late.goto(`${BASE}#/output`);
  await late.waitForFunction(() => document.querySelectorAll('.out [data-unit]').length > 0, null, { timeout: 8000 });
  const t = await late.evaluate(() => [...document.querySelectorAll('.out [data-unit]')].map((e) => e.textContent).join(' '));
  assert(/Santo/.test(t), `telão tardio mostrou "${t}"`);
  await late.close();
});

await step('atalhos personalizáveis: Esc cancela, conflito avisa, tecla nova vale no operador e no telão', async () => {
  await op.getByRole('button', { name: 'Atalhos de teclado' }).click();
  const dlg = op.locator('dialog[open]');
  await dlg.waitFor();
  const addBlack = dlg.getByRole('button', { name: /Adicionar tecla para Tela preta/ });
  const addReplay = dlg.getByRole('button', { name: /Adicionar tecla para Repetir animação/ });

  // Esc durante a captura cancela a captura, não fecha o diálogo
  await addBlack.click();
  await op.keyboard.press('Escape');
  await op.waitForTimeout(200);
  assert((await op.locator('dialog[open]').count()) === 1, 'Esc durante a captura fechou o diálogo');

  // atribui X a "Tela preta"
  await addBlack.click();
  await op.keyboard.press('x');
  await dlg.getByRole('button', { name: /Remover a tecla X de Tela preta/ }).waitFor({ timeout: 2000 });

  // conflito: X para "Repetir animação" tira de "Tela preta" e avisa
  await addReplay.click();
  await op.keyboard.press('x');
  const note = await dlg.locator('.sce-note').innerText();
  assert(/Tela preta/.test(note) && /Repetir animação/.test(note), `aviso de conflito ausente: "${note}"`);
  assert((await dlg.getByRole('button', { name: /Remover a tecla X de Repetir animação/ }).count()) === 1, 'X não foi para "Repetir animação"');

  // devolve X para "Tela preta"
  await addBlack.click();
  await op.keyboard.press('x');
  await dlg.getByRole('button', { name: /Remover a tecla X de Tela preta/ }).waitFor({ timeout: 2000 });

  // não permite número (1–9 são fixos)
  await addBlack.click();
  await op.keyboard.press('5');
  assert(/números 1–9/.test(await dlg.locator('.sce-note').innerText()), 'dígito deveria ser recusado');
  await op.keyboard.press('Escape');

  await dlg.getByRole('button', { name: 'Fechar', exact: true }).last().click();
  await op.locator('dialog[open]').waitFor({ state: 'detached' });

  // X no operador liga e desliga a tela preta do telão
  await op.locator('.op').click({ position: { x: 5, y: 5 } });
  await op.keyboard.press('x');
  await out.waitForFunction(() => document.querySelector('.stage-black')?.getAttribute('data-on') === '1', null, { timeout: 3000 });
  await op.keyboard.press('x');
  await out.waitForFunction(() => document.querySelector('.stage-black')?.getAttribute('data-on') === '0', null, { timeout: 3000 });

  // X apertado na JANELA DO TELÃO também chega ao operador
  await out.keyboard.press('x');
  await out.waitForFunction(() => document.querySelector('.stage-black')?.getAttribute('data-on') === '1', null, { timeout: 3000 });
  await out.keyboard.press('x');
  await out.waitForFunction(() => document.querySelector('.stage-black')?.getAttribute('data-on') === '0', null, { timeout: 3000 });
});

await step('atalhos persistem após recarregar e "Restaurar padrão" volta ao original', async () => {
  await op.reload();
  await op.locator('.op-count').waitFor();
  await op.getByRole('button', { name: 'Atalhos de teclado' }).click();
  const dlg = op.locator('dialog[open]');
  await dlg.getByRole('button', { name: /Remover a tecla X de Tela preta/ }).waitFor({ timeout: 2000 });
  await dlg.getByRole('button', { name: /Restaurar padrão/ }).click();
  await dlg.getByRole('button', { name: /Remover a tecla X de Tela preta/ }).waitFor({ state: 'detached', timeout: 2000 });
  await dlg.getByRole('button', { name: 'Fechar', exact: true }).last().click();
});

await step('modo offline: o telão recarrega sem rede (service worker)', async () => {
  await out.waitForTimeout(500);
  const swReady = await out.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return false;
    const r = await Promise.race([navigator.serviceWorker.ready, new Promise((r) => setTimeout(() => r(null), 5000))]);
    return !!r;
  });
  assert(swReady, 'service worker não ficou ativo');
  await ctx.setOffline(true);
  try {
    await out.reload();
    await out.waitForFunction(() => document.querySelectorAll('.out [data-unit]').length > 0, null, { timeout: 8000 });
  } finally {
    await ctx.setOffline(false);
  }
});

await step('GitHub Pages: o site funciona numa subpasta (/church-slide/), sem arquivo faltando, e abre offline', async () => {
  const sub = await startPreview(PORT + 1, '/church-slide/');
  const pg = await ctx.newPage();
  const bad = [];
  pg.on('response', (r) => r.status() >= 400 && bad.push(`${r.status()} ${r.url()}`));
  pg.on('requestfailed', (r) => bad.push(`falhou ${r.url()}`));
  watch(pg, 'subpasta');
  try {
    const url = `http://127.0.0.1:${PORT + 1}/church-slide/`;
    await pg.goto(url);
    await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
    await pg.locator('dialog input').first().fill('Subpasta');
    await pg.locator('dialog textarea').first().fill('Aleluia\nAleluia');
    await pg.getByRole('button', { name: /Criar e abrir/i }).click();
    await pg.waitForURL(/#\/edit\//);
    await pg.getByRole('list', { name: 'Trechos do louvor' }).waitFor();
    await pg.waitForFunction(() => [...document.fonts].some((f) => f.status === 'loaded'), null, { timeout: 8000 });
    const scope = await pg.evaluate(async () => (await navigator.serviceWorker.ready).scope);
    assert(scope.endsWith('/church-slide/'), `escopo do service worker: ${scope}`);
    await ctx.setOffline(true);
    try {
      await pg.reload();
      await pg.getByRole('list', { name: 'Trechos do louvor' }).waitFor({ timeout: 8000 });
    } finally {
      await ctx.setOffline(false);
    }
    assert(bad.length === 0, `requisições com erro:\n      ${bad.slice(0, 5).join('\n      ')}`);
  } finally {
    await pg.close();
    sub.close();
  }
});

await step('modo rápido (Impacto) + exportação: ZIP com um MP4 H.264 por trecho, animação + letra parada', async () => {
  const exp = await ctx.newPage();
  watch(exp, 'exportação');
  await exp.goto(BASE);
  await exp.getByRole('button', { name: /Novo louvor/i }).first().click();
  await exp.locator('dialog input').first().fill('Vem sobre mim');
  await exp.locator('dialog textarea').first().fill('Vem sobre mim Senhor\n\nEu quero te adorar\nSenhor');
  await exp.locator('dialog').getByText('Impacto', { exact: true }).click();
  await exp.getByRole('button', { name: /Criar e abrir/i }).click();
  await exp.waitForURL(/#\/edit\//);
  await exp.getByRole('list', { name: 'Trechos do louvor' }).waitFor();

  // fonte embutida: a Poppins do app (e não a do sistema) foi carregada e o texto usa peso/caixa do estilo
  await exp.waitForFunction(() => [...document.fonts].some((f) => f.family.replace(/"/g, '') === 'Poppins' && f.status === 'loaded'), null, { timeout: 8000 });
  const big = await exp.evaluate(() => {
    const w = [...document.querySelectorAll('.surface [data-w]')].find((e) => e.textContent === 'Senhor');
    return w ? { text: getComputedStyle(w).textTransform, size: parseFloat(getComputedStyle(w).fontSize) } : null;
  });
  const small = await exp.evaluate(() => {
    const w = [...document.querySelectorAll('.surface [data-w]')].find((e) => e.textContent === 'Vem');
    return w ? { text: getComputedStyle(w).textTransform, size: parseFloat(getComputedStyle(w).fontSize) } : null;
  });
  assert(big && small, 'palavras do estilo Impacto não encontradas');
  assert(big.text === 'uppercase' && small.text === 'lowercase', `caixa errada: grande=${big.text} pequena=${small.text}`);
  assert(big.size > small.size * 1.8, `palavra-chave deveria ser bem maior (${big.size} vs ${small.size})`);

  await exp.getByRole('button', { name: /Exportar vídeos/ }).click();
  await exp.getByRole('button', { name: /^Gerar 2 vídeos$/ }).click();
  await exp.getByRole('button', { name: /Baixar tudo/ }).waitFor({ timeout: 240000 });
  const [dl] = await Promise.all([exp.waitForEvent('download'), exp.getByRole('button', { name: /Baixar tudo/ }).click()]);
  assert(/\.zip$/.test(dl.suggestedFilename()), `nome do arquivo: ${dl.suggestedFilename()}`);
  const dir = mkdtempSync(join(tmpdir(), 'cs-e2e-'));
  const zipPath = join(dir, 'saida.zip');
  await dl.saveAs(zipPath);
  const have = spawnSync('unzip', ['-o', '-q', zipPath, '-d', dir]);
  assert(have.status === 0, 'unzip falhou — ZIP inválido');
  const mp4s = readdirSync(dir).filter((f) => f.endsWith('.mp4')).sort();
  assert(mp4s.length === 2, `esperava 2 vídeos, veio ${mp4s.length}`);
  assert(/^01 - /.test(mp4s[0]) && /^02 - /.test(mp4s[1]), `numeração fora de ordem: ${mp4s.join(' | ')}`);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,duration', '-of', 'json', join(dir, mp4s[0])], { encoding: 'utf8' });
  if (probe.status === 0) {
    const s = JSON.parse(probe.stdout).streams[0];
    assert(s.codec_name === 'h264' && s.width === 1920 && s.height === 1080, `vídeo inesperado: ${JSON.stringify(s)}`);
    assert(Number(s.duration) >= 5.5, `duração ${s.duration}s: faltou o tempo com a letra parada`);
    const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', join(dir, mp4s[0]), '-f', 'null', '-'], { encoding: 'utf8' });
    assert(dec.status === 0 && !dec.stderr.trim(), `vídeo não decodifica: ${dec.stderr.slice(0, 200)}`);
  } else {
    console.log('      (ffprobe ausente: conferi só a estrutura do ZIP)');
  }
  await exp.close();
});

await step('menu de clique direito: soltar a palavra mantém o lugar, arrastar move, desfazer volta em um passo', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'menu');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Menu');
  await pg.locator('dialog textarea').first().fill('Vem sobre mim Senhor');
  await pg.locator('dialog').getByText('Impacto', { exact: true }).click();
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  await pg.getByRole('list', { name: 'Trechos do louvor' }).waitFor();
  await pg.waitForTimeout(2200); // termina a animação de entrada
  const rectOf = (t) =>
    pg.evaluate((txt) => {
      const w = [...document.querySelectorAll('.surface [data-w]')].find((e) => e.textContent === txt);
      if (!w) return null;
      const r = w.getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2, w: r.width, h: r.height, fs: parseFloat(getComputedStyle(w).fontSize) };
    }, t);
  const before = await rectOf('Senhor');
  assert(before, 'palavra Senhor não achada');
  await pg.mouse.click(before.cx, before.cy, { button: 'right' });
  const menu = pg.getByRole('menu', { name: 'Ações do texto' });
  await menu.waitFor();
  for (const label of ['Soltar para mover', 'Duplicar palavra', 'Excluir palavra', 'Duplicar linha', 'Excluir linha', 'Trazer para frente', 'Subir uma camada', 'Descer uma camada', 'Enviar para trás', 'Duplicar camada']) {
    assert((await menu.getByRole('menuitem', { name: label }).count()) === 1, `item ausente no menu: ${label}`);
  }
  const box = await menu.boundingBox();
  assert(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= 1600 && box.y + box.height <= 900, 'menu saiu da janela');
  await menu.getByRole('menuitem', { name: 'Soltar para mover' }).click();
  await pg.waitForTimeout(150);
  const after = await rectOf('Senhor');
  assert(after, 'palavra sumiu depois de soltar');
  assert(Math.abs(after.cx - before.cx) < 2 && Math.abs(after.cy - before.cy) < 2, `a palavra pulou: (${before.cx.toFixed(1)},${before.cy.toFixed(1)}) → (${after.cx.toFixed(1)},${after.cy.toFixed(1)})`);
  assert(Math.abs(after.fs - before.fs) < 0.6, `o tamanho mudou: ${before.fs} → ${after.fs}`);
  const layers = await pg.evaluate(() => document.querySelectorAll('.surface [data-layer]').length);
  assert(layers === 2, `esperava 2 camadas, veio ${layers}`);

  // arrasta a palavra solta para baixo
  await pg.mouse.move(after.cx, after.cy);
  await pg.mouse.down();
  await pg.mouse.move(after.cx, after.cy + 120, { steps: 8 });
  await pg.mouse.up();
  await pg.waitForTimeout(150);
  const moved = await rectOf('Senhor');
  assert(moved.cy - after.cy > 100, `a palavra não acompanhou o arraste (${after.cy} → ${moved.cy})`);
  const stay = await rectOf('sobre');
  assert(stay, 'o resto do texto sumiu');

  // desfazer: arraste, depois a separação (uma única vez), voltando a 1 camada
  const undo = pg.getByRole('button', { name: /Desfazer/i });
  await undo.click(); // arraste
  await undo.click(); // separação
  await pg.waitForTimeout(150);
  const back = await rectOf('Senhor');
  assert(back && Math.abs(back.cx - before.cx) < 2 && Math.abs(back.cy - before.cy) < 2, 'desfazer não devolveu a palavra ao lugar');
  const n1 = await pg.evaluate(() => document.querySelectorAll('.surface [data-layer]').length);
  assert(n1 === 1, `depois de desfazer deveria ter 1 camada, veio ${n1}`);

  // excluir e duplicar palavra
  await pg.mouse.click(back.cx, back.cy, { button: 'right' });
  await pg.getByRole('menuitem', { name: 'Duplicar palavra' }).click();
  const dup = await pg.evaluate(() => [...document.querySelectorAll('.surface [data-w]')].filter((e) => e.textContent === 'Senhor').length);
  assert(dup === 2, `duplicar palavra: esperava 2 "Senhor", veio ${dup}`);
  await pg.close();
});

await step('miniaturas dos visuais (Novo louvor) cabem em poucas linhas, sem estourar a caixa', async () => {
  for (const vp of [{ width: 1600, height: 900 }, { width: 1100, height: 800 }]) {
    const c = await browser.newContext({ viewport: vp, locale: 'pt-BR' });
    await c.addInitScript(PT);
    const pg = await c.newPage();
    watch(pg, 'miniaturas');
    await pg.goto(BASE);
    await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
    await pg.waitForTimeout(700);
    const info = await pg.evaluate(() =>
      [...document.querySelectorAll('dialog[open] .np-theme')].map((card) => {
        const words = [...card.querySelectorAll('[data-w]')];
        const rows = new Set(words.map((w) => Math.round(w.getBoundingClientRect().top))).size;
        const tr = card.querySelector('.thumb, .stage')?.getBoundingClientRect();
        const out = words.some((w) => {
          const r = w.getBoundingClientRect();
          return !!tr && (r.right > tr.right + 1 || r.left < tr.left - 1 || r.bottom > tr.bottom + 1 || r.top < tr.top - 1);
        });
        return { name: card.textContent.trim().slice(0, 12), words: words.length, rows, out };
      }),
    );
    assert(info.length >= 6, `poucos visuais na lista (${info.length})`);
    for (const t of info) {
      assert(t.words > 0, `${t.name}: miniatura sem texto`);
      assert(t.rows <= 3, `${t.name}: ${t.rows} linhas na miniatura (${vp.width}px) — letra quebrando palavra por palavra`);
      assert(!t.out, `${t.name}: texto estoura a miniatura (${vp.width}px)`);
    }
    await c.close();
  }
});

await step('espaço entre linhas: diminuir aproxima de verdade, até as linhas quase se tocarem', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'linhas');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Linhas');
  await pg.locator('dialog textarea').first().fill('Vem sobre mim\nSenhor');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  await pg.getByRole('tab', { name: /^Texto$/ }).click();
  const gap = async (v) => {
    await pg.getByLabel('Espaço entre linhas (controle deslizante)').evaluate((el, v) => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      set.call(el, String(v));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, v);
    await pg.waitForTimeout(700);
    return pg.evaluate(() => {
      const ln = [...document.querySelectorAll('.surface .layer .ln')].filter((l) => l.textContent.trim()).map((l) => l.getBoundingClientRect());
      return ln[1].top - ln[0].top;
    });
  };
  const d125 = await gap(1.25);
  const d08 = await gap(0.8);
  const d05 = await gap(0.5);
  assert(d08 < d125 - 4, `0,8 deveria aproximar mais que 1,25 (${d08.toFixed(1)} vs ${d125.toFixed(1)}px)`);
  assert(d05 < d08 - 4, `0,5 deveria aproximar mais que 0,8 (${d05.toFixed(1)} vs ${d08.toFixed(1)}px)`);
  await pg.close();
});

await step('troca de cor (branco → verde): aparece branca, termina verde na tela e no vídeo exportado', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'cor');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Cor');
  await pg.locator('dialog textarea').first().fill('Aleluia');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  await pg.getByRole('tab', { name: /^Animação$/ }).click();
  // a troca de cor fica só na ferramenta de cor (não é mais um estilo pronto): marca tudo e liga (verde é o padrão)
  await pg.getByRole('button', { name: 'Marcar todas do trecho' }).click();
  await pg.getByRole('switch', { name: 'Trocar a cor das palavras marcadas' }).click();
  await pg.getByRole('button', { name: 'Ver animação' }).click();
  const colorOf = () =>
    pg.evaluate(() => {
      const w = document.querySelector('.surface [data-w]');
      return w ? getComputedStyle(w).color : null;
    });
  await pg.waitForTimeout(1300); // entrada (0,8 s) + um pouco da espera
  const early = await colorOf();
  assert(early === 'rgb(255, 255, 255)', `no começo deveria estar branca, está ${early}`);
  await pg.waitForFunction(() => {
    const w = document.querySelector('.surface [data-w]');
    return w && getComputedStyle(w).color === 'rgb(74, 222, 128)';
  }, null, { timeout: 8000 });
  // estado final nas miniaturas (tela estática)
  // vídeo: o último quadro é verde e o primeiro com texto é branco
  await pg.getByRole('button', { name: /Exportar vídeos/ }).click();
  await pg.getByRole('button', { name: /^Gerar 1 vídeo$/ }).click();
  await pg.getByRole('button', { name: /Baixar/ }).first().waitFor({ timeout: 240000 });
  const [dl] = await Promise.all([pg.waitForEvent('download'), pg.getByRole('button', { name: /Baixar/ }).first().click()]);
  const dir = mkdtempSync(join(tmpdir(), 'cs-cor-'));
  const file = join(dir, dl.suggestedFilename());
  await dl.saveAs(file);
  let mp4 = file;
  if (/\.zip$/.test(file)) {
    spawnSync('unzip', ['-o', '-q', file, '-d', dir]);
    mp4 = join(dir, readdirSync(dir).find((f) => f.endsWith('.mp4')));
  }
  const frame = (args) => spawnSync('ffmpeg', ['-v', 'error', ...args, '-i', mp4, '-frames:v', '1', '-vf', 'scale=480:270', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 26 }).stdout;
  const tally = (buf) => {
    let white = 0;
    let green = 0;
    for (let i = 0; i + 2 < buf.length; i += 3) {
      const [r, g, b] = [buf[i], buf[i + 1], buf[i + 2]];
      if (r > 225 && g > 225 && b > 225) white++;
      else if (g > 170 && r < 120 && b < 170) green++;
    }
    return { white, green };
  };
  const first = tally(frame(['-ss', '1.0'])); // entrada terminou, a cor ainda não começou a mudar muito
  const last = tally(frame(['-sseof', '-0.3']));
  assert(first.white > 80 && first.green < first.white * 0.2, `aos 1,0 s deveria estar branca: ${JSON.stringify(first)}`);
  assert(last.green > 80 && last.white < last.green * 0.2, `no fim deveria estar verde: ${JSON.stringify(last)}`);
  await pg.close();
});

await step('troca de cor só nas palavras marcadas: sequência vermelho → azul, começa no tempo escolhido, igual no telão', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'seleção');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Seleção de cor');
  await pg.locator('dialog textarea').first().fill('Vem sobre mim Senhor');
  await pg.locator('dialog').getByText('Simples', { exact: true }).click();
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  const pid = pg.url().split('/edit/')[1];
  await pg.waitForTimeout(1200);
  // marca só "Senhor" no slide
  const box = await pg.locator('.surface [data-w="3"]').boundingBox();
  await pg.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await pg.getByRole('tab', { name: /^Animação$/ }).click();
  await pg.getByText('1 palavra marcada').waitFor();
  await pg.getByRole('switch', { name: 'Trocar a cor das palavras marcadas' }).click();
  // sequência: vermelho → azul (pelo seletor de cor)
  const setHex = async (name, hex) => {
    await pg.getByRole('button', { name, exact: true }).click();
    const hexInput = pg.getByRole('textbox', { name: 'Cor em hexadecimal' });
    await hexInput.fill(hex);
    await pg.keyboard.press('Escape');
  };
  await setHex('Cor 1', '#ff0000');
  await pg.getByRole('button', { name: 'Adicionar cor à sequência' }).click();
  await setHex('Cor 2', '#0000ff');
  // adicionar e remover: uma 3ª cor entra e sai
  await pg.getByRole('button', { name: 'Adicionar cor à sequência' }).click();
  assert((await pg.getByRole('button', { name: 'Cor 3', exact: true }).count()) === 1, '3ª cor não foi adicionada');
  await pg.getByRole('button', { name: 'Cor 3', exact: true }).click();
  await pg.getByRole('button', { name: /Remover esta cor/ }).click();
  assert((await pg.getByRole('button', { name: 'Cor 3', exact: true }).count()) === 0, '3ª cor não foi removida');
  // começa 3 s depois de o trecho aparecer; troca em 1 s
  const start = pg.getByRole('textbox', { name: 'Começa em', exact: true });
  await start.fill('3');
  await start.press('Enter');
  const dur = pg.getByRole('textbox', { name: 'Tempo da troca', exact: true });
  await dur.fill('1');
  await dur.press('Enter');
  await pg.waitForTimeout(500);
  // mede no próprio navegador, quadro a quadro, a partir do "Ver de novo"
  const samples = await pg.evaluate(
    () =>
      new Promise((done) => {
        const out = [];
        const t0 = performance.now();
        [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Ver de novo').click();
        const tick = () => {
          const frames = document.querySelectorAll('.surface .text-frame');
          const ws = frames.length ? [...frames[frames.length - 1].querySelectorAll('[data-w]')] : [];
          if (ws.length === 4) out.push({ t: performance.now() - t0, c: ws.map((w) => getComputedStyle(w).color) });
          if (performance.now() - t0 < 5200) requestAnimationFrame(tick);
          else done(out);
        };
        requestAnimationFrame(tick);
      }),
  );
  const rgb = (c) => c.match(/\d+/g).slice(0, 3).map(Number);
  assert(samples.length > 50, `poucos quadros medidos (${samples.length})`);
  for (const s of samples) for (const k of [0, 1, 2]) assert(s.c[k] === 'rgb(255, 255, 255)', `palavra não marcada mudou de cor em ${s.t.toFixed(0)} ms: ${s.c[k]}`);
  const early = samples.filter((s) => s.t < 2800);
  assert(early.length && early.every((s) => s.c[3] === 'rgb(255, 255, 255)'), 'a troca começou antes dos 3 s');
  const red = samples.find((s) => {
    const [r, g, b] = rgb(s.c[3]);
    return r > 230 && g < 40 && b < 40;
  });
  const blueIdx = samples.findIndex((s) => s.c[3] === 'rgb(0, 0, 255)');
  assert(red, 'não passou pelo vermelho');
  assert(blueIdx >= 0, `não terminou no azul: ${samples[samples.length - 1].c[3]}`);
  assert(red.t < samples[blueIdx].t, 'a ordem da sequência não foi respeitada');
  assert(red.t > 3000 && samples[blueIdx].t < 4600, `tempos fora do esperado: vermelho ${red.t.toFixed(0)} ms, azul ${samples[blueIdx].t.toFixed(0)} ms`);

  // desmarcar: tirar a troca da palavra faz ela voltar à cor original na hora
  await pg.getByRole('switch', { name: 'Trocar a cor das palavras marcadas' }).click();
  await pg.waitForFunction(() => [...document.querySelectorAll('.surface .text-frame')].pop()?.querySelector('[data-w="3"]') && getComputedStyle([...document.querySelectorAll('.surface .text-frame')].pop().querySelector('[data-w="3"]')).color === 'rgb(255, 255, 255)', null, { timeout: 3000 });
  await pg.keyboard.press('Control+z');
  await pg.waitForTimeout(400);

  // telão: mesma regra (só "Senhor" muda e termina azul)
  const op2 = await ctx.newPage();
  watch(op2, 'operador-cor');
  await op2.goto(`${BASE}#/present/${pid}`);
  await op2.locator('.op-count').waitFor();
  const out2 = await ctx.newPage();
  watch(out2, 'telão-cor');
  await out2.goto(`${BASE}#/output`);
  await out2.waitForFunction(() => document.querySelectorAll('.out [data-w]').length === 4, null, { timeout: 8000 });
  await out2.waitForFunction(() => getComputedStyle(document.querySelector('.out [data-w="3"]')).color === 'rgb(0, 0, 255)', null, { timeout: 9000 });
  const outColors = await out2.evaluate(() => [...document.querySelectorAll('.out [data-w]')].map((w) => getComputedStyle(w).color));
  assert(outColors.slice(0, 3).every((c) => c === 'rgb(255, 255, 255)'), `no telão outras palavras mudaram: ${outColors}`);
  await out2.close();
  await op2.close();

  // vídeo exportado: no último quadro "Senhor" está azul e o resto continua branco
  await pg.getByRole('button', { name: /Exportar vídeos/ }).click();
  await pg.getByRole('button', { name: /^Gerar 1 vídeo$/ }).click();
  await pg.getByRole('button', { name: /Baixar/ }).first().waitFor({ timeout: 240000 });
  const [dl] = await Promise.all([pg.waitForEvent('download'), pg.getByRole('button', { name: /Baixar/ }).first().click()]);
  const dir = mkdtempSync(join(tmpdir(), 'cs-sel-'));
  let file = join(dir, dl.suggestedFilename());
  await dl.saveAs(file);
  if (/\.zip$/.test(file)) {
    spawnSync('unzip', ['-o', '-q', file, '-d', dir]);
    file = join(dir, readdirSync(dir).find((f) => f.endsWith('.mp4')));
  }
  const last = spawnSync('ffmpeg', ['-v', 'error', '-sseof', '-0.3', '-i', file, '-frames:v', '1', '-vf', 'scale=480:270', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 26 }).stdout;
  let white = 0;
  let blue = 0;
  for (let i = 0; i + 2 < last.length; i += 3) {
    const [r, g, b] = [last[i], last[i + 1], last[i + 2]];
    if (r > 225 && g > 225 && b > 225) white++;
    else if (b > 180 && r < 80 && g < 80) blue++;
  }
  assert(blue > 60, `no vídeo "Senhor" não ficou azul (${blue} px azuis)`);
  assert(white > 60, `no vídeo as palavras não marcadas deveriam continuar brancas (${white} px brancos)`);
  await pg.close();
});

await step('legibilidade: frases curtas, médias e longas nunca abaixo da letra mínima nem fora do slide', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'legibilidade');
  const cases = [
    ['Impacto', 'Pai\nTu és bom, tu és fiel e o teu amor não tem fim'],
    ['Impacto', 'Eu me rendo ao teu amor, eu me rendo ao teu querer, eu me prostro aos teus pés'],
    ['Impacto', 'Santo'],
    ['Simples', 'Porque Ele vive posso crer no amanhã, porque Ele vive temor não há, mas eu bem sei, eu sei que a minha vida está nas mãos do meu Jesus que vivo está'],
  ];
  for (const [vp, label] of [[{ width: 1600, height: 900 }, '1600×900'], [{ width: 1280, height: 720 }, '1280×720']]) {
    await pg.setViewportSize(vp);
    for (const [theme, text] of cases) {
      await pg.goto(BASE);
      await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
      await pg.locator('dialog input').first().fill(`Legível ${label} ${cases.indexOf(cases.find((c) => c[1] === text))}`);
      await pg.locator('dialog textarea').first().fill(text);
      await pg.locator('dialog').getByText(theme, { exact: true }).click();
      await pg.getByRole('button', { name: /Criar e abrir/i }).click();
      await pg.waitForURL(/#\/edit\//);
      await pg.waitForTimeout(1600);
      const r = await pg.evaluate(() => {
        const st = document.querySelector('.surface .stage').getBoundingClientRect();
        let min = Infinity;
        const fora = [];
        document.querySelectorAll('.surface .stage [data-w]').forEach((w) => {
          min = Math.min(min, parseFloat(getComputedStyle(w).fontSize));
          const q = w.getBoundingClientRect();
          if (q.left < st.left - 1 || q.right > st.right + 1 || q.top < st.top - 1 || q.bottom > st.bottom + 1) fora.push(w.textContent);
        });
        return { pct: (min / st.height) * 100, fora };
      });
      assert(r.pct >= 4.45, `${label} "${text.slice(0, 24)}…": letra de ${r.pct.toFixed(2)}% da altura`);
      assert(!r.fora.length, `${label} "${text.slice(0, 24)}…": fora do slide: ${r.fora.join(' ')}`);
    }
  }
  await pg.close();
});

await step('proporção automática (Impacto): linhas com mais palavras ficam menores e terminam no mesmo comprimento da palavra grande', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'proporção');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Proporção');
  await pg.locator('dialog textarea').first().fill('Grande é o Senhor e muito digno de louvor\nNa cidade do nosso Deus\n\nEu te louvo, Senhor, com todo o meu coração');
  await pg.locator('dialog').getByText('Impacto', { exact: true }).click();
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  const lines = () =>
    pg.evaluate(() => {
      const layer = document.querySelector('.surface .layer');
      const stageH = document.querySelector('.surface .stage').getBoundingClientRect().height;
      return {
        block: layer.clientWidth,
        stageH,
        ls: [...layer.querySelectorAll('.ln')]
          .filter((l) => l.textContent.trim())
          .map((l) => {
            const r = document.createRange();
            r.selectNodeContents(l);
            return { t: l.textContent.trim(), w: r.getBoundingClientRect().width, fs: parseFloat(getComputedStyle(l).fontSize), wrap: l.dataset.wrap === '1' };
          }),
      };
    });
  for (const slide of [0, 1]) {
    await pg.getByRole('list', { name: 'Trechos do louvor' }).locator('li').nth(slide).click();
    await pg.waitForTimeout(1800);
    const { block, stageH, ls } = await lines();
    const big = ls.reduce((a, b) => (b.fs > a.fs ? b : a));
    // comprimento-alvo: o da palavra grande, ou 36% da caixa se ela for curta demais (legibilidade)
    const target = Math.max(big.w, block * 0.36);
    assert(ls.length >= 2, `trecho ${slide + 1}: esperava várias linhas`);
    for (const l of ls) {
      // linhas curtas só crescem até ~60% da palavra grande; linhas que quebraram por legibilidade não igualam
      if (l !== big && l.fs < big.fs * 0.6 && !l.wrap) assert(Math.abs(l.w - target) / target < 0.04, `trecho ${slide + 1}: "${l.t}" tem ${l.w.toFixed(0)}px e o alvo é ${target.toFixed(0)}px`);
      if (l !== big) assert(l.fs < big.fs * 0.7, `trecho ${slide + 1}: "${l.t}" deveria ser bem menor que a palavra grande`);
      assert(l.fs >= stageH * 0.045 - 0.5, `trecho ${slide + 1}: "${l.t}" ficou abaixo da letra mínima (${((l.fs / stageH) * 100).toFixed(2)}% da altura)`);
    }
  }
  await pg.close();
});

await step('tema claro/escuro: botão troca, preferência fica salva e nada fica com a cor do outro tema', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'tema');
  await pg.goto(BASE);
  // ponto de partida conhecido
  await pg.evaluate(() => localStorage.setItem('cs:theme', JSON.stringify('light')));
  await pg.reload();
  const theme = () => pg.evaluate(() => document.documentElement.dataset.theme);
  assert((await theme()) === 'light', 'não começou claro');
  await pg.getByRole('button', { name: 'Usar tema escuro' }).click();
  assert((await theme()) === 'dark', 'botão não trocou para escuro');
  await pg.reload();
  assert((await theme()) === 'dark', 'a preferência não sobreviveu ao recarregar');

  // varre a tela: em tema escuro nenhum fundo claro sobra (fora do slide e das amostras de cor), e vice-versa
  const leftovers = (dark) =>
    pg.evaluate((dark) => {
      const lum = (c) => {
        const m = c.match(/[\d.]+/g);
        if (!m) return null;
        // color-mix() volta como "color(srgb r g b / a)" com canais de 0 a 1
        const unit = c.startsWith('color(') ? 255 : 1;
        const [r, g, b] = m.slice(0, 3).map((x) => Number(x) * unit);
        const a = m.length > 3 ? Number(m[3]) : 1;
        if (a < 0.6) return null;
        return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      };
      const bad = [];
      for (const el of document.querySelectorAll('body *')) {
        // o slide e as miniaturas (fundo preto atrás do slide) são sempre escuros, em qualquer tema
        if (el.closest('.stage, .thumb, [class*="thumb"], .swatch, .color-swatch, .cp, .cfx-path, .cp-now, svg, .sel-wrap')) continue; // alças ficam sobre o slide (sempre claras, como no Canva)
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || getComputedStyle(el).visibility === 'hidden') continue;
        const L = lum(getComputedStyle(el).backgroundColor);
        if (L === null) continue;
        if (dark ? L > 0.75 : L < 0.08) bad.push(`${el.tagName.toLowerCase()}.${[...el.classList].join('.')}`);
      }
      return [...new Set(bad)].slice(0, 6);
    }, dark);
  const tour = async (dark) => {
    const where = [];
    let b = await leftovers(dark);
    if (b.length) where.push(`biblioteca: ${b}`);
    await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
    b = await leftovers(dark);
    if (b.length) where.push(`novo louvor: ${b}`);
    await pg.locator('dialog textarea').first().fill('Vem sobre mim Senhor');
    await pg.getByRole('button', { name: /Criar e abrir/i }).click();
    await pg.waitForURL(/#\/edit\//);
    await pg.waitForTimeout(800);
    for (const tab of ['Texto', 'Palavras', 'Fundo', 'Animação']) {
      await pg.getByRole('tab', { name: tab, exact: true }).click();
      b = await leftovers(dark);
      if (b.length) where.push(`editor/${tab}: ${b}`);
    }
    const box = await pg.locator('.surface [data-w="0"]').boundingBox();
    await pg.mouse.click(box.x + 5, box.y + 5, { button: 'right' });
    b = await leftovers(dark);
    if (b.length) where.push(`menu: ${b}`);
    await pg.keyboard.press('Escape');
    await pg.getByRole('button', { name: /Exportar vídeos/ }).click();
    b = await leftovers(dark);
    if (b.length) where.push(`exportar: ${b}`);
    await pg.keyboard.press('Escape');
    const id = pg.url().split('/edit/')[1];
    await pg.goto(`${BASE}#/present/${id}`);
    await pg.locator('.op-count').waitFor();
    b = await leftovers(dark);
    if (b.length) where.push(`operador: ${b}`);
    await pg.goto(BASE);
    return where;
  };
  const darkBad = await tour(true);
  assert(!darkBad.length, `fundos claros no tema escuro: ${darkBad.join(' | ')}`);
  await pg.getByRole('button', { name: 'Usar tema claro' }).click();
  assert((await theme()) === 'light', 'não voltou para o claro');
  await pg.waitForFunction(() => !document.documentElement.classList.contains('theme-switching'));
  await pg.waitForTimeout(600); // fim da transição suave
  const lightBad = await tour(false);
  assert(!lightBad.length, `fundos escuros no tema claro: ${lightBad.join(' | ')}`);
  // outra janela aberta acompanha a troca
  const other = await ctx.newPage();
  await other.goto(BASE);
  await pg.getByRole('button', { name: 'Usar tema escuro' }).click();
  await other.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, { timeout: 3000 });
  await other.close();
  await pg.getByRole('button', { name: 'Usar tema claro' }).click();
  await pg.close();
});

await step('apoio via Pix: convite opcional depois de gerar, QR lido como o código Pix certo, "Agora não" some', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'apoio');
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
  await pg.goto(BASE);
  await pg.evaluate(() => localStorage.removeItem('cs:support-snooze-until'));
  // botão fixo na biblioteca
  await pg.getByRole('button', { name: 'Apoiar o projeto' }).click();
  const qr = pg.locator('dialog[open] .pix-qr');
  await qr.waitFor();
  const png = join(mkdtempSync(join(tmpdir(), 'cs-pix-')), 'qr.png');
  await pg.waitForTimeout(400); // fim da animação de abertura do diálogo
  await qr.screenshot({ path: png, scale: 'device' });
  const dec = spawnSync('python3', ['-c', 'import cv2,sys; i=cv2.imread(sys.argv[1]); i=cv2.resize(i,None,fx=4,fy=4,interpolation=cv2.INTER_NEAREST); i=cv2.copyMakeBorder(i,40,40,40,40,cv2.BORDER_CONSTANT,value=(255,255,255)); print(cv2.QRCodeDetector().detectAndDecode(i)[0])', png], { encoding: 'utf8' });
  const expected = /PIX_CODE =\s*'([^']+)'/.exec(readFileSync(new URL('../src/core/support.ts', import.meta.url), 'utf8'))[1];
  const code = dec.stdout.trim();
  assert(code.startsWith('000201') && code.includes('BR.GOV.BCB.PIX'), `QR não é um Pix: "${code.slice(0, 40)}"`);
  assert(code === expected, 'QR diferente do código Pix');
  await pg.getByRole('button', { name: 'Copiar código Pix' }).click();
  await pg.getByRole('button', { name: 'Código copiado' }).waitFor();
  const clip = await pg.evaluate(() => navigator.clipboard.readText());
  assert(clip === code, 'o código copiado não é o mesmo do QR');
  await pg.keyboard.press('Escape');

  // depois de gerar os vídeos: convite aparece, não bloqueia o download, e "Agora não" esconde nas próximas vezes
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog textarea').first().fill('Aleluia');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  const gen = async () => {
    await pg.getByRole('button', { name: /Exportar vídeos/ }).click();
    // o resultado anterior continua guardado (a exportação vive fora do diálogo): "Refazer" para gerar de novo
    const redo = pg.locator('dialog[open]').getByRole('button', { name: 'Refazer', exact: true });
    if (await redo.count()) await redo.click();
    await pg.getByRole('button', { name: /^Gerar 1 vídeo$/ }).click();
    await pg.getByRole('button', { name: /Baixar tudo/ }).waitFor({ timeout: 240000 });
  };
  await gen();
  assert(await pg.locator('dialog[open] .support').isVisible(), 'convite não apareceu depois de gerar');
  assert(await pg.getByRole('button', { name: /Baixar tudo/ }).isEnabled(), 'download não pode depender do apoio');
  await pg.getByRole('button', { name: 'Agora não' }).click();
  assert(!(await pg.locator('dialog[open] .support').count()), '"Agora não" não escondeu');
  await pg.keyboard.press('Escape');
  await gen();
  assert(!(await pg.locator('dialog[open] .support').count()), 'convite voltou logo depois de "Agora não"');
  await pg.keyboard.press('Escape');
  await pg.close();
});

await step('menus suspensos: teclado, escolha dentro de diálogo (por cima e clicável), Esc fecha só o menu', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'menus');
  await pg.goto(BASE);
  const sort = pg.getByRole('combobox', { name: 'Ordenar' });
  await sort.focus();
  await pg.keyboard.press('ArrowDown');
  await pg.getByRole('listbox', { name: 'Ordenar' }).waitFor();
  await pg.keyboard.press('End');
  const last = await pg.getByRole('option').last().textContent();
  await pg.keyboard.press('Enter');
  assert((await sort.textContent()).includes(last), `não escolheu a última opção (${last})`);
  // dentro de um diálogo
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog textarea').first().fill('linha um\nlinha dois\nlinha três\n\nlinha quatro');
  const mode = pg.getByRole('combobox', { name: 'Como dividir a letra' });
  await mode.click();
  // a lista precisa aparecer POR CIMA do diálogo (antes ela abria atrás dele e não dava para escolher)
  const opt = pg.getByRole('option', { name: /linha/i }).first();
  await opt.waitFor();
  const onTop = await opt.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && el.contains(hit);
  });
  assert(onTop, 'a lista de opções ficou escondida atrás do diálogo');
  const before = await pg.locator('.np-count').textContent();
  await opt.click();
  assert(/linha/i.test(await mode.textContent()), `não escolheu "por linha": ${await mode.textContent()}`);
  assert((await pg.locator('.np-count').textContent()) !== before, 'a contagem de trechos não mudou');
  await mode.click();
  await pg.getByRole('listbox').waitFor();
  await pg.keyboard.press('Escape');
  assert(!(await pg.getByRole('listbox').count()), 'Esc não fechou o menu');
  assert(await pg.locator('dialog[open]').count(), 'Esc fechou o diálogo junto');
  await pg.keyboard.press('Escape');
  await pg.close();
});

await step('alças da caixa (estilo Canva): canto aumenta/diminui, lateral muda a largura, botão gira, desfazer volta', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'alças');
  await pg.setViewportSize({ width: 1366, height: 768 });
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog textarea').first().fill('Vem sobre mim Senhor');
  await pg.locator('dialog').getByText('Simples', { exact: true }).click();
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  await pg.locator('.grip-se').waitFor();
  const style = () => pg.evaluate(() => { const l = document.querySelector('.surface [data-layer]'); return { fs: parseFloat(getComputedStyle(l).fontSize), w: l.offsetWidth, t: l.style.transform }; });
  const s0 = await style();
  // canto: puxa para fora → letra maior
  let g = await pg.locator('.grip-se').boundingBox();
  await pg.mouse.move(g.x + 6, g.y + 6);
  await pg.mouse.down();
  await pg.mouse.move(g.x + 60, g.y + 30, { steps: 6 });
  await pg.mouse.up();
  const s1 = await style();
  assert(s1.fs > s0.fs * 1.05, `canto não aumentou a letra (${s0.fs} → ${s1.fs})`);
  // lateral: puxa para dentro → caixa mais estreita, letra igual
  g = await pg.locator('.grip-e').boundingBox();
  await pg.mouse.move(g.x + 3, g.y + 10);
  await pg.mouse.down();
  await pg.mouse.move(g.x - 120, g.y + 10, { steps: 6 });
  await pg.mouse.up();
  const s2 = await style();
  assert(s2.w < s1.w - 50, `lateral não estreitou a caixa (${s1.w} → ${s2.w})`);
  assert(Math.abs(s2.fs - s1.fs) < 0.5, 'lateral não deveria mudar o tamanho da letra');
  // girar: arrasta o botão de baixo para o lado → ângulo diferente de 0
  const sel = await pg.locator('.sel').boundingBox();
  const c = { x: sel.x + sel.width / 2, y: sel.y + sel.height / 2 };
  g = await pg.locator('.grip-rot').boundingBox();
  await pg.mouse.move(g.x + 14, g.y + 14);
  await pg.mouse.down();
  const r = Math.hypot(g.x + 14 - c.x, g.y + 14 - c.y);
  const a = Math.PI / 2 + (30 * Math.PI) / 180;
  await pg.mouse.move(c.x + r * Math.cos(a), c.y + r * Math.sin(a), { steps: 10 });
  await pg.mouse.up();
  const s3 = await style();
  const deg = Number(/rotate\((-?[\d.]+)deg\)/.exec(s3.t)?.[1]);
  assert(deg > 25 && deg < 35, `giro esperado ~30°, veio ${s3.t}`);
  // clique duplo volta a 0° (depois de uma pausa: gestos seguidos viram um único passo de desfazer)
  await pg.waitForTimeout(900);
  await pg.getByRole('button', { name: /Girar o texto/ }).dblclick();
  assert(!(await style()).t.includes('rotate'), 'clique duplo não voltou a 0°');
  // desfazer volta o giro
  await pg.keyboard.press('Control+z');
  await pg.waitForTimeout(200);
  assert((await style()).t.includes('rotate'), 'desfazer não trouxe o giro de volta');
  await pg.close();
});

await step('ímã na borda: o texto encosta e gruda na borda do slide; continuar arrastando para fora solta', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'ímã');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Ímã');
  await pg.locator('dialog textarea').first().fill('Santo');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  const surf = pg.locator('.surface').first();
  await pg.locator('.surface [data-w]').first().waitFor();
  const s = await surf.boundingBox();
  // estreita a caixa para caber folga até a borda
  await pg.getByRole('tab', { name: /^Texto$/ }).click();
  const word = await pg.locator('.surface [data-w]').first().boundingBox();
  await pg.mouse.click(word.x + word.width / 2, word.y + word.height / 2);
  const sel = pg.locator('.sel').first();
  await sel.waitFor();
  const drag = async (dx) => {
    const b = await pg.locator('.surface [data-w]').first().boundingBox();
    const x = b.x + b.width / 2;
    const y = b.y + b.height / 2;
    await pg.mouse.move(x, y);
    await pg.mouse.down();
    await pg.mouse.move(x + dx, y, { steps: 12 });
    const hot = await pg.locator('.g-edge-l').count();
    await pg.mouse.up();
    await pg.waitForTimeout(250);
    return hot;
  };
  const b0 = await sel.boundingBox();
  // leva a borda esquerda da caixa para 5 px da borda do slide: tem de grudar em 0
  const hot = await drag(s.x + 5 - b0.x);
  let b1 = await sel.boundingBox();
  assert(hot === 1, 'a borda esquerda deveria acender durante o encaixe');
  assert(Math.abs(b1.x - s.x) <= 1.5, `a caixa deveria encostar na borda (diferença ${(b1.x - s.x).toFixed(1)} px)`);
  // continua para fora: solta e segue o mouse
  await drag(-40);
  b1 = await sel.boundingBox();
  assert(b1.x < s.x - 25, `continuando para fora, a caixa deveria passar da borda (${(b1.x - s.x).toFixed(1)} px)`);
  await pg.close();
});

await step('ímã: margem segura gruda; o botão "Ímã" desligado deixa o movimento livre (sem borda nem centro)', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'ímã 2');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Ímã 2');
  await pg.locator('dialog textarea').first().fill('Santo');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  await pg.locator('.surface [data-w]').first().waitFor();
  const s = await pg.locator('.surface').first().boundingBox();
  const w0 = await pg.locator('.surface [data-w]').first().boundingBox();
  await pg.mouse.click(w0.x + w0.width / 2, w0.y + w0.height / 2);
  const sel = pg.locator('.sel').first();
  await sel.waitFor();
  const dragTo = async (targetTop) => {
    const b = await sel.boundingBox();
    const w = await pg.locator('.surface [data-w]').first().boundingBox();
    const x = w.x + w.width / 2;
    const y = w.y + w.height / 2;
    await pg.mouse.move(x, y);
    await pg.mouse.down();
    await pg.mouse.move(x, y + (targetTop - b.y), { steps: 12 });
    const safeHot = await pg.locator('.g-safe[data-hot="1"]').count();
    const edgeHot = await pg.locator('.g-edge-t').count();
    await pg.mouse.up();
    await pg.waitForTimeout(250);
    return { safeHot, edgeHot, top: (await sel.boundingBox()).y };
  };
  // margem segura (5% da altura): chegando a 4 px dela, gruda nela
  const safeY = s.y + s.height * 0.05;
  let r = await dragTo(safeY + 4);
  assert(r.safeHot === 1 && Math.abs(r.top - safeY) <= 1.5, `deveria grudar na margem segura (topo ${r.top.toFixed(1)} × ${safeY.toFixed(1)})`);
  // borda de cima
  r = await dragTo(s.y + 4);
  assert(r.edgeHot === 1 && Math.abs(r.top - s.y) <= 1.5, `deveria grudar na borda de cima (${(r.top - s.y).toFixed(1)} px)`);
  // desliga o ímã: o mesmo movimento para perto da borda não gruda
  await pg.getByRole('switch', { name: /Alinhamento magnético/ }).click();
  r = await dragTo(s.y + 6);
  assert(r.edgeHot === 0 && Math.abs(r.top - (s.y + 6)) <= 1.5, `com o ímã desligado o texto deveria parar onde soltei (${(r.top - s.y).toFixed(1)} px)`);
  const wc = await pg.locator('.surface [data-w]').first().boundingBox();
  // centro também desligado: perto do centro não puxa
  const b = await sel.boundingBox();
  const cxNow = b.x + b.width / 2;
  const targetCx = s.x + s.width / 2 + 5;
  await pg.mouse.move(wc.x + wc.width / 2, wc.y + wc.height / 2);
  await pg.mouse.down();
  await pg.mouse.move(wc.x + wc.width / 2 + (targetCx - cxNow), wc.y + wc.height / 2, { steps: 10 });
  await pg.mouse.up();
  await pg.waitForTimeout(250);
  const b2 = await sel.boundingBox();
  assert(Math.abs(b2.x + b2.width / 2 - targetCx) <= 1.5, 'com o ímã desligado o centro não deveria puxar');
  // a preferência vale também para o Estúdio e fica salva
  assert((await pg.evaluate(() => localStorage.getItem('cs:snap-enabled'))) === 'false', 'a escolha do ímã fica salva');
  await pg.getByRole('switch', { name: /Alinhamento magnético/ }).click();
  await pg.close();
});

await step('seleção múltipla no editor (Ctrl + clique): arrastar move os dois textos juntos e o estilo vale para ambos', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'multi');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Multi');
  await pg.locator('dialog textarea').first().fill('Santo');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  const pid = pg.url().split('/edit/')[1];
  await pg.getByRole('tab', { name: /Elementos/ }).click();
  await pg.getByRole('button', { name: /Texto livre/ }).click();
  const words = pg.locator('.surface .layer');
  await pg.waitForFunction(() => document.querySelectorAll('.surface .layer').length === 2);
  const a = await pg.locator('.surface [data-w]', { hasText: 'Santo' }).first().boundingBox();
  const bTxt = await pg.locator('.surface [data-w]', { hasText: 'Novo' }).first().boundingBox();
  // "Santo" pela ponta esquerda (o texto livre nasce no meio, por cima dele)
  await pg.mouse.click(a.x + 12, a.y + a.height / 2);
  await pg.keyboard.down('Control');
  await pg.mouse.click(bTxt.x + bTxt.width / 2, bTxt.y + bTxt.height / 2);
  await pg.keyboard.up('Control');
  await pg.locator('.sel-count', { hasText: '2 textos selecionados' }).waitFor();
  // arrasta o grupo pela primeira palavra
  const a2 = await pg.locator('.surface [data-w]', { hasText: 'Santo' }).first().boundingBox();
  const s0 = await pg.locator('.surface').first().boundingBox();
  const pos0 = await pg.evaluate(() => {
    const ls = [...document.querySelectorAll('.surface .layer')];
    const pick = (i) => ({ x: parseFloat(ls[i].style.left), y: parseFloat(ls[i].style.top) });
    return { lyr: pick(0), free: pick(1) };
  });
  await pg.mouse.move(a2.x + 12, a2.y + a2.height / 2);
  await pg.keyboard.down('Alt'); // sem ímã: aqui o que importa é andar junto
  await pg.mouse.down();
  await pg.mouse.move(a2.x + 12 + 60, a2.y + a2.height / 2 + 30, { steps: 8 });
  await pg.mouse.up();
  await pg.keyboard.up('Alt');
  await pg.waitForTimeout(1200); // salvamento automático
  // o texto da letra se reajusta perto da borda, então conferimos a posição salva de cada camada
  const pos = await pg.evaluate(
    (id) =>
      new Promise((res) => {
        const r = indexedDB.open('church-slide');
        r.onsuccess = () => {
          const g = r.result.transaction('projects', 'readonly').objectStore('projects').get(id);
          g.onsuccess = () => res(g.result.slides[0].layers.map((l) => ({ role: l.role, x: l.style.x, y: l.style.y })));
        };
      }),
    pid,
  );
  const lyr = pos.find((l) => l.role === 'lyrics');
  const free = pos.find((l) => l.role === 'free');
  const dx = (60 / s0.width) * 100;
  const dy = (30 / s0.height) * 100;
  assert(Math.abs(lyr.x - pos0.lyr.x - dx) < 0.3 && Math.abs(free.x - pos0.free.x - dx) < 0.3, `os dois deveriam andar ${dx.toFixed(1)}% (${(lyr.x - pos0.lyr.x).toFixed(1)} / ${(free.x - pos0.free.x).toFixed(1)})`);
  assert(Math.abs(lyr.y - pos0.lyr.y - dy) < 0.3 && Math.abs(free.y - pos0.free.y - dy) < 0.3, 'o segundo texto também desce junto');
  // estilo em lote: liga "Inverter cores" com os dois selecionados
  await pg.getByRole('tab', { name: /^Texto$/ }).click();
  await pg.getByText('2 textos selecionados.').waitFor();
  await pg.getByRole('switch', { name: 'Ativar Inverter cores' }).click();
  await pg.waitForTimeout(300);
  const blends = await words.evaluateAll((els) => els.map((e) => getComputedStyle(e).mixBlendMode));
  assert(blends.length === 2 && blends.every((b) => b === 'difference'), `os dois textos deveriam inverter cores (${blends.join(', ')})`);
  await pg.close();
});

await step('texto: botão "Texto" na barra, duplo clique edita no palco, várias palavras marcadas se soltam juntas', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'texto no palco');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('No palco');
  await pg.locator('dialog textarea').first().fill('vem sobre mim agora');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  const pid = pg.url().split('/edit/')[1];
  const layersOf = () =>
    pg.evaluate(
      (id) =>
        new Promise((res) => {
          const r = indexedDB.open('church-slide');
          r.onsuccess = () => {
            const g = r.result.transaction('projects', 'readonly').objectStore('projects').get(id);
            g.onsuccess = () => res(g.result.slides[0].layers.map((l) => ({ role: l.role, text: l.text })));
          };
        }),
      pid,
    );
  await pg.locator('.surface [data-w]').first().waitFor();

  // 1. botão "Texto": cria o texto livre e já abre para digitar
  await pg.getByRole('button', { name: /^Texto$/ }).first().click();
  const box = pg.getByRole('textbox', { name: 'Editar texto no palco' });
  await box.waitFor();
  await box.fill('Aleluia');
  await pg.keyboard.press('Escape');
  await box.waitFor({ state: 'detached' });
  await pg.waitForTimeout(1200);
  let ls = await layersOf();
  assert(ls.some((l) => l.role === 'free' && l.text === 'Aleluia'), `o texto livre novo deveria ter "Aleluia": ${JSON.stringify(ls)}`);

  // 2. duplo clique numa palavra da letra edita a letra ali mesmo
  const w = await pg.locator('.surface [data-w]', { hasText: 'vem' }).first().boundingBox();
  await pg.mouse.dblclick(w.x + w.width / 2, w.y + w.height / 2);
  await box.waitFor();
  const norm = (t) => t.replace(/\s+/g, ' ').trim();
  assert(norm(await box.inputValue()) === 'vem sobre mim agora', `a caixa abre com o texto da camada clicada (${await box.inputValue()})`);
  await box.fill('vem sobre mim agora Senhor');
  await pg.locator('.sa-bar').click({ position: { x: 4, y: 4 } }); // clicar fora termina
  await box.waitFor({ state: 'detached' });
  await pg.waitForTimeout(1200);
  ls = await layersOf();
  assert(norm(ls.find((l) => l.role === 'lyrics').text) === 'vem sobre mim agora Senhor', 'a letra mudou pelo palco');

  // 3. Shift + clique em "sobre" e "mim", botão direito numa delas: "Soltar as 2 palavras juntas"
  const sobre = await pg.locator('.surface [data-w]', { hasText: /^sobre$/ }).first().boundingBox();
  const mim = await pg.locator('.surface [data-w]', { hasText: /^mim$/ }).first().boundingBox();
  await pg.mouse.click(sobre.x + sobre.width / 2, sobre.y + sobre.height / 2);
  await pg.keyboard.down('Shift');
  await pg.mouse.click(mim.x + mim.width / 2, mim.y + mim.height / 2);
  await pg.keyboard.up('Shift');
  await pg.mouse.click(mim.x + mim.width / 2, mim.y + mim.height / 2, { button: 'right' });
  await pg.getByRole('menuitem', { name: /Soltar as 2 palavras juntas/ }).click();
  await pg.waitForTimeout(1200);
  ls = await layersOf();
  assert(ls.some((l) => l.role === 'free' && norm(l.text) === 'sobre mim'), `"sobre mim" deveria virar uma camada só: ${JSON.stringify(ls)}`);
  assert(norm(ls.find((l) => l.role === 'lyrics').text) === 'vem agora Senhor', 'as duas saíram da letra');

  // 4. estilos prontos de animação não trazem mais "Troca de cor"
  await pg.getByRole('tab', { name: /Animações/ }).click();
  assert((await pg.locator('.lp-title', { hasText: 'Troca de cor' }).count()) === 0, 'o grupo "Troca de cor" saiu dos estilos prontos');
  await pg.close();
});

await step('vídeos em segundo plano: fechar o diálogo não cancela, o aviso acompanha em outra tela e baixa no fim', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'segundo plano');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Fundo de tela');
  await pg.locator('dialog textarea').first().fill('Santo\n\nDigno');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  await pg.getByRole('button', { name: /Exportar vídeos/ }).click();
  await pg.locator('dialog').getByRole('radio', { name: '720p' }).click();
  await pg.getByRole('button', { name: /^Gerar 2 vídeos$/ }).click();
  await pg.getByRole('button', { name: 'Continuar em segundo plano' }).click();
  await pg.locator('dialog[open]').waitFor({ state: 'detached', timeout: 3000 }).catch(() => undefined);
  const pill = pg.locator('.xpill');
  await pill.waitFor();
  assert(/Gerando vídeos de “Fundo de tela”/.test(await pill.innerText()), 'o aviso mostra o que está sendo gerado');
  // vai para a biblioteca: continua gerando
  await pg.getByRole('button', { name: 'Voltar à biblioteca' }).click().catch(() => pg.goto(BASE));
  await pg.waitForURL(/#\/$/);
  await pill.locator('text=/vídeos prontos/').waitFor({ timeout: 240000 });
  const [dl] = await Promise.all([pg.waitForEvent('download'), pill.getByRole('button', { name: /Baixar \.zip/ }).click()]);
  assert(/Fundo de tela - videos\.zip$/.test(dl.suggestedFilename()), `zip: ${dl.suggestedFilename()}`);
  await pill.waitFor({ state: 'detached' });
  await pg.close();
});

/* ------------------------------ Estúdio de Fundos ------------------------------ */

/** Lê um registro direto do IndexedDB do app (o que ficou salvo de verdade). */
const idbGet = (pg, store, id) =>
  pg.evaluate(
    ({ store, id }) =>
      new Promise((res, rej) => {
        const r = indexedDB.open('church-slide');
        r.onsuccess = () => {
          const g = r.result.transaction(store, 'readonly').objectStore(store).get(id);
          g.onsuccess = () => {
            res(g.result ?? null);
            r.result.close();
          };
          g.onerror = () => rej(g.error);
        };
        r.onerror = () => rej(r.error);
      }),
    { store, id },
  );
/** Repete a leitura até bater (a interface atualiza alguns campos depois do quadro). */
const settle = async (read, ok, ms = 3000) => {
  const t0 = Date.now();
  let v = await read();
  while (!ok(v) && Date.now() - t0 < ms) {
    await new Promise((r) => setTimeout(r, 80));
    v = await read();
  }
  return v;
};
const waitSaved = (pg) => pg.locator('.studio-status[data-state="saved"]').waitFor({ timeout: 5000 });
let designId = '';
let st = null;

await step('Estúdio de Fundos: item na barra lateral, modelo abre o estúdio, mover no palco, desfazer e salvar sozinho', async () => {
  st = await ctx.newPage();
  watch(st, 'estúdio');
  await st.goto(BASE);
  await st.getByRole('button', { name: /^Fundos/ }).first().click();
  await st.waitForURL(/#\/fundos$/);
  await st.getByRole('heading', { name: 'Comece por um modelo' }).waitFor();
  await st.getByRole('button', { name: /Sol poente/ }).click();
  await st.waitForURL(/#\/fundos\/bg/);
  designId = decodeURIComponent(st.url().split('/fundos/')[1]);
  await st.locator('.st-surface canvas').waitFor();
  await st.waitForTimeout(400);
  const lum = await st.evaluate(() => {
    const c = document.querySelector('.st-surface canvas');
    const d = c.getContext('2d').getImageData((c.width / 2) | 0, (c.height / 2) | 0, 1, 1).data;
    return d[0] + d[1] + d[2];
  });
  assert(lum > 150, `o palco deveria mostrar o sol no centro (soma RGB ${lum})`);
  assert((await st.locator('.dl-row').count()) === 5, 'o modelo "Sol poente" tem 5 camadas');

  const box = await st.locator('.st-surface').boundingBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await st.mouse.click(cx, cy);
  assert((await st.locator('.insp-name').inputValue()) === 'Sol', 'clicar no sol seleciona a camada "Sol"');
  await st.mouse.move(cx, cy);
  await st.mouse.down();
  await st.mouse.move(cx + box.width * 0.1, cy, { steps: 6 });
  await st.mouse.up();
  const hx = () => st.getByLabel('Horizontal', { exact: true }).inputValue().then(Number);
  const x1 = await settle(hx, (v) => Math.abs(v - 60) < 1.5);
  assert(Math.abs(x1 - 60) < 1.5, `arrastar 10% da largura deveria levar o sol a ~60% (veio ${x1})`);
  await st.keyboard.press('Control+z');
  const x0 = await settle(hx, (v) => v === 50);
  // ímã no estúdio: o sol (54% da altura) encosta na borda esquerda quando chega perto
  const sunHalf = (0.54 * box.height) / 2;
  await st.mouse.move(cx, cy);
  await st.mouse.down();
  await st.mouse.move(box.x + sunHalf + 6, cy, { steps: 10 });
  const edgeHot = await st.locator('.st-surface .g-edge-l').count();
  await st.mouse.up();
  const xs = await settle(hx, (v) => Math.abs(v - (sunHalf / box.width) * 100) < 0.3);
  assert(edgeHot === 1 && Math.abs(xs - (sunHalf / box.width) * 100) < 0.3, `o sol deveria grudar na borda (x=${xs})`);
  await st.keyboard.press('Control+z');
  await settle(hx, (v) => v === 50);
  assert(x0 === 50, `desfazer volta para 50% num passo só (veio ${x0})`);

  await st.locator('.tb-name').fill('Meu sol');
  await waitSaved(st);
  await st.reload();
  await st.locator('.st-surface canvas').waitFor();
  assert((await st.locator('.tb-name').inputValue()) === 'Meu sol', 'o nome sobrevive ao recarregar');
  assert((await st.locator('.dl-row').count()) === 5, 'as camadas sobrevivem ao recarregar');
  const rec = await idbGet(st, 'designs', designId);
  assert(rec && rec.layers.find((l) => l.name === 'Sol').x === 50, 'o banco guardou o sol no lugar desfeito');
});

await step('Estúdio: camada nova, recorte, cores e movimento (ciclo de cores) pelo painel', async () => {
  await st.getByRole('button', { name: 'Adicionar camada' }).click();
  await st.getByRole('menuitem', { name: /Partículas/ }).click();
  assert((await st.locator('.dl-row').count()) === 6, 'a camada nova entra na lista');
  assert((await st.locator('.insp-name').inputValue()) === 'Partículas', 'a camada nova fica selecionada');
  await st.getByRole('button', { name: /Adicionar movimento/ }).click();
  await st.getByRole('menuitem', { name: /Ciclo de cores/ }).click();
  await st.locator('.motion', { hasText: 'Ciclo de cores' }).waitFor();
  await st.keyboard.press('Delete');
  assert((await st.locator('.dl-row').count()) === 5, 'Delete remove a camada selecionada');
  await waitSaved(st);

  // Ctrl + clique na lista: "Sol" + "Brilho"; a opacidade e o "inverter cores" valem para os dois
  await st.getByRole('button', { name: 'Sol', exact: true }).click();
  await st.keyboard.down('Control');
  await st.getByRole('button', { name: 'Brilho', exact: true }).click();
  await st.keyboard.up('Control');
  await st.getByText('2 camadas selecionadas.').waitFor();
  const op = st.getByLabel('Opacidade', { exact: true });
  await op.fill('40');
  await op.press('Enter');
  await st.bringToFront();
  await st.locator('.studio-props').getByRole('combobox', { name: 'Modo de mistura' }).click();
  // pelo teclado: "Inverter cores" é a última opção (mais estável que clicar com várias abas abertas)
  await st.getByRole('option', { name: /Inverter cores/ }).waitFor();
  await st.keyboard.press('End');
  await st.keyboard.press('Enter');
  await waitSaved(st);
  const rec = await idbGet(st, 'designs', designId);
  const both = rec.layers.filter((l) => l.name === 'Sol' || l.name === 'Brilho');
  assert(both.length === 2 && both.every((l) => l.opacity === 40 && l.blend === 'difference'), `ajuste em lote: ${JSON.stringify(both.map((l) => [l.name, l.opacity, l.blend]))}`);
  // arrastar no palco move o grupo
  const xs0 = Object.fromEntries(both.map((l) => [l.name, l.x]));
  const box = await st.locator('.st-surface').boundingBox();
  await st.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await st.keyboard.down('Alt');
  await st.mouse.down();
  await st.mouse.move(box.x + box.width / 2 + box.width * 0.2, box.y + box.height / 2, { steps: 8 });
  await st.mouse.up();
  await st.keyboard.up('Alt');
  await waitSaved(st);
  const rec2 = await idbGet(st, 'designs', designId);
  for (const l of rec2.layers.filter((q) => q.name === 'Sol' || q.name === 'Brilho')) {
    assert(Math.abs(l.x - xs0[l.name] - 20) < 0.6, `${l.name} deveria andar 20% junto (andou ${(l.x - xs0[l.name]).toFixed(2)})`);
  }
  // desfaz tudo (arraste, mistura, opacidade) para as próximas etapas
  for (let i = 0; i < 3; i++) await st.keyboard.press('Control+z');
  await st.keyboard.press('Escape');
  await waitSaved(st);
  const rec3 = await idbGet(st, 'designs', designId);
  assert(rec3.layers.find((l) => l.name === 'Sol').x === 50 && rec3.layers.find((l) => l.name === 'Sol').opacity === 100, 'desfazer volta o grupo');
});

await step('Fundo em vídeo (só o fundo): MP4 de 12 s que repete sem emenda, com o convite de apoio no fim', async () => {
  await st.evaluate(() => localStorage.removeItem('cs:support-snooze-until'));
  await st.goto(BASE + '#/fundos');
  await st.getByRole('button', { name: 'Mais ações para Meu sol' }).click();
  await st.getByRole('menuitem', { name: /Exportar vídeo/ }).click();
  await st.locator('dialog').getByRole('radio', { name: '720p' }).click();
  await st.locator('dialog').getByRole('button', { name: 'Gerar vídeo' }).click();
  await st.locator('dialog').getByRole('button', { name: 'Baixar vídeo' }).waitFor({ timeout: 180000 });
  assert((await st.locator('dialog .support').count()) === 1, 'o convite de apoio (Pix) aparece depois de gerar o fundo');
  const [dl] = await Promise.all([st.waitForEvent('download'), st.locator('dialog').getByRole('button', { name: 'Baixar vídeo' }).click()]);
  assert(/Meu sol \(loop 12s\)\.mp4$/.test(dl.suggestedFilename()), `nome: ${dl.suggestedFilename()}`);
  const dir = mkdtempSync(join(tmpdir(), 'cs-loop-'));
  const f = join(dir, 'loop.mp4');
  await dl.saveAs(f);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,nb_read_frames', '-of', 'json', f], { encoding: 'utf8' });
  if (probe.status !== 0) return console.log('      (ffprobe ausente: conferi só o download)');
  const s = JSON.parse(probe.stdout).streams[0];
  assert(s.codec_name === 'h264' && s.width === 1280 && s.height === 720, `vídeo inesperado: ${JSON.stringify(s)}`);
  assert(Number(s.nb_read_frames) === 360, `12 s × 30 qps = 360 quadros (veio ${s.nb_read_frames})`);
  // emenda: do último quadro para o primeiro a mudança é do tamanho de qualquer outra virada de bloco do codificador
  // (a cada 2 s entra um quadro-chave; a volta 359 → 0 é uma virada dessas)
  const grab = (n, out) => spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', f, '-vf', `select=eq(n\\,${n})`, '-vframes', '1', join(dir, out)]);
  grab(0, 'a.png');
  grab(59, 'g1.png');
  grab(60, 'g2.png');
  grab(359, 'z.png');
  const psnr = (a, b) => {
    const r = spawnSync('ffmpeg', ['-i', join(dir, a), '-i', join(dir, b), '-lavfi', 'psnr', '-f', 'null', '-'], { encoding: 'utf8' });
    const m = /average:([\d.]+|inf)/.exec(r.stderr);
    return m ? (m[1] === 'inf' ? 99 : parseFloat(m[1])) : NaN;
  };
  const gop = psnr('g1.png', 'g2.png');
  const seam = psnr('z.png', 'a.png');
  assert(seam >= gop - 4, `emenda visível: último→primeiro ${seam.toFixed(1)} dB, virada normal de bloco ${gop.toFixed(1)} dB`);
  await st.keyboard.press('Escape');
});

await step('Usar num louvor: o louvor guarda uma CÓPIA; mudar "Meus fundos" não altera o louvor até pedir "Atualizar"', async () => {
  await st.goto(BASE + '#/fundos'); // recarrega: nenhum diálogo de etapa anterior fica aberto
  await st.getByRole('button', { name: 'Mais ações para Meu sol' }).click();
  await st.getByRole('menuitem', { name: /Usar num louvor/ }).click();
  await st.locator('dialog .apply-item').filter({ has: st.locator('b', { hasText: /^Grande é o Senhor$/ }) }).first().click();
  await st.waitForURL(new RegExp(`#/edit/${projectId}`));
  await st.locator('.surface .bg canvas').first().waitFor();
  let p = await idbGet(st, 'projects', projectId);
  assert(p.theme.background.kind === 'design' && p.theme.background.design.name === 'Meu sol', 'o fundo virou o fundo do louvor');
  assert(p.slides.every((s) => !s.background), 'vale para todos os trechos');

  // muda o original no estúdio
  await st.goto(BASE + '#/fundos/' + encodeURIComponent(designId));
  await st.getByRole('button', { name: 'Sol', exact: true }).click();
  await st.keyboard.press('Shift+ArrowRight');
  await waitSaved(st);
  p = await idbGet(st, 'projects', projectId);
  assert(p.theme.background.design.layers.find((l) => l.name === 'Sol').x === 50, 'o louvor não mudou junto (é cópia)');

  // no editor: aviso de versão nova e "Atualizar"
  await st.goto(BASE + '#/edit/' + projectId);
  await st.getByRole('tab', { name: 'Fundo', exact: true }).click();
  await st.getByText('Há uma versão mais nova em Meus fundos.').waitFor();
  await st.getByRole('button', { name: 'Atualizar', exact: true }).click();
  await st.waitForTimeout(1500);
  p = await idbGet(st, 'projects', projectId);
  assert(p.theme.background.design.layers.find((l) => l.name === 'Sol').x === 55, `"Atualizar" trouxe a versão nova (x=${p.theme.background.design.layers.find((l) => l.name === 'Sol').x})`);
});

await step('Editar no estúdio a partir do louvor e voltar com "Aplicar neste louvor"', async () => {
  await st.getByRole('button', { name: 'Editar no estúdio' }).click();
  await st.waitForURL(/#\/fundos\/.+\/de\//);
  await st.getByRole('button', { name: /Voltar para/ }).waitFor();
  await st.getByRole('button', { name: 'Sol', exact: true }).click();
  await st.keyboard.press('Shift+ArrowDown');
  await st.getByRole('button', { name: 'Aplicar neste louvor' }).click();
  await st.waitForURL(new RegExp(`#/edit/${projectId}`));
  await st.locator('.surface .bg canvas').first().waitFor();
  const p = await idbGet(st, 'projects', projectId);
  assert(p.theme.background.design.layers.find((l) => l.name === 'Sol').y === 55, 'o louvor recebeu a edição');
  await st.close();
});

await step('camadas embaixo do palco: adicionar, renomear, ocultar, reordenar; palavra solta continua na "Letra completa"', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'camadas');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Painel de camadas');
  await pg.locator('dialog textarea').first().fill('Quando meu eu\nse rende a Ti');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  const pid = pg.url().split('/edit/')[1];
  const lyr = pg.locator('section.lyr');
  await lyr.locator('.dl-row').first().waitFor();
  assert((await lyr.locator('.dl-row').count()) === 1, 'começa só com a Letra');

  // adicionar o título pelo painel
  await lyr.getByRole('button', { name: 'Adicionar camada' }).click();
  await pg.getByRole('menuitem', { name: /Título da música/ }).click();
  assert((await lyr.locator('.dl-row').count()) === 2, 'o título entrou na lista');
  assert((await lyr.locator('.dl-row').first().textContent()).includes('Título'), 'a camada nova fica no topo (na frente)');

  // renomear com duplo clique
  await lyr.locator('.dl-row').first().locator('.dl-main').dblclick();
  const ren = lyr.getByRole('textbox', { name: 'Nome da camada' });
  await ren.fill('Cabeçalho');
  await ren.press('Enter');
  // ocultar pelo olho
  await lyr.getByRole('button', { name: 'Ocultar Cabeçalho' }).click();
  // mandar para trás pelo menu
  await lyr.getByRole('button', { name: 'Mais ações para Cabeçalho' }).click();
  await pg.getByRole('menuitem', { name: 'Enviar para trás' }).click();
  await pg.waitForTimeout(1200);
  let p = await idbGet(pg, 'projects', pid);
  let ls = p.slides[0].layers;
  assert(ls[0].name === 'Cabeçalho' && ls[0].visible === false && ls[1].role === 'lyrics', `ordem/nome/visibilidade salvos: ${JSON.stringify(ls.map((l) => [l.name, l.visible]))}`);
  // clicar na linha seleciona a camada (o painel da direita mostra o nome)
  await lyr.locator('.dl-row', { hasText: 'Cabeçalho' }).locator('.dl-main').click();
  await pg.locator('.ctx-layer', { hasText: 'Cabeçalho' }).waitFor();
  await lyr.getByRole('button', { name: 'Mais ações para Cabeçalho' }).click();
  await pg.getByRole('menuitem', { name: 'Excluir' }).click();
  assert((await lyr.locator('.dl-row').count()) === 1, 'excluir tira da lista');

  // soltar "eu" da frase: continua aparecendo na Letra completa
  await lyr.locator('.dl-row').first().locator('.dl-main').click();
  const w = await pg.locator('.surface [data-w]', { hasText: /^eu$/ }).first().boundingBox();
  await pg.mouse.click(w.x + w.width / 2, w.y + w.height / 2, { button: 'right' });
  await pg.getByRole('menuitem', { name: /Soltar para mover/ }).click();
  await pg.waitForTimeout(400);
  assert((await lyr.locator('.dl-row').count()) === 2, 'a palavra solta aparece como camada');
  await pg.getByRole('button', { name: /Mais opções|Mais/ }).first().click();
  await pg.getByRole('menuitem', { name: /Letra completa/ }).click();
  const area = pg.locator('dialog[open] textarea').first();
  await area.waitFor();
  const full = (await area.inputValue()).replace(/\s+/g, ' ').trim();
  assert(full === 'Quando meu eu se rende a Ti', `a Letra completa mantém a palavra solta no lugar: "${full}"`);
  await pg.keyboard.press('Escape');
  await pg.close();
});

await step('zoom no palco: Ctrl + roda no ponto do mouse, lupas, Espaço + arrastar move a vista sem mexer no texto', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'zoom');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Zoom');
  await pg.locator('dialog textarea').first().fill('Quando meu eu\nse rende a Ti');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  const pid = pg.url().split('/edit/')[1];
  await pg.locator('.surface [data-w]').first().waitFor();
  await pg.waitForTimeout(600);
  const surf = pg.locator('.surface');
  const w0 = (await surf.boundingBox()).width;
  const word = () => pg.locator('.surface [data-w]', { hasText: /^eu$/ }).first().boundingBox();
  const a = await word();
  const px = a.x + a.width / 2;
  const py = a.y + a.height / 2;
  await pg.mouse.move(px, py);
  await pg.keyboard.down('Control');
  for (let i = 0; i < 5; i++) {
    await pg.mouse.wheel(0, -100);
    await pg.waitForTimeout(50);
  }
  await pg.keyboard.up('Control');
  await pg.waitForTimeout(300);
  const w1 = (await surf.boundingBox()).width;
  assert(w1 > w0 * 1.8, `Ctrl + roda aumenta o palco (${w0} → ${w1})`);
  assert((await pg.evaluate(() => window.visualViewport.scale)) === 1, 'a página em si não ganhou zoom');
  const b = await word();
  assert(Math.abs(b.x + b.width / 2 - px) < 6 && Math.abs(b.y + b.height / 2 - py) < 6, 'o ponto sob o mouse fica no lugar');
  const label = await pg.locator('.sa-zoom-val').textContent();
  assert(/^\d+%$/.test(label) && label !== '100%', `mostra a porcentagem (${label})`);

  // Espaço + arrastar: a vista anda, o texto não sai do lugar no slide
  const before = (await idbGet(pg, 'projects', pid)).slides[0].layers.map((l) => [l.style.x, l.style.y]);
  const view = await pg.locator('.zv').boundingBox();
  const sc0 = await pg.locator('.zv').evaluate((e) => [e.scrollLeft, e.scrollTop, e.scrollWidth - e.clientWidth, e.scrollHeight - e.clientHeight]);
  await pg.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
  await pg.keyboard.down('Space');
  assert((await pg.locator('.zv').evaluate((e) => getComputedStyle(e).cursor)) === 'grab', 'cursor de mãozinha com Espaço');
  await pg.mouse.down();
  await pg.mouse.move(view.x + view.width / 2 - 150, view.y + view.height / 2 - 60, { steps: 6 });
  await pg.mouse.up();
  await pg.keyboard.up('Space');
  await pg.waitForTimeout(1200);
  const sc1 = await pg.locator('.zv').evaluate((e) => [e.scrollLeft, e.scrollTop]);
  assert(Math.abs(sc1[0] - Math.min(sc0[2], sc0[0] + 150)) < 3 && Math.abs(sc1[1] - Math.min(sc0[3], sc0[1] + 60)) < 3, `a vista andou (${sc0} → ${sc1})`);
  const after = (await idbGet(pg, 'projects', pid)).slides[0].layers.map((l) => [l.style.x, l.style.y]);
  assert(JSON.stringify(before) === JSON.stringify(after), 'nenhuma camada se moveu');

  // Espaço + botão DIREITO também move a vista, sem abrir o menu do palco
  const sc2 = await pg.locator('.zv').evaluate((e) => [e.scrollLeft, e.scrollTop]);
  await pg.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
  await pg.keyboard.down('Space');
  await pg.mouse.down({ button: 'right' });
  await pg.mouse.move(view.x + view.width / 2 + 80, view.y + view.height / 2 + 30, { steps: 5 });
  await pg.mouse.up({ button: 'right' });
  await pg.keyboard.up('Space');
  await pg.waitForTimeout(200);
  const sc3 = await pg.locator('.zv').evaluate((e) => [e.scrollLeft, e.scrollTop]);
  assert(sc3[0] < sc2[0] - 40 && sc3[1] < sc2[1] - 10, `botão direito moveu a vista (${sc2} → ${sc3})`);
  assert((await pg.locator('[role=menu]').count()) === 0, 'o menu do botão direito não abriu durante o arraste');

  // lupas e "caber na tela"
  await pg.locator('.sa-zoom-val').click();
  await pg.waitForTimeout(200);
  assert((await pg.locator('.sa-zoom-val').textContent()) === '100%' && Math.abs((await surf.boundingBox()).width - w0) < 2, 'clicar na porcentagem volta a caber na tela');
  // sem zoom também dá para andar com Espaço + arrastar (e "caber na tela" recentraliza)
  const c0 = await surf.boundingBox();
  await pg.mouse.move(view.x + 200, view.y + 200);
  await pg.keyboard.down('Space');
  await pg.mouse.down({ button: 'right' });
  await pg.mouse.move(view.x + 300, view.y + 240, { steps: 5 });
  await pg.mouse.up({ button: 'right' });
  await pg.keyboard.up('Space');
  await pg.waitForTimeout(200);
  const c1 = await surf.boundingBox();
  assert(Math.abs(c1.x - c0.x - 100) < 3 && Math.abs(c1.y - c0.y - 40) < 3, `a 100% a vista também anda (${c0.x},${c0.y} → ${c1.x},${c1.y})`);
  assert(JSON.stringify(after) === JSON.stringify((await idbGet(pg, 'projects', pid)).slides[0].layers.map((l) => [l.style.x, l.style.y])), 'nada saiu do lugar no slide');
  await pg.locator('.sa-zoom-val').click();
  await pg.waitForTimeout(150);
  const c2 = await surf.boundingBox();
  assert(Math.abs(c2.x - c0.x) < 2 && Math.abs(c2.y - c0.y) < 2, `clicar na porcentagem recentraliza (${c0.x},${c0.y} → ${c1.x},${c1.y} → ${c2.x},${c2.y})`);
  await pg.getByRole('button', { name: /Aumentar zoom/ }).click();
  assert((await pg.locator('.sa-zoom-val').textContent()) === '125%', 'lupa + aumenta um degrau');
  await pg.getByRole('button', { name: /Diminuir zoom/ }).click();
  await pg.getByRole('button', { name: /Diminuir zoom/ }).click();
  assert((await pg.locator('.sa-zoom-val').textContent()) === '90%', 'lupa − diminui um degrau');
  await pg.close();
});

await step('louvor repetido: avisa, cria como "Nome (1)"; lixeira mostra a miniatura de cada item', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'duplicados');
  await pg.goto(BASE);
  const make = async () => {
    await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
    await pg.locator('dialog input').first().fill('Grande é o Senhor');
    await pg.locator('dialog textarea').first().fill('Santo, Santo, Santo');
    await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  };
  await make();
  await pg.getByText('Este louvor já existe').waitFor();
  await pg.getByRole('button', { name: 'Criar “Grande é o Senhor (1)”' }).click();
  await pg.waitForURL(/#\/edit\//);
  const pid = pg.url().split('/edit/')[1];
  await pg.waitForTimeout(800);
  assert((await idbGet(pg, 'projects', pid)).name === 'Grande é o Senhor (1)', 'o novo ganhou o número');
  // cancelar não cria nada
  await pg.goto(BASE);
  await make();
  await pg.getByText('Este louvor já existe').waitFor();
  await pg.getByRole('button', { name: 'Cancelar' }).last().click();
  await pg.waitForTimeout(300);
  assert(!/#\/edit\//.test(pg.url()), 'cancelar não abre o editor');
  await pg.keyboard.press('Escape');

  // manda o "(1)" para a lixeira e confere a miniatura
  await pg.goto(BASE);
  await pg.evaluate(
    (id) =>
      new Promise((res) => {
        const r = indexedDB.open('church-slide');
        r.onsuccess = () => {
          const t = r.result.transaction('projects', 'readwrite');
          const os = t.objectStore('projects');
          const g = os.get(id);
          g.onsuccess = () => {
            os.put({ ...g.result, deletedAt: Date.now() });
            t.oncomplete = () => res();
          };
        };
      }),
    pid,
  );
  await pg.reload();
  await pg.getByRole('button', { name: /Lixeira/ }).first().click();
  const row = pg.locator('.trash-list li', { hasText: 'Grande é o Senhor (1)' });
  await row.waitFor();
  await row.locator('.trash-thumb .surface, .trash-thumb canvas, .trash-thumb [data-w]').first().waitFor({ timeout: 5000 });
  const tb = await row.locator('.trash-thumb').boundingBox();
  assert(tb.width > 80 && tb.height > 40, `miniatura visível (${tb.width}×${tb.height})`);
  await pg.close();
});

await step('primeiro acesso: boas-vindas pede idioma e tema (prévias), o site inteiro troca para inglês e espanhol', async () => {
  const c = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'pt-BR' });
  const pg = await c.newPage();
  watch(pg, 'idioma');
  await pg.goto(BASE);
  const dlg = pg.locator('dialog.wl[open]');
  await dlg.waitFor();
  await dlg.getByRole('heading', { name: 'Bem-vindo ao Church Slide' }).waitFor(); // navegador em pt-BR: abre em português
  assert((await dlg.locator('.wl-theme .wl-prev').count()) === 2, 'duas prévias visuais de tema');
  // a escolha do idioma troca o texto da própria tela na hora
  await dlg.getByRole('radio', { name: /English/ }).click();
  await dlg.getByRole('heading', { name: 'Welcome to Church Slide' }).waitFor();
  // tema: clicar na prévia aplica na hora
  await dlg.getByRole('radio', { name: /Dark/ }).click();
  assert((await pg.evaluate(() => document.documentElement.dataset.theme)) === 'dark', 'a prévia escura aplica o tema');
  await dlg.getByRole('radio', { name: /Light/ }).click();
  assert((await pg.evaluate(() => document.documentElement.dataset.theme)) === 'light', 'a prévia clara aplica o tema');
  await Promise.all([pg.waitForEvent('load'), dlg.getByRole('button', { name: 'Get started' }).click()]);
  await pg.getByRole('button', { name: 'New song' }).first().waitFor();
  assert((await pg.locator('dialog.wl[open]').count()) === 0, 'a tela de boas-vindas não volta');
  assert((await pg.evaluate(() => document.documentElement.lang)) === 'en', 'html lang = en');
  assert((await pg.evaluate(() => localStorage.getItem('cs:theme'))) === '"light"', 'tema salvo');
  // cria um louvor em inglês e confere o editor
  await pg.getByRole('button', { name: 'New song' }).first().click();
  await pg.locator('dialog[open] input').first().fill('Holy');
  await pg.locator('dialog[open] textarea').first().fill('Holy holy holy\nLord God Almighty');
  await pg.getByRole('button', { name: 'Create and open' }).click();
  await pg.waitForURL(/#\/edit\//);
  for (const name of ['Export videos', 'Present']) await pg.getByRole('button', { name }).first().waitFor();
  for (const name of ['Text', 'Words', 'Background', 'Animation']) await pg.getByRole('tab', { name, exact: true }).waitFor();
  await pg.locator('section.lyr').getByRole('button', { name: 'Add layer' }).waitFor();
  const body = await pg.locator('body').innerText();
  for (const pt of ['Trecho', 'Exportar vídeos', 'Camadas', 'Animação', 'Fundo']) assert(!body.includes(pt), `sobrou "${pt}" em português no editor`);
  // trocar para espanhol pelas configurações
  await pg.getByRole('button', { name: 'Settings', exact: true }).click();
  await Promise.all([pg.waitForEvent('load'), pg.locator('dialog[open]').getByRole('radio', { name: 'Español' }).click()]);
  await pg.getByRole('button', { name: 'Exportar videos' }).first().waitFor();
  await pg.getByRole('tab', { name: 'Animación', exact: true }).waitFor();
  // e de volta ao português pela biblioteca
  await pg.goto(BASE);
  await pg.getByRole('button', { name: 'Configuración', exact: true }).click();
  await Promise.all([pg.waitForEvent('load'), pg.locator('dialog[open]').getByRole('radio', { name: 'Português' }).click()]);
  await pg.getByRole('button', { name: /Novo louvor/ }).first().waitFor();
  await c.close();
});

await step('engrenagem: configurações com idioma, tema, editor, apresentação, vídeos e armazenamento valendo no app', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'configurações');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: 'Configurações', exact: true }).click();
  const dlg = pg.locator('dialog[open]');
  await dlg.getByRole('heading', { name: 'Configurações' }).waitFor();
  for (const t of ['Geral', 'Editor', 'Apresentação', 'Vídeos', 'Armazenamento']) await dlg.getByRole('tab', { name: t }).waitFor();
  // tema: escuro e automático
  await dlg.getByRole('radio', { name: 'Escuro' }).click();
  assert((await pg.evaluate(() => document.documentElement.dataset.theme)) === 'dark', 'tema escuro aplicado');
  await dlg.getByRole('radio', { name: 'Claro' }).click();
  assert((await pg.evaluate(() => document.documentElement.dataset.theme)) === 'light', 'tema claro aplicado');
  // editor: ímã desligado aqui aparece desligado no palco
  await dlg.getByRole('tab', { name: 'Editor' }).click();
  await dlg.getByRole('switch', { name: 'Ímã' }).click();
  // vídeos: padrão 720p e 8 s parados
  await dlg.getByRole('tab', { name: 'Vídeos' }).click();
  await dlg.getByRole('radio', { name: '720p' }).click();
  // apresentação: atalhos editáveis estão aqui
  await dlg.getByRole('tab', { name: 'Apresentação' }).click();
  await dlg.getByRole('button', { name: /Adicionar tecla para Tela preta/ }).waitFor();
  await dlg.getByRole('tab', { name: 'Armazenamento' }).click();
  await dlg.getByText('Espaço usado').waitFor();
  await pg.keyboard.press('Escape');
  // no editor
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog[open] input').first().fill('Engrenagem');
  await pg.locator('dialog[open] textarea').first().fill('Santo');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  assert((await pg.getByRole('switch', { name: /Ímã|Alinhamento magnético/ }).first().getAttribute('aria-checked')) === 'false', 'o ímã veio desligado das configurações');
  await pg.getByRole('button', { name: 'Exportar vídeos' }).click();
  assert((await pg.locator('dialog[open]').getByRole('radio', { name: '720p' }).getAttribute('aria-checked')) === 'true', 'exportação abre com o padrão escolhido');
  await pg.keyboard.press('Escape');
  // a engrenagem também está no editor; volta o ímã
  await pg.getByRole('button', { name: 'Configurações', exact: true }).click();
  await pg.locator('dialog[open]').getByRole('tab', { name: 'Editor' }).click();
  await pg.locator('dialog[open]').getByRole('switch', { name: 'Ímã' }).click();
  await pg.keyboard.press('Escape');
  await pg.evaluate(() => localStorage.removeItem('cs:export'));
  await pg.close();
});

// imagem PNG vermelha feita aqui mesmo (sem arquivos de teste no repositório)
const redPng = () => {
  const w = 64;
  const h = 36;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, Buffer.from([230, 20, 30]))]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  const crcT = new Int32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c;
  });
  const crc = (b) => {
    let c = -1;
    for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ -1) >>> 0;
  };
  const chunk = (t, d) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
};
const centerPixel = (pg) =>
  pg.locator('.st-view canvas').first().evaluate((cv) => {
    const c = cv.getContext('2d');
    return [...c.getImageData(Math.floor(cv.width / 2), Math.floor(cv.height / 2), 1, 1).data].slice(0, 3);
  });

await step('Estúdio: camada "Imagem ou vídeo" (foto e vídeo), encaixe livre, loop igual ao vídeo, salvar e importar o fundo em arquivo', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'mídia no estúdio');
  await pg.goto(BASE + '#/fundos');
  await pg.getByRole('button', { name: /Em branco/ }).first().click();
  await pg.waitForURL(/#\/fundos\/.+/);
  const designId = pg.url().split('#/fundos/')[1].split('/')[0];
  await pg.locator('.st-view canvas').first().waitFor();
  // pelo menu "+": escolhe o arquivo
  await pg.getByRole('button', { name: 'Adicionar camada' }).click();
  const [chooser] = await Promise.all([pg.waitForEvent('filechooser'), pg.getByRole('menuitem', { name: /Imagem ou vídeo/ }).click()]);
  await chooser.setFiles({ name: 'vermelho.png', mimeType: 'image/png', buffer: redPng() });
  await pg.getByRole('button', { name: 'vermelho', exact: true }).waitFor();
  await pg.waitForTimeout(500);
  const px = await centerPixel(pg);
  assert(px[0] > 180 && px[1] < 80 && px[2] < 90, `a foto cobre o palco (centro ${px})`);
  // encaixe livre: vira uma caixa na proporção da foto
  await pg.locator('.studio-props').getByRole('radio', { name: 'Livre' }).click();
  await pg.waitForTimeout(1200);
  let d = await idbGet(pg, 'designs', designId);
  let ml = d.layers.find((l) => l.kind === 'media');
  assert(ml && ml.fit === 'free' && ml.mediaKind === 'image' && /^m_/.test(ml.mediaId), `camada salva: ${JSON.stringify(ml)}`);
  assert(Math.abs(ml.w / ml.h - 64 / 36) < 0.05, `caixa na proporção da foto (${ml.w}×${ml.h})`);

  // vídeo (webm gerado pelo ffmpeg): mostra a diferença de loop e iguala
  const dir = mkdtempSync(join(tmpdir(), 'cs-media-'));
  const webm = join(dir, 'luzes.webm');
  const ff = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=2.5', '-c:v', 'libvpx', '-b:v', '300k', webm]);
  if (ff.status === 0) {
    await pg.getByTestId('studio-media-input').setInputFiles(webm);
    await pg.getByRole('button', { name: 'luzes', exact: true }).waitFor();
    const fix = pg.getByRole('button', { name: /Igualar o loop ao vídeo \(2.5 s\)/ });
    await fix.waitFor({ timeout: 10000 });
    await fix.click();
    await pg.waitForTimeout(1200);
    d = await idbGet(pg, 'designs', designId);
    assert(d.loopSec === 2.5, `loop igual ao vídeo (${d.loopSec})`);
    assert(d.layers.some((l) => l.kind === 'media' && l.mediaKind === 'video'), 'camada de vídeo salva');
    // vídeo só do fundo: 2,5 s × 30 qps, com o vídeo dentro
    await pg.getByRole('button', { name: 'Exportar vídeo', exact: true }).click();
    await pg.locator('dialog').getByRole('radio', { name: '720p' }).click();
    await pg.locator('dialog').getByRole('button', { name: 'Gerar vídeo' }).click();
    await pg.locator('dialog').getByRole('button', { name: 'Baixar vídeo' }).waitFor({ timeout: 120000 });
    const [dl] = await Promise.all([pg.waitForEvent('download'), pg.locator('dialog').getByRole('button', { name: 'Baixar vídeo' }).click()]);
    const f = join(dir, 'loop.mp4');
    await dl.saveAs(f);
    const probe = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'json', f], { encoding: 'utf8' });
    if (probe.status === 0) assert(Number(JSON.parse(probe.stdout).streams[0].nb_read_frames) === 75, 'loop de 2,5 s = 75 quadros');
    await pg.keyboard.press('Escape');
  } else console.log('      (ffmpeg ausente: pulei a parte do vídeo)');

  // salvar em arquivo e importar de volta
  await pg.goto(BASE + '#/fundos');
  const card = pg.getByRole('button', { name: /Mais ações para Novo fundo/ }).first();
  await card.click();
  const [file] = await Promise.all([pg.waitForEvent('download'), pg.getByRole('menuitem', { name: /Salvar em arquivo/ }).click()]);
  assert(/\.csfundo\.json$/.test(file.suggestedFilename()), `nome do arquivo: ${file.suggestedFilename()}`);
  const fpath = join(dir, file.suggestedFilename());
  await file.saveAs(fpath);
  const json = JSON.parse(readFileSync(fpath, 'utf8'));
  assert(json.format === 'church-slide-background' && Object.keys(json.media).length >= 1, 'o arquivo leva a mídia junto');
  const before = (await pg.locator('.dcard').count());
  await pg.locator('.lib-bar-actions input[type=file]').setInputFiles(fpath);
  await pg.getByText(/importado para Meus fundos/).waitFor();
  await pg.waitForTimeout(500);
  assert((await pg.locator('.dcard').count()) === before + 1, 'o fundo importado aparece em Meus fundos');
  await pg.close();
});

await step('backup de tudo: baixa um .zip e, num navegador vazio, restaura louvores, fundos e mídia', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'backup');
  await pg.goto(BASE);
  const total = (await pg.evaluate(() => new Promise((res) => {
    const r = indexedDB.open('church-slide');
    r.onsuccess = () => {
      const t = r.result.transaction(['projects', 'designs', 'media'], 'readonly');
      const out = {};
      let n = 0;
      for (const s of ['projects', 'designs', 'media']) {
        const q = t.objectStore(s).getAll();
        q.onsuccess = () => {
          out[s] = s === 'projects' ? q.result.filter((p) => !p.deletedAt && !p.isTemplate).length : q.result.length;
          if (++n === 3) res(out);
        };
      }
    };
  })));
  // lembrete na barra lateral
  await pg.locator('.lib-backup').waitFor();
  await pg.getByRole('button', { name: 'Configurações', exact: true }).click();
  await pg.locator('dialog[open]').getByRole('tab', { name: /Backup/ }).click();
  const [dl] = await Promise.all([pg.waitForEvent('download'), pg.locator('dialog[open]').getByRole('button', { name: 'Baixar backup de tudo' }).click()]);
  assert(/^church-slide-backup-\d{4}-\d\d-\d\d\.zip$/.test(dl.suggestedFilename()), dl.suggestedFilename());
  const dir = mkdtempSync(join(tmpdir(), 'cs-bk-'));
  const zip = join(dir, dl.suggestedFilename());
  await dl.saveAs(zip);
  await pg.locator('dialog[open]').getByText(/Último backup/).waitFor();
  await pg.keyboard.press('Escape');
  assert((await pg.locator('.lib-backup').count()) === 0, 'o lembrete some depois do backup');
  await pg.close();

  // "outro computador": contexto novo, banco vazio
  const c2 = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'pt-BR' });
  await c2.addInitScript(PT);
  const p2 = await c2.newPage();
  watch(p2, 'restaurar');
  await p2.goto(BASE);
  await p2.getByRole('button', { name: 'Configurações', exact: true }).click();
  await p2.locator('dialog[open]').getByRole('tab', { name: /Backup/ }).click();
  await p2.getByTestId('restore-input').setInputFiles(zip);
  await p2.getByText('Restaurar este backup?').waitFor();
  await p2.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await p2.getByText('Backup restaurado').waitFor({ timeout: 60000 }).catch(async (e) => {
    throw new Error(`não restaurou; avisos: ${(await p2.locator('[role=status], [role=alert], .toast').allInnerTexts()).join(' | ')} · erros: ${consoleErrors.slice(-3).join(' | ')}`);
  });
  const msg = await p2.locator('dialog[open]').last().innerText();
  assert(msg.includes(`${total.projects} louvores novos`) || new RegExp(`(\\d+) louvores novos`).test(msg), `resumo: ${msg}`);
  await Promise.all([p2.waitForEvent('load'), p2.getByRole('button', { name: 'Recarregar a página' }).click()]);
  const after = await p2.evaluate(() => new Promise((res) => {
    const r = indexedDB.open('church-slide');
    r.onsuccess = () => {
      const t = r.result.transaction(['projects', 'designs', 'media'], 'readonly');
      const out = {};
      let n = 0;
      for (const s of ['projects', 'designs', 'media']) {
        const q = t.objectStore(s).getAll();
        q.onsuccess = () => {
          out[s] = s === 'projects' ? q.result.filter((p) => !p.deletedAt && !p.isTemplate).length : q.result.length;
          if (++n === 3) res(out);
        };
      }
    };
  }));
  assert(JSON.stringify(after) === JSON.stringify(total), `restaurou tudo: antes ${JSON.stringify(total)}, depois ${JSON.stringify(after)}`);
  // restaurar de novo não duplica nada
  await p2.getByRole('button', { name: 'Configurações', exact: true }).click();
  await p2.locator('dialog[open]').getByRole('tab', { name: /Backup/ }).click();
  await p2.getByTestId('restore-input').setInputFiles(zip);
  await p2.getByText('Restaurar este backup?').waitFor();
  await p2.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await p2.getByText('Backup restaurado').waitFor({ timeout: 60000 });
  assert((await p2.locator('dialog[open]').last().innerText()).includes('0 louvores novos e 0 atualizados'), 'a segunda vez não muda nada');
  await c2.close();
});

await step('celular: layout automático com abas embaixo (biblioteca, editor, estúdio), apresentar no próprio aparelho e trocar para computador', async () => {
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'pt-BR' });
  await c.addInitScript(PT);
  const pg = await c.newPage();
  watch(pg, 'celular');
  const noSideScroll = async (where) => {
    const [sw, iw] = await pg.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    assert(sw <= iw + 1, `${where}: a página passa da largura da tela (${sw} > ${iw})`);
  };
  await pg.goto(BASE);
  assert((await pg.evaluate(() => document.documentElement.dataset.form)) === 'phone', 'detectou celular sozinho');
  const tabs = pg.locator('.lib-ph-tabs');
  for (const t of ['Louvores', 'Modelos', 'Fundos', 'Lixeira']) await tabs.getByRole('button', { name: new RegExp(t) }).waitFor();
  assert(!(await pg.locator('.lib-side').isVisible()), 'sem a barra lateral do computador');
  await noSideScroll('biblioteca');
  // botão redondo cria o louvor
  await pg.locator('.lib-ph-fab').tap();
  await pg.locator('dialog[open] input').first().fill('No celular');
  await pg.locator('dialog[open] textarea').first().fill('Santo santo santo\nÉ o Senhor\n\nDigno é o Cordeiro\nQue foi morto');
  await pg.getByRole('button', { name: /Criar e abrir/i }).tap();
  await pg.waitForURL(/#\/edit\//);
  const id = pg.url().split('/edit/')[1];
  const ph = pg.locator('.ph-tabs');
  for (const t of ['Slide', 'Trechos', 'Estilo', 'Camadas']) await ph.getByRole('button', { name: t }).waitFor();
  await pg.locator('.ph-slide .surface').waitFor();
  await pg.locator('.ph-slide textarea').first().waitFor();
  await noSideScroll('editor');
  // Trechos: tocar no 2º volta ao slide, já no 2º
  await ph.getByRole('button', { name: 'Trechos' }).tap();
  await pg.locator('.sl-list > li').nth(1).locator('.si-main').tap();
  await pg.locator('.ph-slide .sa-pos').waitFor();
  assert((await pg.locator('.sa-pos').innerText()).replace(/\s+/g, ' ').startsWith('2'), `foi para o 2º trecho (${await pg.locator('.sa-pos').innerText()})`);
  // Estilo: painel de texto com a prévia do trecho em cima
  await ph.getByRole('button', { name: 'Estilo' }).tap();
  await pg.getByRole('tab', { name: 'Texto', exact: true }).waitFor();
  await pg.locator('.ph-preview').waitFor();
  await ph.getByRole('button', { name: 'Camadas' }).tap();
  await pg.locator('section.lyr .dl-row').first().waitFor();
  // o que não cabe na barra está no menu
  await pg.getByRole('button', { name: 'Mais opções' }).tap();
  for (const t of ['Exportar vídeos', 'Adicionar texto livre', 'Proporção 4:3']) await pg.getByRole('menuitem', { name: t }).waitFor();
  await pg.keyboard.press('Escape');

  // apresentação: tela cheia no próprio aparelho, toque à direita avança, deslizar volta
  await pg.goto(BASE + '#/present/' + id);
  await pg.locator('.op-mon-live .surface, .op-mon-live .stage').first().waitFor();
  await noSideScroll('apresentação');
  const count = () => pg.locator('.op-count').innerText().then((t) => t.replace(/\s+/g, ''));
  assert((await count()) === '1/2', `começa no 1 (${await count()})`);
  // deslizar o dedo para a esquerda no "Ao vivo" avança
  const live = await pg.locator('.op-mon-live .op-mon-view').boundingBox();
  await pg.locator('.op-mon-live .op-mon-view').evaluate((el, b) => {
    const y = b.y + b.height / 2;
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', clientX: b.x + b.width - 20, clientY: y }));
    el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', clientX: b.x + 20, clientY: y + 5 }));
  }, live);
  await pg.waitForTimeout(200);
  assert((await count()) === '2/2', `deslizar avançou (${await count()})`);
  await pg.getByRole('button', { name: 'Tela cheia' }).tap();
  const here = pg.locator('.op-here');
  await here.waitFor();
  await here.getByRole('button', { name: 'Trecho anterior' }).tap();
  await pg.waitForTimeout(200);
  assert((await here.locator('.op-here-bar span').innerText()) === '1/2', 'toque à esquerda volta');
  await here.getByRole('button', { name: 'Próximo trecho' }).tap();
  await pg.waitForTimeout(200);
  assert((await here.locator('.op-here-bar span').innerText()) === '2/2', 'toque à direita avança (e a tela cheia continua aberta)');
  // os controles somem sozinhos; tocar no meio mostra de novo
  if ((await here.getAttribute('data-chrome')) === '0') await here.getByRole('button', { name: 'Mostrar os controles' }).tap();
  await here.getByRole('button', { name: 'Sair da tela cheia' }).tap();
  await here.waitFor({ state: 'detached' });

  // estúdio: palco em cima, camadas ou ajustes embaixo
  await pg.goto(BASE + '#/fundos');
  await pg.getByRole('button', { name: /Sol poente/ }).first().tap();
  await pg.waitForURL(/#\/fundos\/.+/);
  const st = pg.locator('.studio[data-phone="1"]');
  await st.waitFor();
  assert(await pg.locator('.studio-left').isVisible(), 'começa nas camadas');
  await pg.locator('.studio-ph-tabs').getByRole('button', { name: 'Ajustes' }).tap();
  assert(!(await pg.locator('.studio-left').isVisible()) && (await pg.locator('.studio-right').isVisible()), 'aba Ajustes troca o painel');
  assert(await pg.locator('.st-view canvas').first().isVisible(), 'o palco continua à vista');
  await noSideScroll('estúdio');

  // escolher "Computador" nas configurações muda o layout na hora; "Automático" volta
  await pg.goto(BASE);
  await pg.getByRole('button', { name: 'Configurações', exact: true }).tap();
  await pg.locator('dialog[open]').getByRole('radio', { name: 'Computador' }).tap();
  await pg.waitForFunction(() => document.documentElement.dataset.form === 'desktop');
  await pg.locator('dialog[open]').getByRole('radio', { name: 'Automático' }).first().tap();
  await pg.waitForFunction(() => document.documentElement.dataset.form === 'phone');
  await c.close();
});

await step('computador continua igual: sem abas de celular', async () => {
  const pg = await ctx.newPage();
  await pg.goto(BASE);
  assert((await pg.evaluate(() => document.documentElement.dataset.form)) === 'desktop', 'computador');
  assert((await pg.locator('.lib-ph-tabs, .lib-ph-fab').count()) === 0, 'sem elementos de celular');
  assert(await pg.locator('.lib-side').isVisible(), 'barra lateral à vista');
  await pg.close();
});

await step('animação "Afastar" (palavras saem do centro e se separam), duração do estilo escolhida pela pessoa e fontes de igreja embutidas', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'afastar e fontes');
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Afastar');
  await pg.locator('dialog textarea').first().fill('Grande é o Senhor');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  const pid = pg.url().split('/edit/')[1];
  await pg.locator('.surface [data-w]').first().waitFor();
  // escolhe "Afastar" na predefinição (neste trecho)
  await pg.getByRole('tab', { name: 'Animação', exact: true }).click();
  await pg.getByRole('combobox', { name: 'Predefinição de animação' }).click();
  await pg.getByRole('option', { name: 'Afastar', exact: true }).click();
  // duração escolhida: 2,5 s
  const dur = pg.locator('.props').getByRole('textbox', { name: 'Duração da animação' });
  await dur.fill('2.5');
  await dur.press('Enter');
  await pg.waitForTimeout(1200);
  const anim = (await idbGet(pg, 'projects', pid));
  const cfg = anim.slides[0].animation ?? anim.theme.animation;
  assert(cfg.preset === 'spread' && cfg.enter.spread === true && cfg.unit === 'word', `estilo salvo: ${JSON.stringify(cfg).slice(0, 160)}`);
  assert(cfg.duration === 2500, `duração salva (${cfg.duration})`);
  // no meio da entrada as palavras das pontas estão puxadas para o centro; no fim, no lugar
  await pg.locator('.props').getByRole('button', { name: 'Ver animação' }).click();
  await pg.waitForTimeout(150);
  const mid = await pg.locator('.surface .text-frame').last().locator('[data-unit]').evaluateAll((els) => els.map((e) => new DOMMatrix(getComputedStyle(e).transform === 'none' ? undefined : getComputedStyle(e).transform).m41));
  assert(mid.length === 4, `uma unidade por palavra (${mid.length})`);
  assert(mid[0] > 10 && Math.min(...mid) < -10, `as pontas começam perto do centro (${mid.map((v) => v.toFixed(0))})`);
  await pg.waitForTimeout(3300);
  const end = await pg.locator('.surface .text-frame').last().locator('[data-unit]').evaluateAll((els) => els.map((e) => getComputedStyle(e).transform));
  assert(end.every((t) => t === 'none'), `no fim, cada palavra no lugar (${end})`);
  // o mesmo controle de duração está na biblioteca de animações
  await pg.getByRole('tab', { name: 'Animações' }).click();
  assert((await pg.locator('.lp-dur').getByRole('textbox', { name: 'Duração da animação' }).inputValue()) === '2.5', 'a biblioteca mostra a duração escolhida');

  // fontes: Bebas Neue (embutida) no catálogo, aplicada e carregada de verdade
  await pg.getByRole('tab', { name: 'Texto', exact: true }).click();
  await pg.getByRole('combobox', { name: 'Fonte', exact: true }).click();
  for (const f of ['Montserrat', 'Bebas Neue', 'Anton', 'Oswald', 'Open Sans', 'Lato', 'Raleway', 'Playfair Display', 'Great Vibes']) await pg.getByRole('option', { name: f, exact: true }).waitFor();
  await pg.getByRole('option', { name: 'Bebas Neue', exact: true }).click();
  await pg.waitForFunction(() => document.fonts.check('40px "Bebas Neue"'), null, { timeout: 5000 });
  const fam = await pg.locator('.surface .layer').first().evaluate((e) => getComputedStyle(e.querySelector('[data-w]') ?? e).fontFamily);
  assert(fam.includes('Bebas Neue'), `fonte no palco: ${fam}`);
  await pg.waitForTimeout(1200);
  const st = (await idbGet(pg, 'projects', pid)).slides[0].layers[0].style;
  assert(st.weight === 400 && st.bold === false, `fonte de um peso só tira o negrito (${st.weight}, ${st.bold})`);
  // peso: Montserrat 300
  await pg.getByRole('combobox', { name: 'Fonte', exact: true }).click();
  await pg.getByRole('option', { name: 'Montserrat', exact: true }).click();
  await pg.getByRole('combobox', { name: 'Peso da fonte' }).click();
  await pg.getByRole('option', { name: /300/ }).click();
  await pg.waitForTimeout(1200);
  // (palavras com peso próprio, como no estilo Impacto, mantêm o delas; a camada guarda o peso escolhido)
  const st2 = (await idbGet(pg, 'projects', pid)).slides[0].layers[0].style;
  assert(st2.weight === 300 && st2.bold === false && st2.fontFamily.startsWith('"Montserrat"'), `peso 300 salvo (${st2.weight}, ${st2.fontFamily})`);
  await pg.close();
});

await step('Estúdio: proporção do fundo (9:16 vertical) no palco, na miniatura e no vídeo exportado', async () => {
  const pg = await ctx.newPage();
  watch(pg, 'proporção do fundo');
  await pg.goto(BASE + '#/fundos');
  await pg.getByRole('button', { name: /Sol poente/ }).click();
  await pg.waitForURL(/#\/fundos\/bg/);
  const id = decodeURIComponent(pg.url().split('/fundos/')[1]);
  await pg.locator('.st-surface canvas').waitFor();
  const r0 = await pg.locator('.st-surface').boundingBox();
  assert(Math.abs(r0.width / r0.height - 16 / 9) < 0.02, `começa em 16:9 (${(r0.width / r0.height).toFixed(3)})`);
  // "Fundo inteiro" aparece com nada selecionado (é como o estúdio abre)
  const pick = pg.getByRole('radiogroup', { name: 'Proporção do fundo' });
  await pick.waitFor();
  assert((await pick.getByRole('radio', { name: '16:9' }).getAttribute('aria-checked')) === 'true', '16:9 marcado no começo');
  await pick.getByRole('radio', { name: '9:16' }).click();
  await pg.locator('.studio-props').getByText('Vertical: stories, reels, status e celular').waitFor();
  await pg.waitForTimeout(300);
  const r1 = await pg.locator('.st-surface').boundingBox();
  assert(Math.abs(r1.width / r1.height - 9 / 16) < 0.02, `palco vertical (${(r1.width / r1.height).toFixed(3)})`);
  const cv = await pg.locator('.st-surface canvas').evaluate((c) => c.width / c.height);
  assert(Math.abs(cv - 9 / 16) < 0.03, `o desenho acompanha a proporção (${cv.toFixed(3)})`);
  // loop curto para o vídeo sair rápido
  await pg.getByRole('radio', { name: '6 s' }).click();
  await pg.waitForTimeout(1200);
  const rec = await idbGet(pg, 'designs', id);
  assert(rec.aspect === '9:16' && rec.loopSec === 6, `salvo: ${rec.aspect} ${rec.loopSec}`);
  // a galeria mostra o fundo inteiro, de pé, com a etiqueta
  await pg.goto(BASE + '#/fundos');
  const card = pg.locator('.dthumb[data-aspect="9:16"]').first();
  await card.waitFor();
  assert((await card.locator('.dthumb-tag').textContent()) === '9:16', 'etiqueta 9:16 na miniatura');
  const inner = await card.locator('.dthumb-in').boundingBox();
  assert(Math.abs(inner.width / inner.height - 9 / 16) < 0.03, `miniatura de pé (${(inner.width / inner.height).toFixed(3)})`);
  // vídeo 720 × 1280
  const name = (await idbGet(pg, 'designs', id)).name;
  await pg.getByRole('button', { name: `Mais ações para ${name}` }).first().click();
  await pg.getByRole('menuitem', { name: /Exportar vídeo/ }).click();
  await pg.locator('dialog').getByRole('radio', { name: '720p' }).click();
  await pg.locator('dialog').getByText('720 × 1280').waitFor();
  await pg.locator('dialog').getByRole('button', { name: 'Gerar vídeo' }).click();
  await pg.locator('dialog').getByRole('button', { name: 'Baixar vídeo' }).waitFor({ timeout: 180000 });
  const [dl] = await Promise.all([pg.waitForEvent('download'), pg.locator('dialog').getByRole('button', { name: 'Baixar vídeo' }).click()]);
  assert(/\(loop 6s 9x16\)\.mp4$/.test(dl.suggestedFilename()), `nome: ${dl.suggestedFilename()}`);
  const f = join(mkdtempSync(join(tmpdir(), 'cs-asp-')), 'v.mp4');
  await dl.saveAs(f);
  const probe = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', f], { encoding: 'utf8' });
  if (probe.status === 0) {
    const s = JSON.parse(probe.stdout).streams[0];
    assert(s.width === 720 && s.height === 1280, `vídeo ${s.width}×${s.height}`);
  }
  await pg.close();
});

await step('vídeos mais rápidos: trechos gerados em segundo plano (Worker) e fundo em vídeo MP4 lido quadro a quadro, igual ao original', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-fast-'));
  const src = join(dir, 'fundo.mp4');
  // H.264 com quadros B (a ordem de decodificação é diferente da de exibição) e quadro-chave a cada 2 s
  const ff = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=4', '-c:v', 'libx264', '-bf', '2', '-g', '60', '-pix_fmt', 'yuv420p', src]);
  if (ff.status !== 0) return console.log('      (ffmpeg ausente: pulei)');
  const pg = await ctx.newPage();
  watch(pg, 'vídeos rápidos');
  const workers = [];
  pg.on('worker', (w) => workers.push(w.url()));
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Fundo em vídeo');
  await pg.locator('dialog textarea').first().fill('Santo\n\nDigno\n\nAleluia');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  const pid = pg.url().split('/edit/')[1];
  await pg.getByRole('radiogroup', { name: 'Escopo das alterações' }).getByRole('radio', { name: 'Todos' }).click();
  await pg.getByRole('tab', { name: 'Fundo', exact: true }).click();
  await pg.locator('.props').getByRole('radio', { name: 'Vídeo', exact: true }).click();
  await pg.locator('.props input[type=file]').setInputFiles(src); // o vídeo enviado já vira o fundo
  await pg.waitForTimeout(1500);
  const bg = (await idbGet(pg, 'projects', pid)).theme.background;
  assert(bg.kind === 'video' && bg.mediaId, `fundo em vídeo salvo (${bg.kind})`);
  // texto pequeno embaixo: a parte de cima do quadro é só o vídeo
  await pg.getByRole('button', { name: /Exportar vídeos/ }).click();
  await pg.locator('dialog').getByRole('radio', { name: '720p' }).click();
  await pg.getByRole('button', { name: /^Gerar 3 vídeos$/ }).click();
  await pg.getByRole('button', { name: /Baixar tudo/ }).waitFor({ timeout: 240000 });
  assert(workers.some((u) => /export-worker/.test(u)), `gerado em segundo plano (workers: ${workers.join(', ') || 'nenhum'})`);
  const [dl] = await Promise.all([pg.waitForEvent('download'), pg.getByRole('button', { name: /Baixar tudo/ }).click()]);
  const zip = join(dir, 'v.zip');
  await dl.saveAs(zip);
  assert(spawnSync('unzip', ['-o', '-q', zip, '-d', dir]).status === 0, 'ZIP inválido');
  const mp4s = readdirSync(dir).filter((f) => /^0\d - .*\.mp4$/.test(f)).sort();
  assert(mp4s.length === 3, `3 vídeos (${mp4s.join(', ')})`);
  // quadros em vários instantes (inclusive depois de 4 s, quando o fundo dá a volta): a faixa de cima é o
  // quadro CERTO do original (o fundo tem contraste/escurecer, então compara pela correlação, não pela cor)
  const band = (file, t) => spawnSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-vf', 'scale=640:360,crop=104:36:0:0,format=gray', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { maxBuffer: 1 << 24 }).stdout;
  const corr = (a, b) => {
    const n = Math.min(a.length, b.length);
    let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let ab = 0, aa = 0, bb = 0;
    for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; ab += x * y; aa += x * x; bb += y * y; }
    return ab / Math.sqrt(aa * bb || 1);
  };
  for (const t of [0.5, 2.2, 5.1]) {
    const a = band(join(dir, mp4s[0]), t + 0.001);
    const scores = [-2, -1, 0, 1, 2].map((k) => corr(a, band(src, ((t % 4) + k / 30 + 4) % 4 + 0.001)));
    const best = scores.indexOf(Math.max(...scores)) - 2;
    assert(best === 0 && scores[2] > 0.9, `fundo em ${t}s: quadro certo do original (deslocamento ${best}, correlação ${scores.map((x) => x.toFixed(3)).join(' ')})`);
  }
  await pg.close();
});

await step('vídeo gerado em segundo plano sai igual ao gerado na página (fonte embutida, sombra, animação)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cs-same-'));
  const pg = await ctx.newPage();
  watch(pg, 'worker = página');
  let spawned = 0;
  pg.on('worker', () => spawned++);
  await pg.goto(BASE);
  await pg.getByRole('button', { name: /Novo louvor/i }).first().click();
  await pg.locator('dialog input').first().fill('Igual');
  await pg.locator('dialog textarea').first().fill('Grande é o Senhor');
  await pg.getByRole('button', { name: /Criar e abrir/i }).click();
  await pg.waitForURL(/#\/edit\//);
  await pg.locator('.surface [data-w]').first().waitFor();
  await pg.getByRole('tab', { name: 'Texto', exact: true }).click();
  await pg.getByRole('combobox', { name: 'Fonte', exact: true }).click();
  await pg.getByRole('option', { name: 'Bebas Neue', exact: true }).click();
  await pg.waitForTimeout(1200);
  const exportOnce = async (parallel, name) => {
    await pg.evaluate((v) => localStorage.setItem('cs:export-parallel', JSON.stringify(v)), parallel);
    await pg.getByRole('button', { name: /Exportar vídeos/ }).click();
    await pg.locator('dialog').getByRole('radio', { name: '720p' }).click();
    await pg.getByRole('button', { name: /^Gerar 1 vídeo/ }).click();
    const get = pg.locator('dialog').getByRole('button', { name: /^Baixar/ }).first();
    await get.waitFor({ timeout: 120000 });
    const [dl] = await Promise.all([pg.waitForEvent('download'), get.click()]);
    const f = join(dir, name + (dl.suggestedFilename().endsWith('.zip') ? '.zip' : '.mp4'));
    await dl.saveAs(f);
    if (f.endsWith('.zip')) {
      spawnSync('unzip', ['-o', '-q', f, '-d', join(dir, name)]);
      return join(dir, name, readdirSync(join(dir, name)).find((x) => x.endsWith('.mp4')));
    }
    return f;
  };
  const viaWorker = await exportOnce(true, 'worker');
  assert(spawned === 1, `1º vídeo gerado num Worker (${spawned})`);
  await pg.reload();
  await pg.locator('.surface [data-w]').first().waitFor();
  const viaPage = await exportOnce(false, 'page');
  assert(spawned === 1, `2º vídeo gerado na página (${spawned})`);
  await pg.evaluate(() => localStorage.removeItem('cs:export-parallel'));
  for (const t of ['0.3', '3']) {
    const r = spawnSync('ffmpeg', ['-ss', t, '-i', viaWorker, '-ss', t, '-i', viaPage, '-frames:v', '1', '-lavfi', 'psnr', '-f', 'null', '-'], { encoding: 'utf8' });
    const m = /average:([\d.]+|inf)/.exec(r.stderr);
    const db = m ? (m[1] === 'inf' ? 99 : parseFloat(m[1])) : NaN;
    assert(db > 40, `quadro em ${t}s igual nos dois (PSNR ${db} dB)`);
  }
  await pg.close();
});

await step('nenhum erro de console durante todo o fluxo', async () => {
  assert(consoleErrors.length === 0, `${consoleErrors.length} erro(s):\n      ${consoleErrors.slice(0, 5).join('\n      ')}`);
});

await browser.close();
server.close();

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passaram\n`);
process.exit(failed.length ? 1 : 0);
