'use strict';
// Chess rules against published move counts (perft), plus endings and full games.
// The players look at the clock every so many positions. Here each look is one
// millisecond, about what it is on a quick computer: so they always get the same
// amount of thinking, however busy this one is.
let clock = 0;
Date.now = () => ++clock;
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const html = fs.readFileSync(path.join(__dirname, '../src/apps/chess.html'), 'utf8');
const rules = `${fs.readFileSync(path.join(__dirname, '../src/apps/chess-rules.js'), 'utf8')}\n${/<script id="rules">([\s\S]*?)<\/script>/.exec(html)[1]}`;
const engine = fs.readFileSync(path.join(__dirname, '../src/apps/chess-engine.js'), 'utf8');
const { Chess, Match, ChessEngine } = vm.runInThisContext(`(() => { ${rules}; ${engine}; return { Chess, Match, ChessEngine }; })()`);
const perft = (p, d) => { const l = Chess.legal(p); return d === 1 ? l.length : l.reduce((n, m) => n + perft(Chess.play(p, m), d - 1), 0); };

for (const [fen, ...want] of [
  ['rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 20, 400, 8902],
  ['r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1', 48, 2039, 97862],
  ['8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', 14, 191, 2812, 43238],
  ['r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1', 6, 264, 9467],
  ['rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8', 44, 1486, 62379],
  ['r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10', 46, 2079, 89890],
]) {
  assert.strictEqual(Chess.fen(Chess.fromFen(fen)), fen);
  want.forEach((n, i) => {
    assert.strictEqual(perft(Chess.fromFen(fen), i + 1), n, `${fen} at depth ${i + 1}`);
    assert.strictEqual(ChessEngine.engine().count(fen, i + 1), n, `the engine: ${fen} at depth ${i + 1}`);
  });
}
console.log('PASS  chess: move counts match the published ones in six positions');

const run = (rulesFor, list) => { let s = JSON.parse(JSON.stringify(rulesFor.initial)); for (const [by, a, more] of list) rulesFor.reduce(s, a, { by, ai: false, random: () => 0, ...more }); return s; };
const san = (s, t) => { const p = s.game.pos; const l = Chess.legal(p); const m = l.find((x) => Chess.san(p, x, l) === t); assert(m, `no ${t} in ${l.map((x) => Chess.san(p, x, l))}`); return Chess.text(m); };
const game = (text) => { const s = run(Match.together, [['p2', { t: 'start' }]]); text.split(' ').forEach((t, i) => Match.together.reduce(s, { t: 'move', m: san(s, t) }, { by: i % 2 ? 'p2' : 'p1' })); return s; };
let s = game('e4 e5 Bc4 Nc6 Qh5 Nf6 Qxf7#');
assert.deepStrictEqual([s.game.over, s.wins.p1], [{ win: 'w', why: 'Checkmate' }, 1]);
s = game('Nf3 Nf6 Ng1 Ng8 Nf3 Nf6 Ng1 Ng8');
assert.strictEqual(s.game.over.why, 'The same position three times');
s = game('e4 a6 e5 d5 exd6 Nf6 dxc7 Nd5 cxb8=N Rxb8');
assert(s.game.pos.b.startsWith('.rbqkb.r') && !s.game.over);
s = game('e4 e5');
assert.throws(() => Match.together.reduce(s, { t: 'move', m: 'g1f3' }, { by: 'p2' }), /your turn/);
assert.throws(() => Match.together.reduce(s, { t: 'move', m: 'e4e6' }, { by: 'p1' }), /legal/);
assert.throws(() => Match.together.reduce(s, { t: 'start' }, { by: 'p1', random: () => 0 }), /going on/);
assert.strictEqual(Chess.ending(Chess.fromFen('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1')).why, 'Stalemate');
assert.strictEqual(Chess.ending(Chess.fromFen('7k/8/6K1/8/8/3B4/8/8 b - - 0 1')).why, 'Not enough pieces left');
assert.strictEqual(Chess.ending(Chess.fromFen('7k/8/6K1/8/8/3R4/8/8 b - - 100 90')).why, 'Fifty moves without progress');
// Alone: only your AI plays its side, and taking back works with a disambiguated move in the list.
s = run(Match.alone, [['p1', { t: 'start', foe: 'ai', white: true }], ['p1', { t: 'move', m: 'g1f3' }]]);
assert.throws(() => Match.alone.reduce(s, { t: 'move', m: 'e7e5' }, { by: 'p1', ai: false }), /your turn/);
Match.alone.reduce(s, { t: 'move', m: 'e7e5', say: 'Hi' }, { by: 'p1', ai: true });
for (const [m, ai] of [['d2d3', false], ['d7d5', true], ['b1d2', false], ['a7a6', true]]) Match.alone.reduce(s, { t: 'move', m }, { by: 'p1', ai });
Match.alone.reduce(s, { t: 'back' }, { by: 'p1' });
assert.deepStrictEqual(s.game.sans, ['Nf3', 'e5', 'd3', 'd5']);
// Looking back: the board after each move, with what your AI said by then.
const steps = Match.look(s.game);
assert.deepStrictEqual([steps.length, steps[1].say, steps[2].say, steps[4].say], [5, '', 'Hi', 'Hi']);
assert.strictEqual(Chess.fen(steps[4].pos), Chess.fen(s.game.pos));
assert.deepStrictEqual(steps[4].last, s.game.last);
console.log('PASS  chess: endings, promotion, en passant, turns and taking back');

// The computer finds mate in one, takes a free queen, and plays legal games to an end.
assert.strictEqual(Chess.text(Chess.think(Chess.fromFen('6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1'), { ms: 900, depth: 4 })), 'a1a8');
assert.strictEqual(Chess.text(Chess.think(Chess.fromFen('4k3/8/8/3q4/4P3/8/8/4K3 w - - 0 1'), { ms: 900, depth: 4 })), 'e4d5');
let seed = 7;
const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
for (let n = 0; n < 4; n++) {
  s = run(Match.alone, [['p1', { t: 'start', foe: 'cpu', white: true }]]);
  while (!s.game.over && s.game.sans.length < 400) {
    const cpu = !s.game.pos.w;
    const l = Chess.legal(s.game.pos);
    const m = cpu ? Chess.think(s.game.pos, { ms: 25, depth: 2, random, seen: s.game.seen }) : l[Math.floor(random() * l.length)];
    Match.alone.reduce(s, { t: 'move', m: Chess.text(m), cpu }, { by: 'p1' });
  }
  assert(s.game.over && s.game.over.win === 'b', `game ${n}: ${JSON.stringify(s.game.over)} after ${s.game.sans.length}`);
}
console.log('PASS  chess: the computer finds mate, takes what is free and beats random play');

// The stronger player: runs as text in the sealed process, never leaves the game without a move.
(async () => {
  const asText = async (code, inputs) => { assert(code.length <= 20000, 'too long for the runner'); const solve = new Function(`${code}\n;return solve`)(); return inputs.map((x) => ({ value: solve(x) })); };
  const at = async (fen, o, run = asText) => Chess.text(await ChessEngine.pick(run, Chess.fromFen(fen), { ms: 300, random, ...o }));
  assert.strictEqual(await at('6k1/5ppp/8/8/8/8/8/R3K3 w - - 0 1'), 'a1a8');
  assert.strictEqual(await at('4k3/8/8/3q4/4P3/8/8/4K3 w - - 0 1'), 'e4d5');
  assert.strictEqual(await at('7k/P7/8/8/8/8/8/K7 w - - 0 1'), 'a7a8q');
  for (const broken of [async () => { throw new Error('gone'); }, async () => [{ error: 'late' }], async () => [{ value: { move: 'a1a1' } }], async () => [{ value: null }]]) assert.strictEqual(await at('4k3/8/8/3q4/4P3/8/8/4K3 w - - 0 1', {}, broken), 'e4d5');
  // Clearly ahead, it doesn't walk into the same position a third time.
  const pos = Chess.fromFen('7k/8/8/8/8/8/8/KQ6 w - - 0 1');
  const first = await at(Chess.fen(pos), { luck: 1 });
  assert.notStrictEqual(await at(Chess.fen(pos), { seen: { [Chess.key(Chess.play(pos, Chess.parse(pos, first)))]: 2 } }), first);
  let won = 0;
  await Promise.all([0, 1, 2, 3].map(async (n) => {
    let p = Chess.START; let end = null;
    for (let i = 0; i < 160 && !end; i++) { const mine = p.w === (n % 2 === 0); p = Chess.play(p, mine ? await ChessEngine.pick(asText, p, { ms: 60, random }) : Chess.think(p, { ms: 60, depth: 7, random })); end = Chess.ending(p); }
    won += end && end.win ? ((end.win === 'w') === (n % 2 === 0) ? 1 : 0) : .5;
  }));
  assert(won >= 3, `won ${won} of 4`);
  console.log(`PASS  chess: the stronger player keeps to the rules, always has a move, and won ${won} of 4 against the simple one`);
})().catch((e) => { console.error(e); process.exit(1); });
