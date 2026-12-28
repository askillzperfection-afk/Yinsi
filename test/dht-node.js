'use strict';
// A private DHT on 127.0.0.1 for the UI test, so the two windows find each
// other the way they would over the internet, without the public DHT.
//   node test/dht-node.js <first port> <count> <stop file>
const fs = require('fs');
const dgram = require('dgram');
const { Dht } = require('../src/core/dht');

const [first, count, stopFile] = [Number(process.argv[2] || 40960), Number(process.argv[3] || 6), process.argv[4]];
const nodes = [];
(async () => {
  for (let i = 0; i < count; i++) {
    const sock = dgram.createSocket('udp4');
    await new Promise((r) => sock.bind(first + i, '127.0.0.1', r));
    const d = new Dht({ serve: true, send: (b, port, host) => sock.send(b, port, host) });
    sock.on('message', (b, r) => d.onMessage(b, r));
    nodes.push({ sock, d, port: first + i });
  }
  for (const x of nodes) for (const y of nodes) if (x !== y) x.d._learn({ id: y.d.id, host: '127.0.0.1', port: y.port });
  const end = Date.now() + 10 * 60_000;
  setInterval(() => {
    if (Date.now() > end || (stopFile && fs.existsSync(stopFile))) process.exit(0);
  }, 500);
})();
