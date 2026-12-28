'use strict';
// Prepares two paired test profiles (alice, bob) under ./test-profiles.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadOrCreateIdentity } = require('../src/core/identity');
const { port } = require('./ports');

const base = path.resolve(__dirname, '..', 'test-profiles');
const direct = process.argv.includes('--direct'); // old route: TCP to a typed-in address

(async () => {
  fs.rmSync(base, { recursive: true, force: true });
  const people = [
    { key: 'alice', name: 'Alice', port: port(40811) },
    { key: 'bob', name: 'Bob', port: port(40812) },
  ];
  for (const p of people) p.id = await loadOrCreateIdentity(path.join(base, p.key, 'yinsi'));
  for (const [i, p] of people.entries()) {
    const other = people[1 - i];
    const cfg = {
      name: p.key === 'alice' ? '' : p.name, listenHost: '127.0.0.1', listenPort: p.port,
      // default: no address at all; they meet through a private DHT and hole-punch (UDP)
      peerAddress: direct ? `127.0.0.1:${other.port}` : '', peerFingerprint: other.id.fingerprint,
      sharedRoot: path.join(base, `${p.key}-shared`), downloadsDir: path.join(base, `${p.key}-downloads`),
      keepHistory: true,
      typingIndicator: true,
      internetEnabled: !direct, udpPort: p.port + 100,
      dhtBootstrap: [0, 1, 2, 3, 4, 5].map((i) => `127.0.0.1:${port(40960) + i}`), // private DHT from test/dht-node.js, never the public one
      agentsEnabled: true, agentPort: p.port + 50, agentToken: crypto.randomBytes(24).toString('hex'),
    };
    fs.writeFileSync(path.join(base, p.key, 'yinsi', 'config.json'), JSON.stringify(cfg, null, 2));
  }
  const shared = path.join(base, 'alice-shared');
  fs.mkdirSync(path.join(shared, 'Design'), { recursive: true });
  fs.mkdirSync(path.join(shared, 'Source code'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'Design', 'mockup-v3.png'), crypto.randomBytes(2_400_000));
  fs.writeFileSync(path.join(shared, 'Q4 report.pdf'), crypto.randomBytes(5_800_000));
  fs.writeFileSync(path.join(shared, 'meeting notes.txt'), 'Agenda\n- ship v1\n- review shared folder\n');
  fs.writeFileSync(path.join(shared, 'Source code', 'app.js'), 'console.log("hi")\n');
  fs.writeFileSync(path.join(shared, 'launch-video.mp4'), crypto.randomBytes(48_000_000));
  fs.mkdirSync(path.join(base, 'payload'), { recursive: true });
  const fd = fs.openSync(path.join(base, 'payload', 'dataset-2026.bin'), 'w');
  const block = crypto.randomBytes(4 * 1024 * 1024);
  for (let i = 0; i < 75; i++) { block.writeUInt32BE(i, 0); fs.writeSync(fd, block); }
  fs.closeSync(fd);
  fs.mkdirSync(path.join(base, 'shots'), { recursive: true });
  console.log('profiles ready', people.map((p) => `${p.key}=${p.id.fingerprint.slice(0, 8)}`).join(' '));
})();
