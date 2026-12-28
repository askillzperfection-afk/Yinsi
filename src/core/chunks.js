'use strict';
// Finding what two versions of a file have in common, so only the difference
// is sent. A file is cut where its own content says so (a rolling hash hits a
// pattern), so inserting a few bytes moves the cuts along with the content
// instead of shifting every block after it.

const fsp = require('fs').promises;
const crypto = require('crypto');

const READ = 1024 * 1024;
const DIGEST = 16; // bytes kept of each piece's SHA-256; the whole file is checked in full afterwards
const MOST_PIECES = 200_000;

// 256 fixed random numbers: both sides must use the same ones, for ever.
const GEAR = new Int32Array(256);
for (let i = 0; i < 256; i++) GEAR[i] = crypto.createHash('sha256').update(`yinsi-gear-${i}`).digest().readInt32LE(0);

/** Average piece length for a file: 32 KB, more for big files so the list stays short. */
function pieceSize(size) {
  let n = 32 * 1024;
  while (size / n > 16384) n *= 2;
  return n;
}

/** Cuts a file into pieces: calls each(offset, length, digest) in order. */
async function cut(file, avg, each) {
  const min = avg >> 2;
  const max = avg * 4;
  const mask = (avg - 1) << (31 - Math.log2(avg)); // high bits: they depend on the most bytes
  const fd = await fsp.open(file, 'r');
  try {
    let h = 0;
    let len = 0;
    let start = 0;
    let sha = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(READ);
    for (;;) {
      const { bytesRead } = await fd.read(buf, 0, READ, null);
      if (!bytesRead) break;
      let from = 0;
      let i = 0;
      while (i < bytesRead) {
        if (len < min) { // no cut can come this early
          const skip = Math.min(min - len, bytesRead - i);
          i += skip;
          len += skip;
          continue;
        }
        const end = Math.min(bytesRead, i + (max - len));
        const began = i;
        let hit = false;
        while (i < end) {
          h = ((h << 1) + GEAR[buf[i++]]) | 0;
          if ((h & mask) === 0) { hit = true; break; }
        }
        len += i - began;
        if (hit || len >= max) {
          sha.update(buf.subarray(from, i));
          each(start, len, sha.digest().subarray(0, DIGEST));
          start += len;
          sha = crypto.createHash('sha256');
          from = i;
          len = 0;
          h = 0;
        }
      }
      if (from < bytesRead) sha.update(buf.subarray(from, bytesRead));
    }
    if (len) each(start, len, sha.digest().subarray(0, DIGEST));
  } finally { await fd.close(); }
}

/** The list of a file's pieces, as one compact buffer: 4 bytes length + digest each. */
async function recipe(file, avg) {
  const parts = [];
  await cut(file, avg, (off, len, digest) => {
    const b = Buffer.allocUnsafe(4 + DIGEST);
    b.writeUInt32LE(len, 0);
    digest.copy(b, 4);
    parts.push(b);
  });
  return Buffer.concat(parts);
}

/**
 * Compares a recipe with a file we have. Returns { pieces, ranges, missing }:
 * how to put the new file together from ours and from the ranges to ask for.
 */
async function compare(list, size, file, avg) {
  const step = 4 + DIGEST;
  if (list.length % step || list.length / step > MOST_PIECES) throw new Error('Bad list of pieces');
  const have = new Map();
  await cut(file, avg, (off, len, digest) => { have.set(`${len}:${digest.toString('latin1')}`, off); });
  const pieces = []; // { mine: offset in our file, or -1 for received; len }
  const ranges = []; // [offset in the new file, length] to ask for
  let at = 0;
  let missing = 0;
  for (let i = 0; i < list.length; i += step) {
    const len = list.readUInt32LE(i);
    const mine = have.get(`${len}:${list.toString('latin1', i + 4, i + step)}`) ?? -1;
    const last = pieces[pieces.length - 1];
    if (last && (mine < 0 ? last.mine < 0 : last.mine >= 0 && last.mine + last.len === mine)) last.len += len;
    else pieces.push({ mine, len });
    if (mine < 0) {
      const r = ranges[ranges.length - 1];
      if (r && r[0] + r[1] === at) r[1] += len;
      else ranges.push([at, len]);
      missing += len;
    }
    at += len;
  }
  if (at !== size) throw new Error('Bad list of pieces');
  return { pieces, ranges, missing };
}

/** Writes the new file from ours and the received ranges; returns its SHA-256. */
async function join(plan, mineFile, gotFile, dest) {
  const mine = await fsp.open(mineFile, 'r');
  let got = null;
  let out = null;
  try {
    if (plan.missing) got = await fsp.open(gotFile, 'r');
    out = await fsp.open(dest, 'w');
    const sha = crypto.createHash('sha256');
    const buf = Buffer.allocUnsafe(READ);
    let gotAt = 0;
    for (const p of plan.pieces) {
      let pos = p.mine < 0 ? gotAt : p.mine;
      let left = p.len;
      while (left) {
        const { bytesRead } = await (p.mine < 0 ? got : mine).read(buf, 0, Math.min(READ, left), pos);
        if (!bytesRead) throw new Error('The file changed while it was being put together');
        const b = buf.subarray(0, bytesRead);
        sha.update(b);
        await out.write(b);
        pos += bytesRead;
        left -= bytesRead;
      }
      if (p.mine < 0) gotAt = pos;
    }
    return sha.digest('hex');
  } finally {
    await mine.close();
    if (got) await got.close();
    if (out) await out.close();
  }
}

/** Reads the given [offset, length] ranges of a file as one stream of chunks, from byte `skip` on, up to `limit` bytes. */
async function* readRanges(file, ranges, skip = 0, limit = Infinity) {
  const fd = await fsp.open(file, 'r');
  try {
    let buf = Buffer.allocUnsafe(READ);
    let n = 0;
    for (const [off, len] of ranges) {
      let pos = off;
      let left = len;
      if (skip >= left) { skip -= left; continue; }
      pos += skip;
      left -= skip;
      skip = 0;
      while (left && limit) {
        const { bytesRead } = await fd.read(buf, n, Math.min(READ - n, left, limit), pos);
        if (!bytesRead) throw new Error('File changed on disk before it was sent');
        n += bytesRead;
        pos += bytesRead;
        left -= bytesRead;
        limit -= bytesRead;
        if (n === READ) { yield buf; buf = Buffer.allocUnsafe(READ); n = 0; }
      }
    }
    if (n) yield buf.subarray(0, n);
  } finally { await fd.close(); }
}

module.exports = { pieceSize, recipe, compare, join, readRanges };
