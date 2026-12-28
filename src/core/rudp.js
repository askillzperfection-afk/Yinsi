'use strict';
// A reliable, ordered byte stream over UDP, so the usual TLS link can run over
// a hole-punched UDP path. It works like modern TCP:
//   - numbered packets, cumulative + selective acknowledgements (SACK)
//   - loss detection by time (RACK): a packet is lost once a packet sent after
//     it has arrived and a little reordering time has passed; resends that get
//     lost are caught the same way
//   - CUBIC congestion control (the default in Windows and Linux), with
//     HyStart to leave the start-up ramp before the router's queue overflows
//   - a random-loss check (as in TCP Veno): when a packet is lost but the delay
//     shows no queue building up, it's line noise, not congestion, so the
//     speed is only trimmed instead of cut. The line's own wobble is measured
//     and allowed for
//   - cuts are taken back when the packets turn out to be only late (as in
//     Eifel), and how late they come here is remembered: mobile lines pause
//     for a moment and then deliver everything
//   - while the line is plainly empty, the speed grows faster than CUBIC's
//   - a longest queue: some lines take in seconds' worth of packets, and a chat
//     message would wait behind all of them
//   - a receive window, so a slow reader holds the sender back
//   - a tail-loss probe, so a lost last packet doesn't wait for a full timeout
//
// The owner (internet.js) frames, authenticates and addresses the packets; this
// class only sees its own part:
//   DATA  [1][seq u32][wnd u16][payload]
//   ACK   [2][ack u32][wnd u16][n u8][(from u32, to u32) * n]   (to is exclusive)
//   CLOSE [3]
//   PROBE [4]  asks for an ACK (window was zero)

const { Duplex } = require('stream');

const DATA = 1;
const ACK = 2;
const CLOSE = 3;
const PROBE = 4;

const MSS = 1150; // payload per packet: fits a 1280-byte path with all headers
const RCV_WND = 8192; // packets we're willing to hold (about 9 MB)
const MAX_CWND = 8192;
const INIT_CWND = 16;
const MIN_RTO = 250;
const MAX_RTO = 3000; // also how long a stream may take to notice the line is back
// Queued bytes before writers are asked to wait: what the line sends in about
// SEND_AHEAD ms. Everything queued here is ahead of the next chat message.
const SEND_AHEAD = 25;
const SEND_LOW = 48 * 1024;
const SEND_LEAST = 4 * 1024; // on a slow line: about SLOW_AHEAD ms, at least this
const SLOW_AHEAD = 60;
const SEND_HIGH = 4 * 1024 * 1024;
const MAX_SACK = 96; // ranges per ACK (under 800 bytes)
const TICK = 20;
const IDLE_KEEPALIVE = 15_000; // keeps routers' UDP mappings open
const DEAD_AFTER = 45_000;
const BURST = 128;
const CUBIC_C = 0.4;
const BETA = 0.7; // congestion: keep 70%
const BETA_NOISE = 0.95; // line noise: keep 95%
const MIN_RTT_WINDOW = 30_000;
const LONGEST_QUEUE = 250; // ms; a message sent during a file waits this long at most
const RECENT = 16; // round trips whose shortest one tells whether a queue stands
const NOISY = 0.05; // more lost than this isn't line noise, whatever the delay says
const CLEAN = 0.02; // up to this, an empty line may be filled quickly

class RudpStream extends Duplex {
  /**
   * @param opts.send  (buf) => void, sends one packet to the peer
   * @param opts.label  shown as the remote address
   */
  constructor(opts) {
    super({ allowHalfOpen: false, writableHighWaterMark: 1024 * 1024, readableHighWaterMark: 1024 * 1024 });
    this.sendPacket = opts.send;
    this.remoteLabel = opts.label || 'udp';
    this.mss = opts.mss || MSS;
    // ---- sender ----
    this.sndUna = 0; // oldest unacknowledged
    this.sndNxt = 0; // next new sequence number
    this.segs = new Map(); // seq -> { data, sentAt, tx, sacked, lost }
    this.sentOrder = []; // [seq, sentAt] in send order, for RACK
    this.sentHead = 0;
    this.queue = [];
    this.queued = 0;
    this.pendingCb = null;
    this.sacked = 0;
    this.sackSet = new Ranges(); // what the receiver reported holding
    this.lost = 0;
    this.lostQ = [];
    this.peerWnd = RCV_WND;
    this.lastProbe = 0;
    // timing
    this.srtt = 0;
    this.rttvar = 0;
    this.rto = 1000;
    this.minRtt = Infinity;
    this.minRttAt = 0;
    this.minRtts = [Infinity, Infinity]; // of this stretch and the one before
    this.recent = []; // the last round trips
    this.idleRtt = Infinity; // a round trip without our queue
    this.shorter = { tries: 0, from: 0 }; // how often in a row we made the queue shorter
    this.latestRtt = 0;
    this.rackXmit = 0; // send time of the most recently sent packet known delivered
    this.rackRtt = 0;
    this.lastAckAt = Date.now();
    this.tlpSent = false;
    // congestion control
    this.cwnd = INIT_CWND;
    this.ssthresh = Infinity;
    this.recoverUntil = -1;
    this.cutAt = -Infinity;
    this.lostSentAt = 0; // when the newest of the lost packets had been sent
    this.wMax = 0;
    this.epochStart = 0;
    this.k = 0;
    this.renoW = 0;
    this.roundEnd = 0; // HyStart rounds
    this.roundMinRtt = Infinity;
    this.roundSamples = 0;
    this.lastRoundMinRtt = Infinity;
    this.careful = false; // no faster for now, since the delay rose
    this.carefulFrom = Infinity;
    this.lap = { end: 0, min: Infinity, got: 0 }; // one round trip's worth of packets
    this.empty = 0; // laps in a row without a queue
    this.count = [0, 0, 0, 0]; // delivered and lost, lately and just before that
    this.before = null; // what a cut replaced, in case nothing was lost
    this.undoFrom = 0; // one cut per round trip can be taken back
    this.standstill = MIN_RTO; // the line pauses this long without losing anything
    this.late = 0; // how much later than others packets come here and still come
    // ---- receiver ----
    this.rcvNxt = 0;
    this.ooo = new Map();
    this.oooRanges = new Ranges(); // which out-of-order packets we hold
    this.ackDue = false;
    this.readWanted = true;
    this.lastArrived = -1;
    this.sackCursor = 0;
    // pacing
    this.paceTokens = 0;
    this.paceAt = 0;
    this.paceTimer = null;
    // ---- both ----
    this.lastRx = Date.now();
    this.lastTx = Date.now();
    this.stats = { sent: 0, retx: 0, undo: 0, recv: 0, dup: 0, noise: 0, congestion: 0, rto: 0 };
    this.timer = setInterval(() => this._tick(), TICK);
    this.flushing = false;
  }

  get remoteAddress() { return this.remoteLabel; }

  // ---------- receiving packets ----------

  input(pkt) {
    if (this.destroyed || pkt.length < 1) return;
    this.lastRx = Date.now();
    const type = pkt[0];
    if (type === DATA && pkt.length >= 7) this._onData(pkt.readUInt32BE(1), pkt.readUInt16BE(5), pkt.subarray(7));
    else if (type === ACK && pkt.length >= 8) this._onAck(pkt);
    else if (type === PROBE) this._scheduleAck();
    else if (type === CLOSE) { this.quiet = true; this.destroy(); } // no goodbye back: it could hit the next stream
  }

  _onData(seq, wnd, data) {
    this.peerWnd = wnd;
    this.lastArrived = seq;
    this.stats.recv++;
    if (seq < this.rcvNxt || this.ooo.has(seq)) {
      this.stats.dup++;
    } else if (seq === this.rcvNxt) {
      this._deliver(data);
      this.rcvNxt++;
      while (this.ooo.size && this.ooo.has(this.rcvNxt)) {
        const d = this.ooo.get(this.rcvNxt);
        this.ooo.delete(this.rcvNxt);
        this._deliver(d);
        this.rcvNxt++;
      }
      this.oooRanges.trimBelow(this.rcvNxt);
    } else if (seq - this.rcvNxt < RCV_WND) {
      this.ooo.set(seq, Buffer.from(data)); // copy: the packet buffer may be reused
      this.oooRanges.add(seq, seq + 1);
    }
    this._scheduleAck();
  }

  _deliver(data) {
    if (data.length && !this.push(Buffer.from(data))) this.readWanted = false;
  }

  _read() {
    if (!this.readWanted) {
      this.readWanted = true;
      this._scheduleAck(); // window reopened
    }
  }

  _wnd() {
    const buffered = Math.ceil(this.readableLength / this.mss);
    return Math.max(0, Math.min(0xffff, RCV_WND - this.ooo.size - buffered));
  }

  // One ACK per batch of packets read in the same turn of the event loop.
  _scheduleAck() {
    if (this.ackDue) return;
    this.ackDue = true;
    setImmediate(() => { this.ackDue = false; this._sendAck(); });
  }

  _sendAck() {
    if (this.destroyed) return;
    const ranges = this._sackRanges();
    const b = Buffer.allocUnsafe(8 + ranges.length * 8);
    b[0] = ACK;
    b.writeUInt32BE(this.rcvNxt >>> 0, 1);
    b.writeUInt16BE(this._wnd(), 5);
    b[7] = ranges.length;
    ranges.forEach(([f, t], k) => { b.writeUInt32BE(f >>> 0, 8 + k * 8); b.writeUInt32BE(t >>> 0, 12 + k * 8); });
    this._tx(b);
  }

  // Which holes to report. With many, send the newest arrival's range and the
  // highest ones first, then take turns through the rest so the sender's
  // picture fills in over a few ACKs.
  _sackRanges() {
    const L = this.oooRanges.list;
    if (L.length <= MAX_SACK) return L.slice();
    const pick = new Set();
    let lo = 0;
    let hi = L.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (L[m][1] <= this.lastArrived) lo = m + 1; else hi = m; }
    if (lo < L.length && L[lo][0] <= this.lastArrived) pick.add(lo);
    for (let i = L.length - 1; i >= 0 && pick.size < 8; i--) pick.add(i);
    for (let n = 0; pick.size < MAX_SACK && n < L.length; n++) {
      pick.add(this.sackCursor % L.length);
      this.sackCursor++;
    }
    return [...pick].map((i) => L[i]);
  }

  _onAck(pkt) {
    const ack = pkt.readUInt32BE(1);
    this.peerWnd = pkt.readUInt16BE(5);
    const n = Math.min(pkt[7], (pkt.length - 8) >> 3);
    const now = Date.now();
    let newly = 0;
    let onlyLate = false;
    const delivered = (seg) => {
      newly++;
      // given up on, but it is the first copy that arrived: it was only late
      if (seg.lost && seg.tx === 1) {
        onlyLate = true;
        this.late = Math.min(Math.max(this.late, (now - seg.sentAt - this.rackRtt) * 1.25), this.srtt);
      } else if (seg.tx === 2 && now - seg.sentAt < this.minRtt * 0.8) onlyLate = true;
      if (seg.lost) { seg.lost = false; this.lost--; }
      // a resend acknowledged faster than any real round trip was the original's ack: no timing from it
      const rtt = now - seg.sentAt;
      if (seg.sentAt >= this.rackXmit && (seg.tx === 1 || this.minRtt === Infinity || rtt >= this.minRtt)) {
        this.rackXmit = seg.sentAt;
        this.rackRtt = rtt;
      }
      if (seg.tx === 1) this._rtt(now - seg.sentAt, now);
    };
    while (this.sndUna < ack && this.sndUna < this.sndNxt) {
      const seg = this.segs.get(this.sndUna);
      if (seg) {
        if (seg.sacked) this.sacked--;
        else delivered(seg);
        this.segs.delete(this.sndUna);
      }
      this.sndUna++;
    }
    this.sackSet.trimBelow(this.sndUna);
    for (let k = 0; k < n; k++) {
      const from = Math.max(pkt.readUInt32BE(8 + k * 8), this.sndUna);
      const to = Math.min(pkt.readUInt32BE(12 + k * 8), this.sndNxt);
      if (from >= to) continue;
      for (const [f, t] of this.sackSet.add(from, to)) {
        for (let q = f; q < t; q++) {
          const seg = this.segs.get(q);
          if (!seg || seg.sacked) continue;
          delivered(seg);
          seg.sacked = true;
          seg.data = null;
          this.sacked++;
        }
      }
    }
    if (onlyLate && this.before && this.sndUna >= this.undoFrom) this._undo(now);
    if (newly) {
      this.lastAckAt = now;
      this.tlpSent = false;
      this._count(newly, 0);
      this._lap(newly, now);
    }
    const lossSeen = this._detectLoss(now);
    if (lossSeen) this._onCongestion(now);
    else if (newly) this._grow(newly, now);
    this._release();
    this._flush();
  }

  // RACK: walk packets in the order they were sent. One sent before the
  // newest delivered packet, and older than one round trip plus a reordering
  // allowance, is lost.
  _detectLoss(now) {
    let seen = false;
    const reo = Math.max(2, (this.minRtt === Infinity ? this.srtt : this.minRtt) / 4, this.late);
    const order = this.sentOrder;
    while (this.sentHead < order.length) {
      const [q, at] = order[this.sentHead];
      const seg = this.segs.get(q);
      if (!seg || seg.sacked || seg.sentAt !== at || seg.lost) { this.sentHead++; continue; }
      if (at > this.rackXmit || now < at + this.rackRtt + reo) break;
      this._markLost(q, seg);
      this.lostSentAt = at;
      seen = true;
      this.sentHead++;
    }
    if (this.sentHead > 4096) { this.sentOrder = order.slice(this.sentHead); this.sentHead = 0; }
    return seen;
  }

  _markLost(q, seg) {
    seg.lost = true;
    this.lost++;
    this.lostQ.push(q);
    this._count(0, 1);
  }

  _count(got, lost) {
    const c = this.count;
    c[0] += got;
    c[1] += lost;
    if (c[0] + c[1] >= 200) this.count = [0, 0, c[0], c[1]];
  }

  /** The part of the packets that got lost lately. */
  _lossRate() {
    const [a, b, c, d] = this.count;
    return (b + d) / Math.max(100, a + b + c + d);
  }

  /** How much longer than the shortest a round trip takes here without any queue. */
  _wobble() { return Math.max(2, this.minRtt / 8, Math.min(2 * this.rttvar, this.minRtt / 2)); }

  /** After each round trip: did a queue stand all the time? */
  _lap(newly, now) {
    const l = this.lap;
    l.got += newly;
    if (this.sndUna < l.end) return;
    const full = l.got >= this.cwnd * 0.7; // it was us who set the pace
    this.empty = full && l.min !== Infinity && l.min <= this.minRtt + this._wobble() && this._lossRate() < CLEAN ? this.empty + 1 : 0;
    if (l.min !== Infinity) this._limitQueue(l.min, now);
    this.lap = { end: this.sndNxt, min: Infinity, got: 0 };
    this.late *= 0.99; // both are forgotten slowly
    this.standstill = Math.max(MIN_RTO, this.standstill * 0.995);
  }

  /** Some lines take in seconds' worth of packets without losing one. Every packet of the last round trip took at least `rtt`. */
  _limitQueue(rtt, now) {
    if (rtt < this.idleRtt) this.idleRtt = rtt;
    const most = this.idleRtt + LONGEST_QUEUE;
    const s = this.shorter;
    if (rtt <= most) { s.tries = 0; return; }
    if (!s.tries) s.from = rtt;
    if (++s.tries > 4 && rtt > s.from * 0.8) { this.idleRtt = rtt; s.tries = 0; return; } // not ours: someone else's, or a longer way
    this.cwnd = Math.max(4, this.cwnd * Math.max(BETA, most / rtt));
    this.ssthresh = this.cwnd;
    this.empty = 0;
    this._startEpoch(now, this.cwnd);
  }

  _keep(now, waited = 0) {
    this.before = { at: now, waited, cwnd: this.cwnd, ssthresh: this.ssthresh, wMax: this.wMax, epochStart: this.epochStart, k: this.k, renoW: this.renoW };
  }

  /** The line had only paused: nothing was lost, so go on as before. */
  _undo(now) {
    const { at, cwnd, waited, ...was } = this.before;
    if (waited) this.standstill = Math.min(1000, Math.max(this.standstill, (waited + now - at) * 1.25));
    this.before = null;
    this.undoFrom = this.sndNxt;
    this.stats.undo++;
    Object.assign(this, was);
    if (this.ssthresh === Infinity) this.ssthresh = cwnd; // not back into the start-up
    if (this.epochStart) this.epochStart += now - at;
    this.cwnd = Math.max(this.cwnd, cwnd);
    this.recoverUntil = this.sndUna - 1;
    for (const q of this.lostQ) {
      const s = this.segs.get(q);
      if (s && s.lost) { s.lost = false; this.lost--; this.sentOrder.push([q, s.sentAt]); }
    }
    this.lostQ = [];
    this.count = [0, 0, this.count[2], 0];
  }

  _rtt(r, now) {
    this.latestRtt = r;
    if (!this.srtt) { this.srtt = r; this.rttvar = r / 2; } else {
      this.rttvar = 0.75 * this.rttvar + 0.25 * Math.abs(this.srtt - r);
      this.srtt = 0.875 * this.srtt + 0.125 * r;
    }
    this.rto = Math.min(MAX_RTO, Math.max(this.standstill, this.srtt + 4 * this.rttvar));
    if (now - this.minRttAt > MIN_RTT_WINDOW) { this.minRtts = [Infinity, this.minRtts[0]]; this.minRttAt = now; }
    this.minRtts[0] = Math.min(this.minRtts[0], r);
    this.minRtt = Math.min(this.minRtts[0], this.minRtts[1]);
    this.recent.push(r);
    if (this.recent.length > RECENT) this.recent.shift();
    if (r < this.lap.min) this.lap.min = r;
    // HyStart (delay increase): during start-up, compare the first samples
    // of each round trip with the previous round's; once delay clearly
    // rises, a queue is forming, so stop doubling before it overflows.
    if (this.cwnd < this.ssthresh) {
      if (this.sndUna >= this.roundEnd) {
        if (this.roundSamples >= 8) this.lastRoundMinRtt = this.roundMinRtt;
        this.roundMinRtt = Infinity;
        this.roundSamples = 0;
        this.roundEnd = this.sndNxt;
      }
      if (this.roundSamples < 8) {
        this.roundSamples++;
        if (r < this.roundMinRtt) this.roundMinRtt = r;
        if (this.roundSamples === 8 && this.lastRoundMinRtt !== Infinity && this.cwnd >= 32) {
          const eta = Math.min(16, Math.max(2, this.lastRoundMinRtt / 8));
          // It may only be the line that wobbles. So stay at this speed for one
          // more round first (as in HyStart++), and fast again if the delay falls.
          if (this.careful && this.roundMinRtt < this.carefulFrom) { this.careful = false; this.carefulFrom = Infinity; }
          else if (this.careful) {
            this.careful = false;
            this.ssthresh = this.cwnd;
            this._startEpoch(now, this.cwnd);
          } else if (!this.careful && this.roundMinRtt >= this.lastRoundMinRtt + eta) { this.careful = true; this.carefulFrom = this.roundMinRtt; }
        }
      }
    }
  }

  _startEpoch(now, wMax) {
    this.wMax = wMax;
    this.epochStart = now;
    this.k = Math.cbrt(Math.max(0, wMax - this.cwnd) / CUBIC_C);
    this.renoW = this.cwnd;
  }

  _onCongestion(now) {
    // One reduction per round trip of losses. But what was sent well after it and
    // got lost too says that it wasn't enough, also while the oldest is still missing.
    if (this.sndUna <= this.recoverUntil && this.lostSentAt < this.cutAt + this.srtt) return;
    this.recoverUntil = this.sndNxt;
    this.cutAt = now;
    // How many of our packets are sitting in a queue somewhere? If hardly
    // any, the loss is line noise (Wi-Fi, a busy hop), not a full queue.
    // One slow round trip says nothing (the line may have paused): only if all
    // of the last ones were slow, a queue stands.
    let rtt = this.recent.length ? Math.min(...this.recent) : this.srtt;
    // (While starting up, a delay that rises is the queue, not the line's wobble.)
    if (this.minRtt !== Infinity && this.cwnd >= this.ssthresh) rtt = Math.max(this.minRtt, rtt - this._wobble() + 2);
    const backlog = rtt > 0 && this.minRtt !== Infinity ? this.cwnd * (rtt - this.minRtt) / rtt : Infinity;
    const noise = backlog < Math.max(3, this.cwnd * 0.08) && rtt < this.minRtt * 1.25 + 4 && this._lossRate() < NOISY;
    this._keep(now);
    if (noise) {
      // line noise: a small trim, and keep growing along the same curve
      this.stats.noise++;
      this.cwnd = Math.max(4, this.cwnd * BETA_NOISE);
      if (!this.epochStart && this.cwnd >= this.ssthresh) this._startEpoch(now, this.cwnd / BETA_NOISE);
      return;
    }
    const beta = BETA;
    this.stats.congestion++;
    const prev = this.cwnd;
    this.cwnd = Math.max(4, this.cwnd * beta);
    this.ssthresh = this.cwnd;
    // CUBIC fast convergence: a lower peak than last time means less room
    const wMax = !noise && prev < this.wMax ? prev * (1 + beta) / 2 : prev;
    this._startEpoch(now, wMax);
  }

  _grow(newly, now) {
    if (this.cwnd < this.ssthresh) {
      this.cwnd = Math.min(this.cwnd + (this.careful ? 0 : newly), this.ssthresh === Infinity ? MAX_CWND : Math.max(this.ssthresh, this.cwnd));
      if (this.cwnd >= MAX_CWND) this.cwnd = MAX_CWND;
      return;
    }
    if (!this.epochStart) this._startEpoch(now, this.cwnd);
    const t = (now - this.epochStart + (this.minRtt === Infinity ? this.srtt : this.minRtt)) / 1000;
    const target = Math.max(this.cwnd, CUBIC_C * (t - this.k) ** 3 + this.wMax);
    // CUBIC growth, but never slower than plain TCP would grow (TCP-friendly)
    this.renoW += newly * (3 * (1 - BETA) / (1 + BETA)) / this.cwnd;
    // and an eighth more per round trip while the line is plainly empty
    if (this.empty) this.renoW = Math.max(this.renoW, this.cwnd) + newly / 8;
    const goal = Math.max(target, this.renoW);
    if (goal > this.cwnd) this.cwnd += Math.min(newly, (goal - this.cwnd) * newly / this.cwnd);
    if (this.cwnd > MAX_CWND) this.cwnd = MAX_CWND;
  }

  // ---------- sending ----------

  _write(chunk, enc, cb) {
    if (!chunk.length) return cb();
    this.queue.push(chunk);
    this.queued += chunk.length;
    this._flush();
    if (this.queued < this._sendHigh()) cb();
    else this.pendingCb = cb;
  }

  _sendHigh() {
    const perMs = this.srtt ? (this.cwnd * this.mss) / Math.max(this.srtt, 1) : 0;
    const low = this.srtt ? Math.min(SEND_LOW, Math.max(SEND_LEAST, perMs * SLOW_AHEAD)) : SEND_LOW;
    return Math.min(SEND_HIGH, Math.max(low, perMs * SEND_AHEAD));
  }

  _writev(chunks, cb) {
    for (const { chunk } of chunks) { this.queue.push(chunk); this.queued += chunk.length; }
    this._flush();
    if (this.queued < this._sendHigh()) cb();
    else this.pendingCb = cb;
  }

  _release() {
    if (this.pendingCb && this.queued < this._sendHigh() / 2) {
      const cb = this.pendingCb;
      this.pendingCb = null;
      cb();
    }
  }

  _take() {
    const first = this.queue[0];
    if (first.length > this.mss) {
      this.queue[0] = first.subarray(this.mss);
      this.queued -= this.mss;
      return first.subarray(0, this.mss);
    }
    const parts = [];
    let len = 0;
    while (this.queue.length && len + this.queue[0].length <= this.mss) {
      const c = this.queue.shift();
      parts.push(c);
      len += c.length;
    }
    if (this.queue.length && len < this.mss) {
      const c = this.queue[0];
      const take = this.mss - len;
      parts.push(c.subarray(0, take));
      this.queue[0] = c.subarray(take);
      len += take;
    }
    this.queued -= len;
    return parts.length === 1 ? Buffer.from(parts[0]) : Buffer.concat(parts, len);
  }

  _sendSeg(seq, seg) {
    const b = Buffer.allocUnsafe(7 + seg.data.length);
    b[0] = DATA;
    b.writeUInt32BE(seq >>> 0, 1);
    b.writeUInt16BE(this._wnd(), 5);
    seg.data.copy(b, 7);
    seg.sentAt = Date.now();
    seg.tx++;
    if (seg.lost) { seg.lost = false; this.lost--; }
    if (seg.tx > 1) this.stats.retx++;
    this.stats.sent++;
    this.sentOrder.push([seq, seg.sentAt]);
    this._tx(b);
  }

  _tx(b) {
    this.lastTx = Date.now();
    try { this.sendPacket(b); } catch {}
  }

  /** Packets in the network: sent, not acknowledged, not given up on. */
  _pipe() { return this.sndNxt - this.sndUna - this.sacked - this.lost; }

  // Pacing: spread a window's packets over the round trip (twice as fast
  // while starting up), so they don't arrive at a router as one burst.
  _paceRefill() {
    const now = performance.now();
    if (!this.srtt) { this.paceTokens = BURST; this.paceAt = now; return; }
    const gain = this.cwnd < this.ssthresh ? 2 : 1.25;
    const rate = (gain * this.cwnd) / Math.max(this.srtt, 1); // packets per ms
    const cap = Math.max(10, rate * 2);
    this.paceTokens = Math.min(cap, this.paceTokens + (now - this.paceAt) * rate);
    this.paceAt = now;
    this.paceRate = rate;
  }

  _flush() {
    if (this.flushing || this.destroyed) return;
    this.flushing = true;
    this._paceRefill();
    let budget = Math.min(BURST, Math.floor(this.paceTokens));
    const start = budget;
    const cw = Math.max(1, Math.floor(this.cwnd));
    let blocked = false;
    while (this.lostQ.length && this._pipe() < cw) {
      if (budget <= 0) { blocked = true; break; }
      const q = this.lostQ.shift();
      const seg = this.segs.get(q);
      if (seg && seg.lost && !seg.sacked) { this._sendSeg(q, seg); budget--; }
    }
    while (this.queue.length && this._pipe() < cw && this.sndNxt - this.sndUna < Math.max(this.peerWnd, 1)) {
      if (budget <= 0) { blocked = true; break; }
      const seg = { data: this._take(), sentAt: 0, tx: 0, sacked: false, lost: false };
      // the timeout clock starts with the first packet after a quiet spell
      if (this.sndUna === this.sndNxt) { this.lastAckAt = Date.now(); this.tlpSent = false; }
      this.segs.set(this.sndNxt, seg);
      this._sendSeg(this.sndNxt, seg);
      this.sndNxt++;
      budget--;
    }
    this.paceTokens -= start - budget;
    this.flushing = false;
    if (blocked && !this.paceTimer) {
      // more is allowed but not yet: come back when tokens have built up
      const wait = this.paceRate ? Math.max(0, (1 - this.paceTokens) / this.paceRate) : 0;
      if (wait < 1) setImmediate(() => this._flush());
      else this.paceTimer = setTimeout(() => { this.paceTimer = null; this._flush(); }, wait);
    }
    this._release();
  }

  _tick() {
    if (this.destroyed) return;
    const now = Date.now();
    if (now - this.lastRx > DEAD_AFTER) return this.destroy(new Error('peer stopped answering'));
    const outstanding = this.sndUna < this.sndNxt;
    if (outstanding) {
      // packets waiting out their reordering allowance
      if (this._detectLoss(now)) { this._onCongestion(now); this._flush(); }
      const sinceAck = now - this.lastAckAt;
      if (sinceAck > this.rto) {
        // nothing acknowledged for a whole timeout: resend from the oldest
        this.stats.rto++;
        if (!this.before || this.sndUna > this.recoverUntil) this._keep(now, sinceAck);
        this.ssthresh = Math.max(this.cwnd * BETA, 4);
        this.cwnd = 2;
        this.rto = Math.min(MAX_RTO, this.rto * 2);
        this.lastAckAt = now;
        this.recoverUntil = this.sndNxt;
        this.lostQ = [];
        this.lost = 0;
        for (let q = this.sndUna; q < this.sndNxt; q++) {
          const s = this.segs.get(q);
          if (!s) continue;
          s.lost = false;
          if (!s.sacked) this._markLost(q, s);
        }
        this._startEpoch(now, this.ssthresh / BETA);
        this._flush();
      } else if (!this.tlpSent && this.srtt && sinceAck > Math.max(2 * this.srtt, 30)) {
        // tail-loss probe: resend the newest outstanding packet, so the
        // reply tells us what (if anything) went missing at the end
        this.tlpSent = true;
        for (let q = this.sndNxt - 1; q >= this.sndUna; q--) {
          const s = this.segs.get(q);
          if (s && !s.sacked) { this._sendSeg(q, s); break; }
        }
      }
    }
    if (this.queue.length && this.peerWnd === 0 && now - this.lastProbe > 500) {
      this.lastProbe = now;
      this._tx(Buffer.from([PROBE]));
    }
    if (now - this.lastTx > IDLE_KEEPALIVE) this._sendAck();
  }

  _final(cb) { cb(); }

  _destroy(err, cb) {
    clearInterval(this.timer);
    clearTimeout(this.paceTimer);
    if (!this.quiet) {
      try { this.sendPacket(Buffer.from([CLOSE])); this.sendPacket(Buffer.from([CLOSE])); } catch {}
    }
    this.segs.clear();
    this.queue = [];
    this.sentOrder = [];
    if (this.pendingCb) { const c = this.pendingCb; this.pendingCb = null; c(err || new Error('closed')); }
    cb(err);
  }
}

/** A sorted set of [from, to) ranges. add() returns the parts that were new. */
class Ranges {
  constructor() { this.list = []; }

  add(from, to) {
    const L = this.list;
    // first range that ends at or after `from`
    let lo = 0;
    let hi = L.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (L[mid][1] < from) lo = mid + 1; else hi = mid; }
    const fresh = [];
    let cur = from;
    let i = lo;
    let nf = from;
    let nt = to;
    while (i < L.length && L[i][0] <= to) {
      const [f, t] = L[i];
      if (f > cur) fresh.push([cur, Math.min(f, to)]);
      cur = Math.max(cur, t);
      nf = Math.min(nf, f);
      nt = Math.max(nt, t);
      i++;
    }
    if (cur < to) fresh.push([cur, to]);
    L.splice(lo, i - lo, [nf, nt]);
    return fresh;
  }

  trimBelow(x) {
    const L = this.list;
    while (L.length && L[0][1] <= x) L.shift();
    if (L.length && L[0][0] < x) L[0] = [x, L[0][1]];
  }
}

module.exports = { RudpStream, MSS, DATA };
