'use strict';
// The sound of voice messages. They are messages, not files: they live with
// Yinsi's own data, encrypted like the chat history, and go when the message
// goes. With history off they are only ever in memory.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { writeAtomic } = require('./vault');

const MAX_BYTES = 4 * 1024 * 1024; // five minutes is about 1.5 MB
const MAX_MS = 6 * 60_000;
const PEAKS = 48;
const goodId = (id) => typeof id === 'string' && /^[\w-]{8,64}$/.test(id);

/** A WebM recording of a sensible size and length, or an error saying what's wrong. */
function checkVoice({ id, data, ms, peaks }) {
  if (!goodId(id)) throw new Error('Bad voice message');
  if (!Buffer.isBuffer(data) || data.length < 100 || data.length > MAX_BYTES || data.readUInt32BE(0) !== 0x1a45dfa3) throw new Error('That isn\'t a voice recording');
  if (!(ms > 0 && ms <= MAX_MS)) throw new Error('That recording is too long');
  const bars = (Array.isArray(peaks) ? peaks : []).slice(0, PEAKS).map((n) => Math.max(0, Math.min(31, Math.round(Number(n)) || 0)));
  return { ms: Math.round(ms), peaks: bars };
}

class Voices {
  constructor(dir, vault) {
    this.dir = dir;
    this.vault = vault;
    this.memory = new Map(); // id -> Buffer, while history is off
  }

  _file(id) { return path.join(this.dir, this.vault ? `${id}.enc` : `${id}.webm`); }

  async save(id, data, keep) {
    if (!goodId(id)) throw new Error('Bad voice message');
    if (!keep) { this.memory.set(id, data); return; }
    await fsp.mkdir(this.dir, { recursive: true });
    await writeAtomic(this._file(id), this.vault ? this.vault.encrypt(data.toString('base64')) : data);
  }

  async load(id) {
    if (!goodId(id)) return null;
    if (this.memory.has(id)) return this.memory.get(id);
    try {
      const raw = await fsp.readFile(this._file(id));
      return this.vault ? Buffer.from(this.vault.decrypt(raw), 'base64') : raw;
    } catch { return null; }
  }

  /** Delete every recording whose message is gone. */
  async prune(ids) {
    for (const id of this.memory.keys()) if (!ids.has(id)) this.memory.delete(id);
    const names = await fsp.readdir(this.dir).catch(() => []);
    for (const n of names) {
      if (!ids.has(n.replace(/\.(enc|webm)(\.tmp)?$/, ''))) await fsp.rm(path.join(this.dir, n), { force: true }).catch(() => {});
    }
  }

  /** History was switched on or off: move the recordings to disk, or off it. */
  async keep(ids, on) {
    for (const id of ids) {
      const data = await this.load(id);
      if (!data) continue;
      if (on) { await this.save(id, data, true); this.memory.delete(id); } else this.memory.set(id, data);
    }
    if (!on) await fsp.rm(this.dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { Voices, checkVoice };
