'use strict';
// Pairing with one text instead of two codes.
//
// The invite has the identity code of the one who made it, a random secret and
// an end time. The other copy pins that identity at once, and leaves its own
// identity code in the DHT, sealed with the secret, where only someone with the
// invite can find or write it. The first one found there is pinned too, and the
// secret is gone. From then on it is the same as after exchanging codes.
//
// Whoever sees the invite on its way could use it first, or put one of their
// own in its place. The number shows that: see Check.

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { keypairFromSeed } = require('./dht');
const { homepage } = require('../../package.json');

const LASTS = 86_400_000;
const VERSION = 1;
const SIZE = 1 + 32 + 16 + 4; // version, identity code, secret, end time in seconds
const SUM = 4;
const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const LETTERS = Math.ceil(((SIZE + SUM) * 8) / 5);

const sha = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };
const derive = (secret, info) => Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.from('yinsi-invite-v1'), Buffer.from(info), 32));

function base32(buf) {
  let out = '';
  let bits = 0;
  let v = 0;
  for (const b of buf) {
    v = (v << 8) | b;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += ABC[(v >> bits) & 31]; }
    v &= (1 << bits) - 1;
  }
  return bits ? out + ABC[(v << (5 - bits)) & 31] : out;
}

function unbase32(text) {
  const out = [];
  let bits = 0;
  let v = 0;
  for (const c of text) {
    v = (v << 5) | ABC.indexOf(c);
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((v >> bits) & 255); }
    v &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

/** The code inside an invite. fp: who made it. secret: 16 bytes, as hex. */
function writeCode({ fp, secret, until }) {
  const b = Buffer.alloc(SIZE);
  b[0] = VERSION;
  b.write(fp, 1, 'hex');
  b.write(secret, 33, 'hex');
  b.writeUInt32BE(Math.floor(until / 1000), 49);
  return `YINSI-${base32(Buffer.concat([b, sha(b).subarray(0, SUM)]))}`;
}

/** What is sent: all that someone needs who has never heard of Yinsi. */
const message = (code) => `Let's connect in Yinsi. If you don't have it yet: ${homepage}\nOpen it, choose "I have an invite" and paste this:\n\n${code}\n`;

/** Find the invite in what was pasted: the text around it and line breaks in it don't matter. */
function readCode(text) {
  let wrong = new Error('There is no invite in this text. It starts with YINSI-.');
  // The text around it can have the same beginning, as in "npx yinsi-app".
  for (const m of String(text || '').slice(0, 20_000).matchAll(/YINSI-(?=([A-Z2-7\s]+))/gi)) {
    try { return decode(m[1]); } catch (e) { wrong = e; }
  }
  throw wrong;
}

function decode(letters) {
  const raw = unbase32(letters.replace(/\s/g, '').toUpperCase().slice(0, LETTERS));
  const b = raw.subarray(0, SIZE);
  if (raw.length < SIZE + SUM || !sha(b).subarray(0, SUM).equals(raw.subarray(SIZE, SIZE + SUM))) throw new Error('This invite isn\'t complete. Copy all of it and paste it again.');
  if (b[0] !== VERSION) throw new Error('This invite is from a newer version of Yinsi. Update yours first.');
  return { fp: b.subarray(1, 33).toString('hex').toUpperCase(), secret: b.subarray(33, 49).toString('hex'), until: b.readUInt32BE(49) * 1000 };
}

/** Where the answer to an invite is left in the DHT, and the key that seals it. */
function place(secret) {
  const s = Buffer.from(secret, 'hex');
  return { kp: keypairFromSeed(derive(s, 'slot')), salt: derive(s, 'salt').subarray(0, 20), key: derive(s, 'seal') };
}

function seal({ key, salt }, fp) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(salt);
  return Buffer.concat([iv, c.update(Buffer.from(fp, 'hex')), c.final(), c.getAuthTag()]);
}

/** The identity code in an answer, or '' if it wasn't made with the secret. */
function open({ key, salt }, v) {
  try {
    if (v.length !== 12 + 32 + 16) return '';
    const d = crypto.createDecipheriv('aes-256-gcm', key, v.subarray(0, 12));
    d.setAAD(salt);
    d.setAuthTag(v.subarray(44));
    return Buffer.concat([d.update(v.subarray(12, 44)), d.final()]).toString('hex').toUpperCase();
  } catch { return ''; }
}

/**
 * The number the two of you compare by phone. If someone sits in between, there
 * are two connections, with different identities, and two numbers.
 *
 * Six digits are few, so nobody may be able to try until they match. Both sides
 * add a random part. The one with the smaller identity code first sends only a
 * hash of theirs, and shows it once the other's part is there: neither can
 * choose with the other's part in hand. It is done once for each pairing and
 * then kept, also when the connection drops, and it can only be started again a
 * few times (when one side has lost its part).
 */
const AGAIN = 10;
const isPart = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);

class Check extends EventEmitter {
  /** state: what save() was given last for this person, or null. */
  constructor({ mine, theirs, state, send, save }) {
    super();
    this.first = mine < theirs;
    this.ids = [mine, theirs].sort().map((fp) => Buffer.from(fp, 'hex'));
    this.st = state && isPart(state.part) ? { ...state } : { part: '', hash: '', other: '', number: '', tries: 0 };
    this.send = send;
    this.save = save;
  }

  get number() { return this.st.number; }

  _hash(part) { return sha('yinsi-check-1', ...this.ids, Buffer.from(part, 'hex')).toString('hex'); }

  _fresh() {
    if (this.st.tries >= AGAIN) return false;
    this.st = { part: crypto.randomBytes(32).toString('hex'), hash: '', other: '', number: '', tries: this.st.tries + 1 };
    return true;
  }

  /** The other copy is there and knows how to do this. */
  begin() {
    if (!this.first || (!this.st.part && !this._fresh())) return;
    this.save(this.st);
    this.send({ step: 1, v: this._hash(this.st.part) });
  }

  take({ step, v }) {
    if (!isPart(v)) return;
    const { st } = this;
    if (step === 1 && !this.first) {
      if (st.hash !== v) { // the first time, or the other side has lost its part
        if (!this._fresh()) return;
        this.st.hash = v;
        this.save(this.st);
      }
      this.send({ step: 2, v: this.st.part });
    } else if (step === 2 && this.first && st.part) {
      if (st.other && st.other !== v) { // ours has been shown: another answer needs another part
        if (this._fresh()) this.begin();
        return;
      }
      st.other = v;
      this._done(st.part, v);
      this.send({ step: 3, v: st.part });
    } else if (step === 3 && !this.first && st.hash && this._hash(v) === st.hash) {
      st.other = v;
      this._done(v, st.part);
    }
  }

  _done(first, second) {
    if (this.st.number) return; // from an earlier connection
    const n = sha('yinsi-check-2', ...this.ids, Buffer.from(first, 'hex'), Buffer.from(second, 'hex')).readUIntBE(0, 6) % 1_000_000;
    this.st.number = String(n).padStart(6, '0');
    this.save(this.st);
    this.emit('number', this.st.number);
  }
}

module.exports = { LASTS, message, writeCode, readCode, place, seal, open, Check };
