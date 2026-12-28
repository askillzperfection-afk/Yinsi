'use strict';
// Runs the parts of core-test.js side by side and adds up the results.
//   npm test              all parts
//   npm test -- ai chat   just these
// All at once on a computer with 16 cores, fewer on a smaller one: many checks
// have a time limit. YINSI_AT_ONCE=3 sets how many.
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
require('./ports'); // looks for free ones, for all parts

const parts = process.argv.slice(2).length ? process.argv.slice(2) : ['files', 'ai', 'tabs', 'meet', 'internet', 'chat', 'workshop', 'chess', 'games', 'arena', 'shared', 'told', 'crowd', 'transfers', 'pairing', 'invite', 'routers', 'codex', 'lines', 'names', 'programs', 'terminal', 'crash', 'trouble'];
const own = { tabs: 'tabs-test.js', meet: 'meet-test.js', chess: 'chess-test.js', games: 'games-test.js', arena: 'arena-test.js', shared: 'shared-test.js', told: 'shared-test.js', crowd: 'shared-test.js', transfers: 'shared-test.js', pairing: 'pairing-test.js', invite: 'invite-test.js', routers: 'routers-test.js', codex: 'codex-test.js', lines: 'lines-test.js', names: 'names-test.js', programs: 'programs-test.js', terminal: 'terminal-test.js', crash: 'crash-test.js', trouble: 'crash-test.js' }; // the games' rules, in files of their own
const atOnce = Number(process.env.YINSI_AT_ONCE) || Math.max(2, Math.round(os.availableParallelism() * 1.25));
const t0 = Date.now();
const run = (part) => new Promise((resolve) => {
  let out = '';
  const p = spawn(process.execPath, [path.join(__dirname, own[part] || 'core-test.js')], { env: { ...process.env, PART: part } });
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.on('close', (code) => { console.log(`---- ${part}\n${out.trim()}\n`); resolve({ part, code, out }); });
});
const waiting = [...parts];
const all = [];
Promise.all(Array.from({ length: atOnce }, async () => { while (waiting.length) all.push(await run(waiting.shift())); })).then(() => {
  // Pairing runs in every part; count each step once.
  const steps = new Map();
  for (const r of all) {
    for (const m of r.out.matchAll(/^PASS  (.+?)(?: \([\d.]+s\))?$/gm)) if (!steps.has(m[1])) steps.set(m[1], 'PASS');
    for (const m of r.out.matchAll(/^FAIL  (.+)$/gm)) steps.set(`${r.part}: ${m[1]}`, 'FAIL');
  }
  const failed = [...steps.values()].filter((v) => v === 'FAIL').length;
  const broken = all.filter((r) => r.code !== 0);
  console.log(`${steps.size - failed}/${steps.size} passed in ${((Date.now() - t0) / 1000).toFixed(0)} s${broken.length ? `; not clean: ${broken.map((r) => r.part).join(', ')}` : ''}`);
  process.exit(broken.length ? 1 : 0);
});
