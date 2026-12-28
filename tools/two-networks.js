'use strict';
// Tries Yinsi between two real networks from one computer that is on both at
// once: for example Wi-Fi at home, and a phone's mobile data over USB. Two
// copies find each other with an invite over the public DHT, each through its
// own network only. What would stay inside this computer is dropped, so
// everything really goes out through both routers.
//   node tools/two-networks.js            lists the networks, then tries
//   node tools/two-networks.js Wi-Fi "Ethernet 2"
//   node tools/two-networks.js --rehearse both copies on the same network
const dgram = require('dgram');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { Core } = require('../src/core/core');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const secs = (t) => `${((Date.now() - t) / 1000).toFixed(1)} s`;
const hide = (a) => String(a || '?').replace(/^(\d+)\.(\d+)\.\d+\.\d+/, '$1.$2.x.x').replace(/^\[([0-9a-f]+:[0-9a-f]+):[^\]]*\]/i, '[$1:…]'); // this may be shown to others
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const rehearse = process.argv.includes('--rehearse');

const v4 = (list) => list.find((a) => a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.'));
const networks = () => Object.entries(os.networkInterfaces()).filter(([, l]) => v4(l)).map(([name, list]) => ({ name, ip: v4(list).address, list, ip6: (list.find((a) => a.family === 'IPv6' && /^[23]/.test(a.address)) || {}).address }));

/** Can this network reach the internet by itself? Asks a public STUN server for our address. */
function reaches(n) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const end = (ok) => { clearTimeout(t); try { s.close(); } catch {} resolve(ok); };
    const t = setTimeout(() => end(false), 4000);
    s.on('error', () => end(false));
    s.on('message', () => end(true));
    s.bind(0, n.ip, () => {
      const q = Buffer.alloc(20);
      q.writeUInt16BE(1, 0);
      q.writeUInt32BE(0x2112a442, 4);
      require('crypto').randomFillSync(q, 8);
      for (const h of ['stun.l.google.com', 'stun.cloudflare.com']) s.send(q, h.includes('google') ? 19302 : 3478, h, () => {});
    });
  });
}

/** A Yinsi that only knows one network. */
function on(core, n, only4, dropped) {
  const inside = () => new Set(Object.values(os.networkInterfaces()).flat().map((a) => a.address));
  core.internet.interfaces = () => ({ [n.name]: n.list.filter((a) => !only4 || a.family === 'IPv4') });
  core.internet.createSocket = (o) => {
    const six = o.type === 'udp6';
    if (six && (only4 || !n.ip6)) throw new Error('no IPv6 here');
    const s = dgram.createSocket(o);
    const { bind, send, on: listen } = s;
    s.bind = (port, then) => bind.call(s, port, six ? n.ip6 : n.ip, then);
    if (!rehearse) {
      const own = inside();
      s.send = (...a) => {
        const host = a.find((x) => typeof x === 'string' && net.isIP(x));
        if (host && own.has(host)) { dropped.n++; const cb = a.find((x) => typeof x === 'function'); if (cb) cb(null, 0); return; }
        send.apply(s, a);
      };
      s.on = (what, fn) => listen.call(s, what, what === 'message' ? (b, r) => { if (own.has(r.address)) dropped.n++; else fn(b, r); } : fn);
    }
    return s;
  };
}

async function tryIt(title, [one, two], only4) {
  console.log(`\n${title}`);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-two-networks-'));
  const dropped = { n: 0 };
  const mk = (name, n, i) => {
    const c = new Core(path.join(base, name, 'data'), { name, listenHost: '127.0.0.1', listenPort: 42760 + i, udpPort: 42770 + i, internetEnabled: false, sharedRoot: path.join(base, name, 'shared'), downloadsDir: path.join(base, name, 'downloads') });
    return c;
  };
  const A = mk('one', one, 0);
  const B = mk('two', two, 1);
  let ok = false;
  try {
    for (const [c, n] of [[A, one], [B, two]]) {
      await c.init();
      on(c, n, only4, dropped); // before it goes online
      await c.updateConfig({ internetEnabled: true });
    }
    const t0 = Date.now();
    await B.acceptInvite((await A.makeInvite()).code);
    let said = 0;
    while (!(A.link.connected && B.link.connected) && Date.now() - t0 < 180_000) {
      await sleep(100);
      if (Date.now() - said > 15_000) {
        said = Date.now();
        const s = [A, B].map((c) => c.internet.status());
        console.log(`  ${secs(t0).padStart(7)}  ${s.map((x) => `${x.state}, router ${x.router}, ${x.dhtNodes} helpers${x.blocked ? `, says: ${x.blocked}` : ''}`).join('  |  ')}`);
      }
    }
    const s = [A, B].map((c) => c.internet.status());
    console.log(`  first network:  ${hide(s[0].publicAddress)}, router ${s[0].router}\n  second network: ${hide(s[1].publicAddress)}, router ${s[1].router}`);
    if (!A.link.connected || !B.link.connected) { console.log(`  NOT CONNECTED after ${secs(t0)}. Yinsi says: ${s.map((x) => x.blocked || 'nothing').join(' / ')}`); return false; }
    console.log(`  CONNECTED after ${secs(t0)}, over ${hide(A.internet.stream && A.internet.stream.remoteAddress)} (${/^\[/.test((A.internet.stream || {}).remoteAddress) ? "IPv6" : "IPv4"})`);
    // Messages there and back, then a file.
    const trips = [];
    for (let i = 0; i < 20; i++) trips.push(await trip(A, B, i));
    trips.sort((x, y) => x - y);
    console.log(`  a message: ${trips[10]} ms in the middle, ${trips[19]} ms at worst`);
    const file = path.join(A.config.sharedRoot, 'try.bin');
    const data = require('crypto').randomBytes(3 * 1024 * 1024);
    const t1 = Date.now();
    fs.writeFileSync(file, data);
    const there = path.join(B.config.sharedRoot, 'try.bin');
    while (Date.now() - t1 < 120_000 && !(fs.existsSync(there) && fs.statSync(there).size === data.length)) await sleep(50);
    ok = fs.existsSync(there) && fs.readFileSync(there).equals(data);
    console.log(`  a file of 3 MB in the shared folder: ${ok ? `there after ${secs(t1)}, identical` : 'NOT THERE'}`);
    await sleep(20_000);
    ok = ok && A.link.connected && B.link.connected;
    console.log(`  still connected 20 s later: ${A.link.connected && B.link.connected ? 'yes' : 'NO'}${rehearse ? '' : `; shortcuts inside this computer blocked: ${dropped.n}`}`);
    return ok;
  } finally {
    await Promise.all([A.shutdown(), B.shutdown()]).catch(() => {});
    await sleep(400);
    fs.rmSync(base, { recursive: true, force: true });
  }
}

/** One message over the encrypted link, until the other side has said it arrived. */
function trip(A, B, i) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setTimeout(() => reject(new Error('a message got lost')), 15_000);
    const heard = (m) => { if (m.t !== 'two-networks' || m.i !== i) return; if (m.back) { clearTimeout(timer); A.link.off('message', heard); resolve(Date.now() - t0); } };
    const answer = (m) => { if (m.t === 'two-networks' && m.i === i && !m.back) { B.link.off('message', answer); B.link.send({ t: 'two-networks', i, back: true }); } };
    A.link.on('message', heard);
    B.link.on('message', answer);
    A.link.send({ t: 'two-networks', i });
  });
}

(async () => {
  const all = networks();
  for (const n of all) n.ok = await reaches(n);
  console.log('Networks of this computer:');
  for (const n of all) console.log(`  ${n.name}: ${n.ok ? 'reaches the internet' : 'no internet of its own'}${n.ip6 ? ', has IPv6' : ''}`);
  let pick = args.length === 2 ? args.map((a) => all.find((n) => n.name === a)) : all.filter((n) => n.ok).slice(0, 2);
  if (rehearse) pick = [pick[0], pick[0]];
  if (pick.length < 2 || pick.some((n) => !n)) { console.log('\nIt takes two networks that reach the internet at the same time.'); process.exit(2); }
  console.log(`Trying between "${pick[0].name}" and "${pick[1].name}".`);
  const results = [];
  if (pick.every((n) => n.ip6)) results.push(await tryIt('As it is, with IPv6:', pick, false));
  results.push(await tryIt('Over IPv4 only, through both routers:', pick, true));
  console.log(`\n${results.every(Boolean) ? 'It works.' : 'It does not work everywhere.'}`);
  process.exit(results.every(Boolean) ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
