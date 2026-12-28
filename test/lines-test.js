'use strict';
// How fast the internet stream (rudp.js) is over lines of every kind. The lines
// are made up and the clock is too: minutes on the line pass in a moment, and
// every run is the same as the last.
//   node test/lines-test.js                  the checks
//   node test/lines-test.js other-rudp.js    how another version does, beside ours
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const OURS = path.join(__dirname, '..', 'src', 'core', 'rudp.js');
const MSS = 1150;
const HEADERS = 69; // of each packet on the wire: ours, UDP and IP

// kbit: speed. ms: there and back. holds: packets that can wait. loss: part that
// gets lost. wobble: up to this many ms later (mixed: also out of order).
// pauses: [on average after this many ms, for up to so many], then all at once.
const LINES = {
  phone: { kbit: 2200, ms: 57, holds: 80, loss: 0.01, pauses: [200, 500], mb: 3 }, // measured over a phone's Bluetooth hotspot
  filled: { kbit: 400, ms: 60, holds: 110, loss: 0.005, mb: 3 }, // the same phone a few hours later: it takes in seconds' worth of packets
  mobile: { kbit: 20_000, ms: 50, holds: 300, loss: 0.001, wobble: 20, pauses: [1500, 150], mb: 20 },
  weak: { kbit: 3000, ms: 80, holds: 100, loss: 0.02, wobble: 30, pauses: [800, 200], mb: 5 },
  noisy: { kbit: 100_000, ms: 20, holds: 250, loss: 0.005, wobble: 3, mb: 20 },
  mixed: { kbit: 50_000, ms: 30, holds: 200, loss: 0.001, wobble: 12, mixed: true, mb: 20 },
  dsl: { kbit: 16_000, ms: 35, holds: 60, loss: 0, mb: 15 },
  deep: { kbit: 20_000, ms: 30, holds: 700, loss: 0, mb: 15 },
  cable: { kbit: 100_000, ms: 20, holds: 250, loss: 0, mb: 30 },
  far: { kbit: 100_000, ms: 150, holds: 1000, loss: 0.0002, mb: 40 },
  fibre: { kbit: 500_000, ms: 10, holds: 500, loss: 0, mb: 40 },
};
/** What a line can carry, in kbit/s of content. */
const can = ({ kbit, pauses }) => kbit * (MSS / (MSS + HEADERS)) * (pauses ? pauses[0] / (pauses[0] + pauses[1] / 2) : 1);

class Clock {
  constructor() { this.t = 1e6; this.heap = []; this.n = 0; }

  before(a, b) { return a.t < b.t || (a.t === b.t && a.n < b.n); }

  at(t, run) {
    const e = { t, n: this.n++, run };
    const h = this.heap;
    let i = h.push(e) - 1;
    for (let up; i > 0 && this.before(e, h[up = (i - 1) >> 1]); i = up) h[i] = h[up];
    h[i] = e;
    return e;
  }

  next() {
    const h = this.heap;
    const first = h[0];
    const e = h.pop();
    if (h.length) {
      let i = 0;
      for (let c; (c = 2 * i + 1) < h.length; i = c) {
        if (c + 1 < h.length && this.before(h[c + 1], h[c])) c++;
        if (this.before(e, h[c])) break;
        h[i] = h[c];
      }
      h[i] = e;
    }
    this.t = Math.max(this.t, first.t);
    return first;
  }
}

/** The stream's own code, living by this clock. Windows' timers only go off every 15.6 ms. */
function load(file, clock) {
  const due = (ms) => Math.ceil((clock.t + Math.max(1, ms)) / 15.6) * 15.6;
  const stop = (o) => { if (o) o.run = null; };
  const every = (f, ms) => {
    const o = { run: true };
    const go = () => { if (o.run) { f(); clock.at(due(ms), go); } };
    clock.at(due(ms), go);
    return o;
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', fs.readFileSync(file, 'utf8'))(
    require, mod, { now: () => Math.floor(clock.t) }, { now: () => clock.t },
    (f, ms) => clock.at(due(ms), f), stop, every, stop, (f) => clock.at(clock.t + 0.03, f),
  );
  return mod.exports.RudpStream;
}

const dice = (seed) => () => { // always the same numbers for the same seed
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Streams over one line, the second one 3 s later. Ends after `secs`, or when the first has carried all. */
async function run(files, name, seed, secs = 600) {
  const line = LINES[name];
  const clock = new Clock();
  const start = clock.t;
  const random = dice(seed * 7919 + name.length);
  let pauseAt = line.pauses ? clock.t + random() * line.pauses[0] * 2 : Infinity;
  let goesOn = 0;
  const afterPause = (t) => {
    while (t >= pauseAt) {
      goesOn = pauseAt + random() * line.pauses[1];
      pauseAt = goesOn + random() * line.pauses[0] * 2;
    }
    return Math.max(t, goesOn);
  };
  let waited = 0;
  let packets = 0;
  const way = () => ({ free: 0, last: 0, here: 0 });
  const [there, back] = [way(), way()];
  const wire = (w, to) => (pkt) => {
    const p = Buffer.from(pkt);
    if (w.here >= line.holds) return;
    w.here++;
    w.free = afterPause(Math.max(clock.t, w.free)) + (p.length + HEADERS - 7) * 8 / line.kbit;
    waited += w.free - clock.t;
    packets++;
    clock.at(w.free, () => { w.here--; });
    if (random() < line.loss) return;
    let at = w.free + line.ms / 2 + random() * (line.wobble || 0);
    if (!line.mixed) at = w.last = Math.max(at, w.last + 0.001);
    clock.at(at, () => { if (!to().destroyed) to().input(p); });
  };
  const size = line.mb * 1e6;
  const all = files.map((file, i) => {
    const RudpStream = load(file, clock);
    const s = { got: 0, from: 0, sent: 0 };
    s.a = new RudpStream({ send: wire(there, () => s.b) });
    s.b = new RudpStream({ send: wire(back, () => s.a) });
    for (const x of [s.a, s.b]) x.on('error', () => {});
    s.b.on('data', (d) => { s.got += d.length; });
    const chunk = Buffer.alloc(16_384);
    const pump = () => {
      while (files.length > 1 || s.sent < size) { s.sent += chunk.length; if (!s.a.write(chunk)) { s.a.once('drain', pump); return; } }
    };
    clock.at(clock.t + 3000 * i, pump);
    return s;
  });
  if (files.length > 1) clock.at(start + 5000, () => { for (const s of all) s.from = s.got; });
  for (let n = 1; clock.t - start < secs * 1000 && (files.length > 1 || all[0].got < size); n++) {
    const e = clock.next();
    if (e.run) { e.run(); await new Promise(process.nextTick); }
    if (n % 5000 === 0) await new Promise(setImmediate);
  }
  const took = clock.t - start;
  const { stats } = all[0].a;
  const out = {
    speed: all[0].got * 8 / took / can(line),
    whole: all[0].got >= size,
    queue: waited / packets,
    needless: all[0].b.stats.dup / stats.sent,
    timeouts: stats.rto,
    shares: all.map((s) => (s.got - s.from) / all.reduce((x, y) => x + y.got - y.from, 0)),
  };
  for (const s of all) for (const x of [s.a, s.b]) { x.quiet = true; x.destroy(); }
  return out;
}

/** Many runs, on a few threads. */
function runAll(jobs) {
  const todo = jobs.map((job, i) => ({ job, i }));
  const out = [];
  return Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: 'run' });
    const next = () => { const x = todo.shift(); if (x) w.postMessage(x); else w.terminate().then(resolve); };
    w.on('message', ({ i, r }) => { out[i] = r; next(); });
    w.on('error', reject);
    next();
  }))).then(() => out);
}

const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;
const pct = (x) => `${Math.round(x * 100)} %`;

async function compare(other) {
  const seeds = [1, 2, 3, 4, 5, 6, 7, 8];
  const files = [other, OURS];
  const names = Object.keys(LINES);
  const jobs = names.flatMap((n) => files.flatMap((f) => seeds.map((s) => [[f], n, s])));
  const r = await runAll(jobs);
  console.log('line      the other one: speed (worst), wait in line        ours');
  for (const n of names) {
    const cells = files.map(() => r.splice(0, seeds.length)).map((o) => `${pct(mean(o.map((x) => x.speed)))} (${pct(Math.min(...o.map((x) => x.speed)))}), ${mean(o.map((x) => x.queue)).toFixed(0)} ms`);
    console.log(`${n.padEnd(10)}${cells[0].padEnd(53)}${cells[1]}`);
  }
}

if (!isMainThread && workerData === 'run') {
  parentPort.on('message', async ({ job, i }) => parentPort.postMessage({ i, r: await run(...job) }));
} else if (process.argv[2]) {
  compare(path.resolve(process.argv[2]));
} else {
  (async () => {
    let bad = 0;
    const step = async (name, fn) => {
      const t0 = Date.now();
      try { await fn(); console.log(`PASS  ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`); } catch (e) { bad++; console.log(`FAIL  ${name}: ${e.stack || e}`); }
    };
    const some = (n) => (LINES[n].loss ? [1, 2, 3, 4] : [1]); // without chance, every run is the same
    /** @param least  { line: the part of what it can carry } */
    const fast = (least, longest) => async () => {
      const names = Object.keys(least);
      const r = await runAll(names.flatMap((n) => some(n).map((s) => [[OURS], n, s])));
      for (const n of names) {
        const o = r.splice(0, some(n).length);
        const speed = mean(o.map((x) => x.speed));
        const queue = mean(o.map((x) => x.queue));
        assert(o.every((x) => x.whole) && speed >= least[n], `${n}: ${pct(speed)} of what the line can carry, at least ${pct(least[n])} expected`);
        assert(queue <= longest[n], `${n}: packets waited ${queue.toFixed(0)} ms, up to ${longest[n]} expected`);
      }
    };
    await step('Lines: clean ones are used fully, and what is sent hardly waits', fast({ dsl: 0.97, deep: 0.97, cable: 0.95, far: 0.7, fibre: 0.9 }, { dsl: 25, deep: 100, cable: 15, far: 45, fibre: 10 }));
    await step('Lines: a phone\'s, that pauses all the time', fast({ phone: 0.8 }, { phone: 220 })); // 0.5 before
    await step('Lines: one that would take in far too much', fast({ filled: 0.93 }, { filled: 260 })); // 980 ms before
    await step('Lines: ones that lose packets now and then or wobble', fast({ mobile: 0.65, weak: 0.65, noisy: 0.45 }, { mobile: 40, weak: 60, noisy: 10 })); // 0.24, 0.29 and 0.11 before
    await step('Lines: one that mixes up the order', fast({ mixed: 0.85 }, { mixed: 25 })); // 0.06 before
    await step('Lines: two streams share one', async () => {
      for (const { shares } of await runAll([[[OURS, OURS], 'cable', 1, 15], [[OURS, OURS], 'dsl', 1, 40]])) assert(Math.min(...shares) > 0.3, shares.map(pct).join(' and '));
    });
    process.exit(bad ? 1 : 0);
  })();
}
