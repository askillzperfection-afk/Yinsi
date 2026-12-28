'use strict';
// The daily puzzle and air hockey, without a window: every day's puzzle can be
// solved, and two copies of the table agree over a slow, lossy line.
const vm = require('vm');
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const load = (file, name) => vm.runInThisContext(`(() => { ${/<script id="rules">([\s\S]*?)<\/script>/.exec(fs.readFileSync(path.join(__dirname, '../src/apps', file), 'utf8'))[1]}; return ${name}; })()`);
const Puzzle = load('puzzle.html', 'Puzzle');
const Hockey = load('hockey.html', 'Hockey');
const copy = (x) => JSON.parse(JSON.stringify(x));

// ---------- puzzle ----------
{
  let slowest = 0;
  const seen = new Set();
  let day = '2026-12-21';
  let filled = 0;
  for (let i = 0; i < 1000; i++) {
    const t = performance.now();
    const p = Puzzle.of(day);
    slowest = Math.max(slowest, performance.now() - t);
    assert(p, `no puzzle for ${day}`);
    assert.deepStrictEqual(copy(Puzzle.solve(p.clues).grid), copy(p.grid), day);
    seen.add(p.grid.join(''));
    filled += p.grid.reduce((a, b) => a + b, 0);
    day = Puzzle.before(day, -1);
  }
  assert.strictEqual(seen.size, 1000);
  assert(slowest < 400, `slowest ${slowest}`);
  console.log(`PASS  puzzle: 1000 days, all different and solvable without guessing (${Math.round(filled / 1000)} squares, slowest ${Math.round(slowest)} ms)`);

  const at = Date.parse('2026-12-21T18:00:00Z');
  const g = Puzzle.of('2026-12-21').grid;
  const on = g.flatMap((v, i) => (v ? [i] : []));
  let s = copy(Puzzle.own.initial);
  const act = (a, more) => { const d = copy(s); Puzzle.own.reduce(d, { day: '2026-12-21', ...a }, { by: 'p2', at, ...more }); s = d; };
  act({ t: 'set', cells: on.slice(1), v: 1 });
  assert.throws(() => act({ t: 'set', cells: [100], v: 1 }), /square/);
  assert.throws(() => act({ t: 'set', cells: [1], v: 1, day: '2026-12-25' }), /today/);
  act({ t: 'set', cells: g.flatMap((v, i) => (v ? [] : [i])), v: 2 }, { at: at + 3_600_000 });
  assert.strictEqual(s.boards['2026-12-21'].ms, 60_000);
  act({ t: 'set', cells: [on[0]], v: 1 }, { at: at + 3_610_000 });
  assert.deepStrictEqual([s.boards['2026-12-21'].done, s.boards['2026-12-21'].ms, s.solved['2026-12-21']], [true, 70_000, 1]);
  assert.throws(() => act({ t: 'set', cells: [0], v: 0 }), /solved/);
  assert.strictEqual(Puzzle.streak({ '2026-12-20': 1, '2026-12-19': 1, '2026-12-17': 1 }, '2026-12-21'), 2);
  assert.strictEqual(Puzzle.streak({ '2027-01-01': 1, '2026-12-31': 1 }, '2027-01-01'), 2);
  console.log('PASS  puzzle: filling, time, finishing and streaks');

  // Two people far apart get the same puzzle at the same moment, whatever their clocks call the day.
  const zone = process.env.TZ;
  const inZone = (tz, f) => { process.env.TZ = tz; try { return f(); } finally { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; } };
  const zones = ['America/New_York', 'Europe/Sofia', 'Pacific/Auckland', 'Pacific/Honolulu'];
  const moment = Date.parse('2026-12-25T23:18:00Z');
  assert.deepStrictEqual(zones.slice(0, 2).map((z) => inZone(z, () => new Date(moment).getDate())), [25, 26]); // the zones really apply here
  for (const [when, want] of [['2026-12-25T23:18:00Z', '2026-12-25'], ['2026-12-25T23:59:59Z', '2026-12-25'], ['2026-12-26T00:00:00Z', '2026-12-26'], ['2026-07-01T11:30:00Z', '2026-07-01']]) {
    for (const z of zones) assert.strictEqual(inZone(z, () => Puzzle.dayOf(new Date(when))), want, `${when} in ${z}`);
  }
  assert.strictEqual(Puzzle.endOf('2026-12-25'), Date.parse('2026-12-26T00:00:00Z'));
  assert.strictEqual(Puzzle.endOf('2026-12-31'), Date.parse('2027-01-01T00:00:00Z'));
  console.log('PASS  puzzle: the same one at the same moment in every time zone');
}

// ---------- hockey ----------
let seed = 11;
const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
const DT = 1 / 240;
/** A player who chases the puck on their own half (left) and shoots. */
const chase = (k, p, t) => (k.x < Hockey.W / 2 && k.x > p.x - 2 ? { x: k.x + 6, y: k.y + Math.sin(t * 3) * 3 } : k.x < Hockey.W / 2 ? { x: 0, y: k.y > 55 ? k.y - 20 : k.y + 20 } : { x: 24, y: 55 + (k.y - 55) * .5 });
for (const [lag, loss] of [[0.002, 0], [0.04, 0.05], [0.15, 0.2]]) {
  const sides = [true, false].map((first) => ({ rink: Hockey.rink(first), p: { x: 30, y: 55, vx: 0, vy: 0 }, goals: 0, inbox: [], handed: 0 }));
  let both = 0;
  let none = 0;
  let t = 0;
  const SECONDS = 600;
  for (let n = 0; n < SECONDS * 240; n++) {
    t += DT;
    sides.forEach((s, i) => {
      Hockey.movePaddle(s.p, chase(s.rink.puck, s.p, t + i), DT, false, 160);
      const r = s.rink.run(s.p, DT);
      if (r.goal) s.goals++;
      if (r.handed) s.handed++;
      while (s.inbox.length && s.inbox[0].at <= t) assert(s.rink.take(copy(s.inbox.shift().m)));
      if (n % 6 === i && random() >= loss) sides[1 - i].inbox.push({ at: t + lag, m: s.rink.packet(s.p) });
      const k = s.rink.puck;
      assert(Number.isFinite(k.x + k.y + k.vx + k.vy) && k.y >= Hockey.R - 1e-6 && k.y <= Hockey.H - Hockey.R + 1e-6 && Math.hypot(k.vx, k.vy) <= Hockey.MAX + 0.1, JSON.stringify(k));
    });
    if (sides[0].rink.mine && sides[1].rink.mine) both++;
    if (!sides[0].rink.mine && !sides[1].rink.mine) none++;
  }
  assert.strictEqual(both, 0, 'both sides decided the puck at once');
  assert(sides.every((s) => s.handed > 60 && s.goals > 0), JSON.stringify(sides.map((s) => [s.handed, s.goals])));
  assert(none / (SECONDS * 240) < .35, `nobody had the puck ${none}`);
  console.log(`PASS  hockey: 10 minutes at ${lag * 1000} ms and ${loss * 100}% lost: ${sides.map((s) => s.goals).join(' and ')} goals, never two deciders`);
}
{
  const r = Hockey.rink(false);
  for (const bad of [null, 1, {}, { n: -1, k: [0, 0, 0, 0], p: [0, 0] }, { n: 9, k: [0, 0, 0, null], p: [0, 0] }, { n: 9, k: [1e9, 0, 0, 0], p: [0, 0] }, { n: 1.5, k: [0, 0, 0, 0], p: [0, 0] }]) assert.strictEqual(r.take(bad), null);
  assert.strictEqual(r.n, 0);
  // The computer against the same middling player: easy to beat on Easy, hard on Hard, and never a standstill.
  const rate = [1, 2, 3].map((level) => {
    const me = { x: 30, y: 55, vx: 0, vy: 0 }; const foe = { x: 175, y: 55, vx: 0, vy: 0 };
    let k = Hockey.serve(); const goals = [0, 0]; let still = 0; let rescues = 0; let cross = 0; let side = false;
    for (let n = 0; n < 1800 * 240; n++) {
      const t = n * DT;
      const sway = (Math.sin(t * 2.1) + Math.sin(t * .9)) * 6;
      let to = { x: 22, y: 55 + (k.y - 55) * .5 + sway };
      if (k.x < 99 && k.vx > -90) to = me.x > k.x - 3 ? { x: 9, y: k.y + (k.y > 55 ? -18 : 18) } : { x: k.x + 6, y: k.y + (k.y - 55) * .1 + sway * .2 };
      Hockey.movePaddle(me, to, DT, false, k.x < 99 && k.vx > -90 ? 230 : 135);
      const c = Hockey.computer(k, foe, level, t);
      Hockey.movePaddle(foe, c, DT, true, c.max);
      const g = Hockey.step(k, [me, foe], DT).goal;
      if ((k.x > 100) !== side) { side = !side; cross++; }
      still = Math.hypot(k.vx, k.vy) < 6 && k.x > 100 ? still + DT : 0;
      if (still > 2.5) { k = Hockey.serve(); still = 0; rescues++; }
      if (g) { goals[g === 'right' ? 0 : 1]++; k = Hockey.serve(); if (g === 'right') k.x = 140; }
    }
    return { level, me: goals[0], cpu: goals[1], rescues, cross };
  });
  const share = rate.map((x) => x.cpu / (x.cpu + x.me));
  console.log(`      computer, 30 minutes each: ${rate.map((x) => `level ${x.level} scores ${x.cpu}, lets in ${x.me} (${x.cross} crossings, ${x.rescues} rescues)`).join('; ')}`);
  assert(share[0] < .45 && share[1] > share[0] && share[2] > share[1] && share[2] > .6, String(share));
  assert(rate.every((x) => x.me + x.cpu >= 20 && x.cross > 1500 && x.rescues < 5), 'play stalls');
  let s = copy(Hockey.us.initial);
  for (let i = 0; i < 7; i++) Hockey.us.reduce(s, { t: 'goal' }, { by: 'p1' });
  assert.deepStrictEqual(s, { score: { p1: 0, p2: 7 }, over: 'p2', wins: { p1: 0, p2: 1 } });
  assert.throws(() => Hockey.us.reduce(s, { t: 'goal' }, { by: 'p1' }), /over/);
  Hockey.us.reduce(s, { t: 'again' }, { by: 'p2' });
  assert.strictEqual(s.over, '');
  console.log('PASS  hockey: bad packets ignored, levels differ, scoring');
}
