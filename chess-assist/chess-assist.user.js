// ==UserScript==
// @name         Chess.com Bot Assistant — Best-Move Arrows + Eval Bar
// @namespace    https://github.com/hiplitejapan-lgtm/PC-Free
// @version      1.0.0
// @description  Stockfish best-move arrows and an evaluation bar for games against Chess.com's computer opponents. Runs locally in your browser and stays off in games against people.
// @author       PC-Free contributors
// @match        https://www.chess.com/*
// @match        https://chess.com/*
// @run-at       document-idle
// @noframes
// @resource     sf-js   https://cdn.jsdelivr.net/npm/stockfish@19.0.1/bin/stockfish-19-lite-single.js
// @resource     sf-wasm https://cdn.jsdelivr.net/npm/stockfish@19.0.1/bin/stockfish-19-lite-single.wasm
// @connect      cdn.jsdelivr.net
// @connect      unpkg.com
// @connect      github.com
// @grant        GM_getResourceText
// @grant        GM_getResourceURL
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// ==/UserScript==

/*
 * Chess.com Bot Assistant
 * -----------------------
 * Shows Stockfish's best move as arrows on the board and an evaluation bar
 * beside it while you play Chess.com's computer opponents. It only shows
 * hints; it never plays a move for you.
 *
 *  - It only activates on /play/computer (optionally also /analysis). It never
 *    runs in games against other people: Chess.com's Fair Play Policy does not
 *    cover games versus bots, but it does cover every game against a human.
 *  - The engine is Stockfish 19 "lite" (single-threaded WebAssembly). The
 *    userscript manager downloads it once as a resource and it is started in a
 *    Blob worker, so positions never leave the browser.
 *  - The position comes from Chess.com's own game object when the board
 *    exposes one. Otherwise it is followed move by move from the piece
 *    elements, which keeps castling rights, en passant and the move counters
 *    exact, and the move list is replayed to recover from a missed update.
 *
 * Third-party code: chess.js 0.10.3 (BSD-2-Clause) is vendored at the bottom
 * of this file. Stockfish.js (GPL-3.0) is loaded from a CDN by the userscript
 * manager and is not redistributed here.
 */
(function () {
  'use strict';

  /* ==================================================================== *
   * 1. Constants
   * ==================================================================== */

  const ENGINE_VERSION = '19.0.1';
  const ENGINE_FILE = 'stockfish-19-lite-single';
  // Only used when the bundled resources are missing (e.g. the CDN was
  // unreachable when the script was installed).
  const ENGINE_BASES = [
    'https://cdn.jsdelivr.net/npm/stockfish@' + ENGINE_VERSION + '/bin/' + ENGINE_FILE,
    'https://unpkg.com/stockfish@' + ENGINE_VERSION + '/bin/' + ENGINE_FILE,
    'https://github.com/nmrugg/stockfish.js/releases/download/v' + ENGINE_VERSION + '/' + ENGINE_FILE,
  ];

  const STORAGE_KEY = 'cba.settings';
  const DEFAULTS = {
    enabled: true,        // run the engine
    arrows: true,         // draw best-move arrows
    evalBar: true,        // draw the evaluation bar
    lines: 1,             // how many engine lines / arrows (1-5)
    depth: 16,            // search depth (1-30)
    onlyMyTurn: false,    // hide arrows while the bot is thinking
    analysisPages: false, // also run on /analysis
    panel: null,          // 'open' | 'min' | 'hidden'; null picks by screen width
    panelPos: null,       // {x, y} once the panel has been dragged
  };

  const ARROW_COLORS = ['#22c55e', '#3b82f6', '#f59e0b', '#a855f7', '#ec4899'];
  const SETTLE_MS = 120; // how long the board must stay unchanged before we read it
  const START_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
  const PLACEMENT_RE = /^([1-8pnbrqkPNBRQK]+\/){7}[1-8pnbrqkPNBRQK]+$/;
  const PIECE_RE = /^[wb][pnbrqk]$/;
  const SQUARE_RE = /^square-([1-8])([1-8])$/;
  const BOARD_SELECTORS = [
    '#board-layout-chessboard > .board',
    'chess-board',
    'wc-chess-board',
    '.board-layout-chessboard .board',
  ];
  const MOVE_LIST_SELECTORS = [
    'wc-simple-move-list .node',
    'wc-vertical-move-list .node',
    '.move-list .node',
    '.vertical-move-list .move',
    '[data-cy*="move-list"] [data-node]',
    '[class*="move-list"] [class*="move"]:not([class*="move-number"])',
  ];

  const ChessCtor = __cbaChessJs();

  /* ==================================================================== *
   * 2. Small helpers
   * ==================================================================== */

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const svgNode = (name, attrs) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    if (attrs) for (const k in attrs) node.setAttribute(k, attrs[k]);
    return node;
  };

  function loadSettings() {
    let saved = null;
    try {
      if (typeof GM_getValue === 'function') saved = GM_getValue(STORAGE_KEY);
    } catch (e) { /* fall through to localStorage */ }
    if (saved == null) {
      try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (e) { saved = null; }
    }
    if (typeof saved === 'string') {
      try { saved = JSON.parse(saved); } catch (e) { saved = null; }
    }
    const s = Object.assign({}, DEFAULTS, saved && typeof saved === 'object' ? saved : {});
    s.depth = clamp(Math.round(Number(s.depth)) || DEFAULTS.depth, 1, 30);
    s.lines = clamp(Math.round(Number(s.lines)) || DEFAULTS.lines, 1, 5);
    for (const k of ['enabled', 'arrows', 'evalBar', 'onlyMyTurn', 'analysisPages']) s[k] = !!s[k];
    if (!['open', 'min', 'hidden'].includes(s.panel)) s.panel = null;
    if (!s.panelPos || !Number.isFinite(s.panelPos.x) || !Number.isFinite(s.panelPos.y)) s.panelPos = null;
    return s;
  }

  function saveSettings() {
    try {
      if (typeof GM_setValue === 'function') { GM_setValue(STORAGE_KEY, settings); return; }
    } catch (e) { /* fall through to localStorage */ }
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (e) { /* storage unavailable */ }
  }

  const settings = loadSettings();

  /* ==================================================================== *
   * 3. Position helpers
   * ==================================================================== */

  function normalizeFen(fen) {
    const p = String(fen).trim().split(/\s+/);
    while (p.length < 6) p.push(p.length === 2 ? '-' : p.length === 3 ? '-' : p.length === 4 ? '0' : '1');
    return p.slice(0, 6).join(' ');
  }

  function isFen(value) {
    if (typeof value !== 'string') return false;
    const p = value.trim().split(/\s+/);
    return p.length >= 2 && PLACEMENT_RE.test(p[0]) && /^[wb]$/.test(p[1]);
  }

  function placementOf(fen) { return fen.split(' ')[0]; }
  function turnOf(fen) { return fen.split(' ')[1]; }
  function isStartPosition(fen) {
    return placementOf(fen) === START_PLACEMENT && turnOf(fen) === 'w';
  }

  function hasBothKings(placement) {
    let w = 0, b = 0;
    for (const ch of placement) {
      if (ch === 'K') w++;
      else if (ch === 'k') b++;
    }
    return w === 1 && b === 1;
  }

  // grid[rank * 8 + file] holds 'P', 'n', ... or null (rank 0 = rank 1).
  function gridToPlacement(grid) {
    const ranks = [];
    for (let r = 7; r >= 0; r--) {
      let s = '', empty = 0;
      for (let f = 0; f < 8; f++) {
        const piece = grid[r * 8 + f];
        if (!piece) { empty++; continue; }
        if (empty) { s += empty; empty = 0; }
        s += piece;
      }
      if (empty) s += empty;
      ranks.push(s);
    }
    return ranks.join('/');
  }

  function castlingFromGrid(g) {
    let s = '';
    if (g[4] === 'K') { if (g[7] === 'R') s += 'K'; if (g[0] === 'R') s += 'Q'; }
    if (g[60] === 'k') { if (g[63] === 'r') s += 'k'; if (g[56] === 'r') s += 'q'; }
    return s || '-';
  }

  function isWhitePiece(p) { return p === p.toUpperCase(); }

  function expandPlacement(placement) {
    const grid = new Array(64).fill(null);
    placement.split('/').forEach((row, i) => {
      let file = 0;
      for (const ch of row) {
        if (ch >= '1' && ch <= '8') { file += Number(ch); continue; }
        grid[(7 - i) * 8 + file] = ch;
        file++;
      }
    });
    return grid;
  }

  // Squares that hold a piece on the board but not in the position: pieces
  // that are still fading out after a capture.
  function extraSquares(position, grid) {
    const out = new Set();
    for (let i = 0; i < 64; i++) if (grid[i] !== null && position[i] === null) out.add(i);
    return out;
  }

  // True when pieces have disappeared from the board and nothing else changed.
  function onlyRemovals(prev, grid) {
    let any = false;
    for (let i = 0; i < 64; i++) {
      if (grid[i] === prev[i]) continue;
      if (grid[i] !== null) return false;
      any = true;
    }
    return any;
  }

  // After a double pawn push the square behind the pawn is the en passant
  // target. The last-move highlights tell us whether that is what just happened.
  function enPassantFromHighlights(grid, highlights) {
    if (!highlights || highlights.length !== 2) return '-';
    const lo = Math.min(highlights[0], highlights[1]);
    const hi = Math.max(highlights[0], highlights[1]);
    if (hi - lo !== 16) return '-'; // two ranks apart on one file
    if (grid[hi] === 'P' && grid[lo] === null && lo >= 8 && lo < 16) return 'abcdefgh'[lo % 8] + '3';
    if (grid[lo] === 'p' && grid[hi] === null && hi >= 48 && hi < 56) return 'abcdefgh'[hi % 8] + '6';
    return '-';
  }

  // chess.js's own rendering of a FEN, as long as it accepts the string as is.
  function canonicalFen(fen) {
    try {
      const out = new ChessCtor(fen).fen();
      if (placementOf(out) === placementOf(fen)) return out;
    } catch (e) { /* keep the string as it is */ }
    return fen;
  }

  // Stockfish refuses positions that chess.js still loads: too many pieces, a
  // pawn on the back rank, or a king that could be captured. A board caught
  // mid-animation can look like that, and the engine treats it as a fatal
  // error, so such positions must never reach it.
  function isAnalyzable(fen) {
    const placement = placementOf(fen);
    if (!PLACEMENT_RE.test(placement) || !hasBothKings(placement)) return false;
    let pieces = 0, whitePawns = 0, blackPawns = 0;
    for (const ch of placement) {
      if (ch === '/' || (ch >= '1' && ch <= '8')) continue;
      pieces++;
      if (ch === 'P') whitePawns++;
      else if (ch === 'p') blackPawns++;
    }
    if (pieces > 32 || whitePawns > 8 || blackPawns > 8) return false;
    const rows = placement.split('/');
    if (/[pP]/.test(rows[0]) || /[pP]/.test(rows[7])) return false;
    try {
      const game = new ChessCtor(fen);
      if (placementOf(game.fen()) !== placement) return false; // chess.js refused it
      // The side to move may be in check; the side that just moved may not.
      // Swap the side to move and ask whether that side's king is attacked.
      const fields = fen.split(' ');
      fields[1] = fields[1] === 'w' ? 'b' : 'w';
      fields[3] = '-';
      const other = new ChessCtor(fields.join(' '));
      if (placementOf(other.fen()) !== placement) return false;
      return !other.in_check();
    } catch (e) { return false; }
  }

  // Which side is to move, when we cannot derive it from a legal move.
  function guessTurn(prev, grid, hints) {
    // Every piece that appeared or disappeared belongs to the side that moved.
    if (prev) {
      const colors = new Set();
      for (let i = 0; i < 64; i++) {
        if (grid[i] === prev[i]) continue;
        if (grid[i]) colors.add(isWhitePiece(grid[i]) ? 'w' : 'b');
        if (prev[i]) colors.add(isWhitePiece(prev[i]) ? 'w' : 'b');
      }
      if (colors.size === 1) return colors.has('w') ? 'b' : 'w';
    }
    // Otherwise the piece standing on a last-move highlight just moved.
    if (hints.highlights) {
      const colors = new Set();
      for (const sq of hints.highlights) if (grid[sq]) colors.add(isWhitePiece(grid[sq]) ? 'w' : 'b');
      if (colors.size === 1) return colors.has('w') ? 'b' : 'w';
    }
    // Otherwise the number of moves played decides.
    if (hints.moveCount > 0) return hints.moveCount % 2 ? 'b' : 'w';
    return 'w';
  }

  function scoreForWhite(line, turn) {
    const sign = turn === 'w' ? 1 : -1;
    return line.mate !== null ? { mate: line.mate * sign } : { cp: line.cp * sign };
  }

  function formatScore(score) {
    if (score.mate !== undefined) return (score.mate < 0 ? '-' : '+') + 'M' + Math.abs(score.mate);
    const v = score.cp / 100;
    return (v < 0 ? '-' : '+') + Math.abs(v).toFixed(2);
  }

  // The bar is narrow, so it shows one decimal less than the panel.
  function formatBarScore(score) {
    if (score.mate !== undefined) return (score.mate < 0 ? '-' : '+') + 'M' + Math.abs(score.mate);
    const v = score.cp / 100;
    return (v < 0 ? '-' : '+') + Math.abs(v).toFixed(1);
  }

  // Share of the bar that belongs to White (0-100).
  function whiteShare(score) {
    if (score.mate !== undefined) return score.mate > 0 ? 100 : 0;
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * score.cp)) - 1);
  }

  function formatNps(n) {
    return n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : Math.round(n / 1e3) + 'k';
  }

  function pvToSan(fen, pv, maxPlies) {
    const out = [];
    try {
      const game = new ChessCtor(fen);
      for (const uci of pv.slice(0, maxPlies)) {
        const m = game.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
        if (!m) break;
        out.push(m.san);
      }
    } catch (e) { /* fall back to raw UCI below */ }
    return out.length ? out.join(' ') : pv.slice(0, maxPlies).join(' ');
  }

  function isGameOver(fen) {
    try { return new ChessCtor(fen).moves().length === 0; } catch (e) { return false; }
  }

  /* ==================================================================== *
   * 4. Reading the board
   * ==================================================================== */

  function findBoard() {
    let best = null, bestArea = 0;
    for (const sel of BOARD_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        const area = r.width * r.height;
        if (r.width > 0 && area > bestArea) { best = el; bestArea = area; }
      }
    }
    return best;
  }

  function classesOf(el) {
    return (el.getAttribute('class') || '').split(/\s+/);
  }

  // Chess.com's own game object, when the board exposes one.
  function gameApi(board) {
    try { if (board && board.game) return board.game; } catch (e) { /* ignore */ }
    try {
      const page = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
      if (page && page.game) return page.game;
    } catch (e) { /* ignore */ }
    return null;
  }

  function apiFen(board) {
    const game = gameApi(board);
    if (!game) return null;
    for (const name of ['getFEN', 'getFen', 'getCurrentFEN', 'getCurrentFen', 'getPositionFEN']) {
      try {
        if (typeof game[name] === 'function') {
          const fen = game[name]();
          if (isFen(fen)) return fen;
        }
      } catch (e) { /* try the next one */ }
    }
    for (const name of ['fen', 'FEN']) {
      try { if (isFen(game[name])) return game[name]; } catch (e) { /* ignore */ }
    }
    return null;
  }

  function apiColor(board, names) {
    const game = gameApi(board);
    if (!game) return null;
    for (const name of names) {
      try {
        if (typeof game[name] !== 'function') continue;
        const v = game[name]();
        if (v === 1 || v === 'white' || v === 'w') return 'w';
        if (v === 2 || v === 'black' || v === 'b') return 'b';
      } catch (e) { /* try the next one */ }
    }
    return null;
  }

  function isFlipped(board) {
    try {
      if (board.classList.contains('flipped')) return true;
      if (board.getAttribute('flipped') === 'true') return true;
      if (board.flipped === true) return true;
      const game = gameApi(board);
      if (game && typeof game.getOptions === 'function') {
        const o = game.getOptions();
        if (o && typeof o.flipped === 'boolean') return o.flipped;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function readPlacement(board) {
    const grid = new Array(64).fill(null);
    let count = 0;
    for (const el of board.querySelectorAll('.piece')) {
      if (el.closest('.promotion-window, .promotion-area, [class*="promotion-"]')) continue;
      const classes = classesOf(el);
      if (classes.includes('fading') || classes.includes('ghost')) continue;
      let type = null, sq = null;
      for (const c of classes) {
        if (PIECE_RE.test(c)) type = c;
        else {
          const m = SQUARE_RE.exec(c);
          if (m) sq = (Number(m[2]) - 1) * 8 + (Number(m[1]) - 1);
        }
      }
      if (type && sq === null) {
        const ds = el.getAttribute('data-square');
        if (ds && /^[a-h][1-8]$/.test(ds)) sq = (Number(ds[1]) - 1) * 8 + (ds.charCodeAt(0) - 97);
      }
      if (!type || sq === null) continue;
      grid[sq] = type[0] === 'w' ? type[1].toUpperCase() : type[1];
      count++;
    }
    return count ? grid : null;
  }

  function readHighlights(board) {
    const out = [];
    for (const el of board.querySelectorAll('.highlight')) {
      for (const c of classesOf(el)) {
        const m = SQUARE_RE.exec(c);
        if (m) out.push((Number(m[2]) - 1) * 8 + (Number(m[1]) - 1));
      }
    }
    return out;
  }

  function countMoves() {
    let best = 0;
    for (const sel of MOVE_LIST_SELECTORS) {
      let n = 0;
      try { n = document.querySelectorAll(sel).length; } catch (e) { n = 0; }
      if (n > best) best = n;
    }
    return best;
  }

  function readMoveList() {
    for (const sel of MOVE_LIST_SELECTORS) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch (e) { continue; }
      if (nodes.length) return Array.from(nodes, (node) => node.textContent || '');
    }
    return [];
  }

  const FIGURINES = {
    '\u2654': 'K', '\u2655': 'Q', '\u2656': 'R', '\u2657': 'B', '\u2658': 'N', '\u2659': 'P',
    '\u265A': 'K', '\u265B': 'Q', '\u265C': 'R', '\u265D': 'B', '\u265E': 'N', '\u265F': 'P',
  };
  const NOT_A_MOVE = /^(1-0|0-1|1\/2-1\/2|½-½|\.{2,}|)$/;

  // Turns what a move list shows into something chess.js understands.
  function cleanSan(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[\u2654-\u265F]/g, (c) => FIGURINES[c] || '')
      .replace(/^\s*\d+\s*\.+\s*/, '')   // "12." / "12..."
      .replace(/\s*e\.p\.?\s*$/i, '')
      .replace(/0-0-0/g, 'O-O-O')
      .replace(/0-0/g, 'O-O')
      .replace(/[\s+#!?]+$/, '')
      .trim();
  }

  // Replays a move list from the initial position and returns the FEN it ends
  // in, or null when the list cannot be played.
  function replaySan(list) {
    if (!list || !list.length || list.length > 400) return null;
    try {
      const game = new ChessCtor();
      for (const raw of list) {
        const san = cleanSan(raw);
        if (NOT_A_MOVE.test(san)) continue;
        if (!game.move(san, { sloppy: true })) return null;
      }
      return game.fen();
    } catch (e) { return null; }
  }

  /*
   * Follows a game from the piece elements alone. Each change of the board is
   * matched against the legal moves of the previous position, which keeps
   * castling rights, en passant and the move counters exact.
   *
   * Chess.com lets a captured piece fade out for a moment, so the board can
   * briefly show a piece that is no longer part of the position. The squares
   * that hold such pieces are remembered in `linger`: while they are the only
   * difference from the known position, nothing has moved.
   */
  class PositionTracker {
    constructor() {
      this.fen = null;
      this.grid = null;
      this.linger = null;
    }

    reset() {
      this.fen = null;
      this.grid = null;
      this.linger = null;
    }

    adopt(fen) {
      this.fen = normalizeFen(fen);
      this.linger = null;
    }

    update(grid, hints) {
      hints = hints || {};
      const prev = this.grid;
      this.grid = grid;
      if (this.fen) {
        const current = expandPlacement(placementOf(this.fen));
        const changed = [];
        for (let i = 0; i < 64; i++) if (grid[i] !== current[i]) changed.push(i);
        if (!changed.length) {
          this.linger = null;
          return this.fen;
        }
        if (this.linger && changed.every((i) => this.linger.has(i) && grid[i] !== null)) return this.fen;
        const step = this._step(grid);
        if (step) {
          this.fen = step.fen;
          this.linger = step.linger;
          return this.fen;
        }
      }
      // First look at this board, or a change we cannot explain (new game,
      // takeback, missed update): rebuild a position from what is on screen.
      this.linger = null;
      this.fen = this._rebuild(grid, prev, hints);
      return this.fen;
    }

    // The move that leads from the known position to what is on the board.
    _step(grid) {
      let moves;
      try { moves = new ChessCtor(this.fen).moves({ verbose: true }); } catch (e) { return null; }
      let best = null, ties = 0;
      for (const m of moves) {
        try {
          const game = new ChessCtor(this.fen);
          game.move({ from: m.from, to: m.to, promotion: m.promotion });
          const fen = game.fen();
          const result = expandPlacement(placementOf(fen));
          const bad = this._mismatches(result, grid);
          if (!bad.length) return { fen: fen, linger: extraSquares(result, grid) };
          if (!best || bad.length < best.bad.length) { best = { fen: fen, result: result, bad: bad }; ties = 1; }
          else if (bad.length === best.bad.length) ties++;
        } catch (e) { /* not this move */ }
      }
      // A board that differs from the result of exactly one move by a single
      // extra piece is that move: a captured piece has not faded out yet.
      if (best && best.bad.length === 1 && ties === 1 && best.result[best.bad[0]] === null) {
        return { fen: best.fen, linger: extraSquares(best.result, grid) };
      }
      return null;
    }

    // Squares where the board and a candidate position differ, not counting
    // pieces that are still fading out.
    _mismatches(result, grid) {
      const out = [];
      for (let i = 0; i < 64; i++) {
        if (result[i] === grid[i]) continue;
        if (result[i] === null && this.linger && this.linger.has(i)) continue;
        out.push(i);
      }
      return out;
    }

    _rebuild(grid, prev, hints) {
      const placement = gridToPlacement(grid);
      // A complete move list explains the board exactly, counters included.
      const replayed = replaySan(typeof hints.san === 'function' ? hints.san() : null);
      if (replayed && placementOf(replayed) === placement) return replayed;

      let turn = hints.turn || null;
      if (!turn && placement === START_PLACEMENT && !hints.moveCount) turn = 'w'; // a fresh game
      if (!turn && prev && this.fen && onlyRemovals(prev, grid)) {
        // Captured pieces have finished fading out; nobody has moved since.
        turn = turnOf(this.fen);
      }
      if (!turn) turn = guessTurn(prev, grid, hints);
      const fullmove = hints.moveCount > 0 ? Math.floor(hints.moveCount / 2) + 1 : 1;
      const fen = placement + ' ' + turn + ' ' + castlingFromGrid(grid) + ' ' +
        enPassantFromHighlights(grid, hints.highlights) + ' 0 ' + fullmove;
      return canonicalFen(fen);
    }
  }

  /* ==================================================================== *
   * 5. Engine (Stockfish in a Blob worker)
   * ==================================================================== */

  // Runs inside the worker, before the engine code. The engine asks for its
  // .wasm file with fetch(); we answer from the bytes the page transferred, so
  // the worker never touches the network and the page's CSP cannot block it.
  const WORKER_SHIM = '(' + function () {
    var resolveWasm;
    var wasmReady = new Promise(function (resolve) { resolveWasm = resolve; });
    var realFetch = self.fetch ? self.fetch.bind(self) : null;
    self.addEventListener('message', function (e) {
      if (e.data && e.data.__cbaWasm) {
        e.stopImmediatePropagation();
        resolveWasm(e.data.__cbaWasm);
      }
    });
    self.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url) || String(input);
      if (/\.wasm(\?|#|$)/.test(url)) {
        return wasmReady.then(function (bytes) {
          return new Response(bytes, { headers: { 'Content-Type': 'application/wasm' } });
        });
      }
      return realFetch(input, init);
    };
  }.toString() + ')();';

  function isWasmBinary(buf) {
    if (!buf || buf.byteLength < 1000) return false;
    const b = new Uint8Array(buf, 0, 4);
    return b[0] === 0x00 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d;
  }

  function dataUrlToBytes(url) {
    const bin = atob(url.slice(url.indexOf(',') + 1));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }

  function gmGet(url, responseType) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') { reject(new Error('GM_xmlhttpRequest is not available')); return; }
      GM_xmlhttpRequest({
        method: 'GET',
        url: url,
        responseType: responseType,
        timeout: 60000,
        onload: (r) => {
          if (r.status >= 200 && r.status < 300) resolve(responseType === 'arraybuffer' ? r.response : (r.responseText || r.response));
          else reject(new Error('HTTP ' + r.status));
        },
        onerror: () => reject(new Error('Network error')),
        ontimeout: () => reject(new Error('Timed out')),
      });
    });
  }

  async function httpGet(url, responseType) {
    try {
      return await gmGet(url, responseType);
    } catch (firstError) {
      const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
      if (!res.ok) throw firstError;
      return responseType === 'arraybuffer' ? res.arrayBuffer() : res.text();
    }
  }

  async function loadEngineAssets() {
    let js = '';
    let wasm = null;
    try { js = GM_getResourceText('sf-js') || ''; } catch (e) { js = ''; }
    let url = '';
    try { url = GM_getResourceURL('sf-wasm') || ''; } catch (e) { url = ''; }
    if (/^data:/i.test(url)) {
      try { wasm = dataUrlToBytes(url); } catch (e) { wasm = null; }
    } else if (url) {
      try { wasm = await (await fetch(url)).arrayBuffer(); } catch (e) { wasm = null; }
    }
    const jsOk = () => js.length > 2000 && /WebAssembly/.test(js);
    const wasmOk = () => isWasmBinary(wasm);
    for (const base of ENGINE_BASES) {
      if (jsOk() && wasmOk()) break;
      if (!jsOk()) { try { js = await httpGet(base + '.js', 'text'); } catch (e) { /* next mirror */ } }
      if (!wasmOk()) { try { wasm = await httpGet(base + '.wasm', 'arraybuffer'); } catch (e) { /* next mirror */ } }
    }
    if (!jsOk() || !wasmOk()) throw new Error('could not load the Stockfish files (check your connection and reinstall the script)');
    return { js: js, wasm: wasm };
  }

  class Engine {
    constructor() {
      this.worker = null;
      this.onLine = null;
      this.onError = null;
      this._start = null;
      this._uciOk = null;
      this._uciFail = null;
    }

    start() {
      if (!this._start) {
        this._start = this._boot().catch((err) => {
          this._start = null;
          if (this._uciFail) this._uciFail(err);
          if (this.onError) this.onError(err, true);
          throw err;
        });
      }
      return this._start;
    }

    async _boot() {
      const assets = await loadEngineAssets();
      const blob = new Blob([WORKER_SHIM, '\n', assets.js], { type: 'text/javascript' });
      // The engine reads the .wasm location from the hash; the shim answers it.
      const worker = new Worker(URL.createObjectURL(blob) + '#engine.wasm');
      this.worker = worker;
      worker.onmessage = (e) => {
        if (typeof e.data !== 'string') return;
        for (const raw of e.data.split('\n')) {
          const line = raw.trim();
          if (!line) continue;
          if (line === 'uciok' && this._uciOk) { const ok = this._uciOk; this._uciOk = this._uciFail = null; ok(); continue; }
          if (this.onLine) this.onLine(line);
        }
      };
      worker.onerror = (e) => {
        const text = e && e.message && !/\[object Object\]/.test(e.message) ? e.message : '';
        const err = new Error(text || 'the engine stopped unexpectedly');
        const starting = !!this._uciFail;
        if (starting) {
          const fail = this._uciFail;
          this._uciOk = this._uciFail = null;
          fail(err); // start()'s catch reports it
          return;
        }
        // The worker died after it had started: allow a fresh one to be made.
        if (this.worker === worker) this.worker = null;
        this._start = null;
        if (this.onError) this.onError(err, false);
      };
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { this._uciOk = this._uciFail = null; reject(new Error('the engine did not start in time')); }, 60000);
        this._uciOk = () => { clearTimeout(timer); resolve(); };
        this._uciFail = (err) => { clearTimeout(timer); reject(err); };
        worker.postMessage({ __cbaWasm: assets.wasm }, [assets.wasm]);
        worker.postMessage('uci');
      });
      return this;
    }

    send(command) {
      if (this.worker) this.worker.postMessage(command);
    }
  }

  function parseInfo(line) {
    if (!line.startsWith('info ')) return null;
    const t = line.split(' ');
    const info = { depth: 0, seldepth: 0, multipv: 1, nodes: 0, nps: 0, time: 0, cp: null, mate: null, bound: null, pv: null };
    for (let i = 1; i < t.length; i++) {
      switch (t[i]) {
        case 'depth': info.depth = Number(t[++i]); break;
        case 'seldepth': info.seldepth = Number(t[++i]); break;
        case 'multipv': info.multipv = Number(t[++i]); break;
        case 'nodes': info.nodes = Number(t[++i]); break;
        case 'nps': info.nps = Number(t[++i]); break;
        case 'time': info.time = Number(t[++i]); break;
        case 'score': {
          const kind = t[++i];
          const value = Number(t[++i]);
          if (kind === 'cp') info.cp = value;
          else if (kind === 'mate') info.mate = value;
          if (t[i + 1] === 'lowerbound' || t[i + 1] === 'upperbound') info.bound = t[++i];
          break;
        }
        case 'pv':
          info.pv = t.slice(i + 1);
          i = t.length;
          break;
      }
    }
    if (!info.pv || !info.pv.length || info.bound || (info.cp === null && info.mate === null)) return null;
    return info;
  }

  /* One search at a time; the most recent position always wins. */
  class Analyzer {
    constructor(engine, onUpdate) {
      this.engine = engine;
      this.onUpdate = onUpdate;
      this.depth = 16;
      this.multiPv = 1;
      this.job = null;
      this.pending = null;
      this.searching = false;
      this.stopping = false;
      this.sentMultiPv = 0;
      this.lastEmit = 0;
      this.emitTimer = null;
      engine.onLine = (line) => this._line(line);
    }

    // The engine went away (crash, restart): forget the search in progress.
    reset() {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
      this.job = null;
      this.pending = null;
      this.searching = false;
      this.stopping = false;
      this.sentMultiPv = 0;
    }

    setOptions(depth, multiPv) {
      if (depth === this.depth && multiPv === this.multiPv) return;
      this.depth = depth;
      this.multiPv = multiPv;
      if (this.job) this.analyze(this.job.fen);
    }

    analyze(fen) {
      this.pending = fen;
      if (!this.engine.worker) return;
      if (!this.searching) { this._go(); return; }
      // A search is running: ask it to stop. Its "bestmove" starts this one.
      if (!this.stopping) {
        this.stopping = true;
        this.engine.send('stop');
      }
    }

    stop() {
      this.pending = null;
      if (this.searching && !this.stopping) {
        this.stopping = true;
        this.engine.send('stop');
      }
    }

    _go() {
      const fen = this.pending;
      this.pending = null;
      if (!fen) return;
      this.job = { fen: fen, lines: [], depth: 0, nodes: 0, nps: 0, time: 0, done: false, bestmove: null };
      this.searching = true;
      this.stopping = false;
      if (this.sentMultiPv !== this.multiPv) {
        this.engine.send('setoption name MultiPV value ' + this.multiPv);
        this.sentMultiPv = this.multiPv;
      }
      this.engine.send('position fen ' + fen);
      this.engine.send('go depth ' + this.depth);
      this._emit(true);
    }

    _line(line) {
      if (line.startsWith('bestmove')) {
        const wasStopping = this.stopping;
        this.searching = false;
        this.stopping = false;
        if (this.job && !wasStopping) {
          this.job.done = true;
          this.job.bestmove = line.split(' ')[1] || null;
          this._emit(true);
        }
        if (this.pending) this._go();
        return;
      }
      if (this.stopping || !this.job || this.job.done) return;
      const info = parseInfo(line);
      if (!info) return;
      const job = this.job;
      job.lines[info.multipv - 1] = info;
      job.depth = Math.max(job.depth, info.depth);
      job.nodes = Math.max(job.nodes, info.nodes);
      job.nps = info.nps || job.nps;
      job.time = info.time || job.time;
      this._emit(false);
    }

    // Engine output arrives many times per second; redraw at most ~8/s.
    _emit(force) {
      const now = Date.now();
      if (force || now - this.lastEmit > 120) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
        this.lastEmit = now;
        this.onUpdate(this.job);
      } else if (!this.emitTimer) {
        this.emitTimer = setTimeout(() => {
          this.emitTimer = null;
          this.lastEmit = Date.now();
          this.onUpdate(this.job);
        }, 130);
      }
    }
  }

  /* ==================================================================== *
   * 6. Board overlay: arrows + evaluation bar
   * ==================================================================== */

  const SHAFT_HALF = 0.075; // half the shaft width, in squares
  const HEAD_HALF = 0.25;
  const HEAD_LEN = 0.4;

  function squareCenter(sq, flipped) {
    const file = sq.charCodeAt(0) - 97;
    const rank = sq.charCodeAt(1) - 49;
    return flipped ? [7 - file + 0.5, rank + 0.5] : [file + 0.5, 7 - rank + 0.5];
  }

  function arrowPath(from, to, flipped) {
    const a = squareCenter(from, flipped);
    const b = squareCenter(to, flipped);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
    const px = -uy, py = ux;
    const headLen = Math.min(HEAD_LEN, len * 0.6);
    const bx = b[0] - ux * headLen, by = b[1] - uy * headLen;
    const pts = [
      [a[0] + px * SHAFT_HALF, a[1] + py * SHAFT_HALF],
      [bx + px * SHAFT_HALF, by + py * SHAFT_HALF],
      [bx + px * HEAD_HALF, by + py * HEAD_HALF],
      [b[0], b[1]],
      [bx - px * HEAD_HALF, by - py * HEAD_HALF],
      [bx - px * SHAFT_HALF, by - py * SHAFT_HALF],
      [a[0] - px * SHAFT_HALF, a[1] - py * SHAFT_HALF],
    ];
    return 'M' + pts.map((p) => p[0].toFixed(4) + ' ' + p[1].toFixed(4)).join('L') + 'Z';
  }

  const overlay = {
    board: null,
    svg: null,
    bar: null,
    fill: null,
    label: null,
    arrowSig: '',

    attach(board) {
      this.detach();
      if (getComputedStyle(board).position === 'static') board.style.position = 'relative';
      this.board = board;
      this.svg = svgNode('svg', { class: 'cba-arrows', viewBox: '0 0 8 8', preserveAspectRatio: 'none' });
      this.bar = document.createElement('div');
      this.bar.className = 'cba-evalbar';
      this.fill = document.createElement('div');
      this.fill.className = 'cba-evalbar-fill';
      this.label = document.createElement('span');
      this.label.className = 'cba-evalbar-label';
      this.bar.append(this.fill, this.label);
      board.append(this.svg, this.bar);
      this.arrowSig = '';
      this.layout();
    },

    detach() {
      if (this.svg) this.svg.remove();
      if (this.bar) this.bar.remove();
      this.board = this.svg = this.bar = this.fill = this.label = null;
      this.arrowSig = '';
    },

    // Keeps the bar beside the board when there is room, and on the board's
    // left edge when there is not (narrow screens).
    layout() {
      if (!this.board || !this.bar) return;
      const r = this.board.getBoundingClientRect();
      const cs = getComputedStyle(this.board);
      const clipped = cs.overflowX !== 'visible' || cs.overflowY !== 'visible';
      const inside = clipped || r.left < 30 || r.width < 120;
      this.bar.classList.toggle('cba-inside', inside);
      this.bar.dataset.mode = inside ? 'inside' : 'outside';
    },

    draw(model) {
      if (!this.board) return;
      const sig = JSON.stringify([model.arrows, model.flipped]);
      if (sig !== this.arrowSig) {
        this.arrowSig = sig;
        while (this.svg.firstChild) this.svg.removeChild(this.svg.firstChild);
        for (const arrow of model.arrows) {
          const g = svgNode('g', { 'data-from': arrow.from, 'data-to': arrow.to });
          const attrs = { fill: arrow.color, opacity: arrow.opacity };
          g.appendChild(svgNode('path', Object.assign({ d: arrowPath(arrow.from, arrow.to, model.flipped) }, attrs)));
          const c = squareCenter(arrow.from, model.flipped);
          g.appendChild(svgNode('circle', Object.assign({ cx: c[0], cy: c[1], r: SHAFT_HALF }, attrs)));
          this.svg.appendChild(g);
        }
      }
      this.bar.hidden = !model.showBar;
      if (!model.showBar) return;
      const whiteAhead = model.pct >= 50;
      this.fill.style.height = model.pct.toFixed(1) + '%';
      this.label.textContent = model.label;
      this.label.style.fontSize = model.label.length > 4 ? '8px' : '';
      this.label.style.top = whiteAhead ? 'auto' : '5px';
      this.label.style.bottom = whiteAhead ? '5px' : 'auto';
      this.label.style.color = whiteAhead ? '#1c1b19' : '#f4f4f4';
    },
  };

  /* ==================================================================== *
   * 7. Floating panel
   * ==================================================================== */

  const PANEL_HTML = [
    '<div class="cba-head">',
    '<span class="cba-dot"></span>',
    '<span class="cba-title">Bot Assistant</span>',
    '<span class="cba-eval">&ndash;</span>',
    '<button class="cba-btn" data-act="min" title="Minimize" aria-label="Minimize">&#9662;</button>',
    '<button class="cba-btn" data-act="gear" title="Settings" aria-label="Settings">&#9881;</button>',
    '<button class="cba-btn" data-act="hide" title="Hide (Alt+Shift+H)" aria-label="Hide">&times;</button>',
    '</div>',
    '<div class="cba-body">',
    '<div class="cba-status"></div>',
    '<div class="cba-lines"></div>',
    '<div class="cba-settings" hidden>',
    '<label><input type="checkbox" data-set="enabled"> Run the engine</label>',
    '<label><input type="checkbox" data-set="arrows"> Best-move arrows</label>',
    '<label><input type="checkbox" data-set="evalBar"> Evaluation bar</label>',
    '<label><input type="checkbox" data-set="onlyMyTurn"> Arrows only on my turn</label>',
    '<label>Arrows shown <select data-set="lines"><option value="1">1</option><option value="2">2</option><option value="3">3</option><option value="4">4</option><option value="5">5</option></select></label>',
    '<label>Search depth <input type="range" min="1" max="30" step="1" data-set="depth"><output></output></label>',
    '<label><input type="checkbox" data-set="analysisPages"> Also run on the /analysis board</label>',
    '</div>',
    '</div>',
  ].join('');

  const panel = {
    root: null,
    restore: null,
    dot: null,
    evalText: null,
    status: null,
    lines: null,
    settingsBox: null,
    depthOutput: null,
    last: {},

    build() {
      const root = document.createElement('div');
      root.className = 'cba-panel';
      root.innerHTML = PANEL_HTML;
      this.root = root;
      this.dot = root.querySelector('.cba-dot');
      this.evalText = root.querySelector('.cba-eval');
      this.status = root.querySelector('.cba-status');
      this.lines = root.querySelector('.cba-lines');
      this.settingsBox = root.querySelector('.cba-settings');
      this.depthOutput = root.querySelector('output');

      const restore = document.createElement('button');
      restore.className = 'cba-restore';
      restore.type = 'button';
      restore.title = 'Show the assistant (Alt+Shift+H)';
      restore.textContent = '♞';
      restore.hidden = true;
      this.restore = restore;

      document.body.append(root, restore);

      root.addEventListener('click', (e) => {
        const btn = e.target.closest('button[data-act]');
        if (!btn) return;
        const act = btn.getAttribute('data-act');
        if (act === 'min') this.setMode(this.mode() === 'min' ? 'open' : 'min');
        else if (act === 'gear') {
          this.setMode('open');
          this.settingsBox.hidden = !this.settingsBox.hidden;
        } else if (act === 'hide') this.setMode('hidden');
      });
      restore.addEventListener('click', () => this.setMode('open'));

      root.addEventListener('change', (e) => {
        const input = e.target.closest('[data-set]');
        if (!input) return;
        const key = input.getAttribute('data-set');
        if (input.type === 'checkbox') settings[key] = input.checked;
        else settings[key] = Number(input.value);
        saveSettings();
        this.syncInputs();
        applySettings(key);
      });
      root.addEventListener('input', (e) => {
        if (e.target.matches('input[type="range"][data-set="depth"]')) {
          this.depthOutput.textContent = e.target.value;
        }
      });

      this._drag(root.querySelector('.cba-head'));
      this.setMode(this.mode(), true);
      this.syncInputs();
    },

    mode() {
      return settings.panel || (window.innerWidth < 760 ? 'min' : 'open');
    },

    setMode(mode, skipSave) {
      settings.panel = mode;
      this.root.dataset.mode = mode;
      this.restore.hidden = mode !== 'hidden';
      if (!skipSave) saveSettings();
    },

    syncInputs() {
      for (const input of this.root.querySelectorAll('[data-set]')) {
        const key = input.getAttribute('data-set');
        if (input.type === 'checkbox') input.checked = !!settings[key];
        else input.value = String(settings[key]);
      }
      this.depthOutput.textContent = String(settings.depth);
    },

    place(x, y) {
      this.root.style.left = x + 'px';
      this.root.style.top = y + 'px';
      this.root.style.bottom = 'auto';
    },

    clampIntoView() {
      if (!settings.panelPos) return;
      const r = this.root.getBoundingClientRect();
      this.place(
        clamp(settings.panelPos.x, 4, Math.max(4, window.innerWidth - r.width - 4)),
        clamp(settings.panelPos.y, 4, Math.max(4, window.innerHeight - r.height - 4))
      );
    },

    _drag(handle) {
      handle.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        const r = this.root.getBoundingClientRect();
        const offX = e.clientX - r.left, offY = e.clientY - r.top;
        try { handle.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        const move = (ev) => {
          this.place(
            clamp(ev.clientX - offX, 4, Math.max(4, window.innerWidth - r.width - 4)),
            clamp(ev.clientY - offY, 4, Math.max(4, window.innerHeight - r.height - 4))
          );
        };
        const end = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', end);
          handle.removeEventListener('pointercancel', end);
          const now = this.root.getBoundingClientRect();
          settings.panelPos = { x: Math.round(now.left), y: Math.round(now.top) };
          saveSettings();
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
      });
    },

    set(key, value, apply) {
      if (this.last[key] === value) return;
      this.last[key] = value;
      apply(value);
    },

    update(view) {
      if (!this.root) return;
      this.set('visible', view.visible, (v) => { this.root.hidden = !v; this.restore.hidden = v ? this.mode() !== 'hidden' : true; });
      if (!view.visible) return;
      this.set('eval', view.evalText, (v) => { this.evalText.textContent = v; });
      this.set('status', view.status.text, (v) => { this.status.textContent = v; });
      this.set('kind', view.status.kind, (v) => { this.dot.dataset.kind = v; });
      this.set('fen', view.fen || '', (v) => { this.root.dataset.fen = v; this.status.title = v; });
      this.set('source', view.source || '', (v) => { this.root.dataset.source = v; });
      this.set('lines', view.linesText, (v) => { this.lines.textContent = v; });
    },
  };

  /* ==================================================================== *
   * 8. Controller
   * ==================================================================== */

  const tracker = new PositionTracker();
  const state = {
    board: null,
    fen: null,
    turn: 'w',
    flipped: false,
    myColor: null,
    source: '',
    analysis: null,
    gameOver: false,
    engineStarted: false,
    engineStarting: false,
    engineError: null,
    engineRestarts: 0,
    apiMismatch: 0,
    startSeen: false,
    pointerDown: false,
    lastPlacement: '',
    lastMutationAt: 0,
    settleTimer: null,
    observer: null,
    observerTimer: null,
  };

  const engine = new Engine();
  const analyzer = new Analyzer(engine, (job) => {
    if (!state.fen || job.fen !== state.fen) return; // result for an old position
    state.analysis = job;
    if (job.done) state.engineRestarts = 0;
    render();
  });
  engine.onError = (err, starting) => {
    analyzer.reset();
    state.analysis = null;
    state.engineStarted = false;
    if (starting || ++state.engineRestarts > 2) state.engineError = err;
    render(); // otherwise the next tick starts a fresh worker
  };
  analyzer.setOptions(settings.depth, settings.lines);

  function isAllowedPage() {
    const path = location.pathname;
    if (/^\/play\/computer(?:\/|$)/.test(path)) return true;
    return settings.analysisPages && /^\/analysis(?:\/|$)/.test(path);
  }

  function currentStatus() {
    if (state.engineError) return { text: 'Engine failed: ' + state.engineError.message, kind: 'error' };
    if (!settings.enabled) return { text: 'Paused', kind: 'idle' };
    if (!state.board) return { text: 'Waiting for the board…', kind: 'idle' };
    if (!state.fen) return { text: 'Reading the position…', kind: 'idle' };
    if (state.gameOver) return { text: 'Game over', kind: 'idle' };
    if (!state.engineStarted) return { text: 'Loading Stockfish…', kind: 'busy' };
    const job = state.analysis;
    if (!job || job.fen !== state.fen) return { text: 'Thinking…', kind: 'busy' };
    const speed = job.nps ? ' · ' + formatNps(job.nps) + '/s' : '';
    return { text: (job.done ? 'Depth ' : 'Thinking · depth ') + job.depth + speed, kind: job.done ? 'ok' : 'busy' };
  }

  function ensureEngine() {
    if (state.engineStarted || state.engineStarting || state.engineError) return;
    state.engineStarting = true;
    engine.start().then(() => {
      state.engineStarting = false;
      state.engineStarted = true;
      if (state.fen && settings.enabled && !state.gameOver) analyzer.analyze(state.fen);
      render();
    }).catch((err) => {
      state.engineStarting = false;
      state.engineError = err instanceof Error ? err : new Error(String(err));
      render();
    });
  }

  function onPosition(fen, source) {
    state.fen = fen;
    state.turn = turnOf(fen);
    state.source = source;
    state.analysis = null;
    state.gameOver = isGameOver(fen);
    const start = isStartPosition(fen);
    if (start && !state.startSeen) engine.send('ucinewgame');
    state.startSeen = start;
    if (state.gameOver) { analyzer.stop(); return; }
    if (settings.enabled) {
      ensureEngine();
      analyzer.analyze(fen);
    }
  }

  // Returns the FEN for what is on the board, or null while it is unreadable.
  function resolveFen(dom) {
    if (!dom.grid) return null;
    const placement = gridToPlacement(dom.grid);
    if (!hasBothKings(placement)) return null;

    const api = apiFen(state.board);
    if (api) {
      const fen = normalizeFen(api);
      if (placementOf(fen) === placement) {
        state.apiMismatch = 0;
        tracker.adopt(fen);
        return isAnalyzable(fen) ? fen : null;
      }
      // The board and the game object disagree: almost always the board is
      // mid-update. Wait a moment, then stop trusting the game object.
      if (++state.apiMismatch < 4) return state.fen;
    } else {
      state.apiMismatch = 0;
    }
    const fen = tracker.update(dom.grid, dom);
    return fen && isAnalyzable(fen) ? fen : null;
  }

  function tick() {
    const allowed = isAllowedPage();
    const board = allowed ? findBoard() : null;

    if (board !== state.board) {
      overlay.detach();
      if (state.observer) { state.observer.disconnect(); state.observer = null; }
      state.board = board;
      state.fen = null;
      state.analysis = null;
      state.apiMismatch = 0;
      state.startSeen = false;
      state.lastPlacement = '';
      state.lastMutationAt = 0;
      state.pointerDown = false;
      tracker.reset();
      analyzer.stop();
      if (board) { overlay.attach(board); observeBoard(board); }
    }
    if (board && (!overlay.svg || !overlay.svg.isConnected)) overlay.attach(board);

    if (board && !state.pointerDown) {
      const grid = readPlacement(board);
      const placement = grid ? gridToPlacement(grid) : '';
      const quiet = Date.now() - state.lastMutationAt >= SETTLE_MS;
      if (placement !== state.lastPlacement) {
        // The board is changing (animation, fade-out): look again shortly.
        state.lastPlacement = placement;
        clearTimeout(state.settleTimer);
        state.settleTimer = setTimeout(tick, SETTLE_MS);
      } else if (placement && quiet) {
        // The same position has been seen twice and the board has been still
        // for a moment, so it is safe to act on.
        const dom = {
          grid: grid,
          highlights: readHighlights(board),
          turn: apiColor(board, ['getTurnColor', 'getTurn']),
          moveCount: countMoves(),
          san: () => readMoveList(),
        };
        const source = apiFen(board) ? 'api' : 'dom';
        const fen = resolveFen(dom);
        if (fen && fen !== state.fen) onPosition(fen, source);
      }
    }

    if (board) {
      state.flipped = isFlipped(board);
      state.myColor = apiColor(board, ['getPlayingAs', 'getPlayerColor', 'getColor']) || (state.flipped ? 'b' : 'w');
      overlay.layout();
    }
    if (settings.enabled && state.fen && !state.gameOver && !state.engineError) {
      ensureEngine();
      // Self-healing: never leave a position without a search and a result.
      if (state.engineStarted && !analyzer.searching && (!state.analysis || state.analysis.fen !== state.fen)) {
        analyzer.analyze(state.fen);
      }
    }
    render();
  }

  function observeBoard(board) {
    state.observer = new MutationObserver((records) => {
      const ours = (node) => node && node.closest && node.closest('.cba-arrows, .cba-evalbar');
      if (records.every((r) => ours(r.target))) return; // ignore our own drawing
      state.lastMutationAt = Date.now();
      clearTimeout(state.observerTimer);
      state.observerTimer = setTimeout(tick, SETTLE_MS);
    });
    state.observer.observe(board, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    board.addEventListener('pointerdown', () => { state.pointerDown = true; });
    const release = () => { state.pointerDown = false; setTimeout(tick, 0); };
    board.addEventListener('pointerup', release);
    board.addEventListener('pointercancel', release);
    board.addEventListener('pointerleave', release);
  }

  function render() {
    const job = state.analysis && state.analysis.fen === state.fen ? state.analysis : null;
    const arrows = [];
    const myTurn = !settings.onlyMyTurn || !state.myColor || state.turn === state.myColor;
    if (job && settings.enabled && settings.arrows && myTurn) {
      const seen = new Set();
      for (let i = 0; i < job.lines.length && arrows.length < settings.lines; i++) {
        const line = job.lines[i];
        if (!line || !line.pv || !line.pv[0]) continue;
        const uci = line.pv[0];
        if (seen.has(uci)) continue;
        seen.add(uci);
        const m = /^([a-h][1-8])([a-h][1-8])/.exec(uci);
        if (!m) continue;
        arrows.push({
          from: m[1],
          to: m[2],
          color: ARROW_COLORS[arrows.length % ARROW_COLORS.length],
          opacity: arrows.length ? 0.6 : 0.86,
        });
      }
    }
    const top = job && job.lines[0];
    const score = top ? scoreForWhite(top, state.turn) : null;
    overlay.draw({
      arrows: arrows,
      flipped: state.flipped,
      showBar: !!state.board && settings.enabled && settings.evalBar,
      pct: score ? whiteShare(score) : 50,
      label: score ? formatBarScore(score) : '',
    });

    const lines = [];
    if (job) {
      for (let i = 0; i < job.lines.length && lines.length < settings.lines; i++) {
        const line = job.lines[i];
        if (!line || !line.pv) continue;
        lines.push(formatScore(scoreForWhite(line, state.turn)) + '  ' + pvToSan(state.fen, line.pv, 8));
      }
    }
    panel.update({
      visible: isAllowedPage(),
      status: currentStatus(),
      evalText: score ? formatScore(score) : '–',
      fen: state.fen,
      source: state.source,
      linesText: lines.join('\n'),
    });
  }

  function applySettings(key) {
    if (key === 'enabled') {
      if (settings.enabled) {
        state.engineError = null;
        if (state.fen && !state.gameOver) { ensureEngine(); analyzer.analyze(state.fen); }
      } else {
        analyzer.stop();
      }
    } else if (key === 'depth' || key === 'lines') {
      analyzer.setOptions(settings.depth, settings.lines);
    }
    tick();
  }

  function togglePanel() {
    panel.setMode(panel.mode() === 'hidden' ? 'open' : 'hidden');
    render();
  }

  function injectStyles() {
    if (document.getElementById('cba-style')) return;
    const style = document.createElement('style');
    style.id = 'cba-style';
    style.textContent = [
      '.cba-arrows{position:absolute!important;left:0!important;top:0!important;width:100%!important;height:100%!important;overflow:visible!important;pointer-events:none!important;z-index:100!important}',
      '.cba-evalbar{position:absolute!important;top:0!important;height:100%!important;width:26px!important;left:-32px!important;box-sizing:border-box!important;background:#3b3835!important;border-radius:3px!important;overflow:hidden!important;pointer-events:none!important;z-index:100!important;box-shadow:0 0 0 1px rgba(0,0,0,.4)!important}',
      '.cba-evalbar.cba-inside{left:0!important;width:9px!important;border-radius:0!important;opacity:.9!important}',
      '.cba-evalbar-fill{position:absolute;left:0;right:0;bottom:0;height:50%;background:#f4f4f4;transition:height .25s ease}',
      '.cba-evalbar-label{position:absolute;left:0;right:0;text-align:center;font:700 9px/1 system-ui,-apple-system,"Segoe UI",sans-serif;letter-spacing:-.4px;white-space:nowrap}',
      '.cba-evalbar.cba-inside .cba-evalbar-label{display:none}',
      '.cba-panel{position:fixed;left:12px;bottom:12px;z-index:2147483000;width:272px;max-width:calc(100vw - 24px);box-sizing:border-box;background:rgba(38,36,33,.96);color:#e7e5e4;border:1px solid rgba(255,255,255,.08);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.45);font:12px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;user-select:none;-webkit-user-select:none}',
      '.cba-panel[hidden]{display:none}',
      '.cba-panel[data-mode="min"] .cba-body,.cba-panel[data-mode="hidden"] .cba-body{display:none}',
      '.cba-panel[data-mode="min"]{width:auto}',
      '.cba-panel[data-mode="hidden"]{display:none}',
      '.cba-head{display:flex;align-items:center;gap:6px;padding:7px 6px 7px 10px;cursor:move;touch-action:none}',
      '.cba-dot{width:8px;height:8px;flex:none;border-radius:50%;background:#6b7280}',
      '.cba-dot[data-kind="ok"]{background:#81b64c}',
      '.cba-dot[data-kind="busy"]{background:#f59e0b}',
      '.cba-dot[data-kind="error"]{background:#ef4444}',
      '.cba-title{font-weight:600;white-space:nowrap}',
      '.cba-eval{margin-left:auto;padding-left:10px;font-weight:700;font-variant-numeric:tabular-nums;color:#fff;white-space:nowrap}',
      '.cba-btn{flex:none;width:22px;height:22px;padding:0;border:0;border-radius:5px;background:transparent;color:#a8a29e;font:14px/22px system-ui,sans-serif;cursor:pointer}',
      '.cba-btn:hover{background:rgba(255,255,255,.1);color:#fff}',
      '.cba-body{padding:0 10px 10px}',
      '.cba-status{color:#a8a29e;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.cba-lines{margin-top:4px;white-space:pre;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums;color:#d6d3d1}',
      '.cba-lines:empty{display:none}',
      '.cba-settings{margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,.08);display:grid;gap:6px}',
      '.cba-settings[hidden]{display:none}',
      '.cba-settings label{display:flex;align-items:center;gap:8px}',
      '.cba-settings select{margin-left:auto;background:#3b3835;color:#e7e5e4;border:1px solid rgba(255,255,255,.12);border-radius:5px;padding:2px 4px}',
      '.cba-settings input[type=range]{flex:1;min-width:0;accent-color:#81b64c}',
      '.cba-settings output{width:2ch;text-align:right;font-variant-numeric:tabular-nums}',
      '.cba-restore{position:fixed;left:12px;bottom:12px;z-index:2147483000;width:36px;height:36px;padding:0;border:1px solid rgba(255,255,255,.12);border-radius:50%;background:rgba(38,36,33,.96);color:#81b64c;font:20px/34px system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.4)}',
      '.cba-restore[hidden]{display:none}',
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function boot() {
    injectStyles();
    panel.build();
    if (settings.panelPos) panel.clampIntoView();

    if (typeof GM_registerMenuCommand === 'function') {
      const toggle = (key, label) => {
        try {
          GM_registerMenuCommand(label, () => {
            settings[key] = !settings[key];
            saveSettings();
            panel.syncInputs();
            applySettings(key);
          });
        } catch (e) { /* menu commands are optional */ }
      };
      toggle('enabled', 'Run / pause the engine');
      toggle('arrows', 'Show / hide arrows');
      toggle('evalBar', 'Show / hide the evaluation bar');
      try { GM_registerMenuCommand('Show / hide the panel', togglePanel); } catch (e) { /* optional */ }
    }

    document.addEventListener('keydown', (e) => {
      if (e.altKey && e.shiftKey && e.code === 'KeyH') { e.preventDefault(); togglePanel(); }
    });
    window.addEventListener('resize', () => { overlay.layout(); panel.clampIntoView(); render(); });
    window.addEventListener('scroll', () => overlay.layout(), true);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });

    tick();
    setInterval(tick, 300);
  }

  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot, { once: true });
})();

/* ==========================================================================
 * chess.js 0.10.3 — vendored, unmodified.
 * Copyright (c) 2020, Jeff Hlywa (jhlywa@gmail.com). BSD-2-Clause.
 * https://github.com/jhlywa/chess.js
 * ========================================================================== */
function __cbaChessJs() {
  var exports = {};
/*
 * Copyright (c) 2020, Jeff Hlywa (jhlywa@gmail.com)
 * All rights reserved.
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice,
 *    this list of conditions and the following disclaimer.
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the documentation
 *    and/or other materials provided with the distribution.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
 * AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
 * IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
 * ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
 * LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
 * CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
 * SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
 * INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
 * CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
 * ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
 * POSSIBILITY OF SUCH DAMAGE.
 *
 *----------------------------------------------------------------------------*/

/* minified license below  */

/* @license
 * Copyright (c) 2018, Jeff Hlywa (jhlywa@gmail.com)
 * Released under the BSD license
 * https://github.com/jhlywa/chess.js/blob/master/LICENSE
 */

var Chess = function(fen) {
  var BLACK = 'b'
  var WHITE = 'w'

  var EMPTY = -1

  var PAWN = 'p'
  var KNIGHT = 'n'
  var BISHOP = 'b'
  var ROOK = 'r'
  var QUEEN = 'q'
  var KING = 'k'

  var SYMBOLS = 'pnbrqkPNBRQK'

  var DEFAULT_POSITION =
    'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'

  var POSSIBLE_RESULTS = ['1-0', '0-1', '1/2-1/2', '*']

  var PAWN_OFFSETS = {
    b: [16, 32, 17, 15],
    w: [-16, -32, -17, -15]
  }

  var PIECE_OFFSETS = {
    n: [-18, -33, -31, -14, 18, 33, 31, 14],
    b: [-17, -15, 17, 15],
    r: [-16, 1, 16, -1],
    q: [-17, -16, -15, 1, 17, 16, 15, -1],
    k: [-17, -16, -15, 1, 17, 16, 15, -1]
  }

  // prettier-ignore
  var ATTACKS = [
    20, 0, 0, 0, 0, 0, 0, 24,  0, 0, 0, 0, 0, 0,20, 0,
     0,20, 0, 0, 0, 0, 0, 24,  0, 0, 0, 0, 0,20, 0, 0,
     0, 0,20, 0, 0, 0, 0, 24,  0, 0, 0, 0,20, 0, 0, 0,
     0, 0, 0,20, 0, 0, 0, 24,  0, 0, 0,20, 0, 0, 0, 0,
     0, 0, 0, 0,20, 0, 0, 24,  0, 0,20, 0, 0, 0, 0, 0,
     0, 0, 0, 0, 0,20, 2, 24,  2,20, 0, 0, 0, 0, 0, 0,
     0, 0, 0, 0, 0, 2,53, 56, 53, 2, 0, 0, 0, 0, 0, 0,
    24,24,24,24,24,24,56,  0, 56,24,24,24,24,24,24, 0,
     0, 0, 0, 0, 0, 2,53, 56, 53, 2, 0, 0, 0, 0, 0, 0,
     0, 0, 0, 0, 0,20, 2, 24,  2,20, 0, 0, 0, 0, 0, 0,
     0, 0, 0, 0,20, 0, 0, 24,  0, 0,20, 0, 0, 0, 0, 0,
     0, 0, 0,20, 0, 0, 0, 24,  0, 0, 0,20, 0, 0, 0, 0,
     0, 0,20, 0, 0, 0, 0, 24,  0, 0, 0, 0,20, 0, 0, 0,
     0,20, 0, 0, 0, 0, 0, 24,  0, 0, 0, 0, 0,20, 0, 0,
    20, 0, 0, 0, 0, 0, 0, 24,  0, 0, 0, 0, 0, 0,20
  ];

  // prettier-ignore
  var RAYS = [
     17,  0,  0,  0,  0,  0,  0, 16,  0,  0,  0,  0,  0,  0, 15, 0,
      0, 17,  0,  0,  0,  0,  0, 16,  0,  0,  0,  0,  0, 15,  0, 0,
      0,  0, 17,  0,  0,  0,  0, 16,  0,  0,  0,  0, 15,  0,  0, 0,
      0,  0,  0, 17,  0,  0,  0, 16,  0,  0,  0, 15,  0,  0,  0, 0,
      0,  0,  0,  0, 17,  0,  0, 16,  0,  0, 15,  0,  0,  0,  0, 0,
      0,  0,  0,  0,  0, 17,  0, 16,  0, 15,  0,  0,  0,  0,  0, 0,
      0,  0,  0,  0,  0,  0, 17, 16, 15,  0,  0,  0,  0,  0,  0, 0,
      1,  1,  1,  1,  1,  1,  1,  0, -1, -1,  -1,-1, -1, -1, -1, 0,
      0,  0,  0,  0,  0,  0,-15,-16,-17,  0,  0,  0,  0,  0,  0, 0,
      0,  0,  0,  0,  0,-15,  0,-16,  0,-17,  0,  0,  0,  0,  0, 0,
      0,  0,  0,  0,-15,  0,  0,-16,  0,  0,-17,  0,  0,  0,  0, 0,
      0,  0,  0,-15,  0,  0,  0,-16,  0,  0,  0,-17,  0,  0,  0, 0,
      0,  0,-15,  0,  0,  0,  0,-16,  0,  0,  0,  0,-17,  0,  0, 0,
      0,-15,  0,  0,  0,  0,  0,-16,  0,  0,  0,  0,  0,-17,  0, 0,
    -15,  0,  0,  0,  0,  0,  0,-16,  0,  0,  0,  0,  0,  0,-17
  ];

  var SHIFTS = { p: 0, n: 1, b: 2, r: 3, q: 4, k: 5 }

  var FLAGS = {
    NORMAL: 'n',
    CAPTURE: 'c',
    BIG_PAWN: 'b',
    EP_CAPTURE: 'e',
    PROMOTION: 'p',
    KSIDE_CASTLE: 'k',
    QSIDE_CASTLE: 'q'
  }

  var BITS = {
    NORMAL: 1,
    CAPTURE: 2,
    BIG_PAWN: 4,
    EP_CAPTURE: 8,
    PROMOTION: 16,
    KSIDE_CASTLE: 32,
    QSIDE_CASTLE: 64
  }

  var RANK_1 = 7
  var RANK_2 = 6
  var RANK_3 = 5
  var RANK_4 = 4
  var RANK_5 = 3
  var RANK_6 = 2
  var RANK_7 = 1
  var RANK_8 = 0

  // prettier-ignore
  var SQUARES = {
    a8:   0, b8:   1, c8:   2, d8:   3, e8:   4, f8:   5, g8:   6, h8:   7,
    a7:  16, b7:  17, c7:  18, d7:  19, e7:  20, f7:  21, g7:  22, h7:  23,
    a6:  32, b6:  33, c6:  34, d6:  35, e6:  36, f6:  37, g6:  38, h6:  39,
    a5:  48, b5:  49, c5:  50, d5:  51, e5:  52, f5:  53, g5:  54, h5:  55,
    a4:  64, b4:  65, c4:  66, d4:  67, e4:  68, f4:  69, g4:  70, h4:  71,
    a3:  80, b3:  81, c3:  82, d3:  83, e3:  84, f3:  85, g3:  86, h3:  87,
    a2:  96, b2:  97, c2:  98, d2:  99, e2: 100, f2: 101, g2: 102, h2: 103,
    a1: 112, b1: 113, c1: 114, d1: 115, e1: 116, f1: 117, g1: 118, h1: 119
  };

  var ROOKS = {
    w: [
      { square: SQUARES.a1, flag: BITS.QSIDE_CASTLE },
      { square: SQUARES.h1, flag: BITS.KSIDE_CASTLE }
    ],
    b: [
      { square: SQUARES.a8, flag: BITS.QSIDE_CASTLE },
      { square: SQUARES.h8, flag: BITS.KSIDE_CASTLE }
    ]
  }

  var board = new Array(128)
  var kings = { w: EMPTY, b: EMPTY }
  var turn = WHITE
  var castling = { w: 0, b: 0 }
  var ep_square = EMPTY
  var half_moves = 0
  var move_number = 1
  var history = []
  var header = {}

  /* if the user passes in a fen string, load it, else default to
   * starting position
   */
  if (typeof fen === 'undefined') {
    load(DEFAULT_POSITION)
  } else {
    load(fen)
  }

  function clear(keep_headers) {
    if (typeof keep_headers === 'undefined') {
      keep_headers = false
    }

    board = new Array(128)
    kings = { w: EMPTY, b: EMPTY }
    turn = WHITE
    castling = { w: 0, b: 0 }
    ep_square = EMPTY
    half_moves = 0
    move_number = 1
    history = []
    if (!keep_headers) header = {}
    update_setup(generate_fen())
  }

  function reset() {
    load(DEFAULT_POSITION)
  }

  function load(fen, keep_headers) {
    if (typeof keep_headers === 'undefined') {
      keep_headers = false
    }

    var tokens = fen.split(/\s+/)
    var position = tokens[0]
    var square = 0

    if (!validate_fen(fen).valid) {
      return false
    }

    clear(keep_headers)

    for (var i = 0; i < position.length; i++) {
      var piece = position.charAt(i)

      if (piece === '/') {
        square += 8
      } else if (is_digit(piece)) {
        square += parseInt(piece, 10)
      } else {
        var color = piece < 'a' ? WHITE : BLACK
        put({ type: piece.toLowerCase(), color: color }, algebraic(square))
        square++
      }
    }

    turn = tokens[1]

    if (tokens[2].indexOf('K') > -1) {
      castling.w |= BITS.KSIDE_CASTLE
    }
    if (tokens[2].indexOf('Q') > -1) {
      castling.w |= BITS.QSIDE_CASTLE
    }
    if (tokens[2].indexOf('k') > -1) {
      castling.b |= BITS.KSIDE_CASTLE
    }
    if (tokens[2].indexOf('q') > -1) {
      castling.b |= BITS.QSIDE_CASTLE
    }

    ep_square = tokens[3] === '-' ? EMPTY : SQUARES[tokens[3]]
    half_moves = parseInt(tokens[4], 10)
    move_number = parseInt(tokens[5], 10)

    update_setup(generate_fen())

    return true
  }

  /* TODO: this function is pretty much crap - it validates structure but
   * completely ignores content (e.g. doesn't verify that each side has a king)
   * ... we should rewrite this, and ditch the silly error_number field while
   * we're at it
   */
  function validate_fen(fen) {
    var errors = {
      0: 'No errors.',
      1: 'FEN string must contain six space-delimited fields.',
      2: '6th field (move number) must be a positive integer.',
      3: '5th field (half move counter) must be a non-negative integer.',
      4: '4th field (en-passant square) is invalid.',
      5: '3rd field (castling availability) is invalid.',
      6: '2nd field (side to move) is invalid.',
      7: "1st field (piece positions) does not contain 8 '/'-delimited rows.",
      8: '1st field (piece positions) is invalid [consecutive numbers].',
      9: '1st field (piece positions) is invalid [invalid piece].',
      10: '1st field (piece positions) is invalid [row too large].',
      11: 'Illegal en-passant square'
    }

    /* 1st criterion: 6 space-seperated fields? */
    var tokens = fen.split(/\s+/)
    if (tokens.length !== 6) {
      return { valid: false, error_number: 1, error: errors[1] }
    }

    /* 2nd criterion: move number field is a integer value > 0? */
    if (isNaN(tokens[5]) || parseInt(tokens[5], 10) <= 0) {
      return { valid: false, error_number: 2, error: errors[2] }
    }

    /* 3rd criterion: half move counter is an integer >= 0? */
    if (isNaN(tokens[4]) || parseInt(tokens[4], 10) < 0) {
      return { valid: false, error_number: 3, error: errors[3] }
    }

    /* 4th criterion: 4th field is a valid e.p.-string? */
    if (!/^(-|[abcdefgh][36])$/.test(tokens[3])) {
      return { valid: false, error_number: 4, error: errors[4] }
    }

    /* 5th criterion: 3th field is a valid castle-string? */
    if (!/^(KQ?k?q?|Qk?q?|kq?|q|-)$/.test(tokens[2])) {
      return { valid: false, error_number: 5, error: errors[5] }
    }

    /* 6th criterion: 2nd field is "w" (white) or "b" (black)? */
    if (!/^(w|b)$/.test(tokens[1])) {
      return { valid: false, error_number: 6, error: errors[6] }
    }

    /* 7th criterion: 1st field contains 8 rows? */
    var rows = tokens[0].split('/')
    if (rows.length !== 8) {
      return { valid: false, error_number: 7, error: errors[7] }
    }

    /* 8th criterion: every row is valid? */
    for (var i = 0; i < rows.length; i++) {
      /* check for right sum of fields AND not two numbers in succession */
      var sum_fields = 0
      var previous_was_number = false

      for (var k = 0; k < rows[i].length; k++) {
        if (!isNaN(rows[i][k])) {
          if (previous_was_number) {
            return { valid: false, error_number: 8, error: errors[8] }
          }
          sum_fields += parseInt(rows[i][k], 10)
          previous_was_number = true
        } else {
          if (!/^[prnbqkPRNBQK]$/.test(rows[i][k])) {
            return { valid: false, error_number: 9, error: errors[9] }
          }
          sum_fields += 1
          previous_was_number = false
        }
      }
      if (sum_fields !== 8) {
        return { valid: false, error_number: 10, error: errors[10] }
      }
    }

    if (
      (tokens[3][1] == '3' && tokens[1] == 'w') ||
      (tokens[3][1] == '6' && tokens[1] == 'b')
    ) {
      return { valid: false, error_number: 11, error: errors[11] }
    }

    /* everything's okay! */
    return { valid: true, error_number: 0, error: errors[0] }
  }

  function generate_fen() {
    var empty = 0
    var fen = ''

    for (var i = SQUARES.a8; i <= SQUARES.h1; i++) {
      if (board[i] == null) {
        empty++
      } else {
        if (empty > 0) {
          fen += empty
          empty = 0
        }
        var color = board[i].color
        var piece = board[i].type

        fen += color === WHITE ? piece.toUpperCase() : piece.toLowerCase()
      }

      if ((i + 1) & 0x88) {
        if (empty > 0) {
          fen += empty
        }

        if (i !== SQUARES.h1) {
          fen += '/'
        }

        empty = 0
        i += 8
      }
    }

    var cflags = ''
    if (castling[WHITE] & BITS.KSIDE_CASTLE) {
      cflags += 'K'
    }
    if (castling[WHITE] & BITS.QSIDE_CASTLE) {
      cflags += 'Q'
    }
    if (castling[BLACK] & BITS.KSIDE_CASTLE) {
      cflags += 'k'
    }
    if (castling[BLACK] & BITS.QSIDE_CASTLE) {
      cflags += 'q'
    }

    /* do we have an empty castling flag? */
    cflags = cflags || '-'
    var epflags = ep_square === EMPTY ? '-' : algebraic(ep_square)

    return [fen, turn, cflags, epflags, half_moves, move_number].join(' ')
  }

  function set_header(args) {
    for (var i = 0; i < args.length; i += 2) {
      if (typeof args[i] === 'string' && typeof args[i + 1] === 'string') {
        header[args[i]] = args[i + 1]
      }
    }
    return header
  }

  /* called when the initial board setup is changed with put() or remove().
   * modifies the SetUp and FEN properties of the header object.  if the FEN is
   * equal to the default position, the SetUp and FEN are deleted
   * the setup is only updated if history.length is zero, ie moves haven't been
   * made.
   */
  function update_setup(fen) {
    if (history.length > 0) return

    if (fen !== DEFAULT_POSITION) {
      header['SetUp'] = '1'
      header['FEN'] = fen
    } else {
      delete header['SetUp']
      delete header['FEN']
    }
  }

  function get(square) {
    var piece = board[SQUARES[square]]
    return piece ? { type: piece.type, color: piece.color } : null
  }

  function put(piece, square) {
    /* check for valid piece object */
    if (!('type' in piece && 'color' in piece)) {
      return false
    }

    /* check for piece */
    if (SYMBOLS.indexOf(piece.type.toLowerCase()) === -1) {
      return false
    }

    /* check for valid square */
    if (!(square in SQUARES)) {
      return false
    }

    var sq = SQUARES[square]

    /* don't let the user place more than one king */
    if (
      piece.type == KING &&
      !(kings[piece.color] == EMPTY || kings[piece.color] == sq)
    ) {
      return false
    }

    board[sq] = { type: piece.type, color: piece.color }
    if (piece.type === KING) {
      kings[piece.color] = sq
    }

    update_setup(generate_fen())

    return true
  }

  function remove(square) {
    var piece = get(square)
    board[SQUARES[square]] = null
    if (piece && piece.type === KING) {
      kings[piece.color] = EMPTY
    }

    update_setup(generate_fen())

    return piece
  }

  function build_move(board, from, to, flags, promotion) {
    var move = {
      color: turn,
      from: from,
      to: to,
      flags: flags,
      piece: board[from].type
    }

    if (promotion) {
      move.flags |= BITS.PROMOTION
      move.promotion = promotion
    }

    if (board[to]) {
      move.captured = board[to].type
    } else if (flags & BITS.EP_CAPTURE) {
      move.captured = PAWN
    }
    return move
  }

  function generate_moves(options) {
    function add_move(board, moves, from, to, flags) {
      /* if pawn promotion */
      if (
        board[from].type === PAWN &&
        (rank(to) === RANK_8 || rank(to) === RANK_1)
      ) {
        var pieces = [QUEEN, ROOK, BISHOP, KNIGHT]
        for (var i = 0, len = pieces.length; i < len; i++) {
          moves.push(build_move(board, from, to, flags, pieces[i]))
        }
      } else {
        moves.push(build_move(board, from, to, flags))
      }
    }

    var moves = []
    var us = turn
    var them = swap_color(us)
    var second_rank = { b: RANK_7, w: RANK_2 }

    var first_sq = SQUARES.a8
    var last_sq = SQUARES.h1
    var single_square = false

    /* do we want legal moves? */
    var legal =
      typeof options !== 'undefined' && 'legal' in options
        ? options.legal
        : true

    /* are we generating moves for a single square? */
    if (typeof options !== 'undefined' && 'square' in options) {
      if (options.square in SQUARES) {
        first_sq = last_sq = SQUARES[options.square]
        single_square = true
      } else {
        /* invalid square */
        return []
      }
    }

    for (var i = first_sq; i <= last_sq; i++) {
      /* did we run off the end of the board */
      if (i & 0x88) {
        i += 7
        continue
      }

      var piece = board[i]
      if (piece == null || piece.color !== us) {
        continue
      }

      if (piece.type === PAWN) {
        /* single square, non-capturing */
        var square = i + PAWN_OFFSETS[us][0]
        if (board[square] == null) {
          add_move(board, moves, i, square, BITS.NORMAL)

          /* double square */
          var square = i + PAWN_OFFSETS[us][1]
          if (second_rank[us] === rank(i) && board[square] == null) {
            add_move(board, moves, i, square, BITS.BIG_PAWN)
          }
        }

        /* pawn captures */
        for (j = 2; j < 4; j++) {
          var square = i + PAWN_OFFSETS[us][j]
          if (square & 0x88) continue

          if (board[square] != null && board[square].color === them) {
            add_move(board, moves, i, square, BITS.CAPTURE)
          } else if (square === ep_square) {
            add_move(board, moves, i, ep_square, BITS.EP_CAPTURE)
          }
        }
      } else {
        for (var j = 0, len = PIECE_OFFSETS[piece.type].length; j < len; j++) {
          var offset = PIECE_OFFSETS[piece.type][j]
          var square = i

          while (true) {
            square += offset
            if (square & 0x88) break

            if (board[square] == null) {
              add_move(board, moves, i, square, BITS.NORMAL)
            } else {
              if (board[square].color === us) break
              add_move(board, moves, i, square, BITS.CAPTURE)
              break
            }

            /* break, if knight or king */
            if (piece.type === 'n' || piece.type === 'k') break
          }
        }
      }
    }

    /* check for castling if: a) we're generating all moves, or b) we're doing
     * single square move generation on the king's square
     */
    if (!single_square || last_sq === kings[us]) {
      /* king-side castling */
      if (castling[us] & BITS.KSIDE_CASTLE) {
        var castling_from = kings[us]
        var castling_to = castling_from + 2

        if (
          board[castling_from + 1] == null &&
          board[castling_to] == null &&
          !attacked(them, kings[us]) &&
          !attacked(them, castling_from + 1) &&
          !attacked(them, castling_to)
        ) {
          add_move(board, moves, kings[us], castling_to, BITS.KSIDE_CASTLE)
        }
      }

      /* queen-side castling */
      if (castling[us] & BITS.QSIDE_CASTLE) {
        var castling_from = kings[us]
        var castling_to = castling_from - 2

        if (
          board[castling_from - 1] == null &&
          board[castling_from - 2] == null &&
          board[castling_from - 3] == null &&
          !attacked(them, kings[us]) &&
          !attacked(them, castling_from - 1) &&
          !attacked(them, castling_to)
        ) {
          add_move(board, moves, kings[us], castling_to, BITS.QSIDE_CASTLE)
        }
      }
    }

    /* return all pseudo-legal moves (this includes moves that allow the king
     * to be captured)
     */
    if (!legal) {
      return moves
    }

    /* filter out illegal moves */
    var legal_moves = []
    for (var i = 0, len = moves.length; i < len; i++) {
      make_move(moves[i])
      if (!king_attacked(us)) {
        legal_moves.push(moves[i])
      }
      undo_move()
    }

    return legal_moves
  }

  /* convert a move from 0x88 coordinates to Standard Algebraic Notation
   * (SAN)
   *
   * @param {boolean} sloppy Use the sloppy SAN generator to work around over
   * disambiguation bugs in Fritz and Chessbase.  See below:
   *
   * r1bqkbnr/ppp2ppp/2n5/1B1pP3/4P3/8/PPPP2PP/RNBQK1NR b KQkq - 2 4
   * 4. ... Nge7 is overly disambiguated because the knight on c6 is pinned
   * 4. ... Ne7 is technically the valid SAN
   */
  function move_to_san(move, sloppy) {
    var output = ''

    if (move.flags & BITS.KSIDE_CASTLE) {
      output = 'O-O'
    } else if (move.flags & BITS.QSIDE_CASTLE) {
      output = 'O-O-O'
    } else {
      var disambiguator = get_disambiguator(move, sloppy)

      if (move.piece !== PAWN) {
        output += move.piece.toUpperCase() + disambiguator
      }

      if (move.flags & (BITS.CAPTURE | BITS.EP_CAPTURE)) {
        if (move.piece === PAWN) {
          output += algebraic(move.from)[0]
        }
        output += 'x'
      }

      output += algebraic(move.to)

      if (move.flags & BITS.PROMOTION) {
        output += '=' + move.promotion.toUpperCase()
      }
    }

    make_move(move)
    if (in_check()) {
      if (in_checkmate()) {
        output += '#'
      } else {
        output += '+'
      }
    }
    undo_move()

    return output
  }

  // parses all of the decorators out of a SAN string
  function stripped_san(move) {
    return move.replace(/=/, '').replace(/[+#]?[?!]*$/, '')
  }

  function attacked(color, square) {
    for (var i = SQUARES.a8; i <= SQUARES.h1; i++) {
      /* did we run off the end of the board */
      if (i & 0x88) {
        i += 7
        continue
      }

      /* if empty square or wrong color */
      if (board[i] == null || board[i].color !== color) continue

      var piece = board[i]
      var difference = i - square
      var index = difference + 119

      if (ATTACKS[index] & (1 << SHIFTS[piece.type])) {
        if (piece.type === PAWN) {
          if (difference > 0) {
            if (piece.color === WHITE) return true
          } else {
            if (piece.color === BLACK) return true
          }
          continue
        }

        /* if the piece is a knight or a king */
        if (piece.type === 'n' || piece.type === 'k') return true

        var offset = RAYS[index]
        var j = i + offset

        var blocked = false
        while (j !== square) {
          if (board[j] != null) {
            blocked = true
            break
          }
          j += offset
        }

        if (!blocked) return true
      }
    }

    return false
  }

  function king_attacked(color) {
    return attacked(swap_color(color), kings[color])
  }

  function in_check() {
    return king_attacked(turn)
  }

  function in_checkmate() {
    return in_check() && generate_moves().length === 0
  }

  function in_stalemate() {
    return !in_check() && generate_moves().length === 0
  }

  function insufficient_material() {
    var pieces = {}
    var bishops = []
    var num_pieces = 0
    var sq_color = 0

    for (var i = SQUARES.a8; i <= SQUARES.h1; i++) {
      sq_color = (sq_color + 1) % 2
      if (i & 0x88) {
        i += 7
        continue
      }

      var piece = board[i]
      if (piece) {
        pieces[piece.type] = piece.type in pieces ? pieces[piece.type] + 1 : 1
        if (piece.type === BISHOP) {
          bishops.push(sq_color)
        }
        num_pieces++
      }
    }

    /* k vs. k */
    if (num_pieces === 2) {
      return true
    } else if (
      /* k vs. kn .... or .... k vs. kb */
      num_pieces === 3 &&
      (pieces[BISHOP] === 1 || pieces[KNIGHT] === 1)
    ) {
      return true
    } else if (num_pieces === pieces[BISHOP] + 2) {
      /* kb vs. kb where any number of bishops are all on the same color */
      var sum = 0
      var len = bishops.length
      for (var i = 0; i < len; i++) {
        sum += bishops[i]
      }
      if (sum === 0 || sum === len) {
        return true
      }
    }

    return false
  }

  function in_threefold_repetition() {
    /* TODO: while this function is fine for casual use, a better
     * implementation would use a Zobrist key (instead of FEN). the
     * Zobrist key would be maintained in the make_move/undo_move functions,
     * avoiding the costly that we do below.
     */
    var moves = []
    var positions = {}
    var repetition = false

    while (true) {
      var move = undo_move()
      if (!move) break
      moves.push(move)
    }

    while (true) {
      /* remove the last two fields in the FEN string, they're not needed
       * when checking for draw by rep */
      var fen = generate_fen()
        .split(' ')
        .slice(0, 4)
        .join(' ')

      /* has the position occurred three or move times */
      positions[fen] = fen in positions ? positions[fen] + 1 : 1
      if (positions[fen] >= 3) {
        repetition = true
      }

      if (!moves.length) {
        break
      }
      make_move(moves.pop())
    }

    return repetition
  }

  function push(move) {
    history.push({
      move: move,
      kings: { b: kings.b, w: kings.w },
      turn: turn,
      castling: { b: castling.b, w: castling.w },
      ep_square: ep_square,
      half_moves: half_moves,
      move_number: move_number
    })
  }

  function make_move(move) {
    var us = turn
    var them = swap_color(us)
    push(move)

    board[move.to] = board[move.from]
    board[move.from] = null

    /* if ep capture, remove the captured pawn */
    if (move.flags & BITS.EP_CAPTURE) {
      if (turn === BLACK) {
        board[move.to - 16] = null
      } else {
        board[move.to + 16] = null
      }
    }

    /* if pawn promotion, replace with new piece */
    if (move.flags & BITS.PROMOTION) {
      board[move.to] = { type: move.promotion, color: us }
    }

    /* if we moved the king */
    if (board[move.to].type === KING) {
      kings[board[move.to].color] = move.to

      /* if we castled, move the rook next to the king */
      if (move.flags & BITS.KSIDE_CASTLE) {
        var castling_to = move.to - 1
        var castling_from = move.to + 1
        board[castling_to] = board[castling_from]
        board[castling_from] = null
      } else if (move.flags & BITS.QSIDE_CASTLE) {
        var castling_to = move.to + 1
        var castling_from = move.to - 2
        board[castling_to] = board[castling_from]
        board[castling_from] = null
      }

      /* turn off castling */
      castling[us] = ''
    }

    /* turn off castling if we move a rook */
    if (castling[us]) {
      for (var i = 0, len = ROOKS[us].length; i < len; i++) {
        if (
          move.from === ROOKS[us][i].square &&
          castling[us] & ROOKS[us][i].flag
        ) {
          castling[us] ^= ROOKS[us][i].flag
          break
        }
      }
    }

    /* turn off castling if we capture a rook */
    if (castling[them]) {
      for (var i = 0, len = ROOKS[them].length; i < len; i++) {
        if (
          move.to === ROOKS[them][i].square &&
          castling[them] & ROOKS[them][i].flag
        ) {
          castling[them] ^= ROOKS[them][i].flag
          break
        }
      }
    }

    /* if big pawn move, update the en passant square */
    if (move.flags & BITS.BIG_PAWN) {
      if (turn === 'b') {
        ep_square = move.to - 16
      } else {
        ep_square = move.to + 16
      }
    } else {
      ep_square = EMPTY
    }

    /* reset the 50 move counter if a pawn is moved or a piece is captured */
    if (move.piece === PAWN) {
      half_moves = 0
    } else if (move.flags & (BITS.CAPTURE | BITS.EP_CAPTURE)) {
      half_moves = 0
    } else {
      half_moves++
    }

    if (turn === BLACK) {
      move_number++
    }
    turn = swap_color(turn)
  }

  function undo_move() {
    var old = history.pop()
    if (old == null) {
      return null
    }

    var move = old.move
    kings = old.kings
    turn = old.turn
    castling = old.castling
    ep_square = old.ep_square
    half_moves = old.half_moves
    move_number = old.move_number

    var us = turn
    var them = swap_color(turn)

    board[move.from] = board[move.to]
    board[move.from].type = move.piece // to undo any promotions
    board[move.to] = null

    if (move.flags & BITS.CAPTURE) {
      board[move.to] = { type: move.captured, color: them }
    } else if (move.flags & BITS.EP_CAPTURE) {
      var index
      if (us === BLACK) {
        index = move.to - 16
      } else {
        index = move.to + 16
      }
      board[index] = { type: PAWN, color: them }
    }

    if (move.flags & (BITS.KSIDE_CASTLE | BITS.QSIDE_CASTLE)) {
      var castling_to, castling_from
      if (move.flags & BITS.KSIDE_CASTLE) {
        castling_to = move.to + 1
        castling_from = move.to - 1
      } else if (move.flags & BITS.QSIDE_CASTLE) {
        castling_to = move.to - 2
        castling_from = move.to + 1
      }

      board[castling_to] = board[castling_from]
      board[castling_from] = null
    }

    return move
  }

  /* this function is used to uniquely identify ambiguous moves */
  function get_disambiguator(move, sloppy) {
    var moves = generate_moves({ legal: !sloppy })

    var from = move.from
    var to = move.to
    var piece = move.piece

    var ambiguities = 0
    var same_rank = 0
    var same_file = 0

    for (var i = 0, len = moves.length; i < len; i++) {
      var ambig_from = moves[i].from
      var ambig_to = moves[i].to
      var ambig_piece = moves[i].piece

      /* if a move of the same piece type ends on the same to square, we'll
       * need to add a disambiguator to the algebraic notation
       */
      if (piece === ambig_piece && from !== ambig_from && to === ambig_to) {
        ambiguities++

        if (rank(from) === rank(ambig_from)) {
          same_rank++
        }

        if (file(from) === file(ambig_from)) {
          same_file++
        }
      }
    }

    if (ambiguities > 0) {
      /* if there exists a similar moving piece on the same rank and file as
       * the move in question, use the square as the disambiguator
       */
      if (same_rank > 0 && same_file > 0) {
        return algebraic(from)
      } else if (same_file > 0) {
        /* if the moving piece rests on the same file, use the rank symbol as the
         * disambiguator
         */
        return algebraic(from).charAt(1)
      } else {
        /* else use the file symbol */
        return algebraic(from).charAt(0)
      }
    }

    return ''
  }

  function ascii() {
    var s = '   +------------------------+\n'
    for (var i = SQUARES.a8; i <= SQUARES.h1; i++) {
      /* display the rank */
      if (file(i) === 0) {
        s += ' ' + '87654321'[rank(i)] + ' |'
      }

      /* empty piece */
      if (board[i] == null) {
        s += ' . '
      } else {
        var piece = board[i].type
        var color = board[i].color
        var symbol = color === WHITE ? piece.toUpperCase() : piece.toLowerCase()
        s += ' ' + symbol + ' '
      }

      if ((i + 1) & 0x88) {
        s += '|\n'
        i += 8
      }
    }
    s += '   +------------------------+\n'
    s += '     a  b  c  d  e  f  g  h\n'

    return s
  }

  // convert a move from Standard Algebraic Notation (SAN) to 0x88 coordinates
  function move_from_san(move, sloppy) {
    // strip off any move decorations: e.g Nf3+?!
    var clean_move = stripped_san(move)

    // if we're using the sloppy parser run a regex to grab piece, to, and from
    // this should parse invalid SAN like: Pe2-e4, Rc1c4, Qf3xf7
    if (sloppy) {
      var matches = clean_move.match(
        /([pnbrqkPNBRQK])?([a-h][1-8])x?-?([a-h][1-8])([qrbnQRBN])?/
      )
      if (matches) {
        var piece = matches[1]
        var from = matches[2]
        var to = matches[3]
        var promotion = matches[4]
      }
    }

    var moves = generate_moves()
    for (var i = 0, len = moves.length; i < len; i++) {
      // try the strict parser first, then the sloppy parser if requested
      // by the user
      if (
        clean_move === stripped_san(move_to_san(moves[i])) ||
        (sloppy && clean_move === stripped_san(move_to_san(moves[i], true)))
      ) {
        return moves[i]
      } else {
        if (
          matches &&
          (!piece || piece.toLowerCase() == moves[i].piece) &&
          SQUARES[from] == moves[i].from &&
          SQUARES[to] == moves[i].to &&
          (!promotion || promotion.toLowerCase() == moves[i].promotion)
        ) {
          return moves[i]
        }
      }
    }

    return null
  }

  /*****************************************************************************
   * UTILITY FUNCTIONS
   ****************************************************************************/
  function rank(i) {
    return i >> 4
  }

  function file(i) {
    return i & 15
  }

  function algebraic(i) {
    var f = file(i),
      r = rank(i)
    return 'abcdefgh'.substring(f, f + 1) + '87654321'.substring(r, r + 1)
  }

  function swap_color(c) {
    return c === WHITE ? BLACK : WHITE
  }

  function is_digit(c) {
    return '0123456789'.indexOf(c) !== -1
  }

  /* pretty = external move object */
  function make_pretty(ugly_move) {
    var move = clone(ugly_move)
    move.san = move_to_san(move, false)
    move.to = algebraic(move.to)
    move.from = algebraic(move.from)

    var flags = ''

    for (var flag in BITS) {
      if (BITS[flag] & move.flags) {
        flags += FLAGS[flag]
      }
    }
    move.flags = flags

    return move
  }

  function clone(obj) {
    var dupe = obj instanceof Array ? [] : {}

    for (var property in obj) {
      if (typeof property === 'object') {
        dupe[property] = clone(obj[property])
      } else {
        dupe[property] = obj[property]
      }
    }

    return dupe
  }

  function trim(str) {
    return str.replace(/^\s+|\s+$/g, '')
  }

  /*****************************************************************************
   * DEBUGGING UTILITIES
   ****************************************************************************/
  function perft(depth) {
    var moves = generate_moves({ legal: false })
    var nodes = 0
    var color = turn

    for (var i = 0, len = moves.length; i < len; i++) {
      make_move(moves[i])
      if (!king_attacked(color)) {
        if (depth - 1 > 0) {
          var child_nodes = perft(depth - 1)
          nodes += child_nodes
        } else {
          nodes++
        }
      }
      undo_move()
    }

    return nodes
  }

  return {
    /***************************************************************************
     * PUBLIC CONSTANTS (is there a better way to do this?)
     **************************************************************************/
    WHITE: WHITE,
    BLACK: BLACK,
    PAWN: PAWN,
    KNIGHT: KNIGHT,
    BISHOP: BISHOP,
    ROOK: ROOK,
    QUEEN: QUEEN,
    KING: KING,
    SQUARES: (function() {
      /* from the ECMA-262 spec (section 12.6.4):
       * "The mechanics of enumerating the properties ... is
       * implementation dependent"
       * so: for (var sq in SQUARES) { keys.push(sq); } might not be
       * ordered correctly
       */
      var keys = []
      for (var i = SQUARES.a8; i <= SQUARES.h1; i++) {
        if (i & 0x88) {
          i += 7
          continue
        }
        keys.push(algebraic(i))
      }
      return keys
    })(),
    FLAGS: FLAGS,

    /***************************************************************************
     * PUBLIC API
     **************************************************************************/
    load: function(fen) {
      return load(fen)
    },

    reset: function() {
      return reset()
    },

    moves: function(options) {
      /* The internal representation of a chess move is in 0x88 format, and
       * not meant to be human-readable.  The code below converts the 0x88
       * square coordinates to algebraic coordinates.  It also prunes an
       * unnecessary move keys resulting from a verbose call.
       */

      var ugly_moves = generate_moves(options)
      var moves = []

      for (var i = 0, len = ugly_moves.length; i < len; i++) {
        /* does the user want a full move object (most likely not), or just
         * SAN
         */
        if (
          typeof options !== 'undefined' &&
          'verbose' in options &&
          options.verbose
        ) {
          moves.push(make_pretty(ugly_moves[i]))
        } else {
          moves.push(move_to_san(ugly_moves[i], false))
        }
      }

      return moves
    },

    in_check: function() {
      return in_check()
    },

    in_checkmate: function() {
      return in_checkmate()
    },

    in_stalemate: function() {
      return in_stalemate()
    },

    in_draw: function() {
      return (
        half_moves >= 100 ||
        in_stalemate() ||
        insufficient_material() ||
        in_threefold_repetition()
      )
    },

    insufficient_material: function() {
      return insufficient_material()
    },

    in_threefold_repetition: function() {
      return in_threefold_repetition()
    },

    game_over: function() {
      return (
        half_moves >= 100 ||
        in_checkmate() ||
        in_stalemate() ||
        insufficient_material() ||
        in_threefold_repetition()
      )
    },

    validate_fen: function(fen) {
      return validate_fen(fen)
    },

    fen: function() {
      return generate_fen()
    },

    board: function() {
      var output = [],
        row = []

      for (var i = SQUARES.a8; i <= SQUARES.h1; i++) {
        if (board[i] == null) {
          row.push(null)
        } else {
          row.push({ type: board[i].type, color: board[i].color })
        }
        if ((i + 1) & 0x88) {
          output.push(row)
          row = []
          i += 8
        }
      }

      return output
    },

    pgn: function(options) {
      /* using the specification from http://www.chessclub.com/help/PGN-spec
       * example for html usage: .pgn({ max_width: 72, newline_char: "<br />" })
       */
      var newline =
        typeof options === 'object' && typeof options.newline_char === 'string'
          ? options.newline_char
          : '\n'
      var max_width =
        typeof options === 'object' && typeof options.max_width === 'number'
          ? options.max_width
          : 0
      var result = []
      var header_exists = false

      /* add the PGN header headerrmation */
      for (var i in header) {
        /* TODO: order of enumerated properties in header object is not
         * guaranteed, see ECMA-262 spec (section 12.6.4)
         */
        result.push('[' + i + ' "' + header[i] + '"]' + newline)
        header_exists = true
      }

      if (header_exists && history.length) {
        result.push(newline)
      }

      /* pop all of history onto reversed_history */
      var reversed_history = []
      while (history.length > 0) {
        reversed_history.push(undo_move())
      }

      var moves = []
      var move_string = ''

      /* build the list of moves.  a move_string looks like: "3. e3 e6" */
      while (reversed_history.length > 0) {
        var move = reversed_history.pop()

        /* if the position started with black to move, start PGN with 1. ... */
        if (!history.length && move.color === 'b') {
          move_string = move_number + '. ...'
        } else if (move.color === 'w') {
          /* store the previous generated move_string if we have one */
          if (move_string.length) {
            moves.push(move_string)
          }
          move_string = move_number + '.'
        }

        move_string = move_string + ' ' + move_to_san(move, false)
        make_move(move)
      }

      /* are there any other leftover moves? */
      if (move_string.length) {
        moves.push(move_string)
      }

      /* is there a result? */
      if (typeof header.Result !== 'undefined') {
        moves.push(header.Result)
      }

      /* history should be back to what is was before we started generating PGN,
       * so join together moves
       */
      if (max_width === 0) {
        return result.join('') + moves.join(' ')
      }

      /* wrap the PGN output at max_width */
      var current_width = 0
      for (var i = 0; i < moves.length; i++) {
        /* if the current move will push past max_width */
        if (current_width + moves[i].length > max_width && i !== 0) {
          /* don't end the line with whitespace */
          if (result[result.length - 1] === ' ') {
            result.pop()
          }

          result.push(newline)
          current_width = 0
        } else if (i !== 0) {
          result.push(' ')
          current_width++
        }
        result.push(moves[i])
        current_width += moves[i].length
      }

      return result.join('')
    },

    load_pgn: function(pgn, options) {
      // allow the user to specify the sloppy move parser to work around over
      // disambiguation bugs in Fritz and Chessbase
      var sloppy =
        typeof options !== 'undefined' && 'sloppy' in options
          ? options.sloppy
          : false

      function mask(str) {
        return str.replace(/\\/g, '\\')
      }

      function has_keys(object) {
        for (var key in object) {
          return true
        }
        return false
      }

      function parse_pgn_header(header, options) {
        var newline_char =
          typeof options === 'object' &&
          typeof options.newline_char === 'string'
            ? options.newline_char
            : '\r?\n'
        var header_obj = {}
        var headers = header.split(new RegExp(mask(newline_char)))
        var key = ''
        var value = ''

        for (var i = 0; i < headers.length; i++) {
          key = headers[i].replace(/^\[([A-Z][A-Za-z]*)\s.*\]$/, '$1')
          value = headers[i].replace(/^\[[A-Za-z]+\s"(.*)"\]$/, '$1')
          if (trim(key).length > 0) {
            header_obj[key] = value
          }
        }

        return header_obj
      }

      var newline_char =
        typeof options === 'object' && typeof options.newline_char === 'string'
          ? options.newline_char
          : '\r?\n'

      // RegExp to split header. Takes advantage of the fact that header and movetext
      // will always have a blank line between them (ie, two newline_char's).
      // With default newline_char, will equal: /^(\[((?:\r?\n)|.)*\])(?:\r?\n){2}/
      var header_regex = new RegExp(
        '^(\\[((?:' +
          mask(newline_char) +
          ')|.)*\\])' +
          '(?:' +
          mask(newline_char) +
          '){2}'
      )

      // If no header given, begin with moves.
      var header_string = header_regex.test(pgn)
        ? header_regex.exec(pgn)[1]
        : ''

      // Put the board in the starting position
      reset()

      /* parse PGN header */
      var headers = parse_pgn_header(header_string, options)
      for (var key in headers) {
        set_header([key, headers[key]])
      }

      /* load the starting position indicated by [Setup '1'] and
       * [FEN position] */
      if (headers['SetUp'] === '1') {
        if (!('FEN' in headers && load(headers['FEN'], true))) {
          // second argument to load: don't clear the headers
          return false
        }
      }

      /* delete header to get the moves */
      var ms = pgn
        .replace(header_string, '')
        .replace(new RegExp(mask(newline_char), 'g'), ' ')

      /* delete comments */
      ms = ms.replace(/(\{[^}]+\})+?/g, '')

      /* delete recursive annotation variations */
      var rav_regex = /(\([^\(\)]+\))+?/g
      while (rav_regex.test(ms)) {
        ms = ms.replace(rav_regex, '')
      }

      /* delete move numbers */
      ms = ms.replace(/\d+\.(\.\.)?/g, '')

      /* delete ... indicating black to move */
      ms = ms.replace(/\.\.\./g, '')

      /* delete numeric annotation glyphs */
      ms = ms.replace(/\$\d+/g, '')

      /* trim and get array of moves */
      var moves = trim(ms).split(new RegExp(/\s+/))

      /* delete empty entries */
      moves = moves
        .join(',')
        .replace(/,,+/g, ',')
        .split(',')
      var move = ''

      for (var half_move = 0; half_move < moves.length - 1; half_move++) {
        move = move_from_san(moves[half_move], sloppy)

        /* move not possible! (don't clear the board to examine to show the
         * latest valid position)
         */
        if (move == null) {
          return false
        } else {
          make_move(move)
        }
      }

      /* examine last move */
      move = moves[moves.length - 1]
      if (POSSIBLE_RESULTS.indexOf(move) > -1) {
        if (has_keys(header) && typeof header.Result === 'undefined') {
          set_header(['Result', move])
        }
      } else {
        move = move_from_san(move, sloppy)
        if (move == null) {
          return false
        } else {
          make_move(move)
        }
      }
      return true
    },

    header: function() {
      return set_header(arguments)
    },

    ascii: function() {
      return ascii()
    },

    turn: function() {
      return turn
    },

    move: function(move, options) {
      /* The move function can be called with in the following parameters:
       *
       * .move('Nxb7')      <- where 'move' is a case-sensitive SAN string
       *
       * .move({ from: 'h7', <- where the 'move' is a move object (additional
       *         to :'h8',      fields are ignored)
       *         promotion: 'q',
       *      })
       */

      // allow the user to specify the sloppy move parser to work around over
      // disambiguation bugs in Fritz and Chessbase
      var sloppy =
        typeof options !== 'undefined' && 'sloppy' in options
          ? options.sloppy
          : false

      var move_obj = null

      if (typeof move === 'string') {
        move_obj = move_from_san(move, sloppy)
      } else if (typeof move === 'object') {
        var moves = generate_moves()

        /* convert the pretty move object to an ugly move object */
        for (var i = 0, len = moves.length; i < len; i++) {
          if (
            move.from === algebraic(moves[i].from) &&
            move.to === algebraic(moves[i].to) &&
            (!('promotion' in moves[i]) ||
              move.promotion === moves[i].promotion)
          ) {
            move_obj = moves[i]
            break
          }
        }
      }

      /* failed to find move */
      if (!move_obj) {
        return null
      }

      /* need to make a copy of move because we can't generate SAN after the
       * move is made
       */
      var pretty_move = make_pretty(move_obj)

      make_move(move_obj)

      return pretty_move
    },

    undo: function() {
      var move = undo_move()
      return move ? make_pretty(move) : null
    },

    clear: function() {
      return clear()
    },

    put: function(piece, square) {
      return put(piece, square)
    },

    get: function(square) {
      return get(square)
    },

    remove: function(square) {
      return remove(square)
    },

    perft: function(depth) {
      return perft(depth)
    },

    square_color: function(square) {
      if (square in SQUARES) {
        var sq_0x88 = SQUARES[square]
        return (rank(sq_0x88) + file(sq_0x88)) % 2 === 0 ? 'light' : 'dark'
      }

      return null
    },

    history: function(options) {
      var reversed_history = []
      var move_history = []
      var verbose =
        typeof options !== 'undefined' &&
        'verbose' in options &&
        options.verbose

      while (history.length > 0) {
        reversed_history.push(undo_move())
      }

      while (reversed_history.length > 0) {
        var move = reversed_history.pop()
        if (verbose) {
          move_history.push(make_pretty(move))
        } else {
          move_history.push(move_to_san(move))
        }
        make_move(move)
      }

      return move_history
    }
  }
}

/* export Chess object if using node or any other CommonJS compatible
 * environment */
if (typeof exports !== 'undefined') exports.Chess = Chess
/* export Chess object for any RequireJS compatible environment */
if (typeof define !== 'undefined')
  define(function() {
    return Chess
  })
  return exports.Chess;
}
