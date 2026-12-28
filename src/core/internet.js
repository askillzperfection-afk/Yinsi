'use strict';
// Finding each other over the internet, with no server of our own.
//
// 1. One UDP socket does everything: DHT lookups, the hole punch, and then
//    the link itself.
// 2. Our public address comes from DHT nodes' replies (they say what address
//    they saw us at). If none say, two public STUN servers are asked.
// 3. Each side leaves a sealed envelope in the DHT holding its current
//    addresses and a session number. Its location and key come from a secret
//    only the two of you have, and change every day: DHT nodes see an
//    unreadable blob under a meaningless code. The secret is derived from both
//    identity codes until you've connected once; after that, from your two
//    identity keys (ECDH), so even someone who learned both codes can't find
//    the envelopes.
// 4. Each side reads the other's envelope and both send small "punch" packets
//    to each other's addresses at once, which opens both routers for this one
//    conversation.
//    A "hard" router answers each destination from another port, so nobody can
//    know which. Then that side opens many ports at once, and the other knocks
//    on random ones until it meets one of them (the birthday paradox: 256 open
//    of 64,512, 1,000 knocks, 98 %). Between two hard routers that is hopeless.
//    Some networks (mobile ones above all) shut out whoever knocks before their
//    own side has written to them, for as long as the knocking goes on. So each
//    side also has a quiet port: it opens its own router with packets that end
//    after a few hops, before they reach the other network, and says nothing
//    more until the other side has got through to it.
// 5. The first way that is known to work in both directions (a punch was
//    answered) becomes a reliable stream (rudp.js), and the usual pinned TLS
//    link runs over it.
//
// All of it goes over IPv4. Where both sides have IPv6 as well, they also punch
// there: no router changes ports on it, so it works between hard ones too.
//
// A stream belongs to one pair of session numbers, ours and the peer's. When a
// stream ends we take a new number, so late packets of the old one (above all
// its goodbyes) can't touch the next, and a pair that has ended is never used
// again.
//
// Every Yinsi packet carries a 16-byte HMAC, so packets that don't come from
// your peer's copy of Yinsi are dropped unread.

const dgram = require('dgram');
const crypto = require('crypto');
const os = require('os');
const dns = require('dns');
const net = require('net');
const { EventEmitter } = require('events');
const { Dht, keypairFromSeed } = require('./dht');
const { RudpStream, DATA } = require('./rudp');
const invites = require('./invite');

const MAGIC = 0x59; // 'Y'
const K_PUNCH = 1;
const K_PUNCH_ACK = 2;
const K_STREAM = 3;
const HEAD = 18; // magic, kind, from session (8), to session (8)
const TAG = 16;
const DAY = 86_400_000;

const STUN_SERVERS = ['stun.l.google.com:19302', 'stun.cloudflare.com:3478'];
const FAST_FETCH = 5_000; // how often to look for the peer's envelope, at first
const SLOW_FETCH = 15_000; // …and after the first 3 minutes (a repeat look asks ~8 nodes)
const FAST_FOR = 3 * 60_000;
const REPUBLISH = 20 * 60_000;
const ENVELOPE_FRESH = 3 * 3_600_000;
const PUNCH_FOR = 8_000;
const PUNCH_EVERY = 250;
const PUNCH_AGAIN = 20_000; // …and again after this long, for the first five minutes; then every minute
const WIDE_FOR = 30_000; // long enough for both sides to be at it together
const DOORS = 256; // open ports on the side with the hard router…
const KNOCKS = 25; // …and how many the other side tries per round, 100 a second
const WIDE_AGAIN = 60_000; // on the clock's minutes, so that both sides start together
const WIDE_LATER = 5 * 60_000; // after five minutes in vain
const SURE = 100_000; // this long in vain with someone who is there: something is in the way
const DEAF = 45_000; // this long without any answer from the DHT
const FEW_HOPS = 4; // past our own router (or two), but not into the other network
const STAY = 3_000; // an address that was heard from this recently still works

const hkdf = (ikm, info) => Buffer.from(crypto.hkdfSync('sha256', ikm, Buffer.from('yinsi-meet-v1'), Buffer.from(info), 32));
const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();

const is6 = (host) => host.includes(':');
const joinAddr = (a) => (is6(a.host) ? `[${a.host}]:${a.port}` : `${a.host}:${a.port}`);
/** The network part of an IPv6 address (its first 64 bits), to tell a neighbour. */
function net6(host) {
  const [head, tail = ''] = host.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const all = host.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return all.slice(0, 4).map((x) => parseInt(x, 16)).join(':');
}

function isPrivate(host) {
  return /^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host);
}

function localAddresses(port, interfaces) {
  const out = [];
  for (const list of Object.values(interfaces)) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      out.push(`${a.address}:${port}`);
    }
  }
  return out.slice(0, 6);
}

/** Our IPv6 addresses that work across the internet: 2000::/3, without the old tunnels. */
function globalAddresses(interfaces) {
  const all = Object.values(interfaces).flatMap((list) => list || []);
  return all.filter((a) => (a.family === 'IPv6' || a.family === 6) && !a.internal && /^[23]/.test(a.address) && !/^(2002:|2001:0?:|2001:0:)/.test(a.address)).map((a) => a.address).slice(0, 4);
}

/** The day slots in use: today, plus the neighbouring day within 30 minutes of midnight (UTC), for clock differences. */
function nearDays(now = Date.now()) {
  const day = Math.floor(now / DAY);
  const into = now - day * DAY;
  const days = [day];
  if (into < 30 * 60_000) days.push(day - 1);
  if (DAY - into < 30 * 60_000) days.push(day + 1);
  return days;
}

function splitAddr(s) {
  const m = /^(\d+\.\d+\.\d+\.\d+):(\d+)$/.exec(String(s)) || /^\[([0-9a-f:.]+)\]:(\d+)$/i.exec(String(s));
  const port = m ? Number(m[2]) : 0;
  return m && net.isIP(m[1]) && port > 0 && port < 65536 ? { host: m[1], port } : null; // sending to anything else throws
}

class Internet extends EventEmitter {
  /**
   * @param opts.identity  { key, cert, fingerprint }
   * @param opts.link  PeerLink
   * @param opts.createSocket, opts.interfaces  in place of the system's (tests)
   * @param opts.sure, opts.deaf  how long before we say what is wrong (tests)
   */
  constructor(opts) {
    super();
    this.identity = opts.identity;
    this.link = opts.link;
    this.createSocket = opts.createSocket || ((o) => dgram.createSocket(o));
    this.sure = opts.sure || SURE;
    this.deaf = opts.deaf || DEAF;
    this.interfaces = opts.interfaces || (() => os.networkInterfaces());
    this.cfg = { enabled: false, peerFingerprint: '', peerCert: '', udpPort: 47820, bootstrap: [], stun: STUN_SERVERS };
    this.sock = null;
    this.sock6 = null;
    this.doors = new Set(); // more sockets, while we open many ports at once
    this.quiet = null; // { sock, addr, asking }: a port that only answers
    this.dht = null;
    this.session = crypto.randomBytes(8);
    this.oldSessions = []; // our recent ones: punches meant for them still count
    this.ended = new Set(); // "ours|theirs" of streams that are over
    this.stream = null;
    this.state = 'off';
    this.error = '';
    this.searchGen = 0;
    this.lastPeerAddrs = [];
    this.peerSeenAt = 0;
    this.note = null; // what theirs said: { s, router, addrs, since, told }
    this.deafSince = 0;
    this.hadLink = false; // connected before, since Yinsi started
    this.published = { at: 0, key: '' };
    this.nearCache = new Map();
    this.punching = null;
    this.punchedFor = { key: '', at: 0 };
    this.stunAddr = null;
    this.peerUsesCodes = false;
    this.meetGen = 0;
  }

  // ---------- setup ----------

  configure(cfg) {
    const prev = this.cfg;
    this.cfg = { ...this.cfg, ...cfg };
    if (!this.cfg.stun) this.cfg.stun = STUN_SERVERS;
    // under test, only a private DHT: never the public one or STUN
    const testing = process.env.YINSI_TEST || process.env.YINSI_AUTOTEST;
    if (testing) this.cfg.stun = [];
    const want = this.cfg.enabled && !!(this.cfg.peerFingerprint || this.cfg.meet) && !(testing && !this.cfg.bootstrap.length);
    const rebind = prev.udpPort !== this.cfg.udpPort || String(prev.bootstrap) !== String(this.cfg.bootstrap);
    const repeer = prev.peerFingerprint !== this.cfg.peerFingerprint || prev.peerCert !== this.cfg.peerCert;
    if (!want) return this.stop();
    if (this.sock && rebind) this.stop();
    if (repeer) { this.published = { at: 0, key: '' }; this.nearCache.clear(); this.peerUsesCodes = false; this.note = null; this.peerSeenAt = 0; this.hadLink = false; }
    if (this.cfg.peerCert && (!this.certSince || prev.peerCert !== this.cfg.peerCert)) this.certSince = Date.now();
    if (!this.sock) return this.start();
    if (repeer) this._kick();
    if (JSON.stringify(prev.meet || null) !== JSON.stringify(this.cfg.meet || null)) this._meet();
  }

  start() {
    if (this.sock) return;
    this.state = 'starting';
    this.error = '';
    const sock = this.createSocket({ type: 'udp4', reuseAddr: false });
    this.sock = sock;
    sock.on('message', (buf, rinfo) => this._onPacket(buf, rinfo));
    sock.on('error', (e) => {
      if (this.sock !== sock) return;
      // taken by another program, or by Windows itself: it keeps blocks of ports, other ones after each restart (EACCES)
      if (!sock.boundOnce && ['EADDRINUSE', 'EACCES'].includes(e.code) && this.cfg.udpPort) {
        sock.close();
        this.sock = null;
        const keep = this.cfg.udpPort;
        this.cfg.udpPort = 0; // any free port
        this.start();
        this.cfg.udpPort = keep;
        return;
      }
      this.error = e.message;
      this._status();
    });
    sock.bind(this.cfg.udpPort || 0, () => {
      sock.boundOnce = true;
      try { sock.setRecvBufferSize(4 * 1024 * 1024); sock.setSendBufferSize(4 * 1024 * 1024); } catch {}
      this.port = sock.address().port;
      this._start6(this.port);
      this.dht = new Dht({
        send: (b, port, host) => this._raw(b, port, host),
        bootstrap: this.cfg.bootstrap,
        lookup: (h) => this._resolve(h),
      });
      this.dht.on('vote', () => this._status());
      this._kick();
      this._meet();
    });
  }

  /** The same over IPv6. A computer without it goes on without it. */
  _start6(port) {
    const main = this.sock;
    let sock;
    try { sock = this.createSocket({ type: 'udp6', ipv6Only: true, reuseAddr: false }); } catch { return; }
    let bound = false;
    sock.on('message', (buf, rinfo) => { if (buf[0] === MAGIC) this._onPacket(buf, rinfo); });
    sock.on('error', () => {
      if (this.sock6 === sock) this.sock6 = null;
      try { sock.close(); } catch {}
      if (!bound && port && this.sock === main) this._start6(0); // that port is taken: any other
    });
    sock.bind(port, () => {
      bound = true;
      if (this.sock !== main) { sock.close(); return; }
      try { sock.setRecvBufferSize(4 * 1024 * 1024); sock.setSendBufferSize(4 * 1024 * 1024); } catch {}
      this.sock6 = sock;
      this.port6 = sock.address().port;
    });
  }

  stop() {
    this.searchGen++;
    this.meetGen++;
    clearTimeout(this.wakeTimer);
    clearTimeout(this.meetTimer);
    this._stopPunch();
    this._closeQuiet();
    if (this.stream) {
      const s = this.stream;
      this.stream = null;
      s.destroy(); // sends its goodbye, so before the sockets go
    }
    if (this.dht) this.dht.close();
    this.dht = null;
    if (this.sock) {
      // let the stream's goodbye packets leave before the socket closes
      const old = [this.sock, this.sock6, ...this.doors].filter(Boolean);
      setTimeout(() => { for (const x of old) try { x.close(); } catch {} }, 150);
    }
    this.sock = null;
    this.sock6 = null;
    this.doors.clear();
    this.state = 'off';
    this._status();
  }

  /** The link connected or dropped (by any route). */
  linkChanged(connected) {
    if (!this.sock) return;
    if (connected) {
      this.searchGen++; // stop looking: no more DHT traffic while connected
      clearTimeout(this.wakeTimer);
      this._closeQuiet();
      this.state = 'connected';
      this.hadLink = true;
      this.deafSince = 0;
      this._status();
    } else {
      this._kick();
    }
  }

  status() {
    const pub = this.dht ? this.dht.publicAddress() : null;
    const addr = pub && pub.confirmed ? pub.address : this.stunAddr || (pub ? pub.address : '');
    return {
      enabled: !!this.cfg.enabled,
      state: this.state,
      error: this.error,
      publicAddress: addr || '',
      router: pub && pub.confirmed ? (pub.hard ? 'hard' : 'easy') : 'unknown',
      dhtNodes: this.dht ? this.dht.known.size : 0,
      port: this.port || 0,
      peerSeenAt: this.peerSeenAt,
      blocked: this._blocked(),
      stun: this.cfg.stun || [],
    };
  }

  /**
   * Why it doesn't work, as far as we can tell:
   * 'strict'   both routers are, and there is no other way
   * 'apart'    we were both looking for a while, and nothing gets through
   * 'network'  nobody out there answers us at all
   * '' if it does, may still, or if they may just not be there.
   */
  _blocked() {
    if (this.state !== 'searching' || this.link.connected) return '';
    const now = Date.now();
    if (this.deafSince && now - this.deafSince > this.deaf) return 'network';
    const { note } = this;
    if (!note) return '';
    const age = now - this.peerSeenAt;
    // Did they leave it while we were looking? After a connection the old note is still out there, also if they just closed Yinsi.
    const there = this.peerSeenAt > this.searchStart + (this.hadLink ? 5_000 : -60_000);
    const tried = now - Math.max(note.since, this.searchStart);
    const pub = this.dht && this.dht.publicAddress();
    if (pub && pub.confirmed && pub.hard && note.router === 'hard') {
      const both6 = note.addrs.some((a) => a.startsWith('[')) && this._myAddresses().some((a) => a.startsWith('['));
      const oneRoof = note.addrs.some((a) => a.startsWith(`${pub.address.split(':')[0]}:`));
      if (!both6 && !oneRoof && (there || !this.hadLink) && tried > PUNCH_FOR && age < ENVELOPE_FRESH) return 'strict';
    }
    return there && tried > this.sure && age < 1.5 * REPUBLISH ? 'apart' : '';
  }

  _status() { this.emit('status', this.status()); }

  async _resolve(host) {
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
    const r = await dns.promises.lookup(host, { family: 4 });
    return r.address;
  }

  _raw(buf, port, host) {
    if (!this.sock) return;
    this.sock.send(buf, port, host, () => {});
  }

  // ---------- keys ----------

  _secrets() {
    const mine = this.identity.fingerprint;
    const peer = this.cfg.peerFingerprint;
    const codes = hkdf(Buffer.from([mine, peer].sort().join(''), 'hex'), 'codes');
    const out = [];
    if (this.cfg.peerCert) {
      try {
        const peerKey = new crypto.X509Certificate(Buffer.from(this.cfg.peerCert, 'base64')).publicKey;
        const shared = crypto.diffieHellman({ privateKey: crypto.createPrivateKey(this.identity.key), publicKey: peerKey });
        out.push({ name: 'pair', secret: hkdf(shared, 'pair') });
      } catch {}
    }
    out.push({ name: 'codes', secret: codes });
    return out;
  }

  get linkKey() {
    if (!this._linkKey || this._linkKeyFor !== this.cfg.peerFingerprint) {
      const codes = this._secrets().find((s) => s.name === 'codes').secret;
      this._linkKey = hkdf(codes, 'link');
      this._linkKeyFor = this.cfg.peerFingerprint;
    }
    return this._linkKey;
  }

  _side(mine) {
    const meFirst = this.identity.fingerprint < this.cfg.peerFingerprint;
    return (mine ? meFirst : !meFirst) ? 'a' : 'b';
  }

  _slot(secret, day, side) {
    const kp = keypairFromSeed(hmac(secret, `key|${day}`));
    const salt = hmac(secret, `slot|${day}|${side}`).subarray(0, 20);
    return { kp, salt, envKey: hmac(secret, 'envelope') };
  }

  _newSession() {
    this.oldSessions = [this.session, ...this.oldSessions].slice(0, 8);
    this.session = crypto.randomBytes(8);
  }

  _pair(mine, theirs) { return `${mine.toString('hex')}|${theirs.toString('hex')}`; }

  // ---------- an invite (see invite.js) ----------

  /**
   * cfg.meet: { role, secret, until }. 'join': leave our identity code where the
   * one who invited us looks. 'invite': look there. Also while connected to
   * someone, as an invite can be for someone else.
   */
  async _meet() {
    const gen = ++this.meetGen;
    clearTimeout(this.meetTimer);
    const { meet } = this.cfg;
    if (!meet || !this.dht) return;
    const at = invites.place(meet.secret);
    const live = () => gen === this.meetGen && !!this.dht;
    const t0 = Date.now();
    let near;
    let left = 0;
    while (live()) {
      if (Date.now() >= meet.until) { this.emit('meet-over', meet); return; }
      try {
        if (this.dht.known.size < 4) await this.dht.bootstrap();
        if (!live()) return;
        if (meet.role === 'join') {
          if (Date.now() - left > REPUBLISH) {
            const { stored } = await this.dht.putMutable(at.kp, at.salt, Math.floor(Date.now() / 1000), invites.seal(at, this.identity.fingerprint));
            if (stored) left = Date.now();
          }
        } else {
          const { item, nodes } = await this.dht.getMutable(at.kp.publicKey, at.salt, near);
          if (!live()) return;
          if (nodes.length) near = nodes;
          const fp = item ? invites.open(at, item.v) : '';
          if (fp && fp !== this.identity.fingerprint) { this.emit('joined', { fp, secret: meet.secret }); return; }
        }
      } catch {}
      await new Promise((r) => { if (live()) this.meetTimer = setTimeout(r, Date.now() - t0 < FAST_FOR ? FAST_FETCH : SLOW_FETCH); });
    }
  }

  // ---------- the search loop ----------

  _kick() {
    if (!this.sock || !this.dht) return;
    if (!this.cfg.peerFingerprint) { // only an invite is out
      this.searchGen++;
      clearTimeout(this.wakeTimer);
      this.state = 'inviting';
      this._status();
      return;
    }
    if (this.link.connected) { this.linkChanged(true); return; }
    const gen = ++this.searchGen;
    clearTimeout(this.wakeTimer);
    this.searchStart = Date.now();
    this.state = 'searching';
    this._status();
    // the peer was here a moment ago: try its last addresses straight away
    if (this.lastPeerAddrs.length) this._punch(this.lastPeerAddrs, null);
    this._loop(gen).catch((e) => { this.error = e.message; this._status(); });
  }

  async _loop(gen) {
    const live = () => gen === this.searchGen && this.sock && this.dht;
    let bootWait = 5_000;
    while (live()) {
      // still nothing: the last addresses may work again once a lost connection is back
      if (!this.punching && this.lastPeerAddrs.length && Date.now() - this.searchStart < FAST_FOR) this._punch(this.lastPeerAddrs, null);
      if (this.dht.known.size < 4) {
        const n = await this.dht.bootstrap().catch(() => 0);
        if (!live()) return;
        if (!n) {
          this.deafSince ||= Date.now();
          this.error = 'Can\'t reach the DHT yet (no internet, or UDP is blocked). Retrying.';
          this._status();
          await this._sleep(bootWait, gen);
          bootWait = Math.min(60_000, bootWait * 2);
          continue;
        }
        this.error = '';
        this.deafSince = 0;
      }
      await Promise.all([this._learnAddress(gen), this._keepQuiet()]);
      if (!live()) return;
      // leave our note and look for theirs at the same time
      await Promise.all([this._publish().catch(() => {}), this._fetch().catch(() => {})]);
      this._status();
      if (!live()) return;
      await this._sleep(Date.now() - this.searchStart < FAST_FOR ? FAST_FETCH : SLOW_FETCH, gen);
    }
  }

  _sleep(ms, gen) {
    return new Promise((resolve) => {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = setTimeout(resolve, ms);
      this.wakeResolve = resolve;
      if (gen !== this.searchGen) resolve();
    });
  }

  async _learnAddress(gen) {
    const pub = this.dht.publicAddress();
    if (pub && pub.confirmed) return;
    // a few nodes usually tell us within seconds; ask STUN only if they don't
    for (let i = 0; i < 10 && gen === this.searchGen; i++) {
      const p = this.dht.publicAddress();
      if (p && p.confirmed) return;
      await new Promise((r) => setTimeout(r, 300));
    }
    if (gen !== this.searchGen || !this.cfg.stun.length || this.stunAddr) return;
    this.stunAddr = await this._stun().catch(() => null);
  }

  _myAddresses() {
    const set = new Set();
    const pub = this.dht && this.dht.publicAddress();
    // behind a hard router every node names another port and none is of use: keep to one, or our note would change all the time
    const host = pub && pub.address.split(':')[0];
    if (pub && !(pub.hard && this.hardAddr && this.hardAddr.startsWith(`${host}:`))) this.hardAddr = pub.address;
    if (pub) set.add(this.hardAddr);
    if (this.stunAddr) set.add(this.stunAddr);
    const all = this.interfaces();
    if (this.sock6) for (const host6 of globalAddresses(all)) set.add(`[${host6}]:${this.port6}`);
    for (const a of localAddresses(this.port, all)) set.add(a);
    return [...set].slice(0, 12);
  }

  async _publish() {
    const addrs = this._myAddresses();
    const st = this.status();
    const q = this.quiet && this.quiet.addr && st.router !== 'hard' ? this.quiet.addr : undefined;
    const key = `${this.session.toString('hex')}|${st.router}|${addrs.join(',')}|${q}|${this.cfg.peerCert ? 1 : 0}|${this.peerUsesCodes ? 1 : 0}`;
    const dayKey = `${key}|${nearDays().join(',')}`;
    if (this.published.key === dayKey && Date.now() - this.published.at < REPUBLISH) return;
    const body = Buffer.from(JSON.stringify({
      v: 1, s: this.session.toString('hex'), t: Math.floor(Date.now() / 1000), a: addrs, r: st.router, q,
    }));
    const secrets = this._secrets();
    // with the stronger secret, publish only under it, unless the peer is
    // still looking under the identity-code one (it hasn't got our key yet)
    const use = secrets.length > 1 && !this.peerUsesCodes ? [secrets[0]] : secrets;
    const days = nearDays();
    const puts = [];
    for (const { secret } of use) {
      for (const d of days) {
        const { kp, salt, envKey } = this._slot(secret, d, this._side(true));
        const iv = crypto.randomBytes(12);
        const c = crypto.createCipheriv('aes-256-gcm', envKey, iv);
        c.setAAD(salt);
        const sealed = Buffer.concat([iv, c.update(body), c.final(), c.getAuthTag()]);
        puts.push(this.dht.putMutable(kp, salt, Math.floor(Date.now() / 1000), sealed).then((r) => r.stored, () => 0));
      }
    }
    const stored = (await Promise.all(puts)).reduce((a, b) => a + b, 0);
    if (stored) this.published = { at: Date.now(), key: dayKey };
  }

  async _fetch() {
    let best = null;
    // every slot the peer might be using, looked up at the same time
    const looks = [];
    for (const { name, secret } of this._secrets()) {
      for (const d of nearDays()) {
        looks.push((async () => {
          const { kp, salt, envKey } = this._slot(secret, d, this._side(false));
          const cacheKey = `${name}|${d}`;
          const { item, nodes } = await this.dht.getMutable(kp.publicKey, salt, this.nearCache.get(cacheKey));
          if (nodes.length) this.nearCache.set(cacheKey, nodes);
          if (!item) return;
          try {
            const v = item.v;
            const dc = crypto.createDecipheriv('aes-256-gcm', envKey, v.subarray(0, 12));
            dc.setAAD(salt);
            dc.setAuthTag(v.subarray(v.length - 16));
            const env = JSON.parse(Buffer.concat([dc.update(v.subarray(12, v.length - 16)), dc.final()]).toString('utf8'));
            if (!best || env.t > best.env.t) best = { env, name };
          } catch {}
        })());
      }
    }
    await Promise.all(looks);
    if (!best) return;
    const { env, name } = best;
    // the peer only knows the identity-code secret: publish there too (an
    // envelope from before we had its certificate doesn't count)
    const peerUsesCodes = name === 'codes' && this._secrets().length > 1 && env.t * 1000 > (this.certSince || 0);
    if (peerUsesCodes !== this.peerUsesCodes) { this.peerUsesCodes = peerUsesCodes; this.published = { at: 0, key: '' }; }
    if (Date.now() / 1000 - env.t > ENVELOPE_FRESH / 1000) return;
    this.peerSeenAt = env.t * 1000;
    const addrs = (Array.isArray(env.a) ? env.a : []).map(String).filter(splitAddr).slice(0, 12);
    const mine = this.status().router;
    const wide = mine === 'hard' && env.r !== 'hard' ? 'doors' : mine !== 'hard' && env.r === 'hard' ? 'knock' : '';
    const quiet = splitAddr(env.q) ? String(env.q) : '';
    const key = `${env.s}|${wide}|${addrs.join(',')}|${quiet}`;
    const now = Date.now();
    if (!this.note || this.note.s !== env.s) this.note = { s: env.s, since: now, told: false };
    Object.assign(this.note, { router: env.r, addrs });
    if (!this.note.told && now - this.note.since > WIDE_FOR) { // in vain so far: leave ours again, so they see that we are there
      this.note.told = true;
      this.published = { at: 0, key: '' };
    }
    const { at } = this.punchedFor;
    const every = now - this.searchStart < WIDE_LATER ? WIDE_AGAIN : WIDE_LATER;
    const again = wide ? Math.floor(now / every) !== Math.floor(at / every) : now - at > (every === WIDE_AGAIN ? PUNCH_AGAIN : 60_000);
    // punch when the envelope is new, or again now and then while it's recent
    if (this.punchedFor.key !== key || (again && now / 1000 - env.t < 1800)) {
      this.punchedFor = { key, at: now };
      this._punch(addrs, Buffer.from(String(env.s), 'hex'), wide, quiet);
    }
  }

  // ---------- hole punching ----------

  /** @param wide  'doors': also open many ports; 'knock': also try many of theirs */
  _punch(addrs, peerSession, wide = '', quiet = '') {
    this._stopPunch();
    const targets = addrs.map(splitAddr).filter(Boolean);
    if (!targets.length) return;
    const until = Date.now() + (wide ? WIDE_FOR : PUNCH_FOR);
    const router = wide && targets.find((t) => !is6(t.host) && !isPrivate(t.host)); // theirs
    const p = { timer: null, tried: new Set(), turn: 0 };
    const round = () => {
      if (Date.now() > until || this.link.connected || !this.sock) {
        if (this.punching === p) this._stopPunch(); else clearInterval(p.timer);
        return;
      }
      const ts = Buffer.alloc(8);
      ts.writeBigUInt64BE(BigInt(Date.now()));
      // the quiet port first: it must be open before they write to it
      this._knockQuietly(targets, peerSession);
      for (const t of targets) this._sendY(K_PUNCH, ts, t, peerSession);
      if (quiet) this._sendY(K_PUNCH, ts, splitAddr(quiet), peerSession);
      if (router && wide === 'knock') {
        for (let i = 0; i < KNOCKS; i++) {
          const port = crypto.randomInt(1024, 65536);
          if (p.tried.has(port)) continue;
          p.tried.add(port);
          this._sendY(K_PUNCH, ts, { host: router.host, port }, peerSession);
        }
      } else if (router) {
        // all open within two seconds, then each once every five, so the router keeps them open
        const doors = [...this.doors];
        for (let i = 0; i < DOORS / 20; i++) if (doors.length) this._sendY(K_PUNCH, ts, router, peerSession, this.session, doors[p.turn++ % doors.length]);
        for (let i = doors.length; i < Math.min(DOORS, doors.length + 32); i++) this._openDoor((door) => this._sendY(K_PUNCH, ts, router, peerSession, this.session, door));
      }
    };
    p.timer = setInterval(round, PUNCH_EVERY);
    this.punching = p;
    round();
  }

  _stopPunch() {
    if (this.punching) clearInterval(this.punching.timer);
    this.punching = null;
    this._closeDoors();
  }

  _openDoor(then) {
    let door;
    try { door = this.createSocket({ type: 'udp4', reuseAddr: false }); } catch { return; }
    this.doors.add(door);
    door.on('message', (buf, rinfo) => { if (buf[0] === MAGIC) this._onPacket(buf, rinfo, door); });
    door.on('error', () => { if (this.doors.delete(door)) try { door.close(); } catch {} });
    door.bind(0, () => { if (this.doors.has(door)) then(door); });
  }

  /** Open the quiet port, find out its address outside, and keep the router from forgetting it. */
  async _keepQuiet() {
    if (!this.quiet) {
      let sock;
      try { sock = this.createSocket({ type: 'udp4', reuseAddr: false }); } catch { return; }
      const q = { sock, addr: '', asking: true };
      this.quiet = q;
      sock.on('message', (buf, rinfo) => {
        if (buf[0] === 0x64 && this.dht) this.dht.onMessage(buf, rinfo);
        else if (buf[0] === MAGIC) this._onPacket(buf, rinfo, sock);
      });
      const bound = await new Promise((resolve) => {
        sock.on('error', () => resolve(false)); // later ones only say that a packet ended on its way, as it should
        sock.bind(0, () => resolve(true));
      });
      if (!bound && this.quiet === q) this._closeQuiet();
      if (this.quiet !== q) return;
    }
    const q = this.quiet;
    if (this.punching && q.addr) return; // the punches keep it open
    q.asking = true;
    const sent = [];
    try {
      q.sock.setTTL(64);
      const seen = await this.dht.outside((buf, port, host) => sent.push(new Promise((r) => { q.sock.send(buf, port, host, r); })));
      await Promise.all(sent);
      if (this.quiet !== q) return;
      if (seen) q.addr = joinAddr(seen);
      q.sock.setTTL(FEW_HOPS);
      q.asking = false;
      // they may read our note much later than we theirs: by then it must still be open for them
      if (this.note && !this.link.connected) this._knockQuietly(this.note.addrs.map(splitAddr).filter(Boolean), Buffer.from(String(this.note.s), 'hex'));
    } catch { if (this.quiet === q) this._closeQuiet(); }
  }

  /** Open our router for them at the quiet port. These packets don't arrive. */
  _knockQuietly(targets, peerSession) {
    if (!this.quiet || this.quiet.asking) return;
    const ts = Buffer.alloc(8);
    ts.writeBigUInt64BE(BigInt(Date.now()));
    for (const t of targets) if (!is6(t.host) && !isPrivate(t.host)) this._sendY(K_PUNCH, ts, t, peerSession, this.session, this.quiet.sock);
  }

  _closeQuiet() {
    const q = this.quiet;
    this.quiet = null;
    if (q) try { q.sock.close(); } catch {}
  }

  /** All but the one the stream goes through. */
  _closeDoors() {
    for (const door of this.doors) {
      if (this.stream && this.stream.door === door) continue;
      this.doors.delete(door);
      try { door.close(); } catch {}
    }
  }

  _sendY(kind, body, to, peerSession, mine = this.session, door = null) {
    const sock = door ? (this.doors.has(door) || (this.quiet && this.quiet.sock === door)) && door : is6(to.host) ? this.sock6 : this.sock;
    if (!sock) return;
    const head = Buffer.alloc(HEAD);
    head[0] = MAGIC;
    head[1] = kind;
    mine.copy(head, 2);
    if (peerSession) peerSession.copy(head, 10);
    const tag = crypto.createHmac('sha256', this.linkKey).update(head).update(body).digest().subarray(0, TAG);
    sock.send([head, body, tag], to.port, to.host, () => {});
  }

  // ---------- incoming packets ----------

  _onPacket(buf, rinfo, door = null) {
    if (!buf.length) return;
    if (buf[0] === 0x64) { if (this.dht) this.dht.onMessage(buf, rinfo); return; } // 'd': DHT
    if (buf.length >= 20 && buf[0] <= 1 && buf.readUInt32BE(4) === 0x2112a442) { this._onStun(buf); return; }
    if (buf[0] !== MAGIC || buf.length < HEAD + TAG || !this.cfg.peerFingerprint) return;
    const body = buf.subarray(HEAD, buf.length - TAG);
    const tag = crypto.createHmac('sha256', this.linkKey).update(buf.subarray(0, buf.length - TAG)).digest().subarray(0, TAG);
    if (!crypto.timingSafeEqual(tag, buf.subarray(buf.length - TAG))) return;
    const from = buf.subarray(2, 10);
    const to = buf.subarray(10, 18);
    const kind = buf[1];
    // meant for an earlier stream or run of ours? A punch may be: the peer read an older envelope.
    const forUs = to.equals(this.session) || to.equals(Buffer.alloc(8))
      || (kind !== K_STREAM && this.oldSessions.some((s) => to.equals(s)));
    if (!forUs) return;
    const addr = { host: rinfo.address, port: rinfo.port };
    if (door && this.quiet && this.quiet.sock === door) { // they got through to it: from now on it's a door like the others
      this.quiet = null;
      this.doors.add(door);
      try { door.setTTL(64); } catch {}
    }
    if (kind === K_PUNCH) {
      if (body.length !== 8 || Math.abs(Date.now() - Number(body.readBigUInt64BE(0))) > 120_000) return;
      this._sendY(K_PUNCH_ACK, Buffer.alloc(0), addr, Buffer.from(from), this.session, door);
      this._heardPunch(Buffer.from(from), addr, door);
    } else if (kind === K_PUNCH_ACK) {
      this._peerSeen(Buffer.from(from), addr, false, door);
    } else if (kind === K_STREAM) {
      // only data starts a stream; acknowledgements and goodbyes need one that exists
      const s = this._peerSeen(Buffer.from(from), addr, body[0] !== DATA, door, true);
      if (s) s.input(body);
    }
  }

  /** A punch only shows that they reach us. Ask back the same way: the answer shows that we reach them. */
  _heardPunch(session, addr, door) {
    const s = this.stream;
    const now = Date.now();
    if (s && !s.destroyed && s.peerSession.equals(session)) {
      if (s.addr.port === addr.port && s.addr.host === addr.host && s.door === door) { s.heardAt = now; return; }
      if (now - s.heardAt <= STAY) return;
    } else if (this.link.connected && !s) return; // already linked another way
    if (this.ended.has(this._pair(this.session, session))) return;
    const ts = Buffer.alloc(8);
    ts.writeBigUInt64BE(BigInt(now));
    this._sendY(K_PUNCH, ts, addr, session, this.session, door);
  }

  /** A genuine packet from the peer arrived from `addr`, on a way that works in both directions. Returns the stream to feed. */
  _peerSeen(session, addr, onlyExisting, door = null, streaming = false) {
    if (this.ended.has(this._pair(this.session, session))) return null; // a late packet
    const s = this.stream;
    if (s && !s.destroyed) {
      if (s.peerSession.equals(session)) {
        const now = Date.now();
        if (s.addr.port === addr.port && s.addr.host === addr.host && s.door === door) { s.heardAt = now; return s; }
        // Another way to them: their router changed port, or several ways work at
        // once. While ours still does, one side stays and the other follows it.
        const follow = streaming && this.identity.fingerprint > this.cfg.peerFingerprint;
        if (follow || now - s.heardAt > STAY) Object.assign(s, { addr, door, heardAt: now });
        return s;
      }
      if (onlyExisting) return null;
      // the peer restarted or reconnected: its old stream is gone
      this.stream = null;
      this._ended(s);
      s.quiet = true;
      s.destroy();
    }
    if (onlyExisting) return null;
    if (this.link.connected) return null; // already linked another way
    return this._openStream(session, addr, door);
  }

  _ended(stream) {
    this.ended.add(this._pair(stream.mySession, stream.peerSession));
    if (this.ended.size > 64) this.ended.delete(this.ended.values().next().value);
  }

  _openStream(session, addr, door) {
    const near = is6(addr.host) && globalAddresses(this.interfaces()).some((a) => net6(a) === net6(addr.host));
    const route = near || isPrivate(addr.host) ? 'lan' : 'internet';
    const label = joinAddr(addr);
    const stream = new RudpStream({
      send: (pkt) => this._sendY(K_STREAM, pkt, stream.addr, stream.peerSession, stream.mySession, stream.door),
      label,
    });
    Object.assign(stream, { addr, door, heardAt: Date.now() });
    stream.peerSession = session;
    stream.mySession = this.session;
    this.stream = stream;
    stream.on('error', () => {});
    stream.on('close', () => {
      if (this.stream !== stream) return;
      this.stream = null;
      this._ended(stream);
      this._newSession();
      this.lastPeerAddrs = [joinAddr(stream.addr)];
      this._closeDoors();
      if (!this.link.connected) this._kick();
    });
    this._stopPunch();
    this.link.adoptStream(stream, { route, label });
    return stream;
  }

  // ---------- STUN (only if DHT nodes didn't tell us our address) ----------

  async _stun() {
    const tid = crypto.randomBytes(12);
    const req = Buffer.alloc(20);
    req.writeUInt16BE(0x0001, 0);
    req.writeUInt32BE(0x2112a442, 4);
    tid.copy(req, 8);
    this.stunWait = { tid, resolve: null };
    const answer = new Promise((resolve) => { this.stunWait.resolve = resolve; });
    for (const s of this.cfg.stun) {
      const m = /^(.*):(\d+)$/.exec(s);
      if (!m) continue;
      try { this._raw(req, Number(m[2]), await this._resolve(m[1])); } catch {}
    }
    const t = new Promise((r) => setTimeout(() => r(null), 3000));
    return Promise.race([answer, t]);
  }

  _onStun(buf) {
    const w = this.stunWait;
    if (!w || buf.readUInt16BE(0) !== 0x0101 || !buf.subarray(8, 20).equals(w.tid)) return;
    let o = 20;
    while (o + 4 <= buf.length) {
      const type = buf.readUInt16BE(o);
      const len = buf.readUInt16BE(o + 2);
      const v = buf.subarray(o + 4, o + 4 + len);
      if ((type === 0x0020 || type === 0x0001) && v.length >= 8 && v[1] === 1) {
        const x = type === 0x0020;
        const port = v.readUInt16BE(2) ^ (x ? 0x2112 : 0);
        const ip = [0, 1, 2, 3].map((i) => v[4 + i] ^ (x ? [0x21, 0x12, 0xa4, 0x42][i] : 0)).join('.');
        this.stunWait = null;
        w.resolve(`${ip}:${port}`);
        return;
      }
      o += 4 + len + ((4 - (len % 4)) % 4);
    }
  }
}

module.exports = { Internet, STUN_SERVERS, isPrivate, splitAddr, joinAddr };
