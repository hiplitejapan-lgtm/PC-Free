# Chess.com Bot Assistant

A userscript that shows Stockfish's best move as arrows on the board and an
evaluation bar beside it while you play **Chess.com's computer opponents**.

It only shows hints. It never plays a move for you.

This folder is a standalone add-on; it has nothing to do with the rest of the
PC-Free site.

## Install

1. Install a userscript manager: [Tampermonkey](https://www.tampermonkey.net/)
   (Chrome, Edge, Firefox, Safari) or Violentmonkey.
2. Open
   [`chess-assist.user.js`](https://raw.githubusercontent.com/hiplitejapan-lgtm/PC-Free/arena/95e77c66-pc-free/chess-assist/chess-assist.user.js)
   in your browser. The manager offers to install it; accept. (The link points
   at the `arena/95e77c66-pc-free` branch; once the folder is on `main`, use
   that in the address.)
3. Open <https://www.chess.com/play/computer> and start a game against a bot.

On the first run the userscript manager downloads the engine
(Stockfish 19 "lite", about 1.9 MB) from jsDelivr and keeps it in its own
resource cache. Nothing about your games is sent anywhere: the engine runs in
your browser.

## Use

A small panel appears in the bottom-left corner. Drag its title bar to move it.

| Control | What it does |
| --- | --- |
| Status dot and line | Green when the search is finished, amber while it is thinking, red on an engine error |
| Evaluation | Score from White's point of view, for example `+0.35` or `-M3` |
| Lines | The engine's principal variation(s) in algebraic notation |
| ▾ | Minimize / expand the panel |
| ⚙ | Settings |
| × | Hide the panel (`Alt+Shift+H` brings it back, or the ♞ button) |

Settings (remembered between visits):

- **Run the engine** – pause or resume. While paused, arrows and the bar are
  removed.
- **Best-move arrows** – draw the engine's move(s) on the board.
- **Evaluation bar** – show the bar next to the board.
- **Arrows only on my turn** – hide the arrows while the bot is thinking.
- **Arrows shown** – 1 to 5 candidate moves. The best one is green; the others
  are dimmer.
- **Search depth** – 1 to 30 (default 16). Higher is stronger and slower.
- **Also run on the /analysis board** – off by default.

The userscript manager's menu has the same toggles.

## Where it runs

Only on `/play/computer`, and on `/analysis` if you turn that setting on. The
script checks the address on every tick, so it stays out of the way in live,
daily and online games.

Chess.com's [Fair Play Policy](https://www.chess.com/legal/fair-play) says the
rules on engines and browser extensions "do not apply to your games that are
not against other users, such as in the game mode versus Chess.com computer
(i.e., non-human, virtual) 'bots'". They do apply to every game against a
person. Do not edit the script to run in those games: accounts are closed for
that.

## How it reads the position

1. **Chess.com's game object.** When the board element exposes one
   (`board.game.getFEN()`), the script uses it, but only while it agrees with
   the pieces on the board.
2. **The piece elements.** Otherwise it follows the game move by move. Every
   change of the board is matched against the legal moves of the previous
   position, so castling rights, en passant and the move counters stay exact.
   Pieces that are still fading out after a capture are recognised and ignored.
3. **The move list.** After a missed update (two moves at once, the tab in the
   background) the move list is replayed from the start to recover the exact
   position. Without a usable move list the script rebuilds a position from
   what is on the board.

Positions the engine would refuse (a board caught mid-animation, for example)
are never sent to it.

## Limits

- Chess.com's board markup is not a published API. The selectors used here
  follow the markup that A.C.A.S. 2.6.1 (December 2026) reads; they were not
  checked against the live site. If the markup changes, the position may be
  misread. Hover over the panel's status line to see the position it is
  analysing.
- The engine is the single-threaded "lite" build, so it is weaker than a full
  Stockfish and its strength depends on the depth you choose.
- The engine needs a `blob:` worker. If the browser or an extension blocks
  that, the panel says `Engine failed`.
- The end-to-end tests run against a stand-in for Chess.com's board markup
  (`test/mock.html`). They have not been run against the live site.

## Tests

```
cd chess-assist/test
npm install
npm run test         # unit checks, then the end-to-end run
npm run test:unit    # position helpers only; no browser, no engine
```

`test:unit` checks the move-list replay, the positions that must never reach
the engine, and the position tracker with pieces that are still fading out.

The end-to-end run drives the real userscript and the real engine in headless
Chromium. The first run downloads the engine into `.cache/`. To use a copy you
already have, set `CBA_ENGINE_DIR` to the folder with
`stockfish-19-lite-single.js` and `stockfish-19-lite-single.wasm`. To use an
installed Chrome or Chromium instead of the bundled one, set `CHROME_PATH`.

It covers:

1. the game-object position source under a strict Content-Security-Policy;
2. DOM-only tracking: en passant, promotion, castling, a 50-ply random game,
   and a missed update;
3. a flipped board, arrow geometry and "arrows only on my turn";
4. pages where the engine must not run;
5. a phone-sized viewport;
6. the settings controls and the hide shortcut;
7. recovery from an engine worker crash.

## Third-party code

- [chess.js](https://github.com/jhlywa/chess.js) 0.10.3, BSD-2-Clause, is
  vendored unmodified at the bottom of `chess-assist.user.js`.
- [Stockfish.js](https://github.com/nmrugg/stockfish.js) 19.0.1, GPL-3.0, is
  loaded from a CDN by the userscript manager as a `@resource`. It is not
  redistributed in this repository.
