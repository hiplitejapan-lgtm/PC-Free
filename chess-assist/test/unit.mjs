#!/usr/bin/env node
/*
 * Unit checks for the position helpers inside ../chess-assist.user.js.
 * They run in plain Node, without a browser or the engine.
 *
 *   node unit.mjs
 *
 * The userscript is one big function that starts touching the page as soon as
 * it runs. To reach its helpers, the script is loaded with a minimal stand-in
 * for the page, and the last line of the function is swapped for one that
 * hands the helpers to the test.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(HERE, '..', 'chess-assist.user.js'), 'utf8');

const BOOT_LINES = '  if (document.body) boot();\n' +
  '  else document.addEventListener(\'DOMContentLoaded\', boot, { once: true });';
const EXPORTS_LINE = '  globalThis.__cbaInternals = { ' +
  ['PositionTracker', 'cleanSan', 'enPassantFromHighlights', 'expandPlacement', 'gridToPlacement', 'isAnalyzable', 'replaySan'].join(', ') +
  ' };';

const mainStart = source.indexOf('(function () {');
const chessJsStart = source.indexOf('function __cbaChessJs()');
const bannerStart = source.lastIndexOf('/* =====', chessJsStart); // the vendored-code banner
if (mainStart < 0 || chessJsStart < 0 || bannerStart < 0) throw new Error('chess-assist.user.js does not have the expected layout');
const main = source.slice(mainStart, bannerStart);
if (!main.includes(BOOT_LINES)) throw new Error('chess-assist.user.js no longer ends its main function with the expected boot() lines');
const chessJs = source.slice(chessJsStart);

// Just enough of a page for the script to load without starting.
const noop = () => {};
const document = {
  body: null,
  addEventListener: noop,
  querySelectorAll: () => [],
  getElementById: () => null,
  createElement: () => ({ style: {}, setAttribute: noop, appendChild: noop }),
  head: { appendChild: noop },
  documentElement: { appendChild: noop },
};
const window = { addEventListener: noop, location: { pathname: '/play/computer' } };
const localStorage = { getItem: () => null, setItem: noop };
new Function('document', 'window', 'localStorage', 'location', 'unsafeWindow',
  main.replace(BOOT_LINES, EXPORTS_LINE) + '\n' + chessJs)(document, window, localStorage, window.location, undefined);

const { PositionTracker, cleanSan, enPassantFromHighlights, expandPlacement, isAnalyzable, replaySan } = globalThis.__cbaInternals;
const Chess = new Function(chessJs + '\nreturn __cbaChessJs();')();

let failures = 0;
function check(name, ok, detail) {
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${detail !== undefined ? '  — ' + detail : ''}`);
  if (!ok) failures++;
}

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const ITALIAN = 'r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQ1RK1 w kq - 6 5';
const place = (fen) => expandPlacement(fen.split(' ')[0]);
const withPiece = (grid, square, piece) => { const out = grid.slice(); out[square] = piece; return out; };
const play = (game, sans) => { for (const san of sans) if (!game.move(san)) throw new Error('test bug: illegal move ' + san); return game; };

console.log('\nMove list replay');
check('plain SAN', replaySan(['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'O-O', 'Nf6']) === ITALIAN);
check('move numbers, figurines, annotations, 0-0', replaySan(['1.e4', '1... e5', '♘f3', '♞c6', '♗c4', '♝c5', '0-0', '♞f6?!']) === ITALIAN, replaySan(['1.e4', '1... e5', '♘f3', '♞c6', '♗c4', '♝c5', '0-0', '♞f6?!']));
check('a result node is skipped', replaySan(['e4', 'e5', '1-0']) !== null);
check('an unknown token stops the replay', replaySan(['e4', 'e5', 'zzz']) === null);
check('cleanSan', cleanSan(' 12... Nf3+ ') === 'Nf3' && cleanSan('♕h5') === 'Qh5' && cleanSan('0-0-0') === 'O-O-O');

console.log('\nPositions the engine would refuse');
check('the start position is fine', isAnalyzable(START));
check('more than 32 pieces', !isAnalyzable('rnbqkbnr/pppppppp/2np4/8/8/2P5/PP1PPPPP/RNBQKBNR b KQkq - 0 1'));
check('a pawn on the back rank', !isAnalyzable('rnbqkbnr/pppppppP/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'));
check('a ninth pawn', !isAnalyzable('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNP w KQkq - 0 1'));
check('a missing king', !isAnalyzable('rnbq1bnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'));
check('the side that just moved is in check', !isAnalyzable('4k3/8/8/8/8/8/8/4R1K1 w - - 0 1'));
check('both kings are in check', !isAnalyzable('k7/8/8/8/8/8/6r1/R5K1 w - - 0 1'));
check('the side to move is in check', isAnalyzable('4k3/8/8/8/8/8/8/r5K1 w - - 0 1'));
check('a castling field chess.js rejects', !isAnalyzable('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w kqkq - 0 1'));

console.log('\nEn passant target from the last-move highlights');
check('white double push', enPassantFromHighlights(place('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR'), [12, 28]) === 'e3');
check('black double push', enPassantFromHighlights(place('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR'), [36, 52]) === 'e6');
check('a knight move has none', enPassantFromHighlights(place('rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR'), [57, 42]) === '-');

console.log('\nPosition tracker');
{
  const tracker = new PositionTracker();
  tracker.update(place(START), {});
  const game = play(new Chess(START), ['e4', 'a6', 'e5', 'd5']);
  tracker.adopt(game.fen());
  tracker.update(place(game.fen()), {});
  game.move('exd6'); // en passant
  const final = place(game.fen());
  check('en passant while the captured pawn lingers', tracker.update(withPiece(final, 35, 'p'), { highlights: [28, 35] }) === game.fen(), tracker.fen);
  check('the fade finishing changes nothing', tracker.update(final, {}) === game.fen());
}
{
  const tracker = new PositionTracker();
  const game = new Chess('r1bqk1nr/pppp1ppp/2n5/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4');
  tracker.adopt(game.fen());
  tracker.update(place(game.fen()), {});
  game.move('O-O');
  const final = place(game.fen());
  check('castling while the rook lingers on its corner', tracker.update(withPiece(final, 7, 'R'), {}) === game.fen(), tracker.fen);
  check('castling, settled', tracker.update(final, {}) === game.fen());
}
{
  const tracker = new PositionTracker();
  const old = play(new Chess(), ['a4', 'b5', 'axb5', 'a6', 'bxa6', 'Bb7', 'axb7', 'Nc6', 'bxa8=N', 'd6', 'Nxc7+', 'Qxc7']);
  tracker.update(place(old.fen()), {});
  const fresh = play(new Chess(), ['c3']);
  const settled = place(fresh.fen());
  const ghost = withPiece(withPiece(settled, 42, 'n'), 43, 'p'); // knight c6 and pawn d6 still fading
  const first = tracker.update(ghost, { highlights: [10, 18], moveCount: 1, san: () => ['c3'] });
  check('a board caught mid-fade is not sent to the engine', !isAnalyzable(first), first);
  check('once the fade is over the move list gives the exact FEN', tracker.update(settled, { highlights: [10, 18], moveCount: 1, san: () => ['c3'] }) === fresh.fen(), tracker.fen);
}
{
  const tracker = new PositionTracker();
  const game = play(new Chess(START), ['e4']);
  const settled = place(game.fen());
  tracker.update(withPiece(settled, 12, 'P'), { highlights: [12, 28] });
  check('without a move list, pieces only disappearing keep the side to move', tracker.update(settled, { highlights: [12, 28] }) === game.fen(), tracker.fen);
}
{
  const tracker = new PositionTracker();
  const game = play(new Chess(START), ['e4']);
  tracker.reset();
  check('without a move list, the highlights give the en passant square', tracker.update(place(game.fen()), { highlights: [12, 28], moveCount: 1 }) === game.fen(), tracker.fen);
}
{
  const tracker = new PositionTracker();
  const game = play(new Chess(START), ['e4']);
  tracker.update(place(game.fen()), {});
  check('a new game is White to move', tracker.update(place(START), { moveCount: 0 }) === START, tracker.fen);
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll unit checks passed');
process.exit(failures ? 1 : 0);
