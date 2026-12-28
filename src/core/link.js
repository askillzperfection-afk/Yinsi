'use strict';
// The encrypted peer link. Both sides listen on a TCP port and also dial the
// peer, so it works when only one side is reachable. Every connection is
// mutual TLS 1.3, and the other side's certificate fingerprint has to match the
// identity code you saved for your peer, or it is dropped straight after the
// handshake, before any data is read.
//
// Wire format on top of TLS: [u32 length][u8 type][payload]
//   type 0 = JSON control message ({ t: "<kind>", ... })
//   type 1 = binary chunk: [16-byte transfer id][data]
//   type 2 = part of a long JSON message, type 3 = its last part. Older copies
//            skip these, so they miss that one message but stay connected.
//
// Two lanes share the link. Messages are written at once. File data and the
// shared folder's index (the bulk lane) wait in a queue here and are handed on
// in small pieces, only as fast as the line takes them, so a message never
// waits behind megabytes of file. What must stay in order with file data
// (xfer-end) travels in the bulk lane too.

const tls = require('tls');
const { EventEmitter } = require('events');
const { normalizeFingerprint } = require('./identity');

const T_JSON = 0;
const T_BIN = 1;
const T_PART = 2;
const T_LAST = 3;
const ID_LEN = 16;
const MAX_FRAME = 8 * 1024 * 1024; // the most an older copy accepts; it hangs up on more
const PART = 64 * 1024;
const BULK_KINDS = new Set(['xfer-end', 'xfer-again', 'voice', 'sync-index', 'sync-digest', 'sync-changes', 'sync-files', 'sync-recipe']);
const BULK_QUEUE = 1024 * 1024; // file data waiting here before the sender is asked to wait
// Per route: bytes per piece, and bytes handed to the connection at a time.
// The internet stream (rudp.js) sizes its own queue below this, and what is
// handed to it only shrinks on slow lines, where 64 KB are seconds; on a direct
// connection it follows the measured speed, about HANDED_MS worth.
const PIECE = { internet: 16 * 1024, direct: 32 * 1024 };
const PIECE_SLOW = 4 * 1024; // over the internet, until the line turns out to be fast
const FAST = 500; // bytes per ms
const HANDED_LEAST = 4 * 1024; // on a slow internet line: about SLOW_MS worth, at least this
const SLOW_MS = 60;
const HANDED_MIN = 64 * 1024;
const HANDED_MAX = 1024 * 1024;
const HANDED_MS = 15;
const MAX_MESSAGE = 256 * 1024 * 1024; // the index of a shared folder with about a million files
const PING_EVERY = 10_000;
const DEAD_AFTER = 40_000;
// Dialling backs off while the peer is unreachable: 3 s, then longer, up to
// 30 s. The peer dials too, so whichever side comes online connects at once.
const DIAL_FIRST = 3_000;
const DIAL_MAX = 30_000;
const DIAL_AFTER_DROP = 1_000;

class Conn extends EventEmitter {
  constructor(socket, initiatorFp, info = {}) {
    super();
    this.socket = socket;
    this.initiatorFp = initiatorFp;
    this.route = info.route || 'direct'; // direct (TCP) | lan | internet (UDP)
    this.label = info.label || '';
    this.chunks = [];
    this.buffered = 0;
    this.parts = []; // a long message that is still arriving
    this.partsSize = 0;
    this.takesParts = false; // set once the peer has said what it can do
    this.bulk = []; // [head, data] frames waiting for room
    this.bulkSize = 0;
    this.handed = 0; // bulk bytes given to the socket and not yet taken by it
    this.roomFor = []; // senders waiting for the bulk queue to empty
    this.piece = this.route === 'internet' ? PIECE_SLOW : PIECE.direct;
    this.maxHanded = this.route === 'internet' ? HANDED_MIN / 4 : HANDED_MIN;
    this.taken = 0; // bulk bytes the socket took since takenAt
    this.takenAt = 0;
    this.closed = false;
    this.lastRx = Date.now();
    try { socket.setNoDelay(true); socket.setKeepAlive(true, 10_000); } catch {}
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => {});
  }

  get remote() {
    return this.label || `${this.socket.remoteAddress}:${this.socket.remotePort}`;
  }

  _peek4() {
    if (this.chunks[0].length >= 4) return this.chunks[0];
    return this._copy(4, false);
  }

  /** Copy n bytes off the front of the queue; consume them if `consume`. */
  _copy(n, consume) {
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    let i = 0;
    while (off < n) {
      const c = this.chunks[i];
      const take = Math.min(c.length, n - off);
      c.copy(out, off, 0, take);
      off += take;
      if (consume) {
        if (take === c.length) this.chunks.shift();
        else { this.chunks[0] = c.subarray(take); i = 0; continue; }
      } else i++;
    }
    if (consume) this.buffered -= n;
    return out;
  }

  _onData(d) {
    this.lastRx = Date.now();
    this.chunks.push(d);
    this.buffered += d.length;
    while (!this.closed && this.buffered >= 4) {
      const len = this._peek4().readUInt32BE(0);
      if (len < 1 || len > MAX_MESSAGE) return this.destroy();
      if (this.buffered < 4 + len) return;
      this._copy(4, true);
      const frame = this._copy(len, true);
      const type = frame[0];
      if (type === T_JSON) {
        if (!this._onJson(frame.subarray(1))) return this.destroy();
      } else if (type === T_PART || type === T_LAST) {
        this.parts.push(frame.subarray(1));
        this.partsSize += len - 1;
        if (this.partsSize > MAX_MESSAGE) return this.destroy();
        if (type === T_LAST) {
          const whole = Buffer.concat(this.parts, this.partsSize);
          this.parts = [];
          this.partsSize = 0;
          if (!this._onJson(whole)) return this.destroy();
        }
      } else if (type === T_BIN && frame.length > 1 + ID_LEN) {
        this.emit('binary', frame.subarray(1, 1 + ID_LEN).toString('hex'), frame.subarray(1 + ID_LEN));
      }
    }
  }

  _onJson(body) {
    let msg;
    try { msg = JSON.parse(body.toString('utf8')); } catch { return false; }
    if (msg && typeof msg.t === 'string') this.emit('message', msg);
    return true;
  }

  sendJson(msg) {
    if (this.closed) return false;
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    // Long messages all share one lane: their parts must not mix. In that lane
    // anything big goes in parts, if the other copy is known to understand them.
    const slow = BULK_KINDS.has(msg.t);
    const long = body.length + 1 > MAX_FRAME || (slow && this.takesParts && body.length > PART);
    const bulk = long || slow;
    if (long) {
      for (let o = 0; o < body.length; o += PART) {
        this._frame(o + PART < body.length ? T_PART : T_LAST, body.subarray(o, o + PART), bulk);
      }
    } else this._frame(T_JSON, body, bulk);
    if (bulk) this._pump();
    return true;
  }

  _frame(type, body, bulk) {
    const head = Buffer.allocUnsafe(5);
    head.writeUInt32BE(body.length + 1, 0);
    head[4] = type;
    if (!bulk) return this.socket.write(Buffer.concat([head, body]));
    this._queue(head, body);
  }

  _queue(head, body) {
    this.bulk.push([head, body]);
    this.bulkSize += head.length + body.length;
  }

  /** Queue file data. Resolves true when there is room for more, false if the link closed. */
  sendBinary(idHex, data) {
    if (this.closed) return Promise.resolve(false);
    const id = Buffer.from(idHex, 'hex');
    for (let o = 0; o < data.length; o += this.piece) {
      const body = data.subarray(o, o + this.piece);
      const head = Buffer.allocUnsafe(5 + ID_LEN);
      head.writeUInt32BE(1 + ID_LEN + body.length, 0);
      head[4] = T_BIN;
      id.copy(head, 5);
      this._queue(head, body);
    }
    this._pump();
    if (this.closed || this.bulkSize < BULK_QUEUE) return Promise.resolve(!this.closed);
    return new Promise((resolve) => this.roomFor.push(resolve));
  }

  _took(n) {
    this.handed -= n;
    this.taken += n;
    const now = performance.now();
    const ms = now - this.takenAt;
    if (ms > 1000) { this.takenAt = now; this.taken = 0; } // the first piece after a pause: start measuring
    else if (ms > 50) {
      const speed = this.taken / ms;
      if (this.route === 'internet') {
        this.piece = speed > FAST ? PIECE.internet : PIECE_SLOW;
        this.maxHanded = Math.min(HANDED_MIN, Math.max(HANDED_LEAST, speed * SLOW_MS));
      } else this.maxHanded = Math.min(HANDED_MAX, Math.max(HANDED_MIN, speed * HANDED_MS));
      this.takenAt = now;
      this.taken = 0;
    }
    this._pump();
  }

  /** Hand bulk frames to the socket while it isn't holding much already. */
  _pump() {
    while (!this.closed && this.bulk.length && this.handed < this.maxHanded) {
      const [head, body] = this.bulk.shift();
      const n = head.length + body.length;
      this.bulkSize -= n;
      this.handed += n;
      this.socket.cork();
      this.socket.write(head);
      this.socket.write(body, () => this._took(n));
      this.socket.uncork();
    }
    if (this.roomFor.length && (this.closed || this.bulkSize < BULK_QUEUE)) {
      for (const go of this.roomFor.splice(0)) go(!this.closed);
    }
  }

  destroy() {
    this.socket.destroy();
    this._closed();
  }

  _closed() {
    if (this.closed) return;
    this.closed = true;
    this.bulk = [];
    this.bulkSize = 0;
    this._pump(); // lets waiting senders go
    this.emit('close');
  }
}

function parseAddress(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  let m = s.match(/^\[([^\]]+)\]:(\d+)$/); // [ipv6]:port
  if (m) return { host: m[1], port: Number(m[2]) };
  m = s.match(/^([^:]+):(\d+)$/);
  if (m) return { host: m[1], port: Number(m[2]) };
  return { host: s, port: null };
}

class PeerLink extends EventEmitter {
  constructor(identity) {
    super();
    this.identity = identity;
    this.cfg = { listenHost: '0.0.0.0', listenPort: 47820, peerAddress: '', peerFingerprint: '' };
    this.server = null;
    this.serverKey = '';
    this.conn = null;
    this.dialing = null;
    this.timers = [];
    this.dialTimer = null;
    this.dialFails = 0;
    this.connectWithin = 8000;
    this.started = false;
    this.listenError = '';
  }

  get connected() {
    return !!this.conn;
  }

  status() {
    return {
      connected: this.connected,
      remote: this.conn ? this.conn.remote : '',
      route: this.conn ? this.conn.route : '',
      listening: !!this.server && !this.listenError,
      listenError: this.listenError,
      configured: !!this.cfg.peerFingerprint,
    };
  }

  configure(cfg) {
    const prevFp = this.cfg.peerFingerprint;
    this.cfg = {
      listenHost: cfg.listenHost || '0.0.0.0',
      listenPort: Number(cfg.listenPort) || 47820,
      peerAddress: cfg.peerAddress || '',
      peerFingerprint: normalizeFingerprint(cfg.peerFingerprint),
    };
    if (prevFp !== this.cfg.peerFingerprint && this.conn) this.conn.destroy();
    if (this.started) {
      this._listen();
      this.dialFails = 0;
      this._dialSoon(0);
    }
  }

  start() {
    this.started = true;
    this._listen();
    this.timers.push(setInterval(() => this._heartbeat(), PING_EVERY));
    this.dialFails = 0;
    this._dialSoon(0);
  }

  stop() {
    this.started = false;
    this.timers.forEach(clearInterval);
    this.timers = [];
    clearTimeout(this.dialTimer);
    this.dialTimer = null;
    if (this.conn) this.conn.destroy();
    if (this.dialing) this.dialing.destroy();
    if (this.server) this.server.close();
    this.server = null;
  }

  _dialSoon(ms) {
    clearTimeout(this.dialTimer);
    this.dialTimer = null;
    if (!this.started) return;
    this.dialTimer = setTimeout(() => { this.dialTimer = null; this._dial(); }, ms);
  }

  _dialBackoff() {
    if (this.conn) return;
    this.dialFails++;
    this._dialSoon(Math.min(DIAL_MAX, DIAL_FIRST * 1.6 ** (this.dialFails - 1)));
  }

  _listen() {
    const key = `${this.cfg.listenHost}:${this.cfg.listenPort}`;
    if (this.server && key === this.serverKey) return;
    if (this.server) this.server.close();
    this.serverKey = key;
    this.listenError = '';
    const server = tls.createServer(
      {
        key: this.identity.key,
        cert: this.identity.cert,
        requestCert: true,
        rejectUnauthorized: false, // we pin the fingerprint ourselves below
        minVersion: 'TLSv1.3',
        handshakeTimeout: 10_000,
      },
      (socket) => this._verified(socket, false),
    );
    server.on('tlsClientError', (e, socket) => socket.destroy()); // also one that connects and says nothing
    server.maxConnections = 200;
    server.on('error', (e) => {
      this.listenError = `${e.code || 'ERROR'}: ${e.message}`;
      this.emit('status', this.status());
    });
    server.listen(this.cfg.listenPort, this.cfg.listenHost, () => this.emit('status', this.status()));
    this.server = server;
  }

  _dial() {
    if (this.conn || this.dialing) return;
    // Nothing to dial yet: configure() dials again when that changes.
    if (!this.cfg.peerFingerprint) return;
    const addr = parseAddress(this.cfg.peerAddress);
    if (!addr) return;
    const socket = tls.connect({
      host: addr.host,
      port: addr.port || 47820,
      key: this.identity.key,
      cert: this.identity.cert,
      rejectUnauthorized: false, // pinned below
      minVersion: 'TLSv1.3',
      timeout: this.connectWithin,
    });
    this.dialing = socket;
    const clear = () => { if (this.dialing === socket) this.dialing = null; };
    socket.once('secureConnect', () => {
      clear();
      socket.setTimeout(0); // the limit is for connecting only: a quiet link must stay up
      this._verified(socket, true);
    });
    socket.once('timeout', () => socket.destroy());
    socket.once('error', clear);
    socket.once('close', () => {
      clear();
      if (!socket.yinsiAdopted) this._dialBackoff(); // failed or refused: try again later
    });
  }

  /**
   * Run the usual pinned TLS over a stream that something else connected
   * (internet.js: a hole-punched UDP path). The side with the smaller
   * identity code is the TLS client.
   */
  adoptStream(stream, info) {
    const client = info && typeof info.client === 'boolean' ? info.client : this.identity.fingerprint < this.cfg.peerFingerprint;
    const ctx = { key: this.identity.key, cert: this.identity.cert, minVersion: 'TLSv1.3' };
    let sock;
    let done = false;
    const fail = () => { if (!done) { done = true; clearTimeout(timer); sock.destroy(); stream.destroy(); } };
    const timer = setTimeout(fail, 15_000);
    const ok = (weInitiated) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      this._verified(sock, weInitiated, info);
    };
    if (client) {
      sock = tls.connect({ socket: stream, ...ctx, rejectUnauthorized: false, servername: '' });
      sock.once('secureConnect', () => ok(true));
    } else {
      sock = new tls.TLSSocket(stream, {
        isServer: true, requestCert: true, rejectUnauthorized: false,
        secureContext: tls.createSecureContext(ctx),
      });
      sock.once('secure', () => ok(false));
    }
    sock.on('error', fail);
    sock.on('close', () => { fail(); stream.destroy(); });
    stream.on('close', () => sock.destroy());
  }

  _verified(socket, weInitiated, info) {
    const cert = socket.getPeerCertificate(true);
    const fp = normalizeFingerprint(cert && cert.fingerprint256);
    const where = info && info.label ? info.label : `${socket.remoteAddress}:${socket.remotePort}`;
    if (!fp || !this.cfg.peerFingerprint || fp !== this.cfg.peerFingerprint) {
      this.emit('rejected', { remote: where, fingerprint: fp });
      socket.destroy();
      return;
    }
    socket.yinsiAdopted = true;
    if (cert.raw) this.emit('peer-cert', cert.raw);
    const conn = new Conn(socket, weInitiated ? this.identity.fingerprint : fp, info);
    this._adopt(conn);
  }

  _adopt(conn) {
    const cur = this.conn;
    if (cur) {
      // Two live links (both sides dialled at once). Both peers keep the one
      // started by the smaller fingerprint, so they agree without talking.
      const winner = [this.identity.fingerprint, this.cfg.peerFingerprint].sort()[0];
      const keepNew = conn.initiatorFp === winner || cur.initiatorFp !== winner;
      if (!keepNew) return conn.destroy();
      this.conn = null; // its close handler sees this and stays quiet
      cur.destroy();
      this.emit('disconnected');
    }
    this.conn = conn;
    conn.on('message', (m) => {
      if (this.conn !== conn) return;
      if (m.t === 'ping') return;
      this.emit('message', m);
    });
    conn.on('binary', (id, data) => { if (this.conn === conn) this.emit('binary', id, data); });
    conn.on('close', () => {
      if (this.conn !== conn) return;
      this.conn = null;
      this.emit('disconnected');
      this.emit('status', this.status());
      this.dialFails = 0;
      this._dialSoon(DIAL_AFTER_DROP);
    });
    this.dialFails = 0;
    clearTimeout(this.dialTimer);
    this.dialTimer = null;
    this.emit('connected');
    this.emit('status', this.status());
  }

  _heartbeat() {
    const c = this.conn;
    if (!c) return;
    if (Date.now() - c.lastRx > DEAD_AFTER) return c.destroy();
    c.sendJson({ t: 'ping' });
  }

  send(msg) {
    if (!this.conn) return false;
    this.conn.sendJson(msg);
    return true;
  }

  /** Send file data; waits while enough is queued already. Throws if the link drops. */
  async sendBinary(idHex, data) {
    const c = this.conn;
    if (!c) throw new Error('disconnected');
    if (!(await c.sendBinary(idHex, data)) || this.conn !== c) throw new Error('disconnected');
  }

  pauseIncoming() { if (this.conn) this.conn.socket.pause(); }
  resumeIncoming() { if (this.conn) this.conn.socket.resume(); }
}

module.exports = { PeerLink, parseAddress };
