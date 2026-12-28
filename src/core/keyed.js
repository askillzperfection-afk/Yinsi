'use strict';
// Code that waits in Yinsi's own folder (see agents.js) is encrypted, each
// piece with a key of its own. This is AES-256 in counter mode: a file stays as
// long as what is in it, and can be read or gone on with from any place, so a
// transfer still resumes. Never use one key for two different files.
// It hides what is in a file. That it arrived whole is checked by the transfer.

const fs = require('fs');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');

const newKey = () => crypto.randomBytes(32).toString('hex');
const isKey = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

/** Encrypts what comes next in the file from byte `at` on, or decrypts it: that is the same. */
function coder(key, at = 0) {
  const block = Buffer.alloc(16);
  block.writeBigUInt64BE(BigInt(Math.floor(at / 16)), 8);
  const c = crypto.createCipheriv('aes-256-ctr', Buffer.from(key, 'hex'), block);
  if (at % 16) c.update(Buffer.alloc(at % 16));
  return c;
}

/** Copy a file, on the way encrypting or decrypting it with key. */
async function copy(from, to, key) {
  await pipeline(fs.createReadStream(from, { highWaterMark: 1024 * 1024 }), coder(key), fs.createWriteStream(to, { highWaterMark: 4 * 1024 * 1024 }));
}

module.exports = { newKey, isKey, coder, copy };
