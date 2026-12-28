'use strict';
// Bencode, the format of BitTorrent DHT messages. Byte strings stay Buffers;
// dictionary keys come back as text. Only what the DHT needs: integers, byte
// strings, lists and dictionaries (keys written in sorted order, as the spec
// requires for signatures to match).

function encode(v) {
  const out = [];
  enc(v, out);
  return Buffer.concat(out);
}

function enc(v, out) {
  if (Buffer.isBuffer(v)) {
    out.push(Buffer.from(`${v.length}:`), v);
  } else if (typeof v === 'string') {
    enc(Buffer.from(v, 'utf8'), out);
  } else if (typeof v === 'number') {
    if (!Number.isInteger(v)) throw new Error('bencode: integers only');
    out.push(Buffer.from(`i${v}e`));
  } else if (Array.isArray(v)) {
    out.push(Buffer.from('l'));
    for (const x of v) enc(x, out);
    out.push(Buffer.from('e'));
  } else if (v && typeof v === 'object') {
    out.push(Buffer.from('d'));
    for (const k of Object.keys(v).sort()) {
      if (v[k] === undefined) continue;
      enc(Buffer.from(k, 'utf8'), out);
      enc(v[k], out);
    }
    out.push(Buffer.from('e'));
  } else {
    throw new Error(`bencode: can't encode ${typeof v}`);
  }
}

const MAX_DEPTH = 32;

function decode(buf) {
  const r = { pos: 0 };
  const v = dec(buf, r, 0);
  if (r.pos !== buf.length) throw new Error('bencode: trailing data');
  return v;
}

function dec(b, r, depth) {
  if (depth > MAX_DEPTH) throw new Error('bencode: too deep');
  if (r.pos >= b.length) throw new Error('bencode: truncated');
  const c = b[r.pos];
  if (c === 0x69) { // i
    const end = b.indexOf(0x65, r.pos);
    if (end < 0) throw new Error('bencode: bad integer');
    const s = b.toString('ascii', r.pos + 1, end);
    if (!/^-?\d+$/.test(s)) throw new Error('bencode: bad integer');
    r.pos = end + 1;
    return Number(s);
  }
  if (c === 0x6c) { // l
    r.pos++;
    const list = [];
    while (b[r.pos] !== 0x65) {
      if (r.pos >= b.length) throw new Error('bencode: truncated');
      list.push(dec(b, r, depth + 1));
    }
    r.pos++;
    return list;
  }
  if (c === 0x64) { // d
    r.pos++;
    const obj = Object.create(null);
    while (b[r.pos] !== 0x65) {
      if (r.pos >= b.length) throw new Error('bencode: truncated');
      const k = str(b, r).toString('utf8');
      obj[k] = dec(b, r, depth + 1);
    }
    r.pos++;
    return obj;
  }
  if (c >= 0x30 && c <= 0x39) return str(b, r);
  throw new Error('bencode: bad type');
}

function str(b, r) {
  const colon = b.indexOf(0x3a, r.pos);
  if (colon < 0 || colon - r.pos > 9) throw new Error('bencode: bad string');
  const s = b.toString('ascii', r.pos, colon);
  if (!/^\d+$/.test(s)) throw new Error('bencode: bad string');
  const len = Number(s);
  const start = colon + 1;
  if (start + len > b.length) throw new Error('bencode: truncated');
  r.pos = start + len;
  return b.subarray(start, start + len);
}

module.exports = { encode, decode };
