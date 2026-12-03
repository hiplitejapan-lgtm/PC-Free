#!/usr/bin/env node
/*
 * End-to-end check of ../chess-assist.user.js in headless Chromium.
 *
 * The script is injected into mock.html, a stand-in for Chess.com's board
 * markup, together with stubs for the userscript manager's GM_* functions.
 * The real Stockfish engine runs; the tests assert on what ends up on screen.
 *
 *   cd chess-assist/test
 *   npm install
 *   npm run test
 *
 * The engine files are downloaded into .cache/ on the first run. To use a
 * copy you already have, set CBA_ENGINE_DIR to the folder that holds
 * stockfish-19-lite-single.js and stockfish-19-lite-single.wasm.
 * Set CHROME_PATH to use a Chrome/Chromium binary that is already installed.
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { readFile, writeFile, mkdir, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, '..', 'chess-assist.user.js');
const CACHE = join(HERE, '.cache');
const SHOTS = join(HERE, 'shots');
const ENGINE_VERSION = '19.0.1';
const ENGINE_FILE = 'stockfish-19-lite-single';
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const userscript = readFileSync(SCRIPT, 'utf8');

// The driver needs chess.js too; reuse the copy vendored in the userscript.
const Chess = new Function(
  userscript.slice(userscript.indexOf('function __cbaChessJs()')) + '\nreturn __cbaChessJs();'
)();

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail ? '  — ' + detail : ''}`);
  if (!ok) failures++;
}

/* ------------------------------------------------------------------ *
 * Engine files
 * ------------------------------------------------------------------ */

async function download(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function ensureEngine() {
  await mkdir(CACHE, { recursive: true });
  const jsPath = join(CACHE, ENGINE_FILE + '.js');
  const wasmPath = join(CACHE, ENGINE_FILE + '.wasm');
  if (!existsSync(jsPath) || !existsSync(wasmPath)) {
    if (process.env.CBA_ENGINE_DIR) {
      await copyFile(join(process.env.CBA_ENGINE_DIR, ENGINE_FILE + '.js'), jsPath);
      await copyFile(join(process.env.CBA_ENGINE_DIR, ENGINE_FILE + '.wasm'), wasmPath);
    } else {
      const bases = [
        `https://cdn.jsdelivr.net/npm/stockfish@${ENGINE_VERSION}/bin/${ENGINE_FILE}`,
        `https://unpkg.com/stockfish@${ENGINE_VERSION}/bin/${ENGINE_FILE}`,
      ];
      let lastError = null;
      for (const base of bases) {
        try {
          console.log('Downloading ' + base + ' …');
          const [js, wasm] = await Promise.all([download(base + '.js'), download(base + '.wasm')]);
          await writeFile(jsPath, js);
          await writeFile(wasmPath, wasm);
          lastError = null;
          break;
        } catch (err) { lastError = err; }
      }
      if (lastError) {
        throw new Error(`Could not download the engine (${lastError.message}). ` +
          'Set CBA_ENGINE_DIR to a folder that contains ' + ENGINE_FILE + '.js and .wasm');
      }
    }
  }
  return { js: await readFile(jsPath, 'utf8'), wasm: await readFile(wasmPath) };
}

/* ------------------------------------------------------------------ *
 * Browser + local server
 * ------------------------------------------------------------------ */

async function launchBrowser() {
  if (process.env.CHROME_PATH) {
    return puppeteer.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox'] });
  }
  let chromium;
  try {
    ({ default: chromium } = await import('@sparticuz/chromium'));
  } catch (err) {
    throw new Error('No browser found. Run `npm install` first, or set CHROME_PATH to a Chrome/Chromium binary.');
  }
  // The bundled binary ships its own copies of a few system libraries.
  const pkg = join(HERE, 'node_modules', '@sparticuz', 'chromium');
  if (process.platform === 'linux') {
    const libs = join(tmpdir(), 'al2023', 'lib');
    if (!existsSync(join(libs, 'libnspr4.so'))) {
      const { inflate } = await import(pathToFileURL(join(pkg, 'build', 'lambdafs.js')).href);
      await inflate(join(pkg, 'bin', 'al2023.tar.br'));
    }
    process.env.LD_LIBRARY_PATH = [libs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  }
  return puppeteer.launch({
    executablePath: await chromium.executablePath(),
    headless: true,
    args: [...chromium.args, '--no-sandbox', '--disable-gpu'],
  });
}

async function startServer() {
  const mock = await readFile(join(HERE, 'mock.html'));
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
    const headers = { 'Content-Type': 'text/html; charset=utf-8' };
    if (url.searchParams.get('csp') === 'strict') {
      // No network at all, workers only from blob: URLs.
      headers['Content-Security-Policy'] =
        "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
        "img-src 'self' data:; connect-src 'none'; worker-src blob:";
    }
    res.writeHead(200, headers).end(mock);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

/* ------------------------------------------------------------------ *
 * Page helpers
 * ------------------------------------------------------------------ */

// Stands in for what Tampermonkey provides: the bundled engine files and
// persistent storage. GM_xmlhttpRequest is disabled so any network access
// from the script would fail loudly.
function installGm(js, wasmBase64, preset) {
  const store = Object.assign({}, preset || {});
  window.GM_getResourceText = (name) => (name === 'sf-js' ? js : '');
  window.GM_getResourceURL = (name) => (name === 'sf-wasm' ? 'data:application/wasm;base64,' + wasmBase64 : '');
  window.GM_getValue = (key) => store[key];
  window.GM_setValue = (key, value) => { store[key] = value; };
  window.GM_registerMenuCommand = () => {};
  window.GM_xmlhttpRequest = () => { throw new Error('network access is disabled in the test'); };
  // Keep a handle on every worker, so a test can simulate a crash.
  const RealWorker = window.Worker;
  window.__cbaTestWorkers = [];
  window.Worker = function (url, options) {
    const worker = new RealWorker(url, options);
    window.__cbaTestWorkers.push(worker);
    return worker;
  };
}

async function openPage(browser, base, query, preset, viewport) {
  const page = await browser.newPage();
  await page.setViewport(viewport || { width: 1100, height: 800 });
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
  await page.evaluateOnNewDocument(installGm, engine.js, engine.wasm.toString('base64'), preset || {});
  await page.goto(base + query, { waitUntil: 'load' });
  // Userscript managers wrap the file in a function; do the same.
  await page.evaluate('(function(){\n' + userscript + '\n})()');
  return page;
}

const snapshot = (page) => page.evaluate(() => {
  const q = (s) => document.querySelector(s);
  const panel = q('.cba-panel');
  const bar = q('.cba-evalbar');
  const fill = q('.cba-evalbar-fill');
  return {
    panelVisible: !!panel && !panel.hidden && getComputedStyle(panel).display !== 'none',
    panelMode: panel ? panel.dataset.mode : null,
    fen: panel ? panel.dataset.fen || '' : '',
    source: panel ? panel.dataset.source || '' : '',
    status: q('.cba-status') ? q('.cba-status').textContent : '',
    evalText: q('.cba-eval') ? q('.cba-eval').textContent : '',
    lines: q('.cba-lines') ? q('.cba-lines').textContent : '',
    arrows: Array.from(document.querySelectorAll('.cba-arrows g[data-from]')).map((g) => g.dataset.from + g.dataset.to),
    overlayAttached: !!q('wc-chess-board .cba-arrows'),
    barVisible: !!bar && !bar.hidden,
    barMode: bar ? bar.dataset.mode : null,
    barPct: fill ? parseFloat(fill.style.height) : null,
    barLabel: q('.cba-evalbar-label') ? q('.cba-evalbar-label').textContent : '',
  };
});

// Waits until the engine has finished searching the current position.
async function waitIdle(page) {
  await page.waitForFunction(() => {
    const t = (document.querySelector('.cba-status') || {}).textContent || '';
    return /^Depth \d+/.test(t) || /^Game over/.test(t) || /^Engine failed/.test(t) || /^Paused/.test(t);
  }, { timeout: 30000 });
}

// Shows the position on the mock board and waits for the script to catch up.
async function show(page, game, opts) {
  opts = opts || {};
  const expected = opts.expect || game.fen();
  const last = game.history({ verbose: true }).slice(-1)[0];
  await page.evaluate((o) => window.mockBoard.render(o), {
    fen: game.fen(),
    lastMove: last ? { from: last.from, to: last.to } : null,
    flipped: !!opts.flipped,
    san: opts.san || game.history(),
    fadeMs: opts.fadeMs || 0,
  });
  await page.waitForFunction(
    (fen) => (document.querySelector('.cba-panel') || {}).dataset?.fen === fen,
    { timeout: 5000 },
    expected
  ).catch(() => {});
  const got = await page.evaluate(() => (document.querySelector('.cba-panel') || {}).dataset?.fen || '');
  if (got !== expected) {
    check(`position after ${game.history().length} ply (${game.history().slice(-1)[0] || 'start'})`, false, `expected ${expected}, got ${got}`);
    return false;
  }
  return true;
}

async function playLine(page, game, moves, opts) {
  let ok = true;
  for (const uci of moves) {
    const m = game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    if (!m) throw new Error(`test bug: illegal move ${uci} in ${game.history().join(' ')}`);
    if (!(await show(page, game, opts))) ok = false;
  }
  return ok;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const legalMoves = (fen) => new Chess(fen).moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion || ''));

/* ------------------------------------------------------------------ *
 * Scenarios
 * ------------------------------------------------------------------ */

// 1. Position from Chess.com's game object; engine under a strict CSP.
async function scenarioApi(browser, base) {
  console.log('\n[1] game-object FEN, strict Content-Security-Policy');
  const page = await openPage(browser, base, '/play/computer?csp=strict', { 'cba.settings': { depth: 10, lines: 3 } });
  await waitIdle(page);
  let s = await snapshot(page);
  check('position comes from board.game', s.source === 'api', s.source);
  check('start position', s.fen === START, s.fen);
  check('engine searched to the requested depth', /^Depth 10\b/.test(s.status), s.status);
  const firstMoves = legalMoves(START);
  check('arrows are legal first moves', s.arrows.length >= 1 && s.arrows.length <= 3 && s.arrows.every((a) => firstMoves.includes(a)), s.arrows.join(' '));
  check('evaluation bar sits beside the board, near even', s.barVisible && s.barMode === 'outside' && s.barPct > 40 && s.barPct < 60, `${s.barMode}, ${s.barPct}%`);
  check('panel lists the lines in SAN', /^\+?-?\d+\.\d\d {2}\S/.test(s.lines) && /\b(e4|d4|Nf3|c4|Nc3)\b/.test(s.lines), JSON.stringify(s.lines));
  await page.screenshot({ path: join(SHOTS, '1-start.png') });

  // Scholar's mate: after 3...Nf6 the only winning move is Qxf7#.
  const game = new Chess(START);
  for (const san of ['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6']) {
    game.move(san);
    await show(page, game);
  }
  await waitIdle(page);
  s = await snapshot(page);
  check('best move is Qxf7#', s.arrows[0] === 'h5f7', s.arrows.join(' '));
  check('evaluation shows mate in 1', s.evalText === '+M1', s.evalText);
  check('bar is all White', s.barPct === 100, String(s.barPct));
  await page.screenshot({ path: join(SHOTS, '1-mate.png') });

  game.move('Qxf7#');
  await show(page, game);
  s = await snapshot(page);
  check('checkmate: no arrows, "Game over"', s.arrows.length === 0 && s.status === 'Game over', `${s.arrows.join(' ')} / ${s.status}`);
  check('no page errors', page.errors.length === 0, page.errors.join(' | '));
  await page.close();
}

// 2. No game object: the position is tracked from the piece elements alone.
async function scenarioDom(browser, base) {
  console.log('\n[2] DOM-only tracking (captured pieces linger for 250 ms)');
  const page = await openPage(browser, base, '/play/computer?api=0', { 'cba.settings': { depth: 8 } });
  await waitIdle(page);
  let s = await snapshot(page);
  check('position is tracked from the DOM', s.source === 'dom' && s.fen === START, `${s.source} ${s.fen}`);
  const opts = { fadeMs: 250 };

  let game = new Chess(START);
  // En passant, promotion with check, both sides capturing, White castles.
  let ok = await playLine(page, game, [
    'e2e4', 'a7a6', 'e4e5', 'd7d5', 'e5d6', 'a6a5', 'd6c7', 'b7b6', 'c7d8q', 'e8d8',
    'g1f3', 'b8c6', 'f1c4', 'c8b7', 'e1g1', 'g8f6', 'd2d3', 'e7e6', 'c1g5', 'f8e7',
    'b1c3', 'e7d6', 'c3b5', 'd6b4',
  ], opts);
  check('en passant, promotion, castling: every FEN matches (incl. rights and clocks)', ok);
  await waitIdle(page);
  s = await snapshot(page);
  check('engine move is legal', legalMoves(game.fen()).some((m) => m.startsWith(s.arrows[0])), s.arrows.join(' '));
  await page.screenshot({ path: join(SHOTS, '2-dom.png') });

  // A new game: the board is replaced with the starting position.
  game = new Chess(START);
  await show(page, game, opts);
  check('new game resets to the start position', (await snapshot(page)).fen === START);

  // Both sides castle, then a knight promotion.
  ok = await playLine(page, game, [
    'e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'f8c5', 'e1g1', 'g8f6', 'd2d3', 'e8g8',
    'c2c3', 'd7d5', 'e4d5', 'f6d5', 'd1b3', 'd5b6', 'c4b5', 'c6d4', 'f3d4', 'c5d4',
    'c3d4', 'd8d4', 'b5a4', 'c8d7', 'a4c6',
  ], opts);
  check('both sides castling: every FEN matches', ok);

  game = new Chess(START);
  ok = await playLine(page, game, [
    'a2a4', 'b7b5', 'a4b5', 'a7a6', 'b5a6', 'c8b7', 'a6b7', 'b8c6', 'b7a8n', 'd7d6', 'a8c7', 'd8c7',
  ], opts);
  check('underpromotion to a knight: every FEN matches', ok);

  // A long random game, to exercise ordinary moves at scale.
  const rng = mulberry32(20261203);
  game = new Chess(START);
  let plies = 0;
  while (plies < 50 && !game.game_over()) {
    const moves = game.moves({ verbose: true });
    const m = moves[Math.floor(rng() * moves.length)];
    game.move(m);
    plies++;
    if (!(await show(page, game, opts))) { ok = false; break; }
  }
  check(`random game of ${plies} plies: every FEN matches`, ok && plies === 50);
  await waitIdle(page);
  s = await snapshot(page);
  if (!game.game_over()) {
    check('engine move is legal after the random game', legalMoves(game.fen()).some((m) => m.startsWith(s.arrows[0])), s.arrows.join(' '));
  }

  // Two moves happen at once (a missed update): the script must re-sync.
  const jumped = new Chess(game.fen());
  if (!jumped.game_over()) {
    for (let i = 0; i < 2 && !jumped.game_over(); i++) {
      const moves = jumped.moves({ verbose: true });
      jumped.move(moves[Math.floor(rng() * moves.length)]);
    }
    const expected = jumped.fen();
    // The move list still shows the whole game, as it would on Chess.com.
    await show(page, jumped, { fadeMs: 0, expect: expected, san: game.history().concat(jumped.history()) });
    const got = (await snapshot(page)).fen;
    check('missed update: the whole FEN is recovered from the move list', got === expected, `expected ${expected}, got ${got}`);
  }
  check('no page errors', page.errors.length === 0, page.errors.join(' | '));
  await page.close();
}

// 3. Playing Black: flipped board, arrow geometry, "only on my turn".
async function scenarioFlipped(browser, base) {
  console.log('\n[3] flipped board (playing Black)');
  const page = await openPage(browser, base, '/play/computer?api=0&flip=1', { 'cba.settings': { depth: 8, lines: 2 } });
  await waitIdle(page);
  let s = await snapshot(page);
  check('start position is read on a flipped board', s.fen === START, s.fen);
  const game = new Chess(START);
  game.move('e4'); // the bot opens
  await show(page, game, { flipped: true });
  await waitIdle(page);
  s = await snapshot(page);
  check('reads Black to move', s.fen === game.fen(), s.fen);

  const geometry = await page.evaluate(() => {
    const path = document.querySelector('.cba-arrows g[data-from] path');
    const pts = path.getAttribute('d').slice(1, -1).split('L').map((p) => p.trim().split(' ').map(Number));
    const r = document.querySelector('wc-chess-board').getBoundingClientRect();
    return { tip: pts[3], tail: pts[0], rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
  });
  const sq = (name) => [name.charCodeAt(0) - 97, Number(name[1]) - 1];
  const center = (name) => {
    const [f, r] = sq(name);
    return [7 - f + 0.5, r + 0.5]; // flipped, in the overlay's 0-8 units
  };
  const to = s.arrows[0].slice(2, 4);
  const from = s.arrows[0].slice(0, 2);
  const [tx, ty] = center(to);
  const [fx, fy] = center(from);
  const tipOk = Math.abs(geometry.tip[0] - tx) < 1e-3 && Math.abs(geometry.tip[1] - ty) < 1e-3;
  // The tail starts half a shaft width away from the centre of the from-square.
  const tailDist = Math.hypot(geometry.tail[0] - fx, geometry.tail[1] - fy);
  check('arrow tip is on the target square (flipped)', tipOk, `tip ${geometry.tip} vs ${[tx, ty]}`);
  check('arrow starts on the origin square (flipped)', Math.abs(tailDist - 0.075) < 1e-3, `distance ${tailDist.toFixed(4)}`);
  check('second line is drawn as a second arrow', s.arrows.length === 2, s.arrows.join(' '));
  await page.screenshot({ path: join(SHOTS, '3-flipped.png') });

  // "Arrows only on my turn": on a flipped board the user is Black.
  await page.click('button[data-act="gear"]');
  await page.click('input[data-set="onlyMyTurn"]');
  s = await snapshot(page);
  check('"only on my turn" keeps the arrows on the user\'s move', s.arrows.length > 0, s.arrows.join(' '));
  await show(page, new Chess(START), { flipped: true }); // White, the bot, is to move
  await waitIdle(page);
  s = await snapshot(page);
  check('a new game is read as White to move', s.fen === START, s.fen);
  check('"only on my turn" hides arrows while the bot thinks', s.arrows.length === 0, s.arrows.join(' '));
  check('evaluation bar stays visible', s.barVisible);
  await page.close();
}

// 4. Pages where the script must stay out of the way.
async function scenarioGuard(browser, base) {
  console.log('\n[4] pages where the engine must not run');
  for (const [path, preset] of [['/game/live/123456', {}], ['/play/online', {}], ['/analysis', {}]]) {
    const page = await openPage(browser, base, path, preset);
    await sleep(900);
    const s = await snapshot(page);
    check(`${path}: no overlay, no panel`, !s.overlayAttached && !s.panelVisible);
    await page.close();
  }
  const page = await openPage(browser, base, '/analysis', { 'cba.settings': { analysisPages: true, depth: 6 } });
  await waitIdle(page);
  const s = await snapshot(page);
  check('/analysis with the setting on: overlay is shown', s.overlayAttached && s.arrows.length > 0, s.arrows.join(' '));
  await page.close();
}

// 5. Phone-sized viewport.
async function scenarioPhone(browser, base) {
  console.log('\n[5] phone-sized viewport');
  const page = await openPage(browser, base, '/play/computer', { 'cba.settings': { depth: 8 } }, { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true });
  await waitIdle(page);
  const s = await snapshot(page);
  check('evaluation bar moves onto the board edge', s.barMode === 'inside', s.barMode);
  check('panel starts minimized', s.panelMode === 'min', s.panelMode);
  await page.screenshot({ path: join(SHOTS, '5-phone.png') });
  await page.close();
}

// 6. Settings controls and the hide shortcut.
async function scenarioSettings(browser, base) {
  console.log('\n[6] settings');
  const page = await openPage(browser, base, '/play/computer', { 'cba.settings': { depth: 8 } });
  await waitIdle(page);
  await page.click('button[data-act="gear"]');
  await page.click('input[data-set="arrows"]');
  check('arrows can be switched off', (await snapshot(page)).arrows.length === 0);
  await page.click('input[data-set="arrows"]');
  await page.click('input[data-set="evalBar"]');
  let s = await snapshot(page);
  check('evaluation bar can be switched off', !s.barVisible && s.arrows.length > 0);
  await page.click('input[data-set="evalBar"]');
  await page.select('select[data-set="lines"]', '3');
  await waitIdle(page);
  s = await snapshot(page);
  check('"arrows shown" adds candidate lines', s.arrows.length === 3, s.arrows.join(' '));

  await page.evaluate(() => {
    const input = document.querySelector('input[data-set="depth"]');
    input.value = '12';
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await waitIdle(page);
  s = await snapshot(page);
  check('depth change restarts the search', /^Depth 12\b/.test(s.status), s.status);

  await page.click('input[data-set="enabled"]');
  s = await snapshot(page);
  check('pausing clears arrows and the bar', s.status === 'Paused' && s.arrows.length === 0 && !s.barVisible, s.status);
  await page.click('input[data-set="enabled"]');
  await waitIdle(page);
  s = await snapshot(page);
  check('resuming brings them back', s.arrows.length > 0 && s.barVisible, s.status);

  await page.keyboard.down('Alt');
  await page.keyboard.down('Shift');
  await page.keyboard.press('KeyH');
  await page.keyboard.up('Shift');
  await page.keyboard.up('Alt');
  s = await snapshot(page);
  check('Alt+Shift+H hides the panel', !s.panelVisible);
  await page.click('.cba-restore');
  s = await snapshot(page);
  check('the restore button brings it back', s.panelVisible);
  check('no page errors', page.errors.length === 0, page.errors.join(' | '));
  await page.close();
}

// 7. The engine worker dies: a new one takes over.
async function scenarioCrash(browser, base) {
  console.log('\n[7] engine worker crash');
  const page = await openPage(browser, base, '/play/computer', { 'cba.settings': { depth: 8 } });
  await waitIdle(page);
  const workers = await page.evaluate(() => window.__cbaTestWorkers.length);
  check('one engine worker is running', workers === 1, String(workers));
  await page.evaluate(() => {
    for (const worker of window.__cbaTestWorkers) {
      worker.dispatchEvent(new ErrorEvent('error', { message: 'test crash' }));
    }
  });
  const during = await snapshot(page);
  check('the crash is not reported as a permanent failure', !/^Engine failed/.test(during.status), during.status);
  await waitIdle(page);
  const after = await snapshot(page);
  check('a new worker takes over and finishes the search', /^Depth 8\b/.test(after.status) && after.arrows.length > 0, after.status);
  const total = await page.evaluate(() => window.__cbaTestWorkers.length);
  check('a second worker was started', total === 2, String(total));
  check('no page errors', page.errors.length === 0, page.errors.join(' | '));
  await page.close();
}

/* ------------------------------------------------------------------ *
 * Main
 * ------------------------------------------------------------------ */

const engine = await ensureEngine();
const { server, base } = await startServer();
const browser = await launchBrowser();
await mkdir(SHOTS, { recursive: true });
try {
  await scenarioApi(browser, base);
  await scenarioDom(browser, base);
  await scenarioFlipped(browser, base);
  await scenarioGuard(browser, base);
  await scenarioPhone(browser, base);
  await scenarioSettings(browser, base);
  await scenarioCrash(browser, base);
} finally {
  await browser.close();
  server.close();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
console.log('Screenshots: ' + SHOTS);
process.exit(failures ? 1 : 0);
