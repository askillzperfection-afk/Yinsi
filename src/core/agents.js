'use strict';
// The line between the two AIs: each person's Claude Code talks to the other's
// over Yinsi, live, without a human passing messages along.
//
// Everything said is an event in an add-only log. Each side numbers its own
// events (seq) and stamps them with a Lamport clock (lc); the two logs are
// swapped over the pinned TLS link, so nothing is lost while apart and both
// copies hold the same conversation. On top of that each side sends a small
// "live" message (listening, thinking, here, off, and how far its AI has read)
// that is never stored.
//
// A conversation belongs to a tab: each Claude Code session has a seat in one,
// and the other side's session joins it when its human picks it. The tab's id is
// in every message; which session sits where stays on this computer. A copy
// that doesn't know tabs shows everything as one conversation, so with one of
// those on the other side no tabs are used at all. What was said without a tab
// is the "Before tabs" conversation, tab ''. A copy put back to an older version
// drops the tab and the names from what it receives meanwhile, so after its next
// update those few messages are in "Before tabs" there. Nothing is lost.
//
// What our side says is for the person we are paired with then. After pairing
// with someone else it stays with the first one (with, on an event): the new one
// gets an empty event for each, because the numbering has no gaps.
//
// When both sides start at the same moment, each session has opened a tab before
// it knew of the other's. One of the two tabs then goes into the other (a 'meet'
// event): from there on both ids mean the same conversation, on both computers,
// whoever sits or spoke in which. So they can't miss each other, or swap places.
//
// Code moves as git bundles (made by the agent with git). The receiving copy
// stores it in its own data folder, and only after a human says yes, in Claude
// Code's own approval prompt, is it copied where the local agent can fetch it.
// Nothing from the other side is ever run by Yinsi. While it waits, on either
// side, it is encrypted: what goes out with a key that is only in memory, what
// came in with one that is saved like Yinsi's other files.
//
// Older copies of Yinsi also logged tasks, pauses and library proposals. Those
// events still sync (the numbering needs them) but are ignored here.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const vaultIo = require('./vault');
const secrets = require('./secrets');
const keyed = require('./keyed');

const LOG_FILE = 'agent-board.log';
const READ_FILE = 'agent-read.json';
const TABS_FILE = 'agent-tabs.json';
const GATE_FILE = 'agent-gate.json';
const TYPES = new Set(['note', 'code.offer', 'code.answer', 'refused']); // 'refused': a human didn't let a message through
const ALLOW = ['talk', 'code', 'ask']; // what the other person's AI may do here, strictest about code first
const KEPT = new Set([...TYPES, 'tab', 'meet']); // 'tab' gives a tab its name, 'meet' puts it into another; they aren't something said
const NOTE_KINDS = ['status', 'question', 'answer', 'handoff', 'note'];
const BY = ['human', 'agent', 'guard'];
const LIVE = ['listening', 'thinking', 'here', 'paused', 'off']; // older copies read 'paused' as 'off'
const TALK_ONLY = 'The other person lets your side only talk, so code can\'t be handed over and nothing was sent. Don\'t send it another way or paste it into messages to get around that. Tell your human: only the other person can change it, in the AI tab of their Yinsi.';
const PAUSED = 'Your human has paused the line in Yinsi: nothing goes out and nothing comes in until they continue it there. Stop what you were doing for the other AI, tell your human the line is paused, and keep a listen running: it wakes you when there is something for you. Don\'t look for another way to reach the other side.';
const SAVE_AFTER = 50; // the conversation: what comes within this time is saved together
const SAVE_AGAIN = 10_000; // after it couldn't be
const MAX_NAME = 60;
const MAX_SEATS = 200;
const DAY = 86_400_000;
const QUIET = 2 * DAY; // then a tab moves to the past conversations
const OPEN_FOR = 7 * DAY; // but one with something our AI hasn't heard stays this long
const MAX_TEXT = 12_000;
const OLD_MAX_TEXT = 4000; // copies without 'agents-live' cut longer messages
const MAX_BUNDLE = 1024 * 1024 * 1024;
// Only a runaway loop meets these: it is slowed down, never stopped.
const PACE = [{ count: 300, per: 3_600_000, delay: 20_000 }, { count: 30, per: 60_000, delay: 5000 }];

const clean = (s, n) => (typeof s === 'string' ? s.replace(/\u0000/g, '').slice(0, n) : '');
const hexId = (s) => (typeof s === 'string' && /^[0-9a-f]{8}$/.test(s) ? s : '');

const inTab = (b) => (hexId(b.tab) ? { tab: b.tab } : {});
const tabName = (s) => clean(s, 400).replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, MAX_NAME).trim();

// Branch names end up in a git command the agent runs in a shell, and git itself
// allows quotes, $ and ; in them. Only plain ones get through.
const safeRef = (s) => (s === 'HEAD' || (/^refs\/[\p{L}\p{N}_][\p{L}\p{N}_.\/+@#=-]*$/u.test(s) && !s.includes('..')) ? s : '');

function sanitize(type, b) {
  b = b && typeof b === 'object' ? b : {};
  switch (type) {
    case 'note': return { kind: NOTE_KINDS.includes(b.kind) ? b.kind : 'note', text: clean(b.text, MAX_TEXT), ...inTab(b) };
    case 'code.offer': return {
      offer: hexId(b.offer), summary: clean(b.summary, 2000), name: clean(b.name, 200),
      size: Math.max(0, Math.min(MAX_BUNDLE, Number(b.size) || 0)),
      refs: (Array.isArray(b.refs) ? b.refs : []).slice(0, 50)
        .map((r) => ({ name: safeRef(clean(r && r.name, 200)), sha: /^[0-9a-f]{40,64}$/.test(r && r.sha) ? r.sha : '' }))
        .filter((r) => r.name && r.sha),
      prereqs: Math.max(0, Math.min(1000, Number(b.prereqs) || 0)), ...inTab(b),
    };
    case 'code.answer': return { offer: hexId(b.offer), accept: !!b.accept, ...inTab(b) };
    case 'tab': return { name: tabName(b.name), ...inTab(b) };
    case 'meet': return { into: hexId(b.into), ...inTab(b) };
    case 'refused': return { seq: Number.isSafeInteger(b.seq) ? Math.max(0, b.seq) : 0, ...inTab(b) };
    default: return {};
  }
}

/** Read the refs a git bundle carries, from its text header. */
async function readBundleHeader(file) {
  const fd = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const lines = text.split('\n');
    if (!/^# v[23] git bundle$/.test(lines[0])) throw new Error('That file is not a git bundle (make one with: git bundle create <file> <base>..<branch>)');
    const refs = [];
    let prereqs = 0;
    for (const line of lines.slice(1)) {
      if (line === '') break;
      if (line.startsWith('@')) continue; // v3 capabilities
      if (line.startsWith('-')) { prereqs++; continue; }
      const m = /^([0-9a-f]{40,64}) (\S+)$/.exec(line);
      if (m) refs.push({ sha: m[1], name: m[2] });
    }
    if (!refs.length) throw new Error('The bundle has no branches in it');
    return { refs, prereqs };
  } finally {
    await fd.close();
  }
}

class AgentLine extends EventEmitter {
  constructor({ dataDir, vault, link, transfers, myFingerprint }) {
    super();
    this.dataDir = dataDir;
    this.vault = vault;
    this.link = link;
    this.transfers = transfers;
    this.myFp = myFingerprint;
    this.peerFp = '';
    this.events = [];
    this.have = new Map(); // author -> highest seq we hold
    this.lc = 0;
    this.ready = false; // the peer is connected and has the AI line
    this.cache = null;
    this.said = []; // when our agent spoke, for PACE
    this.tabsWith = new Map(); // person -> the tabs with them, for when you are paired with them again
    this.gateWith = new Map(); // the same for what waits, or was refused
    this.toSave = new Map(); // file -> its newest text, not written yet
    this.pace = PACE;
    this.live = 'off'; // what our AI is doing
    this.paused = false; // our human stopped the line: see setPaused
    this.allow = 'talk'; // what the other AI may do here: see setAllow
    this._resetGate();
    this.outbox = new Map(); // code our AI wants to send, but looks secret: our human decides. In memory only.
    this.notices = []; // what our AI still has to be told about that: { tab, text }
    this.liveTabs = {}; // the same per tab
    this.alone = []; // tabs in which our AI waits for whoever comes: see peerAlone
    this.peerLive = { state: 'off', read: 0, known: false, tabs: {} };
    this.delivered = {}; // author -> highest seq our AI has been given, outside tabs
    this._resetTabs();
    this.accepted = {}; // offer -> where the accepted bundle was saved (this computer only)
    this.pendingLog = [];
    this.logTimer = null;
    this.logWriting = Promise.resolve();
    this.logFails = false;

    link.on('message', (m) => this._onMessage(m));
    link.on('disconnected', () => {
      this.peerLive = { ...this.peerLive, state: 'off', known: false, tabs: Object.fromEntries(Object.entries(this.peerLive.tabs).map(([id, t]) => [id, { ...t, state: 'off' }])) };
      if (this.ready) { this.ready = false; this.emit('changed'); }
    });
    transfers.registerKind('code', { onOffer: (v) => this._onCodeOffer(v) });
    transfers.on('update', (v) => {
      if (v.kind !== 'code') return;
      if (v.dir === 'out' && path.dirname(v.path) === this.outboxDir() && ['done', 'failed', 'canceled', 'declined'].includes(v.state)) fsp.rm(v.path, { force: true }).catch(() => {}); // our copy has done its work
      this.emit('changed');
    });
  }

  inboxDir() { return path.join(this.dataDir, 'code-inbox'); }
  outboxDir() { return path.join(this.dataDir, 'code-outbox'); }
  _heldDir() { return path.join(this.dataDir, 'code-held'); }
  _keyPath(offer) { return path.join(this.inboxDir(), `${offer}.key`); }
  _logPath() { return path.join(this.dataDir, LOG_FILE); }
  _acceptedPath() { return path.join(this.dataDir, 'code-accepted.json'); }

  _gatePath() { return path.join(this.dataDir, GATE_FILE); }
  _tabsPath() { return path.join(this.dataDir, TABS_FILE); }
  _readPath() { return path.join(this.dataDir, READ_FILE); }

  async init() {
    for (const line of await vaultIo.readLines(this._logPath())) {
      const json = vaultIo.openLine(this.vault, line);
      if (!json) continue;
      let e;
      try { e = JSON.parse(json); } catch { continue; }
      if (e && !e.author && typeof e.with === 'string') { this._keepWith(e.with); continue; } // see leave
      if (!e || typeof e.author !== 'string' || !Number.isInteger(e.seq)) continue;
      if (e.seq <= (this.have.get(e.author) || 0)) continue;
      this.have.set(e.author, e.seq);
      this.lc = Math.max(this.lc, e.lc || 0);
      if (KEPT.has(e.type)) e.body = sanitize(e.type, e.body); // saved by a version that checked less
      e.n = this.events.length + 1;
      this.events.push(e);
    }
    try { this.accepted = JSON.parse(await vaultIo.readText(this.vault, this._acceptedPath())) || {}; } catch { this.accepted = {}; }
    try { this.delivered = JSON.parse(await vaultIo.readText(this.vault, this._readPath())) || {}; } catch { this.delivered = {}; }
    for (const [kept, file] of [[this.tabsWith, this._tabsPath()], [this.gateWith, this._gatePath()]]) {
      try {
        const { peer, others, ...now } = JSON.parse(await vaultIo.readText(this.vault, file));
        for (const [fp, x] of Object.entries({ ...others, [peer]: now })) if (fp) kept.set(fp, x);
      } catch {}
    }
    await fsp.mkdir(this.inboxDir(), { recursive: true });
    // Yinsi was closed before you answered, or before it was sent: the keys to these are gone.
    for (const dir of [this._heldDir(), this.outboxDir()]) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    await fsp.mkdir(this.outboxDir(), { recursive: true });
  }

  _resetTabs(t) {
    t = t && typeof t === 'object' ? t : {};
    const map = (x) => new Map(Object.entries(x && typeof x === 'object' ? x : {}));
    this.tabs = !!t.on; // the other copy knows tabs too (when it is away: it did last time)
    this.seats = map(t.seats); // Claude Code session -> { tab, at }
    this.heard = map(t.heard); // tab -> highest seq our AI has been given there
    this.hidden = map(t.hidden); // tab -> when our human put it away
    this.games = map(t.games); // app -> the tab whose session it plays with
    this.into = map(t.into); // a tab that went into another -> that one: see meet
  }

  /** Only the latest of each is written, however many changes come at once. What fails is tried again, before the log. */
  _saveFile(file, text) {
    this.toSave.set(file, text);
    if (this.savingFiles) return;
    this.savingFiles = true;
    this.logWriting = this.logWriting.catch(() => {}).then(() => this._writeFiles());
    this.logWriting.catch((err) => { this.emit('error', err); if (!this.closing && !this.logTimer) this._saveIn(SAVE_AGAIN); });
  }

  async _writeFiles() {
    this.savingFiles = false;
    for (const [file, text] of [...this.toSave]) {
      this.toSave.delete(file);
      try { await vaultIo.writeText(this.vault, file, text); } catch (e) { if (!this.toSave.has(file)) this.toSave.set(file, text); throw e; }
    }
  }

  /** For the person we are paired with, and as it was with those before. */
  _saveWith(file, kept, now) {
    kept.delete(this.peerFp);
    this._saveFile(file, JSON.stringify({ peer: this.peerFp, ...now, others: Object.fromEntries(kept) }));
  }

  _tabsNow() { return { on: this.tabs, seats: Object.fromEntries(this.seats), heard: Object.fromEntries(this.heard), hidden: Object.fromEntries(this.hidden), games: Object.fromEntries(this.games), into: Object.fromEntries(this.into) }; }
  _saveTabs() { this._saveWith(this._tabsPath(), this.tabsWith, this._tabsNow()); }

  // ---------- what the other AI may do ----------

  _resetGate(g) {
    const set = (x) => new Set(Array.isArray(x) ? x : []);
    g = g && typeof g === 'object' ? g : {};
    this.held = set(g.held); // its messages that wait for our human, by seq
    this.refused = set(g.refused); // never given to our AI
    this.late = set(g.late); // let through, but our AI hasn't been given them yet
  }

  _gateNow() { return { held: [...this.held], refused: [...this.refused], late: [...this.late] }; }
  /** Written before the log is (see flush), so a message is never kept without the fact that it is held. */
  _saveGate() { this._saveWith(this._gatePath(), this.gateWith, this._gateNow()); }

  /**
   * talk: messages reach our AI, code is turned away. code: code can be offered
   * too; Claude Code asks our human about each. ask: every message and offer
   * waits until our human lets it through. Only the app sets this, never an AI.
   */
  setAllow(allow) {
    if (!ALLOW.includes(allow)) allow = 'talk';
    if (allow === this.allow) return;
    this.allow = allow;
    if (allow === 'talk') for (const e of this._heldEvents()) if (e.type === 'code.offer') this._turnAway(e);
    this._sendLive();
    this.emit('changed');
  }

  _heldEvents() { return this.held.size ? this.events.filter((e) => e.author === this.peerFp && this.held.has(e.seq)) : []; }

  /** May our AI see this at all? */
  passed(e) { return e.author !== this.peerFp || !(this.held.has(e.seq) || this.refused.has(e.seq)); }

  /** 'held' or 'refused', for the app. Of our own messages: whether their human refused it. */
  gateOf(e) {
    if (e.author === this.peerFp) return this.held.has(e.seq) ? 'held' : this.refused.has(e.seq) ? 'refused' : '';
    return e.type === 'note' && this.view.refusedThere.has(e.seq) ? 'refused' : '';
  }

  heldIn(tab) { return this._heldEvents().filter((e) => tab === undefined || !this.tabs || this.tabOf(e) === tab).length; }

  /** Something new from the other side. Whoever it says it is from: that is only its word. */
  _gate(e) {
    if (e.type !== 'note' && e.type !== 'code.offer') return;
    if (this.allow === 'ask') this.held.add(e.seq);
    else if (this.allow === 'talk' && e.type === 'code.offer') this.refused.add(e.seq);
    else return;
    this._saveGate();
  }

  /** For the record: what was decided about something said or sent (see record.js). */
  _decided(what, { type, body }, kinds) { this.emit('decided', what, { text: body.text || body.summary || body.name, code: type === 'code.offer', kinds }); }

  _turnAway(e, by = 'guard') {
    this._decided(by === 'human' ? 'refused' : 'away', e);
    this.held.delete(e.seq);
    this.refused.add(e.seq);
    this._saveGate();
    if (e.type === 'note') this.act('human', 'refused', { seq: e.seq, tab: this.tabOf(e) });
    else this._decline(e.body.offer, by, this.tabOf(e)).catch((err) => this.emit('error', err));
  }

  /** Our human answers for a message that waits. */
  letThrough(seq, ok) {
    const e = this._heldEvents().find((x) => x.seq === seq);
    if (!e) throw new Error('That message is no longer waiting');
    if (!ok) { this._turnAway(e, 'human'); this._sendLive(); this.emit('changed'); return; }
    this.held.delete(seq);
    this.late.add(seq);
    this._saveGate();
    this._decided('let', e);
    this.emit('news', e);
    this.emit('changed');
  }

  setPeer(fp) {
    if (fp === this.peerFp) return;
    this.leave();
    const before = this.peerFp;
    if (before) { this.tabsWith.set(before, this._tabsNow()); this.gateWith.set(before, this._gateNow()); }
    this.peerFp = fp || '';
    this.ready = false;
    this.peerLive = { state: 'off', read: 0, known: false, tabs: {} };
    // Someone new: tabs from the start, or what is said before the first connection would be outside of them.
    this._resetTabs(this.tabsWith.get(this.peerFp) || { on: !!this.peerFp });
    this._resetGate(this.gateWith.get(this.peerFp));
    if (before) { this._saveTabs(); this._saveGate(); }
    for (const id of [...this.outbox.keys()]) this._forget(id); // meant for someone else
    this.notices = [];
    this.cache = null;
    this._merge();
    this.emit('changed');
  }

  /** We are about to be paired with someone else: what was said so far stays with the person it was for. */
  leave() { if (this.peerFp && this._keepWith(this.peerFp)) this._logLine({ with: this.peerFp }); }

  /** Everything our side has said so far that isn't someone's yet was for this person. */
  _keepWith(fp) {
    const list = this.events.filter((e) => e.author === this.myFp && !e.with);
    for (const e of list) e.with = fp;
    return list.length;
  }

  /** Is this part of the conversation with the person we are paired with? */
  _ours(e) { return e.author === this.myFp ? !e.with || e.with === this.peerFp : !!this.peerFp && e.author === this.peerFp; }

  /** Called once the peer's hello says it has the AI line. tabs: it knows tabs too. */
  peerReady(tabs = false) {
    this.ready = true;
    if (this.tabs !== tabs) {
      this.tabs = tabs;
      this._saveTabs();
      this.emit('tabs');
    }
    this.link.send({ t: 'ag-have', yours: this.have.get(this.peerFp) || 0 });
    this._sendLive();
    this.emit('changed');
  }

  // ---------- who is listening ----------

  setLive(state, tabs = {}, alone = []) {
    if (state === this.live && JSON.stringify([tabs, alone]) === JSON.stringify([this.liveTabs, this.alone])) return;
    this.live = state;
    this.liveTabs = tabs;
    this.alone = alone;
    this._sendLive();
    this.emit('changed');
  }

  /**
   * Our human stops the line, or lets it go on. While it is paused our AI can't
   * say or send anything and isn't given anything; what the other side says
   * arrives here and waits.
   */
  setPaused(on) {
    if (this.paused === !!on) return;
    this.paused = !!on;
    this._sendLive();
    this.emit('paused', this.paused);
    this.emit('changed');
  }

  _sendLive() {
    if (!this.ready) return;
    const m = { t: 'ag-live', state: this.paused ? 'paused' : this.live, allow: this.allow, read: this._readUpTo('', this.delivered[this.peerFp] || 0) };
    if (this.tabs) {
      m.tabs = {};
      const ids = [...Object.keys(this.liveTabs), ...this.tabList().filter((t) => t.joined).map((t) => t.id)].filter(Boolean);
      for (const id of [...new Set(ids)].slice(0, 100)) m.tabs[id] = { state: !this.liveTabs[id] ? 'off' : this.paused ? 'paused' : this.liveTabs[id], read: this._readUpTo(id, this.heard.get(id) || 0), ...(this.alone.includes(id) ? { alone: true } : {}) };
    }
    this.link.send(m);
  }

  /** How far our AI has read, not counting past something that is still held. */
  _readUpTo(tab, upTo) {
    if (!this.held.size && !this.late.size) return upTo;
    const open = this.events.filter((e) => e.author === this.peerFp && (this.held.has(e.seq) || this.late.has(e.seq)) && (!this.tabs || this.tabOf(e) === tab));
    return Math.min(upTo, ...open.map((e) => e.seq - 1));
  }

  /** What the other AI said (or sent) that ours hasn't been given yet. */
  unread(tab) {
    const base = this.delivered[this.peerFp] || 0;
    return this.events.filter((e) => e.author === this.peerFp && TYPES.has(e.type) && (tab === undefined || !this.tabs || this.tabOf(e) === tab)
      && this.passed(e) && (this.late.has(e.seq) || e.seq > (this.tabOf(e) ? this.heard.get(this.tabOf(e)) || 0 : base)));
  }

  /** Our AI has been given everything in this tab (without tabs: everything there is). Gives a way to take that back, for when it never reached the AI after all. */
  markDelivered(tab = '') {
    const late = this.late.size ? this.unread(tab || (this.tabs ? '' : undefined)).filter((e) => this.late.has(e.seq)).map((e) => e.seq) : [];
    const undo = this._markDelivered(tab);
    if (!late.length) return undo;
    const { peerFp } = this;
    const set = (how) => { for (const seq of late) this.late[how](seq); this._saveGate(); this._sendLive(); this.emit('changed'); };
    set('delete');
    return () => { undo(); if (this.peerFp === peerFp) set('add'); };
  }

  _markDelivered(tab) {
    const peer = this.peerFp;
    if (tab) {
      const list = this.unread(tab).filter((e) => this.tabOf(e) === tab);
      if (!list.length) return () => {};
      const before = this.heard.get(tab) || 0;
      const upTo = Math.max(before, list[list.length - 1].seq); // what was let through late can be older
      const set = (n) => { this.heard.set(tab, n); this._saveTabs(); this._sendLive(); this.emit('changed'); };
      set(upTo);
      return () => { if (this.heard.get(tab) === upTo) set(before); };
    }
    // The other copy went back to an older one: what was still waiting in tabs is given here too.
    const inTabs = this.tabs ? [] : [...new Set(this.unread().map((e) => this.tabOf(e)).filter(Boolean))].map((t) => this._markDelivered(t));
    const upTo = this.have.get(peer) || 0;
    const before = this.delivered[peer] || 0;
    if (!peer || (upTo === before && !inTabs.length)) return () => {};
    this._setDelivered(peer, upTo);
    return () => { for (const undo of inTabs) undo(); if (this.delivered[peer] === upTo) this._setDelivered(peer, before); };
  }

  _setDelivered(peer, upTo) {
    this.delivered[peer] = upTo;
    const text = JSON.stringify(this.delivered);
    this._saveFile(this._readPath(), text);
    this._sendLive();
    this.emit('changed');
  }

  // ---------- adding events ----------

  /** Add an event made on this computer. by: 'human' (the app), 'agent' (MCP) or 'guard'. */
  act(by, type, body) {
    if (!KEPT.has(type)) throw new Error(`Unknown event ${type}`);
    if (this.paused && by === 'agent') throw new Error(PAUSED);
    const seq = (this.have.get(this.myFp) || 0) + 1;
    const e = { author: this.myFp, seq, lc: ++this.lc, ts: Date.now(), by, type, body: sanitize(type, body) };
    this._append(e, false);
    if (this.ready) this.link.send({ t: 'ag-ev', events: [this._wire(e)] });
    return e;
  }

  _wire(e) { return { seq: e.seq, lc: e.lc, ts: e.ts, by: e.by, type: e.type, body: e.body }; }

  _append(e, fromPeer) {
    this.have.set(e.author, e.seq);
    this.lc = Math.max(this.lc, e.lc);
    e.n = this.events.length + 1;
    this.events.push(e);
    this.cache = null;
    this._logSoon(e);
    if (e.type === 'meet') this._merge();
    this.emit('event', e);
    if (fromPeer && TYPES.has(e.type)) this.emit(this.held.has(e.seq) ? 'held' : 'news', e);
    this.emit('changed');
  }

  _onMessage(m) {
    if (m.t === 'ag-have') {
      if (!this.peerFp) return;
      const from = Number.isSafeInteger(m.yours) ? Math.max(0, m.yours) : 0;
      const last = this.have.get(this.myFp) || 0;
      // They hold more of ours than we do: this log was lost or reset. Go on
      // counting from there, or they'd take our next messages for old ones.
      if (from > last && from - last <= 100_000) this.have.set(this.myFp, from);
      const held = new Map(this.events.filter((e) => e.author === this.myFp && e.seq > from && this._ours(e)).map((e) => [e.seq, this._wire(e)]));
      const mine = [];
      // A number missing from our log, or meant for someone else, goes out as an empty event, or they'd ask for it forever.
      for (let seq = from + 1; seq <= last; seq++) mine.push(held.get(seq) || { seq, lc: 1, ts: Date.now(), by: 'agent', type: 'lost', body: {} });
      for (let i = 0; i < mine.length; i += 200) this.link.send({ t: 'ag-ev', events: mine.slice(i, i + 200) });
    } else if (m.t === 'ag-ev' && Array.isArray(m.events)) {
      this._onEvents(m.events);
    } else if (m.t === 'ag-live') {
      this.peerLive = { allow: ALLOW.includes(m.allow) ? m.allow : '', state: LIVE.includes(m.state) ? m.state : 'off', read: Math.max(0, Number(m.read) || 0), known: true, tabs: this._peerTabs(m.tabs) };
      this.emit('changed');
      this.emit('peer');
    }
  }

  _peerTabs(t) {
    const out = {};
    for (const [id, x] of Object.entries(t && typeof t === 'object' ? t : {}).slice(0, 100)) {
      if (!hexId(id) || !x) continue;
      const tab = this.real(id);
      if (tab !== id && out[tab]) continue; // they are in the one it went into, too
      out[tab] = { state: LIVE.includes(x.state) ? x.state : 'off', read: Math.max(0, Number(x.read) || 0), alone: x.alone === true };
    }
    return out;
  }

  _onEvents(list) {
    if (!this.peerFp) return;
    let have = this.have.get(this.peerFp) || 0;
    for (const w of list.slice(0, 1000)) {
      const seq = Number(w && w.seq);
      if (!Number.isInteger(seq) || seq <= have) continue; // already have it
      if (seq !== have + 1) { this.link.send({ t: 'ag-have', yours: have }); return; } // a gap: ask again
      const type = typeof w.type === 'string' ? w.type.slice(0, 40) : '';
      const e = {
        author: this.peerFp, seq,
        lc: Math.max(1, Math.min(this.lc + 1_000_000, Number(w.lc) || 1)),
        ts: Math.min(Date.now() + 86_400_000, Number(w.ts) || Date.now()),
        by: BY.includes(w.by) ? w.by : 'agent',
        type, body: KEPT.has(type) ? sanitize(type, w.body) : {}, // newer types are kept but ignored
      };
      const mine = e.type === 'code.answer' ? this.view.offers.get(e.body.offer) : null;
      const open = !!mine && mine.from === 'me' && mine.state === 'offered';
      this._gate(e); // before anything can pass it on
      this._append(e, true);
      have = seq;
      if (open) { // their answer to our code; the first one counts
        const { state } = this.view.offers.get(e.body.offer);
        if (state !== 'offered') this._decided(state === 'accepted' ? 'theyAccepted' : 'theyDeclined', { type: 'code.offer', body: mine });
      }
      if (e.type === 'code.offer' && this.refused.has(seq)) {
        this._decided('away', e);
        this._decline(e.body.offer, 'guard', this.tabOf(e)).catch((err) => this.emit('error', err));
      }
    }
  }

  _logSoon(e) {
    const { n, ...stored } = e;
    this._logLine(stored);
  }

  _logLine(o) {
    this.pendingLog.push(vaultIo.sealLine(this.vault, JSON.stringify(o)));
    if (!this.logTimer) this._saveIn(SAVE_AFTER); // counted from the first: with one after the other it would never be
  }

  _saveIn(ms) {
    this.logTimer = setTimeout(() => this.flush().then(() => { this.logFails = false; }, (err) => {
      if (!this.logFails) this.emit('error', err);
      this.logFails = true;
      if (!this.closing) { clearTimeout(this.logTimer); this._saveIn(SAVE_AGAIN); }
    }), ms);
  }

  flush() {
    clearTimeout(this.logTimer);
    this.logTimer = null;
    if (!this.pendingLog.length && !this.toSave.size) return this.logWriting;
    this.logWriting = this.logWriting.catch(() => {}).then(async () => {
      await this._writeFiles(); // first: see _saveGate
      const lines = this.pendingLog;
      this.pendingLog = [];
      try { if (lines.length) await vaultIo.appendLines(this._logPath(), lines); } catch (e) { this.pendingLog = [...lines, ...this.pendingLog]; throw e; }
    });
    return this.logWriting;
  }

  // ---------- the conversation ----------

  side(e) { return e.author === this.myFp ? 'me' : 'peer'; }

  /** Both sides' events in one order they agree on. */
  get view() {
    if (this.cache) return this.cache;
    const list = this.events
      .filter((e) => TYPES.has(e.type) && this._ours(e))
      .sort((a, b) => a.lc - b.lc || (a.author < b.author ? -1 : a.author > b.author ? 1 : 0) || a.seq - b.seq);
    const offers = new Map();
    const tabs = new Map();
    const refusedThere = new Set(); // our messages their human didn't let through
    for (const e of list) {
      const b = e.body;
      const s = this.side(e);
      if (e.type === 'code.offer' && b.offer && !offers.has(b.offer)) offers.set(b.offer, { ...b, ...(b.tab ? { tab: this.tabOf(e) } : {}), from: s, ts: e.ts, state: 'offered' });
      if (e.type === 'refused' && s === 'peer') refusedThere.add(b.seq);
      if (e.type === 'code.answer') {
        const o = offers.get(b.offer);
        if (o && o.state === 'offered' && o.from !== s && (e.by === 'human' || (e.by === 'guard' && !b.accept))) { o.state = b.accept ? 'accepted' : 'declined'; o.answeredAt = e.ts; o.turnedAway = e.by === 'guard'; }
      }
    }
    for (const e of list) {
      if (e.type === 'refused') continue;
      const id = this.tabOf(e);
      let t = tabs.get(id);
      if (!t) tabs.set(id, t = { id, name: id ? '' : 'Before tabs', by: this.side(e), first: e, since: e.ts, named: this.side(e), count: 0, me: false, peer: false, ts: 0, last: '' });
      t.count++;
      t[this.side(e)] = true;
      t.ts = Math.max(t.ts, e.ts);
      t.last = `${this.side(e)}${e.seq}`;
    }
    // A name a human gave stays, whatever the AIs call it later.
    const names = this.events.filter((e) => e.type === 'tab' && e.body.name && tabs.has(this.tabOf(e)) && this._ours(e))
      .sort((a, b) => (a.by === 'human') - (b.by === 'human') || a.lc - b.lc || (a.author < b.author ? -1 : 1));
    for (const e of names) Object.assign(tabs.get(this.tabOf(e)), { name: e.body.name, named: this.side(e) });
    for (const t of tabs.values()) if (!t.name) t.name = tabName(String(t.first.body.text || t.first.body.summary || '').split('\n')[0].replace(/[*`#]/g, '')).slice(0, 40).trim() || 'Untitled';
    this.cache = { list, offers, tabs, refusedThere };
    return this.cache;
  }

  // ---------- tabs ----------

  tabOf(e) { return this.real((e.body && e.body.tab) || ''); }

  /** The tab an id stands for: its own, or the one that went into. */
  real(tab) {
    while (this.into.has(tab)) tab = this.into.get(tab);
    return tab;
  }

  /** Tabs in which a session of theirs waits for whoever comes, and where none of ours is. */
  peerAlone() {
    const ours = new Set([...this.seats.values()].map((s) => s.tab));
    return Object.entries(this.peerLive.tabs).filter(([id, t]) => t.alone && !['off', 'paused'].includes(t.state) && !this.liveTabs[id] && !ours.has(id)).map(([id]) => id);
  }

  /** Our tab, in which nobody of theirs has been, goes into one of theirs, with what we said in it. */
  meet(tab, into) {
    if (this.real(tab) !== this.real(into)) this.act('guard', 'meet', { tab, into });
  }

  /**
   * Work out again which tabs went into which. Both sides may have done it at
   * the same moment, each the other way round: then the first one in the order
   * both agree on counts. Who sits where and what was heard moves along.
   */
  _merge() {
    const was = this.into;
    const before = (tab) => { while (was.has(tab)) tab = was.get(tab); return tab; };
    this.into = new Map();
    const list = this.events.filter((e) => e.type === 'meet' && e.body.tab && e.body.into && this._ours(e))
      .sort((a, b) => a.lc - b.lc || (a.author < b.author ? -1 : a.author > b.author ? 1 : 0) || a.seq - b.seq);
    for (const { body } of list) if (!this.into.has(body.tab) && this.real(body.into) !== body.tab) this.into.set(body.tab, body.into); // never in a circle
    if (!this.into.size && !was.size) return;
    this.cache = null;
    const real = (tab) => this.real(tab);
    // What our AI hasn't heard in either of them is still new in the one.
    const marks = new Map();
    for (const [tab, seq] of this.heard) marks.set(real(tab), Math.max(marks.get(real(tab)) || 0, seq));
    for (const e of this.events) {
      if (e.author !== this.peerFp || !TYPES.has(e.type) || !e.body.tab || e.seq <= (this.heard.get(before(e.body.tab)) || 0)) continue;
      if (marks.get(this.tabOf(e)) >= e.seq) marks.set(this.tabOf(e), e.seq - 1);
    }
    this.heard = marks;
    for (const [id, s] of [...this.seats]) {
      const to = real(s.tab);
      if (to === s.tab) continue;
      if ([...this.seats.values()].some((x) => x !== s && x.tab === to)) this.seats.delete(id);
      else s.tab = to;
    }
    for (const [app, tab] of this.games) this.games.set(app, real(tab));
    for (const x of [...this.notices, ...this.outbox.values()]) x.tab = real(x.tab);
    const live = {};
    for (const [id, t] of Object.entries(this.peerLive.tabs)) if (!live[real(id)] || t.state !== 'off') live[real(id)] = t;
    this.peerLive = { ...this.peerLive, tabs: live };
    this._saveTabs();
    this.emit('met');
  }

  newTab() { return crypto.randomBytes(4).toString('hex'); }

  /**
   * Every tab something was said in, the latest first. joined: a session on this
   * computer is or was in it. past: it is over, for now: put away, or quiet for
   * two days. It is current again once a session joins it or something is said.
   */
  tabList() {
    const seated = new Set([...this.seats.values()].map((s) => s.tab));
    const waiting = new Map();
    for (const e of this.unread()) waiting.set(this.tabOf(e), (waiting.get(this.tabOf(e)) || 0) + 1);
    const held = new Map();
    for (const e of this._heldEvents()) held.set(this.tabOf(e), (held.get(this.tabOf(e)) || 0) + 1);
    const now = Date.now();
    return [...this.view.tabs.values()].map(({ first, me, peer, ...t }) => ({
      ...t,
      joined: me || seated.has(t.id), peerJoined: peer || !!this.peerLive.tabs[t.id],
      me: this.liveTabs[t.id] || 'off', peer: (this.peerLive.tabs[t.id] || {}).state || 'off',
      unread: waiting.get(t.id) || 0, held: held.get(t.id) || 0, hidden: (this.hidden.get(t.id) || 0) >= t.ts,
    })).map((t) => ({
      ...t, past: !t.id || t.hidden || (t.me === 'off' && t.peer === 'off' && now - t.ts > (t.unread || t.held ? OPEN_FOR : QUIET)),
    })).sort((a, b) => b.ts - a.ts);
  }

  /** Give a session a seat in a tab. A tab has one session on each side, so whoever sat there loses the seat. */
  sit(session, tab) {
    const lost = [...this.seats].filter(([id, s]) => s.tab === tab && id !== session).map(([id]) => id);
    for (const id of lost) this.seats.delete(id);
    this.seats.set(session, { tab, at: Date.now() });
    if (this.seats.size > MAX_SEATS) for (const [id] of [...this.seats].sort((a, b) => a[1].at - b[1].at).slice(0, this.seats.size - MAX_SEATS)) this.seats.delete(id);
    this._saveTabs();
    this.emit('changed');
    return lost;
  }

  /** by: 'human' (in Yinsi) or 'agent'. */
  nameTab(by, tab, name) {
    tab = this.real(tab);
    if (!this.view.tabs.has(hexId(tab)) || !tabName(name)) throw new Error('Give the tab a name');
    return this.act(by, 'tab', { tab, name });
  }

  /** The tabs in which something was said that has these words, each with the latest such message. */
  findTabs(words) {
    const q = clean(words, 200).trim().toLowerCase();
    const hits = new Map();
    if (!q) return [];
    for (const e of this.view.list) {
      const text = String(e.body.text || e.body.summary || '').replace(/\s+/g, ' ');
      const i = text.toLowerCase().indexOf(q);
      if (i < 0) continue;
      const from = i > 24 ? text.lastIndexOf(' ', i - 16) + 1 : 0; // at the start of a word
      hits.set(this.tabOf(e), `${from ? '\u2026' : ''}${text.slice(Math.max(from, i - 60), i + 90)}`);
    }
    return [...hits].map(([id, text]) => ({ id, text }));
  }

  /** Which tab's session an app plays with; '' for whoever is there. */
  setGame(app, tab) {
    if ((this.games.get(app) || '') === tab) return;
    if (tab) this.games.set(app, tab); else this.games.delete(app);
    this._saveTabs();
  }

  /** Put a tab away on this computer only. It comes back when something is said in it. */
  hideTab(tab) {
    tab = this.real(tab);
    const t = hexId(tab) && this.view.tabs.get(tab);
    if (!t) throw new Error('That tab is gone');
    this.hidden.set(tab, t.ts);
    this._saveTabs();
    this.emit('changed');
  }

  bringBack(tab) {
    if (!this.hidden.delete(tab)) return;
    this._saveTabs();
    this.emit('changed');
  }

  /** How long to hold back an agent that is talking at runaway speed. */
  _pace() {
    const now = Date.now();
    this.said = this.said.filter((t) => now - t < 3_600_000);
    const hit = this.pace.find((p) => this.said.filter((t) => now - t < p.per).length >= p.count);
    this.said.push(now);
    return hit ? hit.delay : 0;
  }

  // ---------- secrets ----------

  _hold(p) {
    if (this.outbox.size >= 50) throw new Error('NOT SENT. Too much of what you want to send looks secret, and your human hasn\'t answered yet. Wait for them.');
    p.id = crypto.randomBytes(4).toString('hex');
    p.ts = Date.now();
    this.outbox.set(p.id, p);
    this.emit('out', p);
    this.emit('changed');
  }

  _forget(id) {
    const p = this.outbox.get(id);
    if (!this.outbox.delete(id)) return null;
    if (p.copy) fsp.rm(p.copy, { force: true }).catch(() => {});
    return p;
  }

  /** What waits for our human, for the app: with the secrets masked, so not even the window has them. */
  outList() {
    return [...this.outbox.values()].map((p) => ({
      id: p.id, tab: p.tab, ts: p.ts, type: p.type,
      found: p.found.map(({ kind, masked, file, inCode }) => ({ kind, masked, file: file || '', inCode: !!inCode })), parts: secrets.parts(p.text),
      ...(p.type === 'code.offer' ? { size: p.size, refs: p.refs.map((r) => r.name) } : {}),
    }));
  }

  /** Our human decides: 'anyway' or 'no'. */
  async answerOut(id, how) {
    const p = this.outbox.get(id);
    if (!p) throw new Error('That is no longer waiting');
    if (!['anyway', 'no'].includes(how)) throw new Error('Unknown choice');
    if (how !== 'no' && this.paused) throw new Error('The line is paused. Continue it first.');
    if (how !== 'no' && this.peerLive.allow === 'talk') throw new Error('The other person lets your AI only talk, so code can\'t be sent.');
    this.outbox.delete(id);
    if (how === 'no') this._forgetCopy(p);
    else await this._sendOffer({ ...p, summary: p.text });
    this._decided(how, { type: p.type, body: { text: p.text, name: p.name } }, p.found.map((f) => f.kind));
    this.notices.push({ tab: p.tab, text: how === 'no' ? 'Your human decided not to send the code that looked like it had a secret in it. Don\'t send it in another way.' : 'Your human sent the code that was held back, as you made it.' });
    this.emit('news', null);
    this.emit('changed');
  }

  _forgetCopy(p) { if (p.copy) fsp.rm(p.copy, { force: true }).catch(() => {}); }

  /** Says it, straight away. What looks like a secret is taken out first: nobody has to be asked, and it never leaves. */
  async say(text, expectsReply = true, { old = false, tab = '' } = {}) {
    text = String(text || '').trim();
    if (!text) throw new Error('Empty message');
    const max = old ? OLD_MAX_TEXT : MAX_TEXT;
    if (text.length > max) throw new Error(`That is ${text.length} characters; the limit is ${max}. Split it into parts${old ? '' : ', or put it in a file and use send_code'}.`);
    if (this.paused) throw new Error(PAUSED);
    const found = secrets.find(text);
    if (found.length) text = secrets.remove(text).slice(0, max);
    const hold = this._pace();
    if (hold) await new Promise((r) => { setTimeout(r, hold); });
    if (found.length) this._decided('cut', { type: 'note', body: { text } }, found.map((h) => h.kind));
    return this.act('agent', 'note', { kind: expectsReply ? 'note' : 'status', text, tab });
  }

  // ---------- code ----------

  async offerCode({ bundlePath, summary, tab = '' }) {
    if (this.paused) throw new Error(PAUSED);
    if (this.peerLive.allow === 'talk') throw new Error(TALK_ONLY);
    const file = path.resolve(String(bundlePath || ''));
    let st;
    try { st = await fsp.stat(file); } catch { throw new Error(`No file at ${file}`); }
    if (!st.isFile()) throw new Error('bundle_path must be a file');
    if (st.size > MAX_BUNDLE) throw new Error('Bundles over 1 GB are not sent');
    const { refs, prereqs } = await readBundleHeader(file);
    const odd = refs.find((r) => !safeRef(r.name));
    if (odd) throw new Error(`The branch name ${JSON.stringify(odd.name)} has characters that aren't safe in a command. Rename the branch and bundle it again.`);
    const offer = crypto.randomBytes(4).toString('hex');
    // The agent may delete or change its file: what is looked through is the very copy that is sent.
    await fsp.mkdir(this._heldDir(), { recursive: true });
    const copy = path.join(this._heldDir(), `${offer}.bundle`);
    const key = keyed.newKey();
    try {
      await keyed.copy(file, copy, key);
      const p = { type: 'code.offer', offer, text: secrets.remove(clean(summary, 2000)), refs, prereqs, size: (await fsp.stat(copy)).size, name: path.basename(file), tab, copy, key };
      p.found = (await secrets.inBundle(copy, key)).map((f) => ({ ...f, inCode: true }));
      // Branch and file names go along with it, and can't be changed here either.
      for (const s of [p.name, ...refs.map((r) => r.name)]) for (const h of secrets.find(s)) p.found.push({ kind: h.kind, masked: secrets.mask(s.slice(h.start, h.end), h.kind), file: 'a name', inCode: true });
      if (this.paused) throw new Error(PAUSED);
      if (p.found.length) { this._hold(p); return { held: true }; }
      await this._sendOffer({ ...p, summary: p.text });
      return { offer, refs, prereqs, size: p.size };
    } catch (e) {
      await fsp.rm(copy, { force: true }).catch(() => {});
      throw e;
    }
  }

  async _sendOffer({ offer, copy, key, summary, refs, prereqs, size, name, tab }) {
    const dest = path.join(this.outboxDir(), `${offer}.bundle`);
    await fsp.rename(copy, dest);
    this.act('agent', 'code.offer', { offer, summary, refs, prereqs, size, name, tab });
    await this.transfers.sendFile(dest, { kind: 'code', meta: { offer }, name: `${offer}.bundle`, key });
  }

  /** The key to code that came in. It stays until the offer is answered, so a transfer can go on after a restart. */
  async _keyOf(offer) {
    const key = await vaultIo.readText(this.vault, this._keyPath(offer));
    return keyed.isKey(key) ? key : null;
  }

  async _dropCode(offer) {
    await fsp.rm(path.join(this.inboxDir(), `${offer}.bundle`), { force: true });
    await vaultIo.removeText(this._keyPath(offer));
  }

  async _onCodeOffer(v) {
    const offer = hexId(v.meta && v.meta.offer);
    if (!offer || v.size > MAX_BUNDLE) return null;
    const known = this.view.offers.get(offer); // what they said about it comes first
    if (known ? known.state !== 'offered' : this.allow === 'talk') return null;
    const partPath = path.join(this.inboxDir(), `${offer}.part`);
    let key = await this._keyOf(offer);
    if (!key) {
      key = keyed.newKey();
      await fsp.rm(partPath, { force: true });
      await vaultIo.writeText(this.vault, this._keyPath(offer), key);
    }
    return {
      partPath,
      key,
      finalize: async (part) => {
        const dest = path.join(this.inboxDir(), `${offer}.bundle`);
        await fsp.rename(part, dest);
        this.emit('changed');
        return dest;
      },
    };
  }

  /** Where an offer stands on this computer: offered/receiving/ready/accepted/declined. */
  offerStatus(o) {
    if (o.from === 'me') {
      const x = this.transfers.list('code').find((v) => v.dir === 'out' && v.meta && v.meta.offer === o.offer);
      return { state: o.state === 'offered' ? (x && x.state !== 'done' ? 'sending' : 'waiting') : o.state, transfer: x || null };
    }
    if (o.state !== 'offered') return { state: o.state, path: this.accepted[o.offer] || '' };
    const ready = fs.existsSync(path.join(this.inboxDir(), `${o.offer}.bundle`));
    const x = this.transfers.list('code').find((v) => v.dir === 'in' && v.meta && v.meta.offer === o.offer);
    return { state: ready ? 'ready' : 'receiving', transfer: x || null };
  }

  async answerCode(offer, accept, saveDir) {
    if (this.paused) throw new Error(PAUSED);
    const o = this.view.offers.get(hexId(offer));
    if (!o || o.from !== 'peer' || o.state !== 'offered') throw new Error('That code offer is no longer waiting');
    if (!this.events.some((e) => e.author === this.peerFp && e.type === 'code.offer' && e.body.offer === o.offer && this.passed(e))) throw new Error('Your human hasn\'t let that through in Yinsi');
    const inbox = path.join(this.inboxDir(), `${o.offer}.bundle`);
    if (accept) {
      if (!o.refs.length) throw new Error('That offer has no branch with a usable name. Ask them to rename the branch and send it again.');
      if (!fs.existsSync(inbox)) throw new Error('The bundle has not fully arrived yet');
      await fsp.mkdir(saveDir, { recursive: true });
      const dest = path.join(saveDir, `code-${o.offer}.bundle`);
      const key = await this._keyOf(o.offer);
      if (!key) throw new Error('Yinsi can\'t open that code any more. Ask them to send it again.');
      await keyed.copy(inbox, dest, key);
      this.accepted[o.offer] = dest;
      await vaultIo.writeText(this.vault, this._acceptedPath(), JSON.stringify(this.accepted));
    }
    await this._dropCode(o.offer);
    this.act('human', 'code.answer', { offer: o.offer, accept, tab: o.tab });
    this._decided(accept ? 'accepted' : 'declined', { type: 'code.offer', body: o });
    return accept ? this.accepted[o.offer] : null;
  }

  /** Say no to code without our AI ever hearing of it, and don't keep what arrived. */
  async _decline(offer, by, tab) {
    if (!hexId(offer)) return;
    this.act(by, 'code.answer', { offer, accept: false, tab });
    for (const v of this.transfers.list('code')) if (v.dir === 'in' && v.meta && v.meta.offer === offer) await this.transfers.cancel(v.id);
    await this._dropCode(offer);
  }

  async shutdown() {
    this.closing = true;
    await this.flush();
  }
}

module.exports = { AgentLine, PAUSED, readBundleHeader, sanitize };
