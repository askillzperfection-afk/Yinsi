'use strict';
// File transfers of any size over the peer link.
//  - Files are read in 1 MiB chunks, only as fast as the link takes them, so memory use stays flat.
//  - The receiver writes to a .part file. If the link drops, the sender re-offers
//    on reconnect and the receiver resumes from the bytes it already has.
//  - Both sides hash the whole file (SHA-256). The receiver keeps the file only
//    if the hashes match.
//
// Messages (sender -> receiver unless noted):
//   xfer-offer  {id,name,size,kind,meta}   also re-sent on reconnect (idempotent)
//   xfer-accept {id,offset}                receiver -> sender
//   xfer-decline{id}                       receiver -> sender
//   xfer-end    {id,hash}
//   xfer-done   {id,ok,reason}             receiver -> sender
//   xfer-cancel {id,reason}                either way
//   xfer-pause  {id,on}                    either way, only if both copies have 'xfer-keep'
//   xfer-again  {like xfer-offer, go}      sender -> receiver, after a pause; it waits its turn
//                                          behind file data, so none of the old data can follow it
//
// A transfer can also carry just some ranges of a file (the shared folder asks
// for those when it already has the rest). Chat transfers are remembered when
// Yinsi closes (snapshot/restore) and go on the next time you're both there.
// They stay with the person they were for, also after pairing with someone else.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { needsMark, markFromElsewhere } = require('./filetypes');
const { readRanges } = require('./chunks');
const { coder } = require('./keyed');
const { why, roomIn, sizeText } = require('./trouble');

const CHUNK = 1024 * 1024;
const FINAL = new Set(['done', 'failed', 'canceled', 'declined']);
const ORPHAN_AFTER = 8000; // after connecting: a file they haven't offered again by now, we ask about

function safeName(name) {
  let base = String(name || 'file').split(/[\\/]/).pop();
  // Direction marks can make "gnp.exe" read as "exe.png", so they go too. The
  // end is trimmed last: Windows ignores dots and spaces there, so a name cut
  // to "x.exe." would still be a program.
  base = base.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/[<>:"|?*\x00-\x1f]/g, '_').trim().slice(0, 200).replace(/[. ]+$/, '');
  if (!base) base = 'file';
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(base)) base = `_${base}`;
  return base;
}

async function uniquePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 0; ; i++) {
    const p = path.join(dir, i ? `${stem} (${i})${ext}` : name);
    try { await fsp.access(p); } catch { return p; }
  }
}

function hashPrefix(file, n, hash, key) {
  if (n <= 0) return Promise.resolve();
  const c = key ? coder(key) : null;
  return new Promise((resolve, reject) => {
    fs.createReadStream(file, { start: 0, end: n - 1, highWaterMark: CHUNK })
      .on('data', (d) => hash.update(c ? c.update(d) : d))
      .on('end', resolve)
      .on('error', reject);
  });
}

/** What is in a file that is kept encrypted, read from byte `at` on. */
async function* decoded(chunks, key, at) {
  const c = coder(key, at);
  for await (const chunk of chunks) yield c.update(chunk);
}

function closeStream(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.closed) return resolve();
    ws.end(() => resolve());
    ws.once('error', () => resolve());
  });
}

class Transfers extends EventEmitter {
  constructor(link) {
    super();
    this.link = link;
    this.out = new Map();
    this.in = new Map();
    this.handlers = {};
    this.epoch = 0;
    this.peer = '';
    this.pausedBy = new Set();
    this.canPause = false; // the other copy understands xfer-pause and transfers from before a restart
    link.on('message', (m) => this._onMessage(m).catch((e) => this.emit('error', e)));
    link.on('binary', (id, d) => this._onBinary(id, d));
    link.on('connected', () => this._onConnected());
    link.on('disconnected', () => this._onDisconnected());
  }

  /** handler.onOffer(view) -> {partPath, finalize(partPath, t), key} to auto-accept, or null to decline. key: keep it encrypted (keyed.js). */
  registerKind(kind, handler) {
    this.handlers[kind] = handler;
  }

  view(t) {
    return {
      id: t.id, dir: t.dir, kind: t.kind, name: t.name, size: t.size, done: t.done,
      state: t.state, rate: t.rate || 0, error: t.error || '', code: t.code || '', path: t.path || '',
      meta: t.meta, created: t.created, canPause: this.canPause,
    };
  }

  list(kind) {
    return [...this.out.values(), ...this.in.values()]
      .filter((t) => !kind || t.kind === kind)
      .map((t) => this.view(t));
  }

  get(id) {
    const t = this.out.get(id) || this.in.get(id);
    return t ? this.view(t) : null;
  }

  setPeer(fp) {
    if (fp === this.peer) return;
    this.leave();
    this.peer = fp || '';
  }

  /** We are about to be paired with someone else: what there is so far stays with the person it was for. */
  leave() { if (this.peer) for (const t of [...this.out.values(), ...this.in.values()]) t.with = t.with || this.peer; }

  /** Is this one with someone other than the person we are paired with now? */
  _elsewhere(t) { return !!t.with && t.with !== this.peer; }

  _emit(t) {
    this.emit('update', this.view(t));
  }

  _progress(t) {
    const now = Date.now();
    if (!t.rateAt) { t.rateAt = now; t.rateBytes = t.done; return; }
    const dt = now - t.rateAt;
    if (dt < 400) return;
    const inst = ((t.done - t.rateBytes) * 1000) / dt;
    t.rate = t.rate ? t.rate * 0.6 + inst * 0.4 : inst;
    t.rateAt = now;
    t.rateBytes = t.done;
    this._emit(t);
  }

  // ---------- sending ----------

  /**
   * ranges: [[offset, length], …] sends only those parts of the file, one after
   * the other. key: the file is kept encrypted (keyed.js); not with ranges.
   */
  async sendFile(filePath, { kind = 'chat', meta = {}, name, ranges, key } = {}) {
    const st = await fsp.stat(filePath);
    if (!st.isFile()) throw new Error('Not a file');
    const t = {
      id: crypto.randomBytes(16).toString('hex'), dir: 'out', kind, meta,
      name: name || path.basename(filePath), path: filePath, size: ranges ? ranges.reduce((n, r) => n + r[1], 0) : st.size, mtime: st.mtimeMs,
      fileSize: st.size, ranges, key, done: 0, state: 'offered', created: Date.now(),
    };
    this.out.set(t.id, t);
    this._sendOffer(t);
    this._emit(t);
    return this.view(t);
  }

  _sendOffer(t) {
    this.link.send({ t: 'xfer-offer', id: t.id, name: t.name, size: t.size, kind: t.kind, meta: t.meta, go: t.goOn });
  }

  /** Offer it once more after a pause, once the last piece from before it is on its way. */
  _sendAgain(t) {
    t.again = t.running;
    if (!t.running) this.link.send({ t: 'xfer-again', id: t.id, name: t.name, size: t.size, kind: t.kind, meta: t.meta, go: t.goOn });
  }

  async _stream(t, offset) {
    if (t.running) { t.pendingOffset = offset; return; }
    t.running = true;
    const epoch = this.epoch;
    t.state = 'sending';
    t.done = Number.isSafeInteger(offset) ? Math.min(Math.max(0, offset), t.size) : 0;
    t.rateAt = 0;
    this._emit(t);
    const hash = crypto.createHash('sha256');
    const ranges = t.ranges || [[0, t.size]];
    const read = (skip, limit) => { const chunks = readRanges(t.path, ranges, skip, limit); return t.key ? decoded(chunks, t.key, skip) : chunks; };
    try {
      const st = await fsp.stat(t.path);
      if (st.size !== t.fileSize || st.mtimeMs !== t.mtime) throw new Error('File changed on disk before it was sent');
      if (t.done) for await (const chunk of read(0, t.done)) hash.update(chunk);
      if (t.done < t.size) {
        for await (const chunk of read(t.done)) {
          if (t.state !== 'sending') return;
          if (this.epoch !== epoch) throw new Error('disconnected');
          hash.update(chunk);
          await this.link.sendBinary(t.id, chunk);
          t.done += chunk.length;
          this._progress(t);
        }
      }
      if (this.epoch !== epoch) throw new Error('disconnected');
      t.state = 'verifying';
      this.link.send({ t: 'xfer-end', id: t.id, hash: hash.digest('hex') });
      this._emit(t);
    } catch (e) {
      if (FINAL.has(t.state)) return;
      if (e.message === 'disconnected' || !this.link.connected) {
        t.state = 'waiting';
      } else {
        t.state = 'failed';
        t.error = e.message;
        this.link.send({ t: 'xfer-cancel', id: t.id, reason: e.message });
      }
      this._emit(t);
    } finally {
      t.running = false;
      if (t.again) {
        t.again = false;
        t.pendingOffset = null;
        if (t.state === 'waiting' && this.epoch === epoch) this._sendAgain(t);
      } else if (t.pendingOffset != null && !FINAL.has(t.state) && t.state !== 'paused') {
        const o = t.pendingOffset;
        t.pendingOffset = null;
        this._stream(t, o);
      }
    }
  }

  // ---------- receiving ----------

  /** UI accepted a chat file offer: save it into `dir`. */
  async accept(id, dir) {
    const t = this.in.get(id);
    if (!t || t.state !== 'offered') return;
    if (this._elsewhere(t)) throw new Error('That file is from someone you were paired with before. Pair with them again to get it.');
    await this._accept(t, this._chatPlan(t, dir));
  }

  _chatPlan(t, dir) {
    return {
      dir,
      partPath: path.join(dir, `.${t.name}.${t.id.slice(0, 8)}.yinsi-part`),
      finalize: async (part) => {
        const final = await uniquePath(dir, t.name);
        if (needsMark(t.name)) await markFromElsewhere(part);
        await fsp.rename(part, final);
        return final;
      },
    };
  }

  // ---------- pausing ----------

  /** Hold a transfer, or let it go on. Either side can do both. */
  async pause(id, on = true) {
    const t = this.out.get(id) || this.in.get(id);
    if (!t || this._elsewhere(t)) return;
    if (on) {
      if (!['sending', 'receiving', 'waiting'].includes(t.state) || !this.canPause) return;
      t.heldHere = true;
      await this._hold(t);
      this.link.send({ t: 'xfer-pause', id, on: true });
    } else if (t.state === 'paused') {
      t.heldHere = false;
      t.goOn = true;
      t.state = 'waiting';
      this._emit(t);
      if (t.dir === 'out') this._sendAgain(t); // they answer with how much they have
      else this.link.send({ t: 'xfer-pause', id, on: false });
    }
  }

  async _hold(t) {
    t.state = 'paused';
    t.goOn = false;
    t.again = false;
    t.rate = 0;
    t.pendingOffset = null;
    if (t.ws) { const ws = t.ws; t.ws = null; t.closing = closeStream(ws).then(() => { t.closing = null; }); }
    this._unpause(t.id);
    this._emit(t);
    await t.closing;
  }

  async _onPause(t, on) {
    if (on) {
      t.heldHere = false;
      if (['sending', 'receiving', 'waiting'].includes(t.state)) await this._hold(t);
    } else if (t.state === 'paused' && t.dir === 'out') {
      t.heldHere = false;
      t.state = 'waiting';
      this._emit(t);
      this._sendAgain(t);
    }
  }

  // ---------- across a restart ----------

  /** What is needed to go on with unfinished chat transfers after Yinsi was closed. */
  snapshot() {
    const keep = [];
    for (const t of [...this.out.values(), ...this.in.values()]) {
      if (t.kind !== 'chat' || FINAL.has(t.state)) continue;
      keep.push({
        id: t.id, dir: t.dir, name: t.name, size: t.size, mtime: t.mtime, path: t.path, created: t.created, done: t.done,
        state: ['paused', 'offered'].includes(t.state) ? t.state : 'waiting', to: t.plan ? t.plan.dir : undefined, heldHere: t.heldHere, goOn: t.goOn, with: t.with,
      });
    }
    return keep;
  }

  restore(list) {
    for (const s of Array.isArray(list) ? list : []) {
      if (!s || !/^[0-9a-f]{32}$/.test(s.id) || !Number.isSafeInteger(s.size) || (s.dir === 'out' && !s.path)) continue;
      const t = {
        id: s.id, dir: s.dir === 'out' ? 'out' : 'in', kind: 'chat', meta: {}, name: safeName(s.name), size: s.size,
        done: Number(s.done) || 0, created: Number(s.created) || Date.now(), state: s.state, heldHere: !!s.heldHere, goOn: !!s.goOn, restored: true, with: typeof s.with === 'string' ? s.with : undefined,
      };
      if (t.dir === 'out') Object.assign(t, { path: s.path, mtime: s.mtime, fileSize: s.size });
      else if (s.to) t.plan = this._chatPlan(t, s.to);
      else t.state = 'offered';
      this[t.dir].set(t.id, t);
    }
  }

  /** The other copy has said what it can do (it has just connected). */
  peerReady(canKeep) {
    this.canPause = canKeep;
    for (const t of this.out.values()) {
      if (!t.restored || FINAL.has(t.state) || this._elsewhere(t)) continue;
      if (canKeep) { if (t.state !== 'paused') this._sendOffer(t); } else { // an older copy would show it as a new file
        t.state = 'failed';
        t.error = 'Yinsi was closed before it was sent';
        this._emit(t);
      }
    }
    if (canKeep) for (const t of this.in.values()) if (t.state === 'waiting' && t.goOn && !this._elsewhere(t)) this.link.send({ t: 'xfer-pause', id: t.id, on: false }); // gone on here while the link was down
    clearTimeout(this.orphanTimer);
    const epoch = this.epoch;
    this.orphanTimer = setTimeout(() => {
      if (this.epoch !== epoch) return;
      // Not offered again: say where we are, and a sender that has forgotten it says so.
      for (const t of this.in.values()) if (t.state === 'waiting' && t.plan && !this._elsewhere(t)) this._autoAccept(t, t.plan);
    }, ORPHAN_AFTER);
  }

  decline(id) {
    const t = this.in.get(id);
    if (!t || t.state !== 'offered') return;
    t.state = 'declined';
    this.link.send({ t: 'xfer-decline', id });
    this._emit(t);
  }

  async cancel(id) {
    const t = this.out.get(id) || this.in.get(id);
    if (!t || FINAL.has(t.state)) return;
    t.state = 'canceled';
    this.link.send({ t: 'xfer-cancel', id, reason: 'Canceled by the other side' });
    if (t.dir === 'in') await this._discardPart(t);
    this._emit(t);
  }

  async _discardPart(t, broken) {
    if (t.ws) { const ws = t.ws; t.ws = null; await closeStream(ws); }
    if (t.closing) await t.closing;
    if (t.plan && (broken || !t.plan.keepPart)) await fsp.rm(t.plan.partPath, { force: true }).catch(() => {});
    this._unpause(t.id);
  }

  /** One at a time: with many GB here already, looking through them takes longer than the next offer. */
  _accept(t, plan) {
    if (!t.accepting) t.accepting = this._takeUp(t, plan).finally(() => { t.accepting = null; });
    return t.accepting;
  }

  async _takeUp(t, plan) {
    const was = t.state;
    t.plan = plan;
    if (t.ws) { const ws = t.ws; t.ws = null; await closeStream(ws); }
    if (t.closing) await t.closing;
    const part = plan.partPath;
    await fsp.mkdir(path.dirname(part), { recursive: true });
    let offset = 0;
    try { offset = (await fsp.stat(part)).size; } catch {}
    if (offset > t.size) { await fsp.rm(part, { force: true }); offset = 0; }
    const room = await roomIn(path.dirname(part));
    if (t.size - offset > room) throw Object.assign(new Error(`There isn't enough room on the disk: it needs ${sizeText(t.size - offset)}, and ${sizeText(room)} can be used.`), { code: 'ENOSPC', plain: true });
    t.hash = crypto.createHash('sha256');
    await hashPrefix(part, offset, t.hash, plan.key);
    if (t.state !== was && (t.state === 'paused' || FINAL.has(t.state))) { // meanwhile
      if (FINAL.has(t.state) && !plan.keepPart) await fsp.rm(part, { force: true }).catch(() => {});
      return;
    }
    t.coder = plan.key ? coder(plan.key, offset) : null;
    t.ws = fs.createWriteStream(part, { flags: offset ? 'r+' : 'w', start: offset, highWaterMark: 4 * CHUNK });
    t.ws.on('error', (e) => this._cantWrite(t, e));
    t.done = offset;
    t.rateAt = 0;
    t.state = 'receiving';
    this.link.send({ t: 'xfer-accept', id: t.id, offset });
    this._emit(t);
  }

  /** Accept without anyone waiting for the result: if it can't be written here, tell the sender. */
  _autoAccept(t, plan) {
    return this._accept(t, plan).catch((e) => this._cantWrite(t, e));
  }

  _cantWrite(t, e) {
    t.code = t.code || e.code || 'EIO';
    return this._failIn(t, e.plain ? e.message : `Could not write the file: ${why(e)}`, e.code === 'ENOSPC'); // what is here of it would keep the disk full
  }

  async _failIn(t, reason, broken) {
    if (FINAL.has(t.state)) return;
    t.state = 'failed';
    t.error = reason;
    await this._discardPart(t, broken);
    this.link.send({ t: 'xfer-done', id: t.id, ok: false, reason });
    this._emit(t);
  }

  _unpause(id) {
    if (this.pausedBy.delete(id) && this.pausedBy.size === 0) this.link.resumeIncoming();
  }

  _onBinary(id, data) {
    const t = this.in.get(id);
    if (!t || t.state !== 'receiving' || !t.ws) return;
    if (t.done + data.length > t.size) return this._failIn(t, 'Received more data than announced', true);
    t.hash.update(data);
    t.done += data.length;
    if (!t.ws.write(t.coder ? t.coder.update(data) : data) && !this.pausedBy.has(id)) {
      this.pausedBy.add(id);
      this.link.pauseIncoming();
      t.ws.once('drain', () => this._unpause(id));
    }
    this._progress(t);
  }

  async _onEnd(t, m) {
    if (t.state !== 'receiving') return;
    t.state = 'verifying';
    this._emit(t);
    const ws = t.ws;
    t.ws = null;
    await closeStream(ws);
    this._unpause(t.id);
    const digest = t.hash.digest('hex');
    if (t.done !== t.size || digest !== m.hash) {
      return this._failIn(t, 'Integrity check failed (hash mismatch)', true);
    }
    t.sha256 = digest;
    try {
      t.path = await t.plan.finalize(t.plan.partPath, t);
      t.state = 'done';
      this.link.send({ t: 'xfer-done', id: t.id, ok: true });
      this._emit(t);
    } catch (e) {
      t.state = 'failed';
      t.error = why(e);
      t.code = e.code || '';
      if (!e.kept) await fsp.rm(t.plan.partPath, { force: true }).catch(() => {});
      this.link.send({ t: 'xfer-done', id: t.id, ok: false, reason: e.message });
      this._emit(t);
    }
  }

  async _onOffer(m) {
    if (!/^[0-9a-f]{32}$/.test(m.id) || !Number.isSafeInteger(m.size) || m.size < 0) return;
    const existing = this.in.get(m.id);
    if (existing) {
      // Re-offer after a reconnect: answer with where we are.
      const t = existing;
      if (t.state === 'paused' && t.heldHere && !m.go) return this.link.send({ t: 'xfer-pause', id: t.id, on: true });
      if (['waiting', 'receiving', 'paused'].includes(t.state) && t.plan) return this._autoAccept(t, t.plan);
      if (t.state === 'done') return this.link.send({ t: 'xfer-done', id: t.id, ok: true });
      if (t.state === 'declined') return this.link.send({ t: 'xfer-decline', id: t.id });
      if (t.state === 'failed' || t.state === 'canceled') {
        return this.link.send({ t: 'xfer-done', id: t.id, ok: false, reason: t.error || t.state });
      }
      return;
    }
    const t = {
      id: m.id, dir: 'in', kind: String(m.kind || 'chat'),
      meta: m.meta && typeof m.meta === 'object' ? m.meta : {},
      name: safeName(m.name), size: m.size, done: 0, state: 'offered', created: Date.now(),
    };
    this.in.set(t.id, t);
    const handler = this.handlers[t.kind];
    if (handler) {
      let plan = null;
      try { plan = await handler.onOffer(this.view(t)); } catch {}
      if (t.state !== 'offered') return; // called off meanwhile
      if (plan) return this._autoAccept(t, plan);
      t.state = 'declined';
      this.link.send({ t: 'xfer-decline', id: t.id });
      return;
    }
    if (t.kind !== 'chat') {
      t.state = 'declined';
      this.link.send({ t: 'xfer-decline', id: t.id });
      return;
    }
    this._emit(t);
    this.emit('offer', this.view(t));
  }

  async _onMessage(m) {
    switch (m.t) {
      case 'xfer-again':
      case 'xfer-offer': return this._onOffer(m);
      case 'xfer-accept': {
        const t = this.out.get(m.id);
        if (!t) return this.link.send({ t: 'xfer-cancel', id: m.id, reason: 'The sender no longer has this transfer' });
        if (['canceled', 'failed', 'declined'].includes(t.state)) return this.link.send({ t: 'xfer-cancel', id: m.id, reason: t.error || 'Canceled by the other side' }); // while they were away
        if (t.state === 'paused' && !t.heldHere) return this._onPause(t, false); // they went on while the link was down
        if (t.state === 'paused') return this.link.send({ t: 'xfer-pause', id: t.id, on: true });
        if (FINAL.has(t.state)) return;
        return this._stream(t, Number(m.offset) || 0);
      }
      case 'xfer-decline': {
        const t = this.out.get(m.id);
        if (t && !FINAL.has(t.state)) { t.state = 'declined'; this._emit(t); }
        return;
      }
      case 'xfer-end': {
        const t = this.in.get(m.id);
        if (t) return this._onEnd(t, m);
        return;
      }
      case 'xfer-done': {
        const t = this.out.get(m.id);
        if (!t || FINAL.has(t.state)) return;
        t.state = m.ok ? 'done' : 'failed';
        if (!m.ok) t.error = String(m.reason || 'Failed on the receiving side');
        t.done = m.ok ? t.size : t.done;
        this._emit(t);
        return;
      }
      case 'xfer-pause': {
        const t = this.out.get(m.id) || this.in.get(m.id);
        if (t) return this._onPause(t, !!m.on);
        return;
      }
      case 'xfer-cancel': {
        const t = this.out.get(m.id) || this.in.get(m.id);
        if (!t || FINAL.has(t.state)) return;
        t.state = 'canceled';
        t.error = String(m.reason || 'Canceled');
        if (t.dir === 'in') await this._discardPart(t);
        this._emit(t);
        return;
      }
      default:
    }
  }

  /** App is closing: flush and close partial files so they can resume next time. */
  async shutdown() {
    clearTimeout(this.orphanTimer);
    const closing = [];
    for (const t of this.in.values()) {
      if (t.ws) { const ws = t.ws; t.ws = null; closing.push(closeStream(ws)); }
      if (t.closing) closing.push(t.closing);
    }
    await Promise.all(closing);
  }

  _onConnected() {
    this.epoch++;
    for (const t of this.out.values()) {
      if (!t.restored && !this._elsewhere(t) && ['offered', 'waiting', 'sending', 'verifying'].includes(t.state)) this._sendOffer(t); // restored ones: peerReady
    }
  }

  _onDisconnected() {
    this.epoch++;
    clearTimeout(this.orphanTimer);
    this.pausedBy.clear();
    for (const t of this.out.values()) {
      if (t.state === 'sending' && !t.running) { t.state = 'waiting'; this._emit(t); }
    }
    for (const t of this.in.values()) {
      if (t.state === 'receiving') {
        t.state = 'waiting';
        const ws = t.ws;
        t.ws = null;
        t.closing = closeStream(ws).then(() => { t.closing = null; });
        this._emit(t);
      }
    }
  }
}

module.exports = { Transfers, safeName, uniquePath };
