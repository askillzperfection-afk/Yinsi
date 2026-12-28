'use strict';
// AI Arena without a window: the tasks and their rivals' code, the word table,
// the referee, and whole contests with a scripted AI that answers in words.
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const src = ['chess-rules.js', 'chess-engine.js', 'arena-tasks.js', 'arena-rules.js'].map((f) => fs.readFileSync(path.join(__dirname, '../src/apps', f), 'utf8')).join('\n');
const { Chess, Tasks, Arena } = vm.runInThisContext(`(() => { ${src}; return { Chess, Tasks, Arena }; })()`);
const copy = (x) => JSON.parse(JSON.stringify(x));
const make = (text) => { let h = 7; for (const c of text) h = (h * 31 + c.charCodeAt(0)) % 2147483647; return () => { h = (h * 16807) % 2147483647; return h / 2147483647; }; };
const random = make('arena');
const runner = (code, inputs) => { let solve; try { solve = new Function(`${code}\n;return solve`)(); } catch (e) { return inputs.map(() => ({ error: String(e) })); } return inputs.map((x) => { try { return { value: copy(solve(copy(x)) ?? null) }; } catch (e) { return { error: String(e) }; } }); };
const run = async (code, inputs) => { assert(code.length <= 20000, 'too long for the runner'); const r = runner(code, inputs); assert(!r[0].error, r[0].error); return r; };
const passes = (code, inputs, want) => runner(code, inputs).filter((r, i) => 'value' in r && JSON.stringify(r.value) === JSON.stringify(copy(want[i] ?? null))).length;

for (const t of Tasks.list) {
  assert(t.tight.length < t.plain.length * .75 && t.plain.length < 1000, t.id);
  for (let n = 0; n < 60; n++) {
    const inputs = copy(t.gen(make(`${t.id} ${n}`)));
    assert.strictEqual(inputs.length, 10, t.id);
    const want = inputs.map((x) => t.ref(copy(x)));
    assert.strictEqual(passes(t.plain, inputs, want), 10, `${t.id} plain ${n}`);
    assert.strictEqual(passes(t.tight, inputs, want), 10, `${t.id} tight ${n} ${JSON.stringify(inputs)}`);
    const w = passes(t.weak, inputs, want);
    assert(w > 0 && w < 10, `${t.id} weak passes ${w}`);
  }
}
console.log(`PASS  arena: ${Tasks.list.length} tasks, their right answers, and weak, plain and tight rivals behave as they should`);

const facts = Object.entries(Arena.FACTS).map(([w, f]) => [w, f.join()]);
assert.strictEqual(new Set(facts.map((x) => x[1])).size, facts.length, 'two words can\'t be told apart');
assert(Arena.QUESTIONS.every((_, q) => facts.some(([w]) => Arena.holds(w, q))));
console.log(`PASS  arena: ${facts.length} words, no two alike`);

let ids = 0;
const world = (rules) => {
  let s = copy(rules.initial);
  const act = (a, more = {}) => { const d = copy(s); rules.reduce(d, copy(a), { by: 'p1', ai: false, id: `e${++ids}`, at: 1, random: make(`r${ids}`), ...more }); s = d; return s; };
  return { act, get s() { return s; }, get m() { return s.match; } };
};
/** An AI in words: reads only the text it is asked. */
const mind = (text, skill = 1) => {
  if (text.includes('playing chess')) { const p = Chess.fromFen(/FEN\): (.+)/.exec(text)[1]); const l = Chess.legal(p); return `${Chess.san(p, skill ? Chess.think(p, { ms: 40, depth: 2, random }) : l[Math.floor(random() * l.length)], l)}\nThought: This looks right.`; }
  if (text.includes('code duel')) { const t = Tasks.list.find((x) => text.includes(x.title)); return text.includes('So far:') ? 'KEEP' : `Here it is:\n\`\`\`js\n${skill ? t.tight : t.weak}\n\`\`\`\n**Thought:** Short and sweet.`; }
  if (text.includes('Secret word')) {
    const board = /The board: (.+)/.exec(text)[1].split(', ');
    if (!text.includes('Your secret word')) return `Hide: ${board[Math.floor(random() * board.length)]}`;
    const secret = /Your secret word: (.+)/.exec(text)[1];
    let open = board;
    const knows = (q) => Arena.QUESTIONS.findIndex((x) => x === q);
    for (const [, q, a] of text.matchAll(/^You asked: (.+\?) (yes|no)$/gm)) open = open.filter((w) => Arena.holds(w, knows(q)) === (a === 'yes'));
    for (const [, g] of text.matchAll(/^You guessed (.+): wrong$/gm)) open = open.filter((w) => w !== g);
    const asked = [...text.matchAll(/^They asked: (.+\?)$/gm)].pop();
    const reply = text.includes('Answer: yes, no') ? `Answer: ${Arena.holds(secret, knows(asked[1])) ? 'yes' : 'no'}\n` : '';
    if (open.length === 1 || text.includes('last chance')) return `${reply}Guess: ${open[0]}\nThought: It has to be that.`;
    const q = Arena.QUESTIONS.map((_, i) => i).sort((a, b) => Math.abs(open.filter((w) => Arena.holds(w, a)).length * 2 - open.length) - Math.abs(open.filter((w) => Arena.holds(w, b)).length * 2 - open.length))[0];
    return `${reply}Ask: ${text.includes('number of a question') ? q + 1 : Arena.QUESTIONS[q]}\nThought: Half of them go.`;
  }
  return `I argue ${/You argue (\w+)/.exec(text)[1]} because it is the better side, as anyone can see for themselves.`;
};
/** Looking back: the last step is how it ended, and every step has one move more. */
const lookBack = (m) => {
  const steps = Arena.look(m);
  assert.strictEqual(steps.length, m.trail.length + 1);
  const bare = ({ trail, start, by, fouls, refused, whispers, votes, over, ...x }) => x;
  assert.deepStrictEqual(copy(bare(steps[steps.length - 1])), copy(bare(m)));
  steps.forEach((x, i) => assert.strictEqual(x.steps[0] + x.steps[1], i));
  return steps;
};
/** What the app does for a seat with an AI. */
const answer = (w, seat, said, more = {}) => {
  try {
    const { v, say } = Arena.read(w.m, seat, said);
    if (w.m.contest === 'duel' && v.code) { const t = Arena.tests(w.m, make); v.pass = passes(v.code, t.inputs, t.want); }
    w.act({ t: 'move', seat, v, say, id: w.m.id }, { ai: true, ...more });
  } catch (e) { w.act({ t: 'foul', seat, why: e.message, id: w.m.id }, { ai: true, ...more }); return e.message; }
  return '';
};
const bot = (w) => { const v = Arena.rival(w.m, 1, random); if (w.m.contest === 'duel') { const t = Arena.tests(w.m, make); v.pass = passes(v.code, t.inputs, t.want); } w.act({ t: 'move', seat: 1, v, bot: true }); if (w.m.contest === 'duel' && Arena.turns(w.m).includes(1) && w.m.subs[1].length) w.act({ t: 'move', seat: 1, v: { keep: true }, bot: true }); };
const play = (contest, rung, skill) => {
  const w = world(Arena.solo);
  w.act({ t: 'start', contest, foe: 'bot', rung: 1 });
  w.m.rung = rung;
  let asks = 0;
  for (let n = 0; !w.m.over; n++) {
    assert(n < 400, 'never ends');
    const s = Arena.turns(w.m)[0];
    if (s === 0) { asks++; const e = answer(w, 0, mind(Arena.prompt(w.m, 0, { make }), skill)); assert.strictEqual(e, '', e); } else bot(w);
  }
  lookBack(w.m);
  return { ...w.m.over, asks, w };
};
(async () => {
  const t0 = Date.now();
  const say = [];
  for (const [contest, games] of [['duel', 24], ['secret', 60]]) {
    const wins = [1, 3, 6].map((rung) => { let n = 0; let asks = 0; for (let i = 0; i < games; i++) { const r = play(contest, rung, 1); n += r.win === 0 ? 1 : r.win < 0 ? .5 : 0; asks += r.asks; } return [n / games, asks / games]; });
    say.push(`${contest} ${wins.map(([a, b]) => `${Math.round(a * 100)}% (${b.toFixed(1)} answers)`).join(', ')}`);
    assert(wins[0][0] > wins[2][0], `${contest}: the ladder doesn't get harder: ${wins}`);
  }
  // Chess rivals against each other: each step up should win.
  const steps = await Promise.all([[1, 3], [3, 4], [4, 5]].map(async ([a, b]) => { let n = 0; for (let g = 0; g < 4; g++) { let m = { contest: 'chess', pos: Chess.START, seen: {}, sans: 0 }; let end = null; while (!end && m.sans < 80) { m.rung = m.pos.w === (g % 2 === 0) ? b : a; m.pos = Chess.play(m.pos, Chess.parse(m.pos, await Arena.rival(m, 1, random, run))); m.sans++; end = Chess.ending(m.pos); } const lead = Arena.lead({ ...m, white: g % 2 === 0 ? 0 : 1 }); n += end && end.win ? ((end.win === 'w') === (g % 2 === 0) ? 1 : 0) : lead >= 3 ? 1 : lead <= -3 ? 0 : .5; } return n; }));
  assert(steps.every((n) => n >= 2.5), `chess steps ${steps}`);
  const c = play('chess', 1, 1);
  assert(c.win === 0, JSON.stringify(c.why));
  assert.deepStrictEqual(c.w.s.ladder.chess.won, 1);
  console.log(`      against rivals 1, 3 and 6: ${say.join('; ')}; chess steps ${steps.join(', ')} of 4; ${c.asks} answers in a chess game (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  console.log('PASS  arena: whole contests in words, and rivals that get harder');
})().catch((e) => { console.error(e); process.exit(1); });
{
  const w = world(Arena.solo);
  assert.throws(() => w.act({ t: 'start', contest: 'chess', foe: 'bot', rung: 2 }), /one before/);
  w.act({ t: 'start', contest: 'chess', foe: 'bot' });
  if (w.m.white === 1) bot(w);
  assert.throws(() => w.act({ t: 'move', seat: 0, v: 'e4' }), /turn/, 'a person moved for the AI');
  assert.throws(() => w.act({ t: 'move', seat: 1, v: 'e4', bot: true }), /turn/);
  assert(answer(w, 0, 'Knight somewhere').includes('legal'));
  assert(Arena.prompt(w.m, 0, { wrong: 'x', book: 'Castle early.', whisper: 'Watch f7' }).includes('Castle early.'));
  answer(w, 0, '');
  assert(Arena.prompt(w.m, 0, { wrong: 'x' }).includes('One more like that'));
  const legal = Chess.legal(w.m.pos);
  assert.strictEqual(answer(w, 0, `1. **${Chess.san(w.m.pos, legal[0])}**`), '');
  assert.strictEqual(w.m.fouls[0], 0);
  bot(w);
  for (let i = 0; i < 3; i++) w.act({ t: 'whisper', seat: 0 });
  assert.throws(() => w.act({ t: 'whisper', seat: 0 }), /left/);
  for (let i = 0; i < 3; i++) answer(w, 0, 'Zz9');
  assert.deepStrictEqual([w.m.over.win, w.s.ladder.chess.lost], [1, 1]);
  assert.throws(() => w.act({ t: 'move', seat: 0, v: 'e4' }, { ai: true }), /over/);
  w.act({ t: 'start', contest: 'chess', foe: 'bot' }); w.act({ t: 'stop' });
  assert.strictEqual(w.s.ladder.chess.lost, 1, 'stopping counted');
  // Debate: a topic, six speeches, and a verdict only a person can give.
  assert.throws(() => w.act({ t: 'start', contest: 'debate', foe: 'self', topic: ' ' }), /topic/);
  w.act({ t: 'start', contest: 'debate', foe: 'self', topic: 'Tea is better than coffee' });
  assert(answer(w, Arena.turns(w.m)[0], 'word '.repeat(200)).includes('200 words'));
  while (Arena.turns(w.m).length) { const s = Arena.turns(w.m)[0]; assert.strictEqual(answer(w, s, mind(Arena.prompt(w.m, s))), ''); }
  assert(Arena.judging(w.m));
  assert.throws(() => w.act({ t: 'judge', v: 1 }, { ai: true }), /judge/);
  w.act({ t: 'judge', v: 1 });
  assert.strictEqual(w.m.over.win, 1);
  assert.deepStrictEqual(lookBack(w.m).map((x) => x.said.length), [0, 1, 2, 3, 4, 5, 6]);
  assert(Arena.lesson(w.m, 0).includes('You lost'));
  console.log('PASS  arena: only the right side moves, refused answers, whispers, ladder and verdicts');
}
{
  // Together: each computer moves only its own AI; free questions in Secret word.
  for (let g = 0; g < 12; g++) {
    const w = world(Arena.together);
    w.act({ t: 'start', contest: 'secret' }, { by: 'p2' });
    assert(w.m.free);
    for (let n = 0; !w.m.over; n++) {
      assert(n < 100);
      const s = Arena.turns(w.m)[0];
      const by = s ? 'p2' : 'p1';
      assert.throws(() => w.act({ t: 'move', seat: s, v: { hide: w.m.words[0] } }, { ai: true, by: s ? 'p1' : 'p2' }), /turn/);
      assert.strictEqual(answer(w, s, mind(Arena.prompt(w.m, s)), { by }), '');
    }
    lookBack(w.m);
    assert.strictEqual(w.s.wins.secret.reduce((a, b) => a + b), 1);
  }
  const w = world(Arena.together);
  w.act({ t: 'start', contest: 'duel' });
  answer(w, 1, mind(Arena.prompt(w.m, 1, { make }), 0), { by: 'p2' });
  answer(w, 0, mind(Arena.prompt(w.m, 0, { make })), { by: 'p1' });
  answer(w, 0, 'keep', { by: 'p1' }); answer(w, 1, 'Keep.', { by: 'p2' });
  assert.deepStrictEqual([w.m.score, w.m.round], [[1, 0], 1]);
  assert.deepStrictEqual(lookBack(w.m).map((x) => [x.subs[0].length, x.subs[1].length, x.rounds.length]), [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 1, 0], [0, 0, 1]]);
  w.act({ t: 'stop' }, { by: 'p2' });
  assert.strictEqual(w.s.wins.duel, undefined);
  w.act({ t: 'start', contest: 'debate', topic: 'Cats' });
  while (Arena.turns(w.m).length) { const s = Arena.turns(w.m)[0]; answer(w, s, mind(Arena.prompt(w.m, s)), { by: s ? 'p2' : 'p1' }); }
  w.act({ t: 'judge', v: 0 }); assert(!w.m.over); w.act({ t: 'judge', v: 1 }, { by: 'p2' });
  assert.strictEqual(w.m.over.win, -1);
  console.log('PASS  arena: AI against AI, each computer moving only its own');
}
