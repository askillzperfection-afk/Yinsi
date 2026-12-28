'use strict';
// The record: every decision about the two AIs and the apps they make, by whom
// and when. It is for looking back, on this computer only: the other side never
// sees it. Secrets are taken out before anything is written down.

const path = require('path');
const fsp = require('fs').promises;
const { EventEmitter } = require('events');
const vaultIo = require('./vault');
const secrets = require('./secrets');

const FILE = 'agent-record.json';
const MAX = 5000; // then the oldest go
const HOUR = 3_600_000;
const THEIRS = new Set(['away', 'rules', 'settings']); // what the other side alone decides how often it happens

/** One plain line. Names and messages come from the other side: a line break in one could pass for a line of its own. */
const line = (s, n) => {
  s = secrets.remove(String(s || '').slice(0, 12_000)).replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim();
  return s.length > n ? `${[...s.slice(0, n)].slice(0, -1).join('')}\u2026` : s;
};

/** What happened, as a sentence. The app and the saved file say the same. */
function sentence(e) {
  const who = e.peer || 'the other person';
  const ai = `${who}'s AI`;
  const it = e.code ? 'code' : 'a message';
  const kinds = e.kinds || [];
  const secret = kinds.length === 1 ? `${/^[aeiou]/.test(kinds[0]) ? 'an' : 'a'} ${kinds[0]}` : 'secrets';
  const s = {
    let: `You let ${it} from ${ai} through`,
    refused: `You refused ${it} from ${ai}`,
    away: e.n > 1 ? `Code from ${ai} was turned away ${e.n} times, because it may only talk` : `Code from ${ai} was turned away, because it may only talk`,
    cut: `Yinsi took ${secret} out of ${it} from your AI before it was sent`,
    without: `You sent ${it} without its ${kinds.length === 1 ? kinds[0] : 'secrets'}`,
    anyway: kinds.length ? `You sent ${it} that seemed to have ${secret} in it` : `You sent ${it} that Yinsi couldn't look through for secrets`,
    no: kinds.length ? `You kept back ${it} that seemed to have ${secret} in it` : `You kept back ${it} that Yinsi couldn't look through for secrets`,
    accepted: `Your AI accepted code from ${ai}`,
    declined: `Your AI declined code from ${ai}`,
    theyAccepted: `${ai} accepted code from your AI`,
    theyDeclined: `Code from your AI was declined on ${who}'s side`,
    talk: `You let ${ai} only talk`,
    code: `You let ${ai} talk and hand over code`,
    ask: `You chose to be asked about everything from ${ai}`,
    pause: 'You paused the line',
    continue: 'You let the line go on',
    appShared: `You shared an app with ${who}${kinds.length ? ` that seemed to have ${secret} in it` : ''}`,
    appSent: `You sent ${who} a new version of an app${kinds.length ? ` that seemed to have ${secret} in it` : ''}`,
    appAllowed: `You let an app from ${who} run`,
    appUpdated: `You let a new version of an app from ${who} run`,
    appRefused: `You refused an app from ${who}`,
    appAsks: 'You let an app ask your AI',
    appNoAsks: 'You didn\'t let an app ask your AI',
    appStopped: 'You stopped an app from asking your AI',
    rules: `${who} ${['added', 'removed'].includes(e.how) ? e.how : 'changed'} rules for the AIs`,
    settings: `${who} ${e.how === 'added' ? 'added' : 'changed'} project settings that can start programs`,
    freeTalk: 'You let the AIs talk without asking you each time',
    askTalk: 'You chose to be asked before the AIs talk',
    freeApps: 'You let your AI answer apps without asking you each time',
    askApps: 'You chose to be asked before your AI answers an app',
  }[e.what] || '';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const two = (n) => String(n).padStart(2, '0');
const stamp = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };

class Record extends EventEmitter {
  /** peer(): { fp, name } of the other person. The name is empty until they were here once. */
  constructor({ dataDir, vault, peer }) {
    super();
    this.file = path.join(dataDir, FILE);
    this.vault = vault;
    this.peer = peer;
    this.list = []; // the oldest first
    this.timer = null;
    this.writing = Promise.resolve();
  }

  async init() {
    let list;
    try {
      const text = await vaultIo.readText(this.vault, this.file);
      list = text === null ? [] : JSON.parse(text);
      if (!Array.isArray(list)) throw new Error('Not a record');
    } catch { // not readable: start a new one, but keep what is there
      list = [];
      for (const f of [this.file, `${this.file}.enc`]) await fsp.rename(f, `${f}.unreadable-${Date.now()}`).catch(() => {});
    }
    this.list = list.filter((e) => e && Number.isFinite(e.ts) && sentence(e));
  }

  /** who: { fp, name }, if it is about someone other than the person we are paired with now. */
  add(what, { text = '', code = false, kinds = [], how = '', who = this.peer() } = {}) {
    const { fp, name } = who;
    const known = [...this.list].reverse().find((e) => e.fp === fp && e.peer);
    const e = { ts: Date.now(), what, fp, peer: line(name, 40) || (known ? known.peer : ''), text: line(text, 200), ...(how ? { how } : {}), ...(code ? { code } : {}), ...(kinds.length ? { kinds: [...new Set(kinds)] } : {}) };
    // Theirs must not push out what you decided: the same again, with nothing of yours since, makes one entry.
    let i = THEIRS.has(what) ? this.list.length - 1 : -1;
    while (i >= 0 && !(this.list[i].what === what && this.list[i].fp === fp)) i = THEIRS.has(this.list[i].what) ? i - 1 : -1;
    if (i >= 0 && (what === 'away' || e.ts - this.list[i].ts < HOUR)) {
      const [was] = this.list.splice(i, 1);
      if (what === 'away') e.n = (was.n || 1) + 1;
      else {
        e.how = was.how === how ? how : 'changed';
        e.text = line([...new Set([...text.split(', '), ...was.text.split(', ')])].join(', '), 200); // the newest first: the end may be cut off
      }
    }
    this.list.push(e);
    if (this.list.length > MAX) this.list.splice(0, this.list.length - MAX);
    if (!this.timer) this.timer = setTimeout(() => this.flush().catch((err) => this.emit('error', err)), 200);
    this.emit('changed');
  }

  flush() {
    if (!this.timer) return this.writing;
    clearTimeout(this.timer);
    this.timer = null;
    const text = JSON.stringify(this.list);
    this.writing = this.writing.catch(() => {}).then(() => vaultIo.writeText(this.vault, this.file, text));
    return this.writing;
  }

  /** The latest first, for the app. */
  latest(n = 300) {
    return { total: this.list.length, list: this.list.slice(-n).reverse().map((e) => ({ ts: e.ts, says: sentence(e), text: e.text })) };
  }

  /** All of it, to keep in a file. */
  asText() {
    const n = this.list.length;
    return [`Yinsi: record of decisions about the AIs`, `Saved ${stamp(Date.now())}. ${n} ${n === 1 ? 'entry' : 'entries'}, the latest first.`, '',
      ...[...this.list].reverse().flatMap((e) => [`${stamp(e.ts)}  ${sentence(e)}`, ...(e.text ? [`${' '.repeat(18)}"${e.text}"`] : [])]), ''].join('\r\n');
  }
}

module.exports = { Record };
