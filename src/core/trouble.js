'use strict';
// When a file can't be written: is there room, and why not, in plain words.
const fsp = require('fs').promises;
const path = require('path');

const LOCKED = new Set(['EBUSY', 'EPERM', 'EACCES']); // open in another program, or not ours to change
const locked = (e) => LOCKED.has(e && e.code);
const full = (e) => ['ENOSPC', 'EDQUOT'].includes(e && e.code);

/** The reason a person can do something about, or what the system says. */
function why(e) {
  if (full(e)) return 'the disk is full';
  if (locked(e)) return 'it is open in another program, or locked';
  return (e && e.message) || String(e);
}

/**
 * Bytes that may still be written where this folder is: nearly all that are free,
 * a full disk troubles the whole computer. Infinity when the system can't say.
 */
async function roomIn(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    try {
      const s = await fsp.statfs(d);
      return s.blocks > 0 ? Math.max(0, s.bavail * s.bsize - Math.min(50e6, s.blocks * s.bsize * 0.02)) : Infinity;
    } catch (e) { if (e.code !== 'ENOENT' || path.dirname(d) === d) return Infinity; }
  }
}

function sizeText(n) {
  const i = n < 1000 ? 0 : Math.min(4, Math.floor(Math.log10(n) / 3));
  return `${i ? (n / 1000 ** i).toFixed(n / 1000 ** i < 10 ? 1 : 0) : n} ${['bytes', 'KB', 'MB', 'GB', 'TB'][i]}`;
}

module.exports = { locked, full, why, roomIn, sizeText };
