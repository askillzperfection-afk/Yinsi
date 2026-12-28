'use strict';
// The ports the tests use, all between FIRST and LAST. Windows keeps some for
// itself, other ones after each restart, and nobody else can have those: then
// all of the tests move to a block where everything is free.
//   const { port } = require('./ports');  port(41720)
const dgram = require('dgram');
const net = require('net');
const { execFileSync } = require('child_process');

const [FIRST, LAST] = [40800, 42700];
const BELOW = [-12000, -16000, -20000, -24000];
const ABOVE = [0, -4000, -8000]; // Linux gives any program one from 32768 up for a connection of its own, also in the middle of a test
const MOVES = process.platform === 'linux' ? [...BELOW, ...ABOVE] : [...ABOVE, ...BELOW]; // none of them reaches the ports of a real Yinsi (478..)

/** Can we have this port, for connections and for single packets? */
const free = (n) => Promise.all([
  new Promise((r) => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(n, '127.0.0.1', () => s.close(() => r(true))); }),
  new Promise((r) => { const s = dgram.createSocket('udp4'); s.once('error', () => { s.close(); r(false); }); s.bind(n, '127.0.0.1', () => s.close(() => r(true))); }),
]).then((all) => all.every(Boolean));

async function find() {
  let best = { move: 0, taken: Infinity };
  for (const move of MOVES) {
    let taken = 0;
    for (let n = FIRST; n <= LAST; n += 100) taken += (await Promise.all(Array.from({ length: Math.min(100, LAST - n + 1) }, (_, i) => free(n + i + move)))).filter((ok) => !ok).length;
    if (taken < best.taken) best = { move, taken };
    if (!taken) break;
  }
  return best.move;
}

if (require.main === module) find().then((move) => console.log(move));
else {
  // Looked up once; the programs a test starts get the answer from it.
  process.env.YINSI_TEST_PORTS ??= execFileSync(process.execPath, [__filename], { encoding: 'utf8', windowsHide: true }).trim();
  module.exports = { port: (n) => n + Number(process.env.YINSI_TEST_PORTS) };
}
