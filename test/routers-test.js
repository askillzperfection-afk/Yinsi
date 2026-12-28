'use strict';
// Finding each other through routers of every kind. The routers, the DHT and
// the internet between them are made up; Yinsi's own code runs between them:
// the notes in the DHT, the punch, the stream and the TLS link.
//   node test/routers-test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Internet, splitAddr, joinAddr } = require('../src/core/internet');
const { Dht } = require('../src/core/dht');
const { PeerLink } = require('../src/core/link');
const { loadOrCreateIdentity } = require('../src/core/identity');

process.env.YINSI_TEST = '1';
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-routers-'));
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(f, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await sleep(20); }
  throw new Error(`Timed out waiting for: ${what}`);
}
let bad = 0;
async function step(name, fn) {
  const t0 = Date.now();
  try { await fn(); console.log(`PASS  ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`); } catch (e) { bad++; console.log(`FAIL  ${name}: ${e.stack || e}`); }
}

// ---------- a made-up internet ----------
const DELAY = 15;
const nets = new Map(); // public address -> what takes packets there
const deliver = (host, ...packet) => setTimeout(() => { const at = nets.get(host); if (at) at.take(...packet); }, DELAY);

/** passes: what gets through at all, 'all', only the 'dht' or 'nothing'. ports: 'one' for all destinations, or 'each' its own. lets: who may answer, 'any', the 'host' or only the 'port' written to; 'first': the same, and who writes before that stays shut out. */
class Router {
  constructor(ip, ports, lets, passes = 'all') {
    Object.assign(this, { ip, ports, lets, passes, out: new Map(), at: new Map(), shut: new Set() });
    nets.set(ip, this);
  }

  send(sock, buf, host, port) {
    if (/^(192\.168|127|10|169|100)\./.test(host)) return; // not out there
    if (this.passes === 'nothing' || (this.passes === 'dht' && buf[0] !== 0x64)) return;
    const k = `${sock.n}|${this.ports === 'one' ? '' : `${host}:${port}`}`;
    if (!this.out.has(k)) {
      let p;
      do p = crypto.randomInt(1024, 65536); while (this.at.has(p));
      this.out.set(k, p);
      this.at.set(p, { sock, to: new Set() });
    }
    const p = this.out.get(k);
    const { to } = this.at.get(p);
    to.add(`${host}:${port}`).add(host);
    if (this.forgets) { clearTimeout(to[host + port]); to[host + port] = setTimeout(() => to.delete(`${host}:${port}`), this.forgets); }
    if (sock.ttl < 5) return; // ends before the other network
    deliver(host, buf, port, this.ip, p);
  }

  take(buf, port, host, from) {
    const m = this.at.get(port);
    if (this.shut.has(`${port}|${host}:${from}`)) return;
    if (this.lets === 'first' && !(m && m.to.has(`${host}:${from}`))) this.shut.add(`${port}|${host}:${from}`);
    if (!m || (this.lets !== 'any' && !m.to.has(this.lets === 'host' ? host : `${host}:${from}`))) return;
    m.sock.got(buf, host, from);
  }
}

const tails = new Map(); // Tailscale address -> the computer that has it
let socks = 0;
class Socket extends EventEmitter {
  constructor(home, six) { super(); Object.assign(this, { home, six, n: ++socks, ttl: 64, to: new Set(), shut: new Set() }); home.open.add(this); }

  bind(port, then) {
    if (this.six && !this.home.six) { setImmediate(() => this.emit('error', new Error('no IPv6'))); return; }
    if (port && this.home.refuses) { setImmediate(() => this.emit('error', Object.assign(new Error(`bind ${this.home.refuses}`), { code: this.home.refuses }))); return; }
    this.port = port || 30000 + this.n;
    if (this.six) nets.set(`[${this.home.six}]:${this.port}`, this);
    setImmediate(then);
  }

  send(buf, port, host, done) {
    if (this.closed) throw new Error('closed');
    const b = Buffer.concat([].concat(buf));
    if (this.six) { // no ports change on IPv6, but only those written to may answer
      this.to.add(joinAddr({ host, port }));
      deliver(joinAddr({ host, port }), b, port, this.home.six, this.port);
    } else if (this.home.tail && tails.has(host)) { // both in one Tailscale network
      const { tail, open } = { ...this.home, open: tails.get(host).open };
      setTimeout(() => { for (const s of open) if (!s.six && s.port === port) s.got(b, tail, this.port); }, DELAY);
    } else this.home.router.send(this, b, host, port);
    if (done) done();
  }

  take(buf, port, host, from) {
    const at = joinAddr({ host, port: from });
    if (this.to.has(at) && !this.shut.has(at)) this.got(buf, host, from);
    else if (this.home.router.lets === 'first') this.shut.add(at);
  }

  setTTL(n) { this.ttl = n; }

  got(buf, address, port) { if (!this.closed) this.emit('message', buf, { address, port }); }

  address() { return { port: this.port }; }

  close() { this.closed = true; this.home.open.delete(this); }

  setRecvBufferSize() {}

  setSendBufferSize() {}
}

const helpers = Array.from({ length: 12 }, (_, i) => ({ host: `9.9.9.${i + 1}`, port: 6881 }));
for (const h of helpers) {
  h.dht = new Dht({ serve: true, send: (b, port, host) => deliver(host, b, port, h.host, h.port) });
  nets.set(h.host, { take: (b, port, address, from) => h.dht.onMessage(b, { address, port: from }) });
}
for (const x of helpers) for (const y of helpers) if (x !== y) x.dht._learn({ id: y.dht.id, host: y.host, port: y.port });

const EASY = ['one', 'port'];
const OPEN = ['one', 'any'];
const STRICT = ['each', 'port'];
const MOBILE = ['one', 'first'];
let homes = 0;
async function home([ports, lets, passes], six) {
  const n = ++homes;
  const h = { open: new Set(), six: six ? `2a00:${n}::5` : '', router: new Router(`5.5.5.${n}`, ports, lets, passes) };
  h.id = await loadOrCreateIdentity(path.join(BASE, String(n)));
  h.link = new PeerLink(h.id);
  h.got = 0;
  h.link.on('message', (m) => { if (m.t === 'blob') h.got += m.d.length; });
  h.inet = new Internet({
    identity: h.id, link: h.link, sure: 4000, deaf: 1500, createSocket: (o) => new Socket(h, o.type === 'udp6'),
    interfaces: () => ({ net: [{ family: 'IPv4', address: `192.168.${n}.2` }, ...(h.tail ? [{ family: 'IPv4', address: h.tail }] : []), ...(h.six ? [{ family: 'IPv6', address: h.six }, { family: 'IPv6', address: 'fe80::1' }] : [])] }),
  });
  h.link.on('connected', () => h.inet.linkChanged(true));
  h.link.on('disconnected', () => h.inet.linkChanged(false));
  h.look = (at) => {
    h.link.cfg = { ...h.link.cfg, peerFingerprint: at.id.fingerprint };
    h.inet.configure({ enabled: true, peerFingerprint: at.id.fingerprint, bootstrap: helpers.slice(0, 4).map((x) => `${x.host}:${x.port}`) });
  };
  return h;
}
const both = (a, b) => a.link.connected && b.link.connected;
/** Much goes through, both ways, and nothing is left open. */
async function works(a, b) {
  const blob = 'x'.repeat(50_000);
  const was = [a.got, b.got];
  for (let i = 0; i < 40; i++) { a.link.send({ t: 'blob', d: blob }); b.link.send({ t: 'blob', d: blob }); }
  await until(() => a.got - was[0] === 2_000_000 && b.got - was[1] === 2_000_000, 8000, 'two megabytes each way');
  await sleep(300);
  for (const h of [a, b]) assert(h.open.size <= 3 && h.inet.doors.size <= 1 && !h.inet.punching, `${h.open.size} sockets still open`);
}
/** Closed, and no socket stays. They go after 150 ms; on a computer that stood still for a moment, a longer wait of ours can end before that one. */
const over = async (...all) => {
  for (const h of all) { h.inet.stop(); if (h.link.conn) h.link.conn.destroy(); }
  await sleep(300);
  await until(() => all.every((h) => h.open.size === 0), 3000, 'the sockets to close');
};

/** @param late  how much later the second one opens Yinsi */
const meet = (kindA, kindB, { sixA = false, sixB = false, late = 0, within = 45_000, check } = {}) => async () => {
  const [a, b] = [await home(kindA, sixA), await home(kindB, sixB)];
  a.look(b);
  await sleep(late);
  b.look(a);
  await until(() => both(a, b), within, 'the two to connect');
  await works(a, b);
  if (check) await check(a, b);
  await over(a, b);
};

(async () => {
  await Promise.all([
    step('Routers: two easy ones', meet(EASY, EASY)),
    step('Routers: a strict one and an open one', meet(STRICT, OPEN)),
    step('Routers: the port is taken, or Windows keeps it for itself', async () => {
      const [a, b] = [await home(EASY, true), await home(EASY, true)];
      a.refuses = 'EADDRINUSE';
      b.refuses = 'EACCES';
      a.look(b); b.look(a);
      await until(() => both(a, b), 45_000, 'the two to connect');
      for (const h of [a, b]) assert(h.inet.port && h.inet.port !== 47820 && h.inet.port6 && h.inet.cfg.udpPort === 47820 && !h.inet.error, `${h.refuses}: ${h.inet.port} ${h.inet.error}`);
      await works(a, b);
      await over(a, b);
    }),
    ...[0, 0, 4000, 9000].map((late, i) => step(`Routers: a mobile network that shuts out who writes first, ${i + 1}`, meet(i % 2 ? MOBILE : EASY, i % 2 ? EASY : MOBILE, { late, within: 20_000 }))),
    step('Routers: the same with IPv6, where it does so too', meet(EASY, MOBILE, { sixA: true, sixB: true, late: 3000, within: 20_000 })),
    step('Routers: the one on the mobile network reads the note much later', async () => {
      const [a, b] = [await home(EASY), await home(MOBILE)];
      a.router.forgets = 6500; // who it wrote to
      b.inet._fetch = async () => {};
      a.look(b); b.look(a);
      await until(() => a.inet.note, 15_000, 'the first one to read the note');
      await sleep(16_000);
      assert(!a.link.connected && !b.link.connected);
      delete b.inet._fetch;
      await until(() => both(a, b), 25_000, 'the two to connect'); // mostly 4 s; on a busy computer they can miss each other's first knock and meet at the next, after 16
      await works(a, b);
      await over(a, b);
    }),
    step('Routers: two such mobile networks', meet(MOBILE, MOBILE, { late: 2000, within: 20_000 })),
    step('Routers: cut off behind such a network, they find each other again', meet(EASY, MOBILE, { late: 1000, within: 20_000, check: async (a, b) => {
      for (const h of [a, b]) { h.inet.stream.quiet = true; h.inet.stream.destroy(); }
      await until(() => !a.link.connected && !b.link.connected, 5000, 'cut off');
      await until(() => both(a, b), 45_000, 'connected again');
      await works(a, b);
    } })),
    ...[0, 0, 0, 7000, 12_000].map((late, i) => step(`Routers: a strict one and an easy one, ${i + 1}`, meet(i % 2 ? STRICT : EASY, i % 2 ? EASY : STRICT, { late }))),
    step('Routers: cut off behind a strict one, they find each other again', meet(STRICT, EASY, { check: async (a, b) => {
      for (const h of [a, b]) { h.inet.stream.quiet = true; h.inet._sendY = () => {}; } // no goodbye arrives
      a.inet.stream.destroy();
      b.inet.stream.destroy();
      for (const h of [a, b]) delete h.inet._sendY;
      await until(() => !a.link.connected && !b.link.connected, 5000, 'cut off');
      await until(() => both(a, b), 45_000, 'connected again');
      await works(a, b);
    } })),
    step('Routers: two strict ones, over IPv6', meet(STRICT, STRICT, { sixA: true, sixB: true, within: 15_000, check: async (a) => {
      assert(/^\[2a00:/.test(a.inet.stream.remoteLabel) && a.link.status().route === 'internet', a.inet.stream.remoteLabel);
    } })),
    step('Routers: only one of them has IPv6', meet(EASY, EASY, { sixA: true })),
    step('Routers: easy ones with IPv6 have two ways, and settle on one', meet(EASY, EASY, { sixA: true, sixB: true, check: async (a, b) => {
      // one takes the one way, the other the other
      a.inet.stream.addr = splitAddr(b.inet.hardAddr);
      b.inet.stream.addr = splitAddr(`[${a.six}]:${a.inet.port6}`);
      const at = () => [a, b].map((h) => joinAddr(h.inet.stream.addr)).join(' and ');
      const same = () => /^\[.*and \[|^\d.*and \d/.test(at());
      await works(a, b);
      assert(same(), at());
      const was = at();
      for (let i = 0; i < 4; i++) { await sleep(1000); await works(a, b); assert.strictEqual(at(), was); }
    } })),
    step('Routers: two strict ones without IPv6 know why it doesn\'t work', async () => {
      const [a, b] = [await home(STRICT), await home(STRICT)];
      let puts = 0;
      const days = () => { const m = (Date.now() / 60_000) % 1440; return m < 30 || m > 1410 ? 2 : 1; }; // around midnight (UTC) the note is left under both days
      const day = days();
      const { putMutable } = Dht.prototype;
      a.look(b); b.look(a);
      await until(() => a.inet.peerSeenAt && b.inet.peerSeenAt, 10_000, 'the notes');
      a.inet.dht.putMutable = function put(...x) { puts++; return putMutable.apply(this, x); };
      await sleep(12_000);
      assert(!a.link.connected && !b.link.connected);
      for (const h of [a, b]) { const s = h.inet.status(); assert(s.router === 'hard' && h.inet.doors.size === 0 && s.blocked === 'strict', `${s.router} ${s.blocked}`); }
      assert(puts === 0 || day !== days(), `the note was left again ${puts} times, though nothing changed`);
      a.inet.note.since -= 30_000; // half a minute in vain: once more, so the other one sees that we are there
      await sleep(12_000);
      assert(puts === day || day !== days(), `left again ${puts} times`);
      // Tailscale on both: its address is in the note, so nothing needs to be typed
      for (const [i, h] of [a, b].entries()) { h.tail = `100.64.0.${i + 1}`; tails.set(h.tail, h); }
      await until(() => both(a, b), 20_000, 'the way through Tailscale');
      await works(a, b);
      assert(a.inet.status().blocked === '' && b.inet.status().blocked === '');
      await over(a, b);
    }),
    step('Routers: a network that blocks Yinsi, on one side', async () => {
      const [a, b] = [await home(['one', 'port', 'dht']), await home(EASY)];
      a.look(b); b.look(a);
      await until(() => a.inet.peerSeenAt && b.inet.peerSeenAt, 10_000, 'the notes');
      await until(() => a.inet.status().blocked === 'apart' && b.inet.status().blocked === 'apart', 8000, 'both to know');
      await over(a, b);
    }),
    step('Routers: a network that lets nothing out', async () => {
      const a = await home(['one', 'port', 'nothing']);
      a.look(await home(EASY));
      await until(() => a.inet.status().blocked === 'network', 15_000, 'it to know');
      a.inet.dht.closed || (a.router.passes = 'all'); // the network is changed
      await until(() => a.inet.status().blocked === '', 30_000, 'an answer');
      await over(a);
    }),
    step('Routers: the other one closes Yinsi, and nothing gets the blame', async () => {
      const [a, b] = [await home(EASY), await home(EASY)];
      const said = new Set();
      a.look(b); b.look(a);
      await until(() => both(a, b), 20_000, 'the two to connect');
      a.inet.on('status', (s) => said.add(s.blocked));
      await over(b);
      await until(() => a.inet.note, 10_000, 'the old note, still out there');
      await sleep(14_000);
      assert(!a.link.connected && a.inet.status().state === 'searching');
      assert.deepStrictEqual([...said], ['']);
      await over(a);
    }),
    step('Routers: when Yinsi says what is wrong, and when it can\'t know', async () => {
      const a = await home(EASY);
      const now = Date.now();
      const says = (o) => {
        Object.assign(a.inet, { state: 'searching', hadLink: false, deafSince: 0, searchStart: now - 60_000, peerSeenAt: now - 30_000, sock6: null, dht: { publicAddress: () => ({ address: '5.5.5.5:1', confirmed: true, hard: !o.easy }) } });
        a.inet.note = { s: 'x', since: now - 60_000, router: 'hard', addrs: ['6.6.6.6:1'], ...o.note };
        Object.assign(a.inet, o.at);
        a.inet.port6 = 1;
        const r = a.inet._blocked();
        a.inet.dht = null;
        return r;
      };
      assert.strictEqual(says({}), 'strict');
      assert.strictEqual(says({ at: { peerSeenAt: now - 2 * 3_600_000 } }), 'strict', 'also if they aren\'t there now: it won\'t work when they are');
      assert.strictEqual(says({ at: { peerSeenAt: now - 4 * 3_600_000 } }), '', 'too long ago');
      assert.strictEqual(says({ at: { hadLink: true, searchStart: now - 20_000 } }), '', 'it worked before, and that is the note from then');
      assert.strictEqual(says({ note: { addrs: ['5.5.5.5:9'] } }), 'apart', 'behind the same router it isn\'t the two routers');
      assert.strictEqual(says({ note: { router: 'easy' } }), 'apart');
      assert.strictEqual(says({ easy: true, note: { router: 'easy' }, at: { peerSeenAt: now - 10 * 60_000 } }), '', 'they left it before we came: maybe they aren\'t there');
      assert.strictEqual(says({ easy: true, note: { since: now - 1000 } }), '', 'just begun');
      a.six = '2a00:99::5';
      assert.strictEqual(says({ note: { addrs: ['[2a00:98::5]:1'] }, at: { sock6: {}, sure: 1e9 } }), '', 'IPv6 may still do it');
      assert.strictEqual(says({ at: { state: 'connected' } }), '');
    }),
    step('Routers: addresses that aren\'t any are left out', async () => {
      for (const x of ['1.2.3.4:5', '[2a00::5]:6']) assert.strictEqual(joinAddr(splitAddr(x)), x);
      for (const x of ['1.2.3.4', '1.2.3.400:5', '[2a00::5::1]:6', '2a00::5:6', '[1.2.3.4]:70000', '[]:5', 'example.org:5', '']) assert.strictEqual(splitAddr(x), null, x);
    }),
  ]);
  fs.rmSync(BASE, { recursive: true, force: true });
  process.exit(bad ? 1 : 0);
})();
