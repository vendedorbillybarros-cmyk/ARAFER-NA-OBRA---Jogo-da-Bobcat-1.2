// Partida multiplayer automatizada: 2 navegadores headless = 2 jogadores
const { chromium } = require('playwright');
const fs = require('fs');

const URL = 'http://127.0.0.1:3000/';
const SHOT = '/home/user/screenshots';
const log = (...a) => console.log('[mp-test]', ...a);

(async () => {
  fs.mkdirSync(SHOT, { recursive: true });
  const browser = await chromium.launch();
  const A = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const B = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const errors = [];
  for (const [name, pg] of [['A', A], ['B', B]]) {
    pg.on('pageerror', e => errors.push(name + ' pageerror: ' + e.message));
    pg.on('console', m => { if (m.type() === 'error') errors.push(name + ' console: ' + m.text()); });
  }
  // pulo reativo: pula quando há obstáculo terrestre chegando perto (dentro da página, atômico)
  const jump = pg => pg.evaluate(() => {
    if (state !== 'run' || !bob.grounded) return;
    const perigo = obstacles.some(o => !o.fly && o.x - (bob.x + bob.w) > -4 && o.x - bob.x < 52);
    if (perigo) { pressJump(); setTimeout(releaseJump, 180); }
  });

  // ---------- jogador A: tela inicial -> criar sala ----------
  await A.goto(URL);
  await A.waitForSelector('#btnMultiplayer');
  await A.screenshot({ path: SHOT + '/1_tela_inicial.png' });
  await A.click('#btnMultiplayer');
  await A.waitForSelector('#mpCreate');
  await A.fill('#mpName', 'AgenteA');
  await A.click('#mpCreate');
  await A.waitForSelector('.mp-code-box b');
  const code = (await A.textContent('.mp-code-box b')).trim();
  log('sala criada pelo A · código:', code);

  // ---------- jogador B: entrar na sala ----------
  await B.goto(URL);
  await B.waitForSelector('#btnMultiplayer');
  await B.click('#btnMultiplayer');
  await B.waitForSelector('#mpJoin');
  await B.fill('#mpName', 'AgenteB');
  await B.fill('#mpCode', code);
  await B.click('#mpJoin');
  await B.waitForSelector('.mp-players');
  log('B entrou na sala');

  await A.waitForFunction(() => document.querySelectorAll('.mp-slot:not(.empty)').length === 2, null, { timeout: 5000 });
  log('lobby no A mostra 2 jogadores');
  await A.screenshot({ path: SHOT + '/2_lobby_2_jogadores.png' });

  // ---------- B pronta, host inicia ----------
  await B.click('#mpReady');
  await A.waitForFunction(() => { const b = document.getElementById('mpStart'); return b && !b.disabled; }, null, { timeout: 5000 });
  log('B pronto · INICIAR CORRIDA habilitado no host');
  await A.click('#mpStart');
  for (const [n, pg] of [['A', A], ['B', B]])
    await pg.waitForFunction(() => window.mp && window.mp.status === 'playing' && state === 'run', null, { timeout: 5000 });
  log('corrida rodando nos dois clientes');

  // ---------- joga ~14s pulando ----------
  const t0 = Date.now();
  let mid = false;
  while (Date.now() - t0 < 14000) {
    await jump(A); await jump(B);
    await A.waitForTimeout(90);
    if (!mid && Date.now() - t0 > 2600) {
      const ok = await A.evaluate(() => state === "run" && dist > 250) && await B.evaluate(() => state === 'run');
      if (ok) {
        mid = true;
        log('A no meio da corrida:', JSON.stringify(await A.evaluate(() => ({
          state, dist: Math.floor(dist), score: Math.floor(score),
          oponentes: window.mp.opponents.size,
          distOponente: [...window.mp.opponents.values()].map(o => Math.floor(o.distance)),
          hud: document.getElementById('mp-hud').innerText.replace(/\n/g, ' | ')
        }))));
        await A.screenshot({ path: SHOT + '/3_corrida_A.png' });
        await B.screenshot({ path: SHOT + '/4_corrida_B.png' });
      }
    }
  }

  // ---------- para de pular: espera os dois baterem -> pódio ----------
  log('sem mais pulos: esperando as duas Bobcats baterem...');
  for (const [n, pg] of [['A', A], ['B', B]])
    await pg.waitForFunction(() => window.mp.status === 'finished', null, { timeout: 60000 })
      .catch(() => log(n + ' NÃO recebeu race_over em 60s'));
  const podium = await A.evaluate(() => {
    const el = document.querySelector('.mp-podium');
    return el ? el.innerText.replace(/\n+/g, ' | ') : null;
  });
  log('PÓDIO no A:', podium);
  await A.waitForTimeout(400);
  await A.screenshot({ path: SHOT + '/5_podio_A.png' });
  await B.screenshot({ path: SHOT + '/6_podio_B.png' });

  // ---------- voltar ao lobby e sair ----------
  await A.click('#mpBackLobby');
  await A.waitForSelector('.mp-code-box b');
  await B.click('#mpBackLobby').catch(() => {});
  await B.waitForSelector('.mp-code-box b').catch(() => {});
  log('voltaram ao lobby após a corrida');
  await A.click('#mpLeave');
  await A.waitForSelector('#btnMultiplayer');
  log('A saiu da sala -> tela inicial');

  // ---------- bônus: confere ícone de voltar da loja ----------
  await A.click('#btnShop');
  await A.waitForSelector('#btnBack');
  await A.screenshot({ path: SHOT + '/7_loja_botao_voltar.png' });
  await A.click('#btnBack');
  await A.waitForSelector('#btnMultiplayer');
  log('loja: tile de voltar funcionando');

  log('estado final A:', JSON.stringify(await A.evaluate(() => ({ mp: window.mp.status, state }))));
  if (errors.length) { log('ERROS de console/página:'); errors.forEach(e => log('  -', e)); }
  else log('nenhum erro de console/página nos dois clientes ✔');
  await browser.close();
  process.exit(errors.length ? 2 : 0);
})().catch(e => { console.error('[mp-test] FATAL:', e.message.split('\n')[0]); process.exit(1); });
