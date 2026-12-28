'use strict';
// A small client for the BitTorrent "Mainline" DHT: thousands of independent
// nodes, no company, no account. Yinsi uses it only to leave and pick up a
// sealed address envelope (see internet.js), with signed mutable items
// (BEP 44). It joins as a read-only node (BEP 43): other nodes don't add it to
// their tables or send it queries. Nodes' replies also say what address they
// saw us at (BEP 42's `ip` field), which is how Yinsi learns its public address
// without asking a STUN server.
//
// `serve: true` makes it answer queries and store items itself; the tests use
// that to run a private DHT on 127.0.0.1.

const crypto = require('crypto');
const { EventEmitter } = require('events');
const bencode = require('./bencode');

const K = 8;
const ALPHA = 8; // queries in flight = 2 × ALPHA
const QUERY_TIMEOUT = 2000;
const MAX_KNOWN = 400;
const MAX_V = 1000; // BEP 44 limit for a stored value (bencoded)

const BOOTSTRAP = [
  'router.bittorrent.com:6881',
  'dht.transmissionbt.com:6881',
  'router.utorrent.com:6881',
  'dht.libtorrent.org:25401',
];

// ---------- ed25519 keys from a seed (Node's crypto, no packages) ----------
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

function keypairFromSeed(seed) {
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });
  const spki = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return { privateKey, publicKey: spki.subarray(spki.length - 32) };
}

function verifyEd25519(pub, data, sig) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, pub]), format: 'der', type: 'spki' });
    return crypto.verify(null, data, key, sig);
  } catch { return false; }
}

/** What BEP 44 signs: the bencoded salt, seq and v, without the dictionary around them. */
function signable(salt, seq, vEncoded) {
  const parts = [];
  if (salt && salt.length) parts.push(Buffer.from(`4:salt${salt.length}:`), salt);
  parts.push(Buffer.from(`3:seqi${seq}e1:v`), vEncoded);
  return Buffer.concat(parts);
}

const sha1 = (b) => crypto.createHash('sha1').update(b).digest();
const mutableTarget = (pub, salt) => sha1(Buffer.concat([pub, salt || Buffer.alloc(0)]));

// ---------- compact addresses ----------
function packAddr(host, port) {
  const b = Buffer.alloc(6);
  host.split('.').forEach((x, i) => { b[i] = Number(x); });
  b.writeUInt16BE(port, 4);
  return b;
}
const unpackAddr = (b, o = 0) => ({ host: `${b[o]}.${b[o + 1]}.${b[o + 2]}.${b[o + 3]}`, port: b.readUInt16BE(o + 4) });

function parseNodes(buf) {
  const out = [];
  if (!Buffer.isBuffer(buf)) return out;
  for (let o = 0; o + 26 <= buf.length; o += 26) {
    const a = unpackAddr(buf, o + 20);
    if (a.port > 0 && a.host !== '0.0.0.0') out.push({ id: Buffer.from(buf.subarray(o, o + 20)), ...a });
  }
  return out;
}

function xorCmp(target) {
  return (a, b) => {
    for (let i = 0; i < 20; i++) {
      const x = a.id[i] ^ target[i];
      const y = b.id[i] ^ target[i];
      if (x !== y) return x - y;
    }
    return 0;
  };
}

class Dht extends EventEmitter {
  /**
   * @param opts.send  (buf, port, host) => void
   * @param opts.bootstrap  ['host:port', …]; defaults to the public routers
   * @param opts.lookup  dns lookup (host) => Promise<ip>
   * @param opts.serve  answer queries and store items (tests)
   */
  constructor(opts) {
    super();
    this.sendRaw = opts.send;
    this.bootstrapList = opts.bootstrap && opts.bootstrap.length ? opts.bootstrap : BOOTSTRAP;
    this.resolve = opts.lookup || (async (h) => h);
    this.serve = !!opts.serve;
    this.id = opts.id || crypto.randomBytes(20);
    this.known = new Map(); // "host:port" -> { id, host, port, seen }
    this.pending = new Map(); // tid -> { resolve, timer, key }
    this.tidSeq = crypto.randomInt(0, 65536);
    this.votes = []; // { from, addr } most recent first
    this.items = new Map(); // served: target hex -> item
    this.secret = crypto.randomBytes(16);
    this.stats = { sent: 0, recv: 0 };
    this.closed = false;
  }

  close() {
    this.closed = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.resolve(null); }
    this.pending.clear();
  }

  // ---------- wire ----------

  _send(msg, host, port) {
    if (this.closed) return;
    this.stats.sent++;
    try { this.sendRaw(bencode.encode(msg), port, host); } catch {}
  }

  /** @param via  { send, seen }: ask through another socket, and hear what address that one was seen at */
  query(node, q, args, timeout = QUERY_TIMEOUT, via = null) {
    return new Promise((resolve) => {
      if (this.closed) return resolve(null);
      this.tidSeq = (this.tidSeq + 1) & 0xffff;
      const t = Buffer.from([this.tidSeq >> 8, this.tidSeq & 0xff]);
      const key = t.toString('hex');
      const timer = setTimeout(() => {
        this.pending.delete(key);
        const k = `${node.host}:${node.port}`;
        const n = this.known.get(k);
        if (n && ++n.fails >= 2) this.known.delete(k);
        resolve(null);
      }, timeout);
      this.pending.set(key, { resolve, timer, host: node.host, port: node.port, seen: via && via.seen });
      const msg = { t, y: 'q', q, a: { id: this.id, ...args } };
      if (!this.serve) msg.ro = 1;
      if (via) via.send(bencode.encode(msg), node.port, node.host);
      else this._send(msg, node.host, node.port);
    });
  }

  /** Feed a datagram that starts with 'd' (a bencoded dictionary). */
  onMessage(buf, rinfo) {
    let msg;
    try { msg = bencode.decode(buf); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    this.stats.recv++;
    const y = Buffer.isBuffer(msg.y) ? msg.y.toString() : '';
    if (y === 'r' || y === 'e') {
      const key = Buffer.isBuffer(msg.t) ? msg.t.toString('hex') : '';
      const p = this.pending.get(key);
      if (!p || p.host !== rinfo.address || p.port !== rinfo.port) return;
      this.pending.delete(key);
      clearTimeout(p.timer);
      if (y === 'e' || !msg.r || !Buffer.isBuffer(msg.r.id) || msg.r.id.length !== 20) return p.resolve(null);
      this._learn({ id: msg.r.id, host: rinfo.address, port: rinfo.port });
      if (Buffer.isBuffer(msg.ip) && msg.ip.length === 6) {
        if (p.seen) p.seen(unpackAddr(msg.ip));
        else this._vote(`${rinfo.address}:${rinfo.port}`, unpackAddr(msg.ip));
      }
      p.resolve(msg.r);
    } else if (y === 'q' && this.serve) {
      this._answer(msg, rinfo);
    }
  }

  _learn(n) {
    const k = `${n.host}:${n.port}`;
    const cur = this.known.get(k);
    if (cur) { cur.seen = Date.now(); cur.fails = 0; return; }
    if (this.known.size >= MAX_KNOWN) {
      let oldest = null;
      for (const [kk, v] of this.known) if (!oldest || v.seen < oldest[1].seen) oldest = [kk, v];
      this.known.delete(oldest[0]);
    }
    this.known.set(k, { id: Buffer.from(n.id), host: n.host, port: n.port, seen: Date.now(), fails: 0 });
  }

  // ---------- our public address, as nodes see it ----------

  _vote(from, addr) {
    this.votes = [{ from, addr: `${addr.host}:${addr.port}` }, ...this.votes.filter((v) => v.from !== from)].slice(0, 24);
    this.emit('vote');
  }

  /** { address: 'ip:port', hard: bool, votes }; confirmed once two nodes agree, or three each saw another port. */
  publicAddress() {
    const count = new Map();
    for (const v of this.votes) count.set(v.addr, (count.get(v.addr) || 0) + 1);
    let best = null;
    for (const [a, c] of count) if (!best || c > best[1]) best = [a, c];
    if (!best) return null;
    const ip = best[0].split(':')[0];
    const ports = new Set(this.votes.filter((v) => v.addr.startsWith(`${ip}:`)).map((v) => v.addr));
    // a "hard" router gives each destination its own port, so no two nodes need ever agree
    return { address: best[0], votes: best[1], hard: ports.size > 1 && best[1] < this.votes.length * 0.6, confirmed: best[1] >= 2 || ports.size >= 3 };
  }

  /** The address another socket of ours has outside: { host, port }, or null if nobody says. */
  async outside(send) {
    const nodes = [...this.known.values()].filter((n) => !n.fails).sort((a, b) => b.seen - a.seen).slice(0, 6);
    return new Promise((resolve) => {
      const all = nodes.map((n) => this.query(n, 'ping', {}, 1500, { send, seen: resolve }));
      Promise.all(all).then(() => resolve(null));
    });
  }

  // ---------- finding nodes ----------

  async bootstrap() {
    const seeds = [];
    for (const s of this.bootstrapList) {
      const m = /^(.*):(\d+)$/.exec(s);
      if (!m) continue;
      try { seeds.push({ host: await this.resolve(m[1]), port: Number(m[2]) }); } catch {}
    }
    await Promise.all(seeds.map((n) => this.query(n, 'find_node', { target: this.id })
      .then((r) => { if (r) parseNodes(r.nodes).forEach((x) => this._learn(x)); })));
    // only if the routers gave us few nodes: the first real lookup fills in the rest
    if (this.known.size && this.known.size < 16) await this.lookup(this.id, 'find_node');
    return this.known.size;
  }

  /**
   * Iterative lookup toward `target`, keeping several queries in flight and
   * asking the next-closest node as soon as any answer arrives. With q =
   * 'get', replies also carry a write token and any item stored there.
   * Returns every node that answered, closest first, with its reply.
   */
  lookup(target, q = 'get', extra = {}, found = null) {
    const cmp = xorCmp(target);
    const key = (n) => `${n.host}:${n.port}`;
    const seen = new Set();
    const answered = [];
    let cands = [...this.known.values()].sort(cmp).slice(0, K * 2);
    let inflight = 0;
    let asked = 0;
    const args = q === 'find_node' ? { target } : { target, ...extra };
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        answered.sort(cmp);
        resolve(answered);
      };
      const pump = () => {
        if (done) return;
        // keep asking until the K closest nodes we know of have all answered (or failed)
        const pending = cands.slice(0, K).filter((n) => !seen.has(key(n)));
        if ((!pending.length || asked >= 120) && inflight === 0) return finish();
        for (const n of pending.slice(0, Math.max(0, ALPHA * 2 - inflight))) {
          if (asked >= 120) break;
          seen.add(key(n));
          inflight++;
          asked++;
          this.query(n, q, args, 1000).then((r) => {
            inflight--;
            if (r) {
              answered.push({ ...n, id: Buffer.from(r.id), r });
              // what we came for: give the other queries a moment, then stop
              if (found && found(r)) setTimeout(finish, 250);
              for (const x of parseNodes(r.nodes)) {
                this._learn(x);
                if (!cands.some((c) => key(c) === key(x))) cands.push(x);
              }
              cands.sort(cmp);
              cands = cands.slice(0, K * 4);
            } else {
              cands = cands.filter((c) => key(c) !== key(n)); // didn't answer: don't wait on it
            }
            pump();
          });
        }
      };
      pump();
    });
  }

  // ---------- BEP 44 mutable items ----------

  /** Newest valid item for (pubkey, salt), or null. `near` reuses nodes from a previous lookup. */
  async getMutable(pub, salt, near) {
    const target = mutableTarget(pub, salt);
    let nodes = near && near.length >= 3 ? near : null;
    let replies;
    if (nodes) {
      replies = (await Promise.all(nodes.map((n) => this.query(n, 'get', { target }).then((r) => (r ? { ...n, r } : null))))).filter(Boolean);
      if (replies.length < 2) nodes = null;
    }
    const valid = (r) => Buffer.isBuffer(r.v) && Buffer.isBuffer(r.sig) && Buffer.isBuffer(r.k) && typeof r.seq === 'number'
      && r.k.equals(pub) && verifyEd25519(pub, signable(salt, r.seq, bencode.encode(r.v)), r.sig);
    if (!nodes) replies = await this.lookup(target, 'get', {}, valid);
    let best = null;
    for (const { r } of replies) {
      if (best && typeof r.seq === 'number' && r.seq <= best.seq) continue;
      if (!valid(r)) continue;
      best = { v: r.v, seq: r.seq };
    }
    return { item: best, nodes: replies.slice(0, K).map(({ id, host, port }) => ({ id, host, port })) };
  }

  /** Store v (a Buffer) under (keypair, salt) on the closest nodes. Returns how many took it. */
  async putMutable(kp, salt, seq, v) {
    const vEnc = bencode.encode(v);
    if (vEnc.length > MAX_V) throw new Error('DHT item too large');
    const target = mutableTarget(kp.publicKey, salt);
    const sig = crypto.sign(null, signable(salt, seq, vEnc), kp.privateKey);
    const nodes = await this.lookup(target, 'get');
    const withToken = nodes.filter((n) => Buffer.isBuffer(n.r.token)).slice(0, K);
    const res = await Promise.all(withToken.map((n) => this.query(n, 'put', {
      token: n.r.token, k: kp.publicKey, salt, seq, sig, v,
    })));
    return { stored: res.filter(Boolean).length, nodes: nodes.slice(0, K).map(({ id, host, port }) => ({ id, host, port })) };
  }

  // ---------- answering (tests' private DHT) ----------

  _token(host) { return crypto.createHmac('sha256', this.secret).update(host).digest().subarray(0, 8); }

  _closestCompact(target) {
    const nodes = [...this.known.values()].sort(xorCmp(target)).slice(0, K);
    return Buffer.concat(nodes.map((n) => Buffer.concat([n.id, packAddr(n.host, n.port)])));
  }

  _answer(msg, rinfo) {
    const a = msg.a || {};
    const q = Buffer.isBuffer(msg.q) ? msg.q.toString() : '';
    const reply = (r) => this._send({ t: msg.t, y: 'r', r: { id: this.id, ...r }, ip: packAddr(rinfo.address, rinfo.port) }, rinfo.address, rinfo.port);
    if (Buffer.isBuffer(a.id) && a.id.length === 20 && !msg.ro) this._learn({ id: a.id, host: rinfo.address, port: rinfo.port });
    const target = Buffer.isBuffer(a.target) && a.target.length === 20 ? a.target : null;
    if (q === 'ping') return reply({});
    if (q === 'find_node' && target) return reply({ nodes: this._closestCompact(target) });
    if (q === 'get_peers' && Buffer.isBuffer(a.info_hash)) return reply({ nodes: this._closestCompact(a.info_hash), token: this._token(rinfo.address) });
    if (q === 'get' && target) {
      const it = this.items.get(target.toString('hex'));
      return reply({ nodes: this._closestCompact(target), token: this._token(rinfo.address), ...(it || {}) });
    }
    if (q === 'put') {
      if (!Buffer.isBuffer(a.token) || !a.token.equals(this._token(rinfo.address))) return;
      if (!Buffer.isBuffer(a.k) || !Buffer.isBuffer(a.sig) || typeof a.seq !== 'number' || a.v === undefined) return;
      const salt = Buffer.isBuffer(a.salt) ? a.salt : Buffer.alloc(0);
      const vEnc = bencode.encode(a.v);
      if (vEnc.length > MAX_V || !verifyEd25519(a.k, signable(salt, a.seq, vEnc), a.sig)) return;
      const key = mutableTarget(a.k, salt).toString('hex');
      const cur = this.items.get(key);
      if (cur && cur.seq >= a.seq) return reply({});
      this.items.set(key, { k: a.k, seq: a.seq, sig: a.sig, v: a.v });
      return reply({});
    }
  }
}

module.exports = { Dht, keypairFromSeed, mutableTarget, verifyEd25519, signable, parseNodes, packAddr, unpackAddr, BOOTSTRAP };
