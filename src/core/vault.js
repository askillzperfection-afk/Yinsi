'use strict';
// Encryption at rest for Yinsi's own files: the identity key, settings and
// chat history. The app passes in a "vault" backed by the system (Electron's
// safeStorage), so the files can only be read by this account on this
// computer. Tests run without a vault (or with a fake one) and use plain files.
//
//   vault = { encrypt(string) -> Buffer, decrypt(Buffer) -> string }
//
// Files written with a vault get a ".enc" suffix. A plain file left by an older
// version is read once, rewritten encrypted, and deleted.

const fs = require('fs');
const fsp = fs.promises;
const { locked } = require('./trouble');

class VaultLockedError extends Error {
  constructor(file) {
    super(`Could not unlock ${file}. It was encrypted by another account or on another computer.`);
    this.code = 'VAULT_LOCKED';
    this.file = file;
  }
}

async function exists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}

/** Windows refuses this while another program (a virus scanner, a backup) reads the old one: mostly for a moment. */
async function takePlace(tmp, file) {
  for (let wait = 5; ; wait *= 2) {
    try { return await fsp.rename(tmp, file); } catch (e) { if (!locked(e) || wait > 500) throw e; }
    await new Promise((r) => { setTimeout(r, wait); });
  }
}

// Saves of one file happen one after the other, in the order they were asked
// for, so two at the same moment can't trip over each other's temporary file.
// flush: wait until it is on the disk itself before it takes the old one's
// place, or a power cut a moment later can leave a file full of nothing.
const saving = new Map();
function writeAtomic(file, data, flush = false) {
  const run = (saving.get(file) || Promise.resolve()).catch(() => {}).then(async () => {
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, data, { flush });
    await takePlace(tmp, file);
  });
  saving.set(file, run);
  const done = () => { if (saving.get(file) === run) saving.delete(file); };
  run.then(done, done);
  return run;
}

/** Read a text file that may be stored encrypted. Returns null if missing. */
async function readText(vault, plainPath) {
  if (vault) {
    const enc = `${plainPath}.enc`;
    if (await exists(enc)) {
      const buf = await fsp.readFile(enc);
      try { return vault.decrypt(buf); } catch { throw new VaultLockedError(enc); }
    }
    if (await exists(plainPath)) { // left by an older version: encrypt it now
      const text = await fsp.readFile(plainPath, 'utf8');
      await writeAtomic(enc, vault.encrypt(text));
      await fsp.rm(plainPath, { force: true });
      return text;
    }
    return null;
  }
  try { return await fsp.readFile(plainPath, 'utf8'); } catch {}
  if (await exists(`${plainPath}.enc`)) throw new VaultLockedError(`${plainPath}.enc`); // the system can't unlock it now: not the same as having none
  return null;
}

async function writeText(vault, plainPath, text, { flush = false } = {}) {
  if (vault) await writeAtomic(`${plainPath}.enc`, vault.encrypt(text), flush);
  else await writeAtomic(plainPath, text, flush);
}

async function removeText(plainPath) {
  await fsp.rm(plainPath, { force: true });
  await fsp.rm(`${plainPath}.enc`, { force: true });
}

// One line of an append-only log. Encrypted lines start with "e:".
function sealLine(vault, text) {
  return vault ? `e:${vault.encrypt(text).toString('base64')}` : text;
}
function openLine(vault, line) {
  if (line.startsWith('e:')) {
    if (!vault) return null;
    try { return vault.decrypt(Buffer.from(line.slice(2), 'base64')); } catch { return null; }
  }
  return line;
}

/** All lines of a log. A last one that was cut off (a crash, a full disk) is ended, or the next would be lost with it. */
async function readLines(file) {
  let text = '';
  try { text = await fsp.readFile(file, 'utf8'); } catch {}
  if (text && !text.endsWith('\n')) cutOff.add(file);
  return text.split('\n').filter(Boolean);
}
const cutOff = new Set(); // logs that may end in half a line

async function appendLines(file, lines) {
  const body = `${cutOff.has(file) ? '\n' : ''}${lines.join('\n')}\n`;
  try { await fsp.appendFile(file, body); } catch (e) { cutOff.add(file); throw e; }
  cutOff.delete(file);
}

module.exports = { readLines, appendLines, readText, writeText, removeText, writeAtomic, takePlace, sealLine, openLine, VaultLockedError };
