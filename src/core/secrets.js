'use strict';
// Looks for passwords and keys in what our AI is about to send. It knows the
// shapes of common keys, and lines such as password = "...". It is a safety net:
// an ordinary word used as a password, or a secret that was cut up or encoded,
// gets past it.
//
// Code goes out as a git bundle. The files in it are read right here, from the
// packed bytes: git isn't needed, and nothing in the bundle is run.

const fsp = require('fs').promises;
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { coder } = require('./keyed');

const KEYS = [
  /\bsk-[A-Za-z0-9_-]{20,}/, // OpenAI, Anthropic and others
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/, /\bwhsec_[A-Za-z0-9+/=]{20,}/, // Stripe
  /\bgh[pousr]_[A-Za-z0-9]{30,}/, /\bgithub_pat_[A-Za-z0-9_]{40,}/, /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, // Amazon
  /\bAIza[A-Za-z0-9_-]{35}/, /\bya29\.[A-Za-z0-9_-]{20,}/, /\bGOCSPX-[A-Za-z0-9_-]{20,}/, // Google
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/, /\bxapp-[A-Za-z0-9-]{20,}/, /\bhooks\.slack\.com\/services\/[A-Za-z0-9/]{20,}/,
  /\bnpm_[A-Za-z0-9]{36}/, /\bpypi-[A-Za-z0-9_-]{50,}/, /\bhf_[A-Za-z0-9]{30,}/, /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/,
  /\bshp(?:at|ca|pa|ss)_[a-fA-F0-9]{32}/, /\bdo[opr]_v1_[a-f0-9]{64}/, /\b\d{8,10}:AA[A-Za-z0-9_-]{33}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // a signed login token
  /\/mcp\/[0-9a-f]{48}\b/, // the way into this very Yinsi
].map((r) => new RegExp(r.source, 'g'));
const PRIVATE = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----[\s\S]{40,20000}?(?:-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----|$)/g;
const BEARER = /\b(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{20,})/g;
const IN_URL = /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@'"`]{0,100}:([^\s/@'"`]{3,200})@[^\s/@'"`]/gi;
const NAMED = /(pass(?:word|wd|phrase|code)|\bpwd|secret|api[ _-]?key|access[ _-]?key|account[ _-]?key|private[ _-]?key|token)["'`*]{0,3}(?:\s{0,4}(?:=>|:=|=|:)\s{0,4}|\s{1,3}(?:is|was)\s{1,3})(?:\*{1,2}\s{0,2})?(["'`]?)/gi;
const NOT_REAL = /^(?:x+|\*+|\u2022+|\.+|-+|_+|<.*|\[.*|\$.*|%.*|\{.*|#.*|your.*|my[-_]?(?:pass|secret|token|key).*|.*example.*|change[-_]?me.*|placeholder.*|redacted.*|removed.*|dummy.*|fake.*|sample.*|insert.*|test[-_]?\d*|pass(?:word)?[-_]?\d*|secret[-_]?\d*|token[-_]?\d*|1234.*|null|undefined|none|true|false|string|required|process\.env.*|os\.environ.*)$/i;

const mixed = (s) => /\d/.test(s) && /[a-z]/i.test(s);

/** Every secret in the text: [{ start, end, kind }], in order and without overlap. */
function find(text) {
  text = String(text || '');
  const hits = [];
  const add = (start, value, kind) => hits.push({ start, end: start + value.length, kind });
  for (const m of text.matchAll(PRIVATE)) if (/[A-Za-z0-9+/=]{30,}/.test(m[0])) add(m.index, m[0], 'private key');
  for (const r of KEYS) for (const m of text.matchAll(r)) if (/\d/.test(m[0]) && !/example/i.test(m[0])) add(m.index, m[0], 'access key');
  for (const m of text.matchAll(BEARER)) if (mixed(m[1]) && !NOT_REAL.test(m[1])) add(m.index + m[0].length - m[1].length, m[1], 'access key');
  for (const m of text.matchAll(IN_URL)) if (!NOT_REAL.test(m[1])) add(m.index + m[0].length - 2 - m[1].length, m[1], 'password');
  for (const m of text.matchAll(NAMED)) {
    const at = m.index + m[0].length;
    const quote = m[2];
    const rest = text.slice(at, at + 300);
    let value;
    if (quote) {
      const end = rest.search(new RegExp(`[${quote}\\r\\n]`));
      value = end > 0 && rest[end] === quote ? rest.slice(0, end) : '';
      // In quotes it is a value, not code. A plain word or a sentence is most likely a label.
      if (value.length < 6 || /\s/.test(value) || !(/\d/.test(value) || /[^\w.\s-]/.test(value) || (value.length >= 16 && /[a-z]/.test(value) && /[A-Z]/.test(value)))) continue;
    } else {
      value = (/^[^\s,;'"`<>(){}[\]]+/.exec(rest) || [''])[0].replace(/[.:!?]+$/, '');
      // Without quotes it may be code: something called, or a part of something.
      if (value.length < 8 || !mixed(value) || rest[value.length] === '(' || rest[value.length] === '[' || /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value) || /^[a-z]+(?:[A-Z][a-z]+)+\d?$/.test(value)) continue;
    }
    if (NOT_REAL.test(value) || /^(?:https?|file):\/\/[^@]*$/i.test(value)) continue;
    add(at, value, /^pass|^pwd/i.test(m[1]) ? 'password' : 'access key');
  }
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  for (const h of hits) {
    const last = out[out.length - 1];
    if (last && h.start < last.end) last.end = Math.max(last.end, h.end); else out.push(h);
  }
  return out;
}

/** Enough to recognise it by, never enough to use. */
function mask(value, kind) {
  if (kind === 'private key') return 'private key \u2022\u2022\u2022\u2022\u2022\u2022';
  if (kind === 'password' || value.length < 20) return '\u2022'.repeat(8);
  const head = (/^[A-Za-z]{2,6}[-_]/.exec(value) || [value.slice(0, 3)])[0];
  return `${head}\u2022\u2022\u2022\u2022\u2022\u2022${value.slice(-4)}`;
}

/** The text in pieces, with what is secret in it masked: [{ text, secret }]. */
function parts(text, hits = find(text)) {
  const out = [];
  let at = 0;
  for (const h of hits) {
    if (h.start > at) out.push({ text: text.slice(at, h.start), secret: false });
    out.push({ text: mask(text.slice(h.start, h.end), h.kind), secret: true });
    at = h.end;
  }
  if (at < text.length) out.push({ text: text.slice(at), secret: false });
  return out;
}

function remove(text, hits = find(text)) {
  let out = text;
  for (const h of [...hits].reverse()) out = `${out.slice(0, h.start)}[${h.kind} removed]${out.slice(h.end)}`;
  return out;
}

// ---------- git bundles ----------

const MAX_PACK = 64 * 1024 * 1024;
const MAX_OPEN = 256 * 1024 * 1024; // all of it unpacked
const TYPE = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' };

/** Apply a git delta. Without its base only the new pieces are known; those are what counts. */
function undelta(delta, base) {
  let i = 0;
  const size = () => { let n = 0; let f = 1; let c; do { c = delta[i++]; n += (c & 127) * f; f *= 128; } while (c & 128); return n; };
  size(); size();
  const out = [];
  while (i < delta.length) {
    const c = delta[i++];
    if (c & 128) {
      let from = 0; let n = 0;
      for (let b = 0; b < 4; b++) if (c & (1 << b)) from += delta[i++] * 2 ** (8 * b);
      for (let b = 0; b < 3; b++) if (c & (16 << b)) n += delta[i++] * 2 ** (8 * b);
      out.push(base ? base.subarray(from, from + (n || 65536)) : Buffer.from('\n'));
    } else if (c) { out.push(delta.subarray(i, i + c)); i += c; } else throw new Error('Not a git delta');
  }
  return Buffer.concat(out);
}

/**
 * What looks secret in the files and messages of a bundle: [{ kind, masked, file }].
 * One that is too big, or packed in a way this doesn't know, isn't looked through.
 * key: the file is kept encrypted.
 */
async function inBundle(file, key) {
  const found = [];
  if ((await fsp.stat(file)).size > MAX_PACK) return found;
  let buf = await fsp.readFile(file);
  if (key) buf = coder(key).update(buf);
  try {
    const head = buf.indexOf('\n\n');
    const wide = /@object-format=sha256/.test(buf.subarray(0, head).toString('latin1'));
    const [hash, len] = wide ? ['sha256', 32] : ['sha1', 20];
    let p = head + 2;
    if (head < 0 || buf.toString('latin1', p, p + 4) !== 'PACK') throw new Error('No pack');
    const count = buf.readUInt32BE(p + 8);
    const pack = p;
    p += 12;
    const byPlace = new Map();
    const byName = new Map();
    const names = new Map();
    const later = [];
    let open = 0;
    const keep = (o) => {
      byPlace.set(o.at, o);
      if (!o.whole) return;
      o.id = crypto.createHash(hash).update(`${o.type} ${o.data.length}\0`).update(o.data).digest('hex');
      byName.set(o.id, o);
      if (o.type !== 'tree') return;
      for (let i = 0; i < o.data.length;) {
        const end = o.data.indexOf(0, i);
        if (end < 0) break;
        names.set(o.data.toString('hex', end + 1, end + 1 + len), o.data.toString('utf8', o.data.indexOf(32, i) + 1, end));
        i = end + 1 + len;
      }
    };
    for (let n = 0; n < count; n++) {
      const at = p;
      let c = buf[p++];
      const type = (c >> 4) & 7;
      while (c & 128) c = buf[p++];
      let base = null;
      if (type === 6) {
        c = buf[p++];
        let back = c & 127;
        while (c & 128) { c = buf[p++]; back = (back + 1) * 128 + (c & 127); }
        base = at - back;
      } else if (type === 7) { base = buf.toString('hex', p, p + len); p += len; } else if (!TYPE[type]) throw new Error('Unknown object');
      const { buffer: data, engine } = zlib.inflateSync(buf.subarray(p), { info: true, maxOutputLength: MAX_OPEN - open });
      p += engine.bytesWritten;
      open += data.length;
      if (base === null) keep({ at, type: TYPE[type], data, whole: true }); else later.push({ at, base, delta: data });
      if (n % 200 === 199) await new Promise((r) => { setImmediate(r); });
    }
    if (p <= pack) throw new Error('No pack');
    // Changes to another file: put them together where that one is here too. A base can be a change itself.
    for (let left = later, before = -1; left.length && left.length !== before;) {
      before = left.length;
      left = left.filter((o) => {
        const base = typeof o.base === 'number' ? byPlace.get(o.base) : byName.get(o.base);
        if (!base) return true;
        const data = undelta(o.delta, base.whole ? base.data : null);
        open += data.length;
        if (open > MAX_OPEN) throw new Error('Too big');
        keep({ at: o.at, type: base.type, data, whole: base.whole });
        return false;
      });
      if (left.length && left.length === before) { // its base is only on the other computer
        for (const o of left.filter((x) => typeof x.base === 'string')) keep({ at: o.at, type: 'blob', data: undelta(o.delta, null), whole: false });
        const rest = left.filter((x) => typeof x.base === 'number');
        if (rest.length === left.length) throw new Error('A change to nothing');
        left = rest;
        before = -1;
      }
    }
    const seen = new Set();
    let i = 0;
    for (const o of byPlace.values()) {
      if (++i % 50 === 0) await new Promise((r) => { setImmediate(r); });
      if (o.type === 'tree' || o.data.subarray(0, 8000).includes(0)) continue; // a list of names, or not text
      const text = o.data.toString('utf8');
      for (const h of find(text)) {
        const value = text.slice(h.start, h.end);
        if (seen.has(value)) continue;
        seen.add(value);
        found.push({ kind: h.kind, masked: mask(value, h.kind), file: o.type === 'blob' ? path.basename(names.get(o.id) || '').slice(0, 100) : 'the commit message' });
      }
    }
  } catch {}
  return found.slice(0, 20);
}

module.exports = { find, parts, remove, mask, inBundle };
