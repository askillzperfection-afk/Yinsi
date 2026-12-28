'use strict';
// Older copies of shared files, kept in <shared>/.yinsi/versions under the same
// folders as the files themselves, as "name~20261224-153000-123.ext" (when it
// was replaced or deleted). They thin out with age: every copy for 30 days,
// then one a week until a year old, then gone.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { keyOf } = require('./names');

const DAY = 86_400_000;
const ALL_DAYS = 30;
const LAST_DAYS = 365;
const TAG = /~(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-(\d{3})$/;

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file, { highWaterMark: 1024 * 1024 }).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

/** "plan~20261224-153000-123.md" -> { name: 'plan.md', tag, at } or null */
function parse(file) {
  const ext = path.extname(file);
  const stem = file.slice(0, file.length - ext.length);
  const m = TAG.exec(stem);
  if (!m) return null;
  const [y, mo, d, h, mi, s, ms] = m.slice(1).map(Number);
  return { name: stem.slice(0, m.index) + ext, tag: m[0].slice(1), at: new Date(y, mo - 1, d, h, mi, s, ms).getTime() };
}

class OldVersions {
  constructor(root, metaDir) {
    this.root = root;
    this.dir = path.join(root, metaDir, 'versions');
    this.sizes = null; // size -> [file], to find content we still have
    this.hashes = new Map(); // file -> sha256 (these files never change)
  }

  /** Where the copies from a folder are, also if it was written with other capitals then. */
  _in(rel) {
    const parts = rel ? rel.split('/') : [];
    const all = path.join(this.dir, ...parts);
    if (!rel || fs.existsSync(all)) return all;
    let at = this.dir;
    for (const p of parts) {
      let names = [];
      try { names = fs.readdirSync(at); } catch { return all; }
      at = path.join(at, names.includes(p) ? p : names.find((n) => keyOf(n) === keyOf(p)) || p);
    }
    return at;
  }

  /** A new name for the copy of `rel` that is about to be put away. */
  async pathFor(rel, size) {
    const parts = rel.split('/');
    const name = parts.pop();
    const ext = path.extname(name);
    const dir = this._in(parts.join('/'));
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${name.slice(0, name.length - ext.length)}~${stamp()}${ext}`);
    if (this.sizes && size >= 0) this._note(size, file);
    return file;
  }

  _note(size, file) {
    const l = this.sizes.get(size);
    if (l) l.push(file); else this.sizes.set(size, [file]);
  }

  async _walk(each, dir = this.dir) {
    let dirents;
    try { dirents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const d of dirents) {
      const p = path.join(dir, d.name);
      if (d.isDirectory()) await this._walk(each, p);
      else if (d.isFile()) await each(p, d.name, dir);
    }
  }

  /** Older copies of one file, newest first. */
  async list(rel) {
    const parts = rel.split('/');
    const name = keyOf(parts.pop());
    const dir = this._in(parts.join('/'));
    const names = await fsp.readdir(dir).catch(() => []);
    const out = [];
    for (const n of names) {
      const v = parse(n);
      if (!v || keyOf(v.name) !== name) continue;
      const st = await fsp.stat(path.join(dir, n)).catch(() => null);
      if (st && st.isFile()) out.push({ version: n, size: st.size, savedAt: st.mtimeMs, tag: v.tag, at: v.at });
    }
    return out.sort((a, b) => b.tag.localeCompare(a.tag));
  }

  file(rel, version) {
    const v = typeof version === 'string' && !/[\\/]/.test(version) && parse(version);
    if (!v || keyOf(v.name) !== keyOf(rel.split('/').pop())) throw new Error('Invalid version');
    return path.join(this._in(rel.split('/').slice(0, -1).join('/')), version);
  }

  /** What used to be in a folder and isn't any more: files with their last copy, and folders. */
  async deletedIn(dir) {
    const from = this._in(dir);
    const here = path.join(this.root, ...(dir ? dir.split('/') : []));
    const now = new Set((await fsp.readdir(here).catch(() => [])).map(keyOf));
    const found = new Map();
    for (const d of await fsp.readdir(from, { withFileTypes: true }).catch(() => [])) {
      const v = d.isFile() ? parse(d.name) : null;
      const name = d.isDirectory() ? d.name : v && v.name;
      if (!name || now.has(keyOf(name))) continue;
      const old = found.get(keyOf(name));
      if (d.isDirectory()) found.set(keyOf(name), { name, dir: true, at: 0 });
      else if (!old || (!old.dir && old.version < d.name)) found.set(keyOf(name), { name, dir: false, version: d.name, at: v.at });
    }
    const out = [];
    for (const f of found.values()) {
      if (!f.dir) {
        const st = await fsp.stat(path.join(from, f.version)).catch(() => null);
        if (!st) continue;
        f.size = st.size;
      }
      out.push({ ...f, rel: dir ? `${dir}/${f.name}` : f.name });
    }
    return out;
  }

  /** Every file that is gone from a folder and below, with its last copy. */
  async deletedUnder(dir) {
    const out = [];
    for (const f of await this.deletedIn(dir)) if (!f.dir) out.push(f);
    for (const d of await fsp.readdir(this._in(dir), { withFileTypes: true }).catch(() => [])) {
      if (d.isDirectory()) out.push(...await this.deletedUnder(dir ? `${dir}/${d.name}` : d.name));
    }
    return out;
  }

  /** An older copy with exactly this content, if there is one: then nothing needs to be sent. */
  async withContent(size, hash) {
    if (!this.sizes) {
      this.sizes = new Map();
      await this._walk(async (p) => { const st = await fsp.stat(p).catch(() => null); if (st) this._note(st.size, p); });
    }
    for (const p of (this.sizes.get(size) || []).slice(-12).reverse()) {
      if (!this.hashes.has(p)) this.hashes.set(p, await hashFile(p).catch(() => ''));
      if (this.hashes.get(p) === hash) return p;
    }
    return null;
  }

  async space() {
    let bytes = 0;
    let files = 0;
    await this._walk(async (p) => { const st = await fsp.stat(p).catch(() => null); if (st) { bytes += st.size; files++; } });
    return { bytes, files };
  }

  /**
   * Folders deleted in earlier copies of Yinsi were put away whole, as
   * "Name~stamp": give their files their own place, so they can be restored.
   */
  async adopt() {
    const whole = [];
    const look = async (dir) => {
      for (const d of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
        if (!d.isDirectory()) continue;
        const v = parse(d.name);
        if (v) whole.push([path.join(dir, d.name), path.join(dir, v.name), v.tag]); else await look(path.join(dir, d.name));
      }
    };
    await look(this.dir);
    for (const [from, to, tag] of whole) {
      await this._walk(async (p, n, dir) => {
        const ext = path.extname(n);
        const into = path.join(to, path.relative(from, dir));
        const file = path.join(into, `${n.slice(0, n.length - ext.length)}~${tag}${ext}`);
        if (fs.existsSync(file)) return;
        await fsp.mkdir(into, { recursive: true });
        await fsp.rename(p, file).catch(() => {});
      }, from);
      await this._emptyFolders(from);
      await fsp.rmdir(from).catch(() => {});
    }
  }

  /** Thin out: see the top of this file. Only files named as we name them are touched. */
  async tidy(now = Date.now()) {
    const weeks = new Map(); // file + week -> the newest copy in it
    const old = [];
    await this._walk((p, n, dir) => {
      const v = parse(n);
      if (!v) return;
      const days = (now - v.at) / DAY;
      if (days <= ALL_DAYS) return;
      if (days > LAST_DAYS) { old.push(p); return; }
      const key = `${dir}/${v.name}/${Math.floor(v.at / (7 * DAY))}`.toLowerCase();
      const other = weeks.get(key);
      if (!other) weeks.set(key, { p, tag: v.tag });
      else if (other.tag < v.tag) { old.push(other.p); weeks.set(key, { p, tag: v.tag }); } else old.push(p);
    });
    for (const p of old) await fsp.rm(p, { force: true }).catch(() => {});
    if (old.length) { this.sizes = null; await this._emptyFolders(this.dir); }
    return old.length;
  }

  async _emptyFolders(dir) {
    for (const d of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!d.isDirectory()) continue;
      const p = path.join(dir, d.name);
      await this._emptyFolders(p);
      await fsp.rmdir(p).catch(() => {}); // only works when it's empty
    }
  }
}

module.exports = { OldVersions, hashFile, stamp, parse };
