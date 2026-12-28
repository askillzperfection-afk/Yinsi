'use strict';
// Workshop: small apps and games, made by your AI, that both of you use live.
//
// An app is one HTML page. It runs sealed off (see ../sealed.js) and keeps no
// files; what it wants remembered goes in as actions, and the app works out its
// state by going through them in order. Yinsi keeps the actions:
//
// - One add-only log per app and space. The "shared" space is the same on both
//   computers, the "private" one never leaves this one.
// - Each side numbers its own events (seq) and stamps them with a Lamport clock
//   (lc). Both copies hold the same events in the same order, so both apps
//   arrive at the same state, also after a time apart.
// - "reset" starts a new round. Actions from earlier rounds no longer count,
//   but stay in the log until room is needed.
//
// Only the side that made an app can publish it. The other side's copy, and
// every new version of it, waits until its human allows it.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const vaultIo = require('./vault');
const secrets = require('./secrets');

const MAX_PAGE = 1024 * 1024; // characters in an app
const MAX_ACTION = 64 * 1024; // characters of JSON in one action
const MAX_LIVE = 4 * 1024;
const MAX_LOG = 16 * 1024 * 1024; // characters in one log
const MAX_EVENTS = 100_000;
const MAX_APPS = 200; // from the other side
const MAX_ASK = 20_000;
const ASK_LIMIT = 5 * 60_000;
const BATCH = 50;
const KEPT = 9; // earlier versions of an app of yours, besides the one that runs
const MAX_ERRORS = 5; // different ones, per version
const MAX_STATE = 1024 * 1024; // characters in a remembered state
const KINDS = ['game', 'tool'];

const line = (s, n) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().slice(0, n) : '');
const appId = (s) => (typeof s === 'string' && /^[0-9a-f]{12}$/.test(s) ? s : '');
const int = (n) => (Number.isSafeInteger(n) && n > 0 ? n : 0);
const short = (fp) => String(fp || '').slice(0, 16).toLowerCase();

/** The order both copies agree on. */
const order = (a, b) => a.lc - b.lc || (a.author < b.author ? -1 : a.author > b.author ? 1 : 0) || a.seq - b.seq;

class Log {
  constructor(app, scope) {
    this.app = app;
    this.scope = scope; // 'private', 'solo' (not shared with anyone yet) or the other side's short code
    this.events = []; // kept in order
    this.have = new Map(); // author -> highest seq we hold
    this.base = new Map(); // author -> everything up to here was cleared away
    this.lc = 0;
    this.size = 0;
    this.pending = [];
    this.timer = null;
    this.writing = Promise.resolve();
  }

  get name() { return `${this.app}~${this.scope}.log`; }

  /** Put an event in its place. True if it is now the last one. */
  add(e) {
    this.have.set(e.author, Math.max(this.have.get(e.author) || 0, e.seq));
    this.lc = Math.max(this.lc, e.lc);
    this.size += e.size;
    let i = this.events.length;
    while (i > 0 && order(this.events[i - 1], e) > 0) i--;
    this.events.splice(i, 0, e);
    return i === this.events.length - 1;
  }

  /** The round being played: the last reset, in the agreed order. */
  get round() {
    for (let i = this.events.length - 1; i >= 0; i--) if (this.events[i].k === 'r') return Log.id(this.events[i]);
    return '';
  }

  static id(e) { return `${short(e.author)}-${e.seq}`; }

  current() {
    const round = this.round;
    return this.events.filter((e) => e.k === 'a' && e.r === round);
  }
}

class Workshop extends EventEmitter {
  /** builtins: [{ id, name, kind, about, load }], games that come with Yinsi. */
  constructor({ dataDir, vault, link, myFingerprint, builtins = [] }) {
    super();
    this.dir = path.join(dataDir, 'workshop');
    this.vault = vault;
    this.link = link;
    this.myFp = myFingerprint;
    this.peerFp = '';
    this.ready = false; // the peer is connected and has a Workshop
    this.peerApp = ''; // the app they have open
    this.openApp = '';
    this.apps = new Map();
    this.logs = new Map();
    this.asks = new Map(); // questions apps have for our AI
    this.builtins = builtins;
    this.states = new Map(); // log name -> where an app had got to, see keepState
    this.maxLog = MAX_LOG;
    this.maxEvents = MAX_EVENTS;
    this.saving = Promise.resolve();
    link.on('message', (m) => this._onMessage(m));
    link.on('disconnected', () => {
      if (!this.ready) return;
      this.ready = false;
      this.peerApp = '';
      this._people();
      this.emit('changed');
    });
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    let saved = [];
    try { saved = JSON.parse(await vaultIo.readText(this.vault, path.join(this.dir, 'apps.json'))) || []; } catch {}
    for (const b of this.builtins) this.apps.set(b.id, { id: b.id, name: b.name, kind: b.kind, about: b.about, author: 'yinsi', rev: 1, ai: false, seen: 0, openedAt: 0, status: '' });
    for (const a of Array.isArray(saved) ? saved : []) {
      const known = a && this.apps.get(a.id);
      if (known) Object.assign(known, { ai: !!a.ai, seen: int(a.seen), openedAt: int(a.openedAt), status: line(a.status, 60), pictureAt: int(a.pictureAt) });
      else if (a && appId(a.id) && typeof a.name === 'string') this.apps.set(a.id, a);
    }
    for (const f of await fsp.readdir(this.dir).catch(() => [])) {
      const m = /^([a-z0-9]+)~(private|solo|[0-9a-f]{16})\.log$/.exec(f);
      if (m && this.apps.has(m[1])) await this._load(m[1], m[2]);
    }
  }

  // ---------- files ----------

  _save() {
    if (!this.saveTimer) this.saveTimer = setTimeout(() => this._saveNow().catch((e) => this.emit('error', e)), 150);
    this.emit('changed');
  }

  _saveNow() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const text = JSON.stringify([...this.apps.values()]);
    this.saving = this.saving.catch(() => {}).then(() => vaultIo.writeText(this.vault, path.join(this.dir, 'apps.json'), text));
    return this.saving;
  }

  /** which: 'now' (what runs here), 'next' (a version waiting to be allowed), 'sent' (what the other side has) or 'v3' (an earlier one). */
  _pagePath(id, which) { return path.join(this.dir, `${id}.${which}.html`); }

  async page(id, which = 'now') {
    const b = this.builtins.find((x) => x.id === id);
    if (b) return b.load();
    const text = await vaultIo.readText(this.vault, this._pagePath(id, which));
    if (text === null) throw new Error('That app\'s page is missing');
    return text;
  }

  async _load(app, scope) {
    const log = new Log(app, scope);
    this.logs.set(log.name, log);
    let text = '';
    try { text = await fsp.readFile(path.join(this.dir, log.name), 'utf8'); } catch { return log; }
    const seen = new Set();
    const list = [];
    for (const l of text.split('\n')) {
      const json = l && vaultIo.openLine(this.vault, l);
      if (!json) continue;
      let e;
      try { e = JSON.parse(json); } catch { continue; }
      if (e && e.base) { log.base.set(e.author, int(e.base)); log.have.set(e.author, Math.max(log.have.get(e.author) || 0, int(e.base))); continue; }
      if (!e || typeof e.author !== 'string' || !int(e.seq) || !int(e.lc) || seen.has(`${e.author} ${e.seq}`)) continue;
      seen.add(`${e.author} ${e.seq}`);
      e.size = json.length;
      list.push(e);
    }
    for (const e of list.sort(order)) log.add(e);
    return log;
  }

  _log(app, scope) {
    const l = new Log(app, scope);
    if (!this.logs.has(l.name)) this.logs.set(l.name, l);
    return this.logs.get(l.name);
  }

  _write(log, obj) {
    const { size, ...e } = obj;
    log.pending.push(vaultIo.sealLine(this.vault, JSON.stringify(e)));
    if (!log.timer) log.timer = setTimeout(() => this._flush(log).catch((err) => this.emit('error', err)), 200);
  }

  _flush(log) {
    clearTimeout(log.timer);
    log.timer = null;
    if (log.pending.length) {
      const text = `${log.pending.join('\n')}\n`;
      log.pending = [];
      log.writing = log.writing.catch(() => {}).then(() => fsp.appendFile(path.join(this.dir, log.name), text));
    }
    return log.writing;
  }

  /** Make room: rounds that are over go. The numbering carries on. */
  _clear(log) {
    const round = log.round;
    const start = log.events.findLastIndex((e) => e.k === 'r');
    const keep = log.events.filter((e, i) => i === start || (e.k === 'a' && e.r === round));
    if (start < 0 || keep.length > log.events.length * 0.9) return false;
    for (const author of log.have.keys()) {
      const first = Math.min(...keep.filter((e) => e.author === author).map((e) => e.seq), log.have.get(author) + 1);
      log.base.set(author, first - 1);
    }
    // Only a gap-free tail can be kept by number, so an old event between two kept ones stays.
    log.events = log.events.filter((e) => e.seq > (log.base.get(e.author) || 0));
    log.size = log.events.reduce((n, e) => n + e.size, 0);
    const lines = [...log.base].filter(([, n]) => n).map(([author, base]) => ({ author, base }));
    const text = [...lines, ...log.events].map(({ size, ...e }) => vaultIo.sealLine(this.vault, JSON.stringify(e))).join('\n');
    clearTimeout(log.timer);
    log.timer = null;
    log.pending = [];
    log.writing = log.writing.catch(() => {}).then(() => vaultIo.writeAtomic(path.join(this.dir, log.name), `${text}\n`));
    log.writing.catch((e) => this.emit('error', e));
    return true;
  }

  // ---------- who is who ----------

  setPeer(fp) {
    if (fp === this.peerFp) return;
    this.peerFp = fp || '';
    this.ready = false;
    this.peerApp = '';
    this.emit('changed');
  }

  /** Where an app's shared space lives: with whom. */
  _scope(a) {
    if (a.author === 'yinsi') return short(this.peerFp) || 'solo';
    if (a.author === 'me') return a.with || 'solo';
    return short(a.author);
  }

  /** Is this app's shared space the one we have with the person we are paired with? */
  _together(a) { return !!this.peerFp && this._scope(a) === short(this.peerFp) && !a.gone; }

  /** 'p1' or 'p2': the same person has the same number on both computers. */
  seat(author, scope) {
    const mine = author === this.myFp;
    if (scope === 'private' || scope === 'solo') return mine ? 'p1' : 'p2';
    return (short(this.myFp) < scope) === mine ? 'p1' : 'p2';
  }

  _app(id) {
    const a = this.apps.get(id);
    if (!a) throw new Error('No such app');
    return a;
  }

  _get(id, space) {
    const a = this._app(id);
    return this._log(id, space === 'private' ? 'private' : this._scope(a));
  }

  _shape(log, e) {
    return { id: Log.id(e), by: this.seat(e.author, log.scope), ai: !!e.ai, at: e.ts, a: e.a };
  }

  // ---------- what an open app does ----------

  /** What an app needs to know as it starts. */
  about(id) {
    const a = this._app(id);
    const scope = this._scope(a);
    const me = this.seat(this.myFp, scope);
    return { me, other: me === 'p1' ? 'p2' : 'p1', together: this._together(a), here: this._here(id), connected: this.ready };
  }

  _here(id) { return this.ready && this.peerApp === id && this._together(this._app(id)); }

  _people() { if (this.openApp && this.apps.has(this.openApp)) this.emit('people', this.openApp, this.about(this.openApp)); }

  read(id, space) {
    const log = this._get(id, space);
    const list = log.current();
    const s = this._stateFor(log, list);
    return { round: log.round, ...(s ? { state: s.state, after: s.n } : {}), events: (s ? list.slice(s.n) : list).map((e) => this._shape(log, e)) };
  }

  // Working out a state from thousands of actions takes an app a while, so it
  // may hand its state to Yinsi now and then and go on from there next time.
  // That only counts for the same page, the same round, and as long as nothing
  // from the other side has slotted in before that point.

  _statePath(log) { return path.join(this.dir, log.name.replace(/\.log$/, '.state')); }

  _stateFor(log, list) {
    const s = this.states.get(log.name);
    if (!s || s.round !== log.round || s.page !== this.openPage || log.app !== this.openApp) return null;
    return s.n > 0 && s.n <= list.length && Log.id(list[s.n - 1]) === s.id ? s : null;
  }

  /** Before an app opens: fetch what it left. page: a fingerprint of its code. */
  async readyStates(id, page) {
    const a = this._app(id);
    this.openPage = page;
    this.openApp = id;
    for (const scope of ['private', this._scope(a)]) {
      const log = this._log(id, scope);
      if (this.states.has(log.name)) continue;
      try { this.states.set(log.name, JSON.parse(await vaultIo.readText(this.vault, this._statePath(log)))); } catch {}
    }
  }

  /** The app's state after the first `n` actions of this round, the last of which is `last`, as JSON. */
  async keepState(id, space, n, last, json) {
    if (typeof json !== 'string' || json.length > MAX_STATE || id !== this.openApp || !int(n)) return;
    const log = this._get(id, space);
    const e = log.current()[n - 1];
    if (!e || Log.id(e) !== last) return; // something slotted in meanwhile
    const s = { page: this.openPage, round: log.round, id: last, n, state: JSON.parse(json) };
    this.states.set(log.name, s);
    await vaultIo.writeText(this.vault, this._statePath(log), JSON.stringify(s));
  }

  act(id, space, action, { ai = false } = {}) { return this._add(id, space, 'a', action, ai); }

  reset(id, space) { return this._add(id, space, 'r', undefined, false); }

  _add(id, space, k, action, ai) {
    const a = this._app(id);
    const log = this._get(id, space);
    let json;
    if (k === 'a') {
      try { json = JSON.stringify(action); } catch {}
      if (json === undefined) throw new Error('An action must be plain data');
      if (json.length > MAX_ACTION) throw new Error('That action is too large (64 KB at most)');
    }
    const full = () => log.events.length >= this.maxEvents || log.size + (json || '').length > this.maxLog;
    if (full() && !this._clear(log) && k === 'a') throw new Error('This app\'s storage is full. Start a new round to make room.');
    if (full() && k === 'a') throw new Error('This app\'s storage is full. Start a new round to make room.');
    const seq = (log.have.get(this.myFp) || 0) + 1;
    const e = { author: this.myFp, seq, lc: log.lc + 1, ts: Date.now(), k };
    if (k === 'a') { e.r = log.round; e.a = JSON.parse(json); if (ai) e.ai = true; }
    e.size = (json || '').length + 200;
    this._take(log, e);
    if (space !== 'private' && this.ready && this._together(a)) this.link.send({ t: 'ws-ev', app: id, base: 0, events: [this._wire(e)] });
    return Log.id(e);
  }

  _wire(e) {
    const w = { seq: e.seq, lc: e.lc, ts: e.ts, k: e.k };
    if (e.k === 'a') { w.r = e.r; w.a = e.a; if (e.ai) w.ai = true; }
    return w;
  }

  /** Store an event and tell the open app. */
  _take(log, e) {
    const last = log.add(e);
    this._write(log, e);
    if (this.openApp !== log.app) return;
    const space = log.scope === 'private' ? 'private' : 'shared';
    if (space === 'shared' && log.scope !== this._scope(this._app(log.app))) return;
    if (last && e.k === 'a') { if (e.r === log.round) this.emit('events', log.app, space, { add: [this._shape(log, e)] }); }
    else if (e.k === 'r' || e.r === log.round) this.emit('events', log.app, space, this.read(log.app, space));
  }

  /** Something quick that isn't kept, like where a hand is. */
  live(id, data) {
    if (!this._here(id)) return false;
    const json = JSON.stringify(data);
    if (json === undefined || json.length > MAX_LIVE) throw new Error('Live messages are 4 KB at most');
    return this.link.send({ t: 'ws-live', app: id, d: data });
  }

  /** The app's own line for its tile, like "Your move". */
  setStatus(id, text) {
    const a = this._app(id);
    const s = line(text, 60);
    if (s === a.status) return;
    a.status = s;
    this._save();
  }

  opened(id) {
    const a = this._app(id);
    this.openApp = id;
    a.openedAt = Date.now();
    this._seen(a);
    this._save();
    if (this.ready) this.link.send({ t: 'ws-here', app: this._together(a) ? id : '' });
  }

  closed(id) {
    if (this.openApp !== id) return;
    this.openApp = '';
    const a = this.apps.get(id);
    if (a) this._seen(a);
    this.dropAsks(id);
    if (this.ready) this.link.send({ t: 'ws-here', app: '' });
    this._save();
  }

  dropAsks(id) { for (const q of [...this.asks.values()]) if (q.app === id) this._endAsk(q, new Error('The app was closed')); }

  _seen(a) { a.seen = this.peerFp ? this._get(a.id).have.get(this.peerFp) || 0 : 0; }

  // ---------- your AI in an app ----------

  allowAi(id, on) {
    const a = this._app(id);
    if (!!a.ai !== !!on) this.decided(on ? 'appAsks' : 'appStopped', a);
    a.ai = !!on;
    this._save();
  }

  /** An app asks our AI something; the promise gives the answer. Delivered through the AI line. */
  ask(id, text) {
    const a = this._app(id);
    if (!a.ai) throw new Error('Not allowed to use the AI');
    const { name } = a;
    const mine = a.author === 'me' || a.author === 'yinsi';
    text = String(text || '').slice(0, MAX_ASK);
    if (!text.trim()) throw new Error('Ask something');
    for (const q of [...this.asks.values()]) if (q.app === id) this._endAsk(q, new Error('Replaced by a newer question')); // one at a time
    return new Promise((resolve, reject) => {
      const q = { id: crypto.randomBytes(4).toString('hex'), app: id, name, mine, text, given: 0, givenAt: 0, resolve, reject };
      q.timer = setTimeout(() => this._endAsk(q, new Error('Your AI didn\'t answer in time')), ASK_LIMIT);
      this.asks.set(q.id, q);
      this.emit('ask', q);
    });
  }

  /** Questions nobody has answered yet. */
  openAsks() { return [...this.asks.values()]; }

  answer(id, text) {
    const q = this.asks.get(String(id));
    if (!q) throw new Error('That question is no longer waiting: the app was closed or moved on.');
    this._endAsk(q, null, String(text ?? '').slice(0, MAX_ASK));
    return q;
  }

  _endAsk(q, err, text) {
    clearTimeout(q.timer);
    this.asks.delete(q.id);
    this.emit('changed');
    if (err) q.reject(err); else q.resolve(text);
  }

  // ---------- making, sharing and allowing apps ----------

  /** Save an app our AI made. Without an id, or with someone else's, it is a new one. */
  async save({ id, name, kind, about, page, was = 0 }) {
    if (typeof page !== 'string' || !page.trim()) throw new Error('The app needs a page (HTML)');
    if (page.length > MAX_PAGE) throw new Error('An app can be 1 MB at most');
    let a = id ? this.apps.get(String(id)) : null;
    if (id && !a) throw new Error(`No app ${id}. Leave id out to make a new one, or see app_list.`);
    const copy = !!a && a.author !== 'me';
    const title = line(name, 40) || (a && a.name);
    if (!title) throw new Error('Give the app a name');
    if (!a || copy) {
      const from = a;
      a = { id: crypto.randomBytes(6).toString('hex'), name: title, kind: from ? from.kind : 'tool', about: from ? from.about : '', author: 'me', rev: 0, sent: 0, with: '', ai: false, seen: 0, openedAt: 0, status: '' };
    }
    if (a.rev) { // the version it replaces stays within reach
      const old = await this.page(a.id).catch(() => null);
      if (old !== null) await vaultIo.writeText(this.vault, this._pagePath(a.id, `v${a.rev}`), old);
      if (old !== null) a.past = [{ rev: a.rev, at: a.madeAt || 0, ...(a.was ? { was: a.was } : {}) }, ...(a.past || [])];
      for (const p of (a.past || []).splice(KEPT)) await vaultIo.removeText(this._pagePath(a.id, `v${p.rev}`));
    }
    delete a.was;
    if (was) a.was = was;
    delete a.errors;
    await vaultIo.writeText(this.vault, this._pagePath(a.id, 'now'), page);
    a.name = title;
    if (KINDS.includes(kind)) a.kind = kind;
    if (about !== undefined) a.about = line(about, 200);
    a.rev++;
    a.madeAt = Date.now();
    this.apps.set(a.id, a);
    this._save();
    this.emit('updated', a.id, was);
    return { ...a, copy };
  }

  /** The versions of an app of yours, newest first. */
  versions(id) {
    const a = this._app(id);
    if (a.author !== 'me') return [];
    return [{ rev: a.rev, at: a.madeAt || 0, was: a.was || 0, now: true }, ...(a.past || []).map((p) => ({ rev: p.rev, at: p.at, was: p.was || 0, now: false }))];
  }

  /** Go back to an earlier version. That makes a new one, so nothing is lost. */
  async goBack(id, rev) {
    const a = this._app(id);
    if (a.author !== 'me' || !(a.past || []).some((p) => p.rev === rev)) throw new Error('That version is no longer there');
    return this.save({ id, page: await this.page(id, `v${rev}`), was: rev });
  }

  /** Something went wrong in an app of yours while you used it: kept for the AI that made it. */
  noteError(id, text, at) {
    const a = this.apps.get(id);
    if (!a || a.author !== 'me') return;
    const what = line(text, 300);
    const list = a.errors || (a.errors = []);
    const same = list.find((e) => e.text === what && e.line === at);
    if (same) { same.n++; return; }
    if (!what || list.length >= MAX_ERRORS) return;
    list.push({ text: what, line: at, n: 1 });
    this._save();
  }

  errors(id) { return (this.apps.get(id) || {}).errors || []; }

  /**
   * What looks like a password or key in what goes over with this version: its
   * page, and the first time what you already put in it. found is masked; seal
   * stands for exactly what was found, for share().
   */
  async check(id) {
    const a = this._app(id);
    return this._secretsIn(a, await this.page(id));
  }

  async _secretsIn(a, page) {
    const found = [];
    const seen = new Set();
    const look = (text, where) => {
      for (const h of secrets.find(text)) {
        const value = text.slice(h.start, h.end);
        if (seen.has(value)) continue;
        seen.add(value);
        found.push({ kind: h.kind, masked: secrets.mask(value, h.kind), where: where(h.start) });
      }
    };
    look(page, (at) => `line ${page.slice(0, at).split('\n').length}`);
    look(`${a.name}\n${a.about}`, () => 'its description');
    let text = '';
    const entered = () => { look(text, () => 'what was entered in it'); text = ''; };
    for (const e of a.with ? [] : [...this._log(a.id, 'solo').events]) {
      if (e.k === 'a') text += `${JSON.stringify(e.a)}\n`;
      if (text.length > 100_000) { entered(); await new Promise((r) => { setImmediate(r); }); } // Yinsi goes on meanwhile
    }
    entered();
    return { found: found.slice(0, 20), seal: found.length ? crypto.createHash('sha256').update([...seen].sort().join('\n')).digest('hex') : '' };
  }

  /**
   * The human's click: send this version to the other side, where it waits for
   * their OK. seal: from check(), when they saw what was found and share anyway.
   */
  async share(id, seal = '') {
    const a = this._app(id);
    if (a.author !== 'me') throw new Error('Only the one who made an app can share it');
    if (!this.peerFp) throw new Error('Connect with someone first');
    const to = short(this.peerFp);
    const again = this._together(a);
    const { rev, name, kind, about } = a; // your AI may save a newer one meanwhile
    const page = await this.page(id);
    const now = await this._secretsIn(a, page);
    if (now.seal && now.seal !== seal) throw new Error('Not shared: there seems to be a password or key in it. Share it again to see which.');
    if (to !== short(this.peerFp)) throw new Error('Not shared: you are paired with someone else now.');
    if (a.with !== to) {
      const old = this._log(id, a.with || 'solo');
      if (!a.with && old.events.length) { // what you already put in it comes along
        await this._flush(old);
        await fsp.rename(path.join(this.dir, old.name), path.join(this.dir, `${id}~${to}.log`));
        this.logs.delete(old.name);
        this.states.delete(old.name);
        await vaultIo.removeText(this._statePath(old)); // you may be another number in there from now on
        old.scope = to;
        this.logs.set(old.name, old);
      }
      a.with = to;
    }
    await vaultIo.writeText(this.vault, this._pagePath(id, 'sent'), page);
    a.sent = rev;
    a.sentName = name;
    a.sentKind = kind;
    a.sentAbout = about;
    this._save();
    this._people();
    this.decided(again ? 'appSent' : 'appShared', { name }, { kinds: now.found.map((f) => f.kind) });
    if (this.ready) await this._sendApp(a);
    return this.ready;
  }

  async _sendApp(a) {
    const page = await this.page(a.id, 'sent');
    this.link.send({ t: 'ws-app', id: a.id, rev: a.sent, name: a.sentName, kind: a.sentKind, about: a.sentAbout, have: this._get(a.id).have.get(this.peerFp) || 0, page });
  }

  /** For the record: what our human decided about an app (see record.js). */
  decided(what, a, more = {}) { this.emit('decided', what, { text: (a && a.name) || '', ...more }); }

  /** The human's OK for an app, or a new version of one, from the other side. */
  async allow(id) {
    const a = this._app(id);
    if (!a.next) throw new Error('Nothing is waiting to be allowed');
    const page = await this.page(id, 'next');
    await vaultIo.writeText(this.vault, this._pagePath(id, 'now'), page);
    await vaultIo.removeText(this._pagePath(id, 'next'));
    this.decided(a.rev ? 'appUpdated' : 'appAllowed', a.next, { from: a.author });
    Object.assign(a, a.next);
    delete a.next;
    this._save();
    this.emit('updated', id);
  }

  async remove(id) {
    const a = this._app(id);
    if (a.author === 'yinsi') throw new Error('This one comes with Yinsi');
    if (this.openApp === id) this.emit('close', id);
    if (a.next && !a.rev) this.decided('appRefused', a.next, { from: a.author });
    if (a.author === 'me') {
      this.apps.delete(id);
      if (a.with && this.ready && a.with === short(this.peerFp)) this.link.send({ t: 'ws-gone', id });
    } else {
      // Remember which version you removed, so it isn't offered again.
      this.apps.set(id, { id, name: a.name, kind: a.kind, about: a.about, author: a.author, rev: 0, hidden: Math.max(a.rev, a.next ? a.next.rev : 0), ai: false, seen: 0, openedAt: 0, status: '' });
    }
    for (const [name, log] of this.logs) {
      if (log.app !== id) continue;
      clearTimeout(log.timer);
      await log.writing.catch(() => {});
      this.logs.delete(name);
      await fsp.rm(path.join(this.dir, name), { force: true });
      this.states.delete(name);
      await vaultIo.removeText(this._statePath(log));
    }
    for (const w of ['now', 'next', 'sent', ...(a.past || []).map((p) => `v${p.rev}`)]) await vaultIo.removeText(this._pagePath(id, w));
    await vaultIo.removeText(path.join(this.dir, `${id}.picture`));
    this._save();
  }

  // ---------- pictures for the shelf (they show what's in an app, so they are encrypted too) ----------

  async setPicture(id, dataUrl) {
    if (!this.apps.has(id)) return;
    await vaultIo.writeText(this.vault, path.join(this.dir, `${id}.picture`), dataUrl);
    if (!this.apps.has(id)) return;
    this.apps.get(id).pictureAt = Date.now();
    this._save();
    this.emit('changed');
  }

  picture(id) { return this.apps.has(id) ? vaultIo.readText(this.vault, path.join(this.dir, `${id}.picture`)).catch(() => null) : null; }

  /** Everything the shelf shows. */
  list() {
    return [...this.apps.values()].filter((a) => !a.hidden).map((a) => {
      const mine = a.author === 'me';
      const log = this.logs.get(new Log(a.id, this._scope(a)).name);
      return {
        id: a.id, name: a.next && !a.rev ? a.next.name : a.name, kind: a.next && !a.rev ? a.next.kind : a.kind, about: a.next && !a.rev ? a.next.about : a.about,
        from: a.author === 'yinsi' ? 'yinsi' : mine ? 'me' : 'peer',
        runs: a.author === 'yinsi' || a.rev > 0,
        waiting: a.next ? (a.rev ? 'update' : 'new') : '',
        shared: this._together(a), unsent: mine && this._together(a) && a.sent < a.rev,
        news: this._together(a) && !!log && (log.have.get(this.peerFp) || 0) > (a.seen || 0),
        here: this._here(a.id), ai: !!a.ai, openedAt: a.openedAt || 0, status: a.status || '', rev: a.rev,
        earlier: mine ? (a.past || []).length : 0, held: this.heldFor ? this.heldFor(a.id) : null, pictureAt: a.pictureAt || 0,
      };
    });
  }

  // ---------- the other side ----------

  /** Called once the peer's hello says it has a Workshop. */
  peerReady() {
    this.ready = true;
    const apps = {};
    const logs = {};
    for (const a of this.apps.values()) {
      if (!this._together(a)) continue;
      if (a.author === this.peerFp) apps[a.id] = Math.max(a.rev, a.hidden || 0, a.next ? a.next.rev : 0);
      if (!a.hidden) logs[a.id] = this._get(a.id).have.get(this.peerFp) || 0;
    }
    this.link.send({ t: 'ws-have', apps, logs });
    this.link.send({ t: 'ws-here', app: this.openApp && this._together(this._app(this.openApp)) ? this.openApp : '' });
    this._people();
    this.emit('changed');
  }

  _onMessage(m) {
    if (!this.peerFp || typeof m.t !== 'string' || !m.t.startsWith('ws-')) return;
    if (m.t === 'ws-need' && m.yours === true) this._sendBack(m);
    else if (m.t === 'ws-have') this._onHave(m).catch((e) => this.emit('error', e));
    else if (m.t === 'ws-need') this._sendEvents(m.app, Number.isSafeInteger(m.have) ? Math.max(0, m.have) : 0);
    else if (m.t === 'ws-app') { this.taking = (this.taking || Promise.resolve()).then(() => this._onApp(m)).catch((e) => this.emit('error', e)); }
    else if (m.t === 'ws-ev') { // after any app that is still being stored
      if (this.taking) this.taking = this.taking.then(() => this._onEvents(m)).catch((e) => this.emit('error', e));
      else this._onEvents(m);
    } else if (m.t === 'ws-here') {
      this.peerApp = typeof m.app === 'string' && this.apps.has(m.app) ? m.app : '';
      this._people();
      this.emit('changed');
    } else if (m.t === 'ws-live') {
      if (m.app === this.openApp && this.apps.has(m.app) && this._together(this._app(m.app)) && JSON.stringify(m.d ?? null).length <= MAX_LIVE) this.emit('live', m.app, m.d);
    } else if (m.t === 'ws-gone') {
      const a = this.apps.get(m.id);
      if (!a || a.author !== this.peerFp) return;
      if (!a.rev) { this.remove(a.id).catch((e) => this.emit('error', e)); return; }
      a.gone = true; // yours to keep, no longer live
      delete a.next;
      this._people();
      this._save();
    }
  }

  async _onHave(m) {
    const apps = m.apps && typeof m.apps === 'object' ? m.apps : {};
    const logs = m.logs && typeof m.logs === 'object' ? m.logs : {};
    for (const a of [...this.apps.values()]) {
      if (!this._together(a)) continue;
      if (a.author === 'me' && a.sent && int(apps[a.id]) < a.sent) await this._sendApp(a);
      if (!a.hidden && Object.hasOwn(logs, a.id)) this._sendEvents(a.id, Number.isSafeInteger(logs[a.id]) ? Math.max(0, logs[a.id]) : 0);
    }
    // Apps of ours they still have, but we removed while apart.
    for (const id of Object.keys(apps).slice(0, 1000)) if (appId(id) && !this.apps.has(id)) this.link.send({ t: 'ws-gone', id });
  }

  /** Send our events after number `from`. */
  _sendEvents(id, from) {
    const a = this.apps.get(id);
    if (!a || !this.ready || !this._together(a)) return;
    const log = this._get(id);
    const last = log.have.get(this.myFp) || 0;
    // They hold more of ours than we do: this log was lost, or the app was
    // removed here for a while. Go on counting from there, and ask for ours back.
    if (from > last && from - last <= 1_000_000) {
      log.have.set(this.myFp, from);
      log.lost = { after: last, upTo: from };
      this.link.send({ t: 'ws-need', app: id, have: last, yours: true });
      return;
    }
    const mine = log.events.filter((e) => e.author === this.myFp && e.seq > from).sort((x, y) => x.seq - y.seq);
    // `base`: what they won't get from us (cleared or lost), so they don't keep asking.
    let base = mine.length ? mine[0].seq - 1 : last;
    if (base <= from) base = 0;
    if (!mine.length && !base) return;
    for (let i = 0; i < Math.max(1, mine.length); i += BATCH) {
      this.link.send({ t: 'ws-ev', app: id, base: i ? 0 : base, events: mine.slice(i, i + BATCH).map((e) => this._wire(e)) });
    }
  }

  /** The other side lost its own events; give them back. */
  _sendBack(m) {
    const a = this.apps.get(m.app);
    if (!a || a.hidden || !this.ready || !this._together(a)) return;
    const after = Number.isSafeInteger(m.have) ? Math.max(0, m.have) : 0;
    const theirs = this._get(a.id).events.filter((e) => e.author === this.peerFp && e.seq > after).sort((x, y) => x.seq - y.seq);
    for (let i = 0; i < theirs.length; i += BATCH) this.link.send({ t: 'ws-ev', app: a.id, base: 0, yours: true, events: theirs.slice(i, i + BATCH).map((e) => this._wire(e)) });
  }

  /** Check an event from the other side and give it our shape. */
  _event(log, w, author) {
    const e = {
      author, seq: int(w.seq),
      lc: Math.max(1, Math.min(log.lc + 1_000_000, int(w.lc))),
      ts: Math.min(Date.now() + 86_400_000, int(w.ts) || 1),
      k: w.k === 'r' ? 'r' : 'a', size: 200,
    };
    if (e.k === 'r') return e;
    const json = JSON.stringify(w.a ?? null);
    const full = () => log.size + json.length > this.maxLog * 1.1 || log.events.length > this.maxEvents * 1.1;
    if (json.length > MAX_ACTION || (full() && !this._clear(log)) || full()) return { ...e, r: 'dropped', a: null };
    e.r = typeof w.r === 'string' ? w.r.slice(0, 60) : '';
    e.a = w.a ?? null;
    if (w.ai === true) e.ai = true;
    e.size += json.length;
    return e;
  }

  _onEvents(m) {
    const a = this.apps.get(m.app);
    if (!a || a.hidden || !this._together(a) || !Array.isArray(m.events)) return;
    const log = this._get(a.id);
    if (m.yours === true) { // only what we asked for, and don't have
      if (!log.lost) return;
      const held = new Set(log.events.filter((e) => e.author === this.myFp).map((e) => e.seq));
      for (const w of m.events.slice(0, 1000)) {
        const seq = int(w && w.seq);
        if (seq > log.lost.after && seq <= log.lost.upTo && !held.has(seq)) this._take(log, this._event(log, w, this.myFp));
      }
      return;
    }
    let have = log.have.get(this.peerFp) || 0;
    const base = int(m.base);
    if (base > have && base - have <= 1_000_000) {
      have = base;
      log.have.set(this.peerFp, base);
      log.base.set(this.peerFp, base);
      this._write(log, { author: this.peerFp, base });
    }
    let got = false;
    for (const w of m.events.slice(0, 1000)) {
      const seq = int(w && w.seq);
      if (!seq || seq <= have) continue;
      if (seq !== have + 1) { this.link.send({ t: 'ws-need', app: a.id, have }); break; }
      const e = this._event(log, w, this.peerFp);
      have = seq;
      this._take(log, e);
      got = true;
    }
    if (!got) return;
    if (this.openApp === a.id) this._seen(a);
    else a.status = '';
    this._save();
  }

  async _onApp(m) {
    const id = appId(m.id);
    const rev = int(m.rev);
    const name = line(m.name, 40);
    if (!id || !rev || !name || typeof m.page !== 'string' || !m.page || m.page.length > MAX_PAGE) return;
    let a = this.apps.get(id);
    if (a && a.author !== this.peerFp) return; // not theirs to change
    if (!a && [...this.apps.values()].filter((x) => x.author === this.peerFp).length >= MAX_APPS) return;
    if (a && rev <= Math.max(a.rev, a.hidden || 0, a.next ? a.next.rev : 0)) return;
    if (!a) a = { id, name, kind: 'tool', about: '', author: this.peerFp, rev: 0, ai: false, seen: 0, openedAt: 0, status: '' };
    await vaultIo.writeText(this.vault, this._pagePath(id, 'next'), m.page);
    a.next = { rev, name, kind: KINDS.includes(m.kind) ? m.kind : 'tool', about: line(m.about, 200) };
    delete a.hidden;
    delete a.gone;
    this.apps.set(id, a);
    this._save();
    this._sendEvents(id, Number.isSafeInteger(m.have) ? Math.max(0, m.have) : 0);
    this.link.send({ t: 'ws-need', app: id, have: this._get(id).have.get(this.peerFp) || 0 });
    this.emit('offered', { id, name, update: a.rev > 0 });
  }

  async shutdown() {
    for (const q of [...this.asks.values()]) this._endAsk(q, new Error('Yinsi is closing'));
    await Promise.all([...this.logs.values()].map((l) => this._flush(l).catch(() => {})));
    await this._saveNow().catch(() => {});
  }
}

module.exports = { Workshop, MAX_PAGE };
