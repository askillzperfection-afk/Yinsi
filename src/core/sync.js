'use strict';
// The shared folder: one folder on each computer, kept in sync both ways.
//
// Each side keeps an index of every path: { rel, dir, size, mtime, hash,
// deleted, changedAt }. Indexes are swapped over the link. For each path that
// differs, the entry changed most recently wins. The losing side either pulls
// the winning file (sync-get -> a 'sync' kind transfer) or applies the
// deletion.
//
// Between two copies with the 'sync-2' feature as little as possible is sent:
//   sync-digest / sync-changes   the whole index only when needed, then just what changed
//   sync-gets -> sync-files      small files, many in one message
//   sync-recipe                  a big file's pieces, so only the new ones are asked for
//   a renamed or moved file, or one we have elsewhere, isn't sent at all
// Older copies get and send whole indexes and whole files, as before.
//
// Nothing is destroyed at once: a file that sync overwrites or deletes, or that
// you delete in the app, moves to <shared>/.yinsi/versions first (see
// oldversions.js), and you can restore it from the app. If both of you changed
// a file since you last had the same one, the newer stays in place and you are
// asked (see "both changed" below).

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const zlib = require('zlib');
const { uniquePath } = require('./transfers');
const { isHeld, needsMark, markFromElsewhere } = require('./filetypes');
const { OldVersions, hashFile } = require('./oldversions');
const { keyOf } = require('./names');
const { TreeWatch } = require('./treewatch');
const { search } = require('./sharedsearch');
const chunks = require('./chunks');
const { locked, full, why, roomIn } = require('./trouble');
const { takePlace } = require('./vault');

const META_DIR = '.yinsi';
// Changes are picked up by the folder watcher. The full rescan is only a safety
// net (missed events, folders on drives that don't report changes), unless the
// watcher can't run at all, in which case we fall back to scanning often.
const SAFETY_SCAN_EVERY = 60_000;
const POLL_SCAN_EVERY = 4_000;
const RETRY_EVERY = 15000;
const AGAIN_FIRST = 2000; // a file that couldn't be put in place (open in another program, a full disk): longer each time
const AGAIN_LAST = { locked: 10_000, full: 30_000, other: 30_000 };
const MAX_PULLS = 4;
const SMALL = 128 * 1024; // files up to this size travel many to a message
const BATCH_BYTES = 1024 * 1024;
const BATCH_FILES = 200;
const MAX_BATCHES = 4;
const MANY = 10; // files at once, from which on it is worth not watching meanwhile
const WORTH_COMPARING = 256 * 1024; // below this, sending the whole file is as quick
const TIDY_EVERY = 6 * 3600_000;
const PART_DAYS = 7;
const PAST = 8; // own earlier contents remembered per file, to tell "behind" from "both changed"

// Files from the other person that can run as a program, install something or
// point somewhere else are held in <shared>/.yinsi/quarantine until you
// release them. Scripts and code sync normally but carry Windows' "came from
// another computer" mark, so Windows warns before running them. The lists are
// in filetypes.js.

function validRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 1000) return null;
  const parts = rel.split('/');
  for (const p of parts) {
    if (!p || p === '.' || p === '..') return null;
    if (/[<>:"\\|?*\x00-\x1f]/.test(p) || /[. ]$/.test(p)) return null;
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(p)) return null;
  }
  if (parts[0].toLowerCase() === META_DIR) return null;
  return rel;
}

function validDir(rel) {
  return rel === '' ? '' : validRel(rel);
}

// A change made here comes after what it changed, also when that has a date in
// the future because the other computer's clock is wrong.
const after = (e, at) => (e && e.changedAt >= at ? e.changedAt + 1 : at);

const hashOf = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hashAny = async (file, size) => (size <= SMALL ? hashOf(await fsp.readFile(file)) : hashFile(file));
const isHash = (h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h);

/** An entry as it goes over the wire. */
const wire = ({ rel, dir, size, mtime, hash, deleted, changedAt, base }) => ({ rel, dir, size, mtime, hash, deleted, changedAt, base });

/** One value for a whole index: equal on both sides when they know the same. */
function digestOf(map) {
  const h = crypto.createHash('sha256');
  for (const k of [...map.keys()].sort()) {
    const e = map.get(k);
    h.update(`${e.rel}|${!!e.dir}|${!!e.deleted}|${e.hash || ''}|${e.changedAt}\n`);
  }
  return h.digest('hex');
}

/**
 * Both of us changed it since we last had the same content (base). Not so if
 * theirs is one of mine from a moment ago, or was made from mine.
 */
function bothChanged(l, r) {
  if (!l || l.dir || r.dir || l.deleted || r.deleted || typeof l.base !== 'string' || typeof r.base !== 'string') return false;
  return l.hash !== r.hash && l.hash !== l.base && r.hash !== l.base && r.base !== l.hash && !(l.past || []).includes(r.hash);
}

function sameEntry(l, r) {
  if (!l) return false;
  if (l.deleted && r.deleted) return true;
  if (l.deleted !== r.deleted || l.dir !== r.dir) return false;
  return l.dir || l.hash === r.hash;
}

class SharedFolder extends EventEmitter {
  constructor({ stateDir, link, transfers, myFingerprint }) {
    super();
    this.stateDir = stateDir;
    this.link = link;
    this.transfers = transfers;
    this.myFp = myFingerprint;
    this.peerFp = '';
    this.root = '';
    this.index = new Map();
    this.remote = null;
    this.pulling = new Map(); // key -> { rel, hash, transferId }
    this.observed = new Map(); // key -> "size:mtime" from the previous scan (stability check)
    this.queue = Promise.resolve();
    this.timers = [];
    this.watcher = null;
    this.lastSync = 0;
    this.later = new Map();
    this.stopped = true;
    this.rootGone = false; // the folder itself can't be read right now
    this.dirty = new Set(); // keys the other side hasn't been told about
    this.ready = false; // they have said what their copy can do
    this.both2 = false; // both copies have 'sync-2'
    this.lastRemote = null; // what they had when the link dropped
    this.starts = 0;
    this.whose = ''; // the person this folder is shared with, also while not paired
    this.since = 0; // since when, if someone else had it before
    this.unsaved = false;
    this.whole = new Set(); // contents that comparing didn't work for: fetched whole
    this.waits = new Map(); // key -> { hash, until, n }: theirs, but it couldn't be put in place here
    this.wholeParts = new Map(); // hash -> mtime of a part that is whole and right, so it isn't read again for each try
    this.untold = { full: [], locked: [], other: [] };
    this.asks = new Map(); // questions to the other side: id -> resolve
    this.clashes = new Map(); // files both of us changed: id -> { … }
    this.settled = [];
    this.doubles = new Set(); // here only: names that differ from a shared one in nothing but capitals or how an accent is written
    this.tellsCapitals = false; // Readme and README are two files on this disk
    this.held = new Map(); // key -> { rel, hash, size, mtime, changedAt, file, at } waiting for release

    link.on('message', (m) => this._onMessage(m));
    this.connectedAt = 0;
    link.on('connected', () => {
      this.connectedAt = Date.now();
    });
    link.on('disconnected', () => {
      this.ready = false;
      this.lastRemote = this.remote || this.lastRemote;
      this.remote = null;
      for (const done of this.asks.values()) done(null);
      this.asks.clear();
      // Keep pulls that already have a transfer: they resume after reconnecting.
      for (const [k, p] of this.pulling) if (!p.transferId && p.how !== 'here') this.pulling.delete(k);
      this._status();
    });
    transfers.registerKind('sync', { onOffer: (v) => this._onOffer(v) });
    transfers.on('update', (v) => {
      if (v.kind !== 'sync' || v.dir !== 'in') return;
      if (['failed', 'canceled', 'declined'].includes(v.state)) {
        const key = keyOf(String(v.meta.rel || ''));
        if (this.pulling.get(key)?.transferId === v.id) this.pulling.delete(key);
        if (v.code) this._couldnt(key, String(v.meta.rel), String(v.meta.hash), { code: v.code, message: v.error });
        this._status();
        this._later('parts', 2000, () => this.run(() => this._dropParts()));
        this._later('reconcile', 300, () => this.run(() => this._reconcile()));
      }
      if (v.state === 'receiving' || v.state === 'verifying') this.emit('progress', v);
    });
  }

  /** Run fn on the folder's single work queue, one job at a time. */
  run(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch((e) => { if (!e.told) this.emit('error', e); });
    return p;
  }

  /**
   * A file of theirs couldn't be put in place. Not again at once, and said once,
   * in plain words, however often it is tried and however many there are.
   */
  _couldnt(key, rel, hash, e) {
    if (e.told) return;
    if (e instanceof Error) e.told = true;
    const was = this.waits.get(key);
    const n = was && was.hash === hash ? was.n + 1 : 1;
    const kind = full(e) ? 'full' : locked(e) ? 'locked' : 'other';
    this.waits.set(key, { hash, n, until: Date.now() + Math.min(AGAIN_LAST[kind], AGAIN_FIRST * 2 ** (n - 1)) });
    // Anything else mostly passes by itself, such as a folder that was just being moved.
    if (n !== (kind === 'other' ? 4 : 1)) return;
    this.untold[kind].push({ name: rel.split('/').pop(), why: why(e) });
    this._later('untold', 900, () => {
      for (const [k, list] of Object.entries(this.untold)) {
        if (!list.length) continue;
        this.untold[k] = [];
        const what = list.length === 1 ? `"${list[0].name}"` : `${list.length} files`;
        const text = {
          full: `no room on the disk for ${what} from the other person. Yinsi tries again by itself once there is.`,
          locked: `${what} changed on the other side, but can't be replaced here: open in another program, or locked. The new version comes in once you close it.`,
          other: `${what} could not be saved: ${list[0].why}`,
        }[k];
        if (k === 'full') {
          if (Date.now() - (this.saidFull || 0) < 10 * 60_000) continue;
          this.saidFull = Date.now();
        }
        this.emit('error', new Error(text));
      }
    });
  }

  /** Half-received files of a version nobody wants any more. They can be big. */
  async _dropParts() {
    if (!this.remote || !this.root) return;
    const wanted = new Set([...this.pulling.values()].map((p) => p.hash));
    for (const [key, r] of this.remote) if (!r.dir && !r.deleted && !sameEntry(this.index.get(key), r)) wanted.add(r.hash);
    const tmp = path.join(this.root, META_DIR, 'tmp');
    for (const n of await fsp.readdir(tmp).catch(() => [])) {
      const m = /^([0-9a-f]{64})(-[0-9a-f]{12})?\.yinsi-part$/.exec(n);
      if (m && !wanted.has(m[1])) await fsp.rm(path.join(tmp, n), { force: true }).catch(() => {});
    }
  }

  /** The other copy has said hello: tell it what we have, in the way it understands. */
  peerReady(both2) {
    this.both2 = both2;
    this.run(async () => {
      await this._scan();
      if (!this.link.connected) return;
      this.ready = true;
      this._sendIndexNow(true);
      if (both2) for (const c of this.clashes.values()) if (c.mine) this._tellClash(c);
    });
  }

  _put(key, e) {
    this.index.set(key, e);
    this.dirty.add(key);
  }

  abs(rel) {
    return rel ? path.join(this.root, ...rel.split('/')) : this.root;
  }

  /**
   * A name from the other side as it is written here: if we have "Docs", their
   * "docs/new.txt" belongs in there, also on a disk where those are two folders.
   */
  _ours(rel) {
    let at = '';
    let out = '';
    for (const p of rel.split('/')) {
      at = at ? `${at}/${p}` : p;
      const e = this.index.get(keyOf(at));
      const mine = e && !e.deleted ? e.rel.slice(e.rel.lastIndexOf('/') + 1) : p;
      const use = mine !== p && (this.tellsCapitals || mine.toLowerCase() !== p.toLowerCase()) ? mine : p;
      out = out ? `${out}/${use}` : use;
    }
    return out;
  }

  /**
   * Does this path end up somewhere else than its name says: through a link in
   * the shared folder, or a short name (YINSI~1)? Links aren't synced from here,
   * so what comes in for one is left alone too, or it would change files outside
   * the folder and then look deleted. seen: folders already looked at this round.
   */
  async _leadsAway(rel, seen) {
    if (!this.realRoot) return false;
    const parts = this._ours(rel).split('/');
    let at = '';
    for (const p of parts) {
      at = at ? `${at}/${p}` : p;
      let r = seen.get(keyOf(at));
      if (r === undefined) {
        r = await fsp.realpath(this.abs(at)).then((real) => (keyOf(real) === keyOf(path.join(this.realRoot, ...at.split('/'))) ? 'here' : 'away'), (e) => (e.code === 'ENOENT' ? 'none' : 'here'));
        seen.set(keyOf(at), r);
      }
      if (r !== 'here') return r === 'away';
    }
    return false;
  }

  /**
   * Work on this folder, with this person. What is still busy in the folder
   * before it finishes there first, so nothing of it ends up in the new one.
   */
  async start(root, peerFingerprint) {
    this.stop();
    const turn = ++this.starts;
    root = path.resolve(root);
    if (this.peerFp !== (peerFingerprint || '')) { this.lastRemote = null; this.remote = null; this.pulling.clear(); }
    if (this.root !== root) this.pulling.clear();
    this.peerFp = peerFingerprint || '';
    let failed = null;
    await this.run(() => (turn === this.starts ? this._open(root).catch((e) => { failed = e; }) : null));
    if (failed) throw failed;
    if (turn !== this.starts) return; // started again meanwhile
    this.stopped = false;
    this.rootGone = false;
    if (this.unsaved) this._saveSoon();
    this.timers.push(setInterval(() => this.run(() => this._reconcile()), RETRY_EVERY));
    this.scanTimer = setInterval(() => this.run(() => this._scan()), SAFETY_SCAN_EVERY);
    this.timers.push(this.scanTimer);
    this._watch();
    this.timers.push(setInterval(() => this.run(() => this._tidy()), TIDY_EVERY));
    this._later('tidy', 30_000, () => this.run(() => this._tidy()));
    await this.run(() => this._scan());
    this._status(); // how many files this one has
    if (this.link.connected) this._sendIndexNow(true);
    this.run(() => this._reconcile()); // their index may have arrived while we were starting
  }

  async _open(root) {
    if (this.unsaved && this.root) await this._save().catch(() => {});
    await this.saving;
    this.root = root;
    this.index = new Map(); // nothing of the other folder stays, also if this one can't be opened
    this.dirty.clear();
    this.goneSince = 0;
    this.observed.clear();
    this.byHash = null;
    this.old = new OldVersions(this.root, META_DIR);
    this.realRoot = '';
    // The folder was deleted or replaced, but we remember what was in it: forget
    // that, so it fills up again from the other side instead of being deleted
    // there too. (Our own subfolder tells; the library may have remade the rest.)
    const existed = this._isOurs();
    await fsp.mkdir(path.join(this.root, META_DIR, 'versions'), { recursive: true });
    this.realRoot = await fsp.realpath(this.root).catch(() => ''); // some drives can't say
    this.tellsCapitals = !fs.existsSync(path.join(this.root, META_DIR.toUpperCase()));
    await this._loadHeld();
    await fsp.mkdir(path.join(this.root, META_DIR, 'tmp'), { recursive: true });
    await this._loadClashes();
    await this.old.adopt();
    let saved = await this._readIndex(this._indexFile());
    if (saved && saved.root !== this.root) { // another folder's: put by until we work on that one again
      await fsp.rename(this._indexFile(), this._indexFile(saved.root)).catch(() => {});
      saved = await this._readIndex(this._indexFile(this.root));
      if (saved && saved.root !== this.root) saved = null;
    }
    if (!existed) saved = null;
    // Shared with someone else before: what was deleted then, and what the two of
    // you last had the same, says nothing about this person's files.
    const other = !!(saved && saved.peer && this.peerFp && saved.peer !== this.peerFp);
    for (const e of saved ? saved.entries : []) {
      if (!other) this.index.set(keyOf(e.rel), e);
      else if (!e.deleted) this.index.set(keyOf(e.rel), e.dir ? e : { ...e, base: '', past: undefined });
    }
    this.whose = this.peerFp || (saved && saved.peer) || '';
    this.since = other ? Date.now() : (saved && saved.since) || 0;
    this.unsaved = !saved || other || saved.peer !== this.whose;
  }

  /** The list of what is in the folder; those of folders not in use now are kept beside it. */
  _indexFile(root) {
    return path.join(this.stateDir, root ? `sync-index-${hashOf(root.toLowerCase()).slice(0, 16)}.json` : 'sync-index.json');
  }

  async _readIndex(file) {
    try {
      const saved = JSON.parse(await fsp.readFile(file, 'utf8'));
      return Array.isArray(saved.entries) ? saved : null;
    } catch { return null; }
  }

  /** What someone new would get with this folder: { files, size }, and whether older copies are kept in it. */
  async holds() {
    let files = 0;
    let size = 0;
    const walk = async (dir, each) => {
      for (const d of await fsp.readdir(dir, { withFileTypes: true })) {
        const p = path.join(dir, d.name);
        if (d.isDirectory()) { if (p !== meta) await walk(p, each).catch(() => {}); } else if (d.isFile()) await each(p);
      }
    };
    const meta = path.join(this.root, META_DIR);
    try {
      await walk(this.root, async (p) => {
        const e = this.index.get(keyOf(path.relative(this.root, p).split(path.sep).join('/')));
        files++;
        size += e && !e.deleted ? e.size : await fsp.stat(p).then((st) => st.size, () => 0);
      });
    } catch { return { files: 0, size: 0, older: true }; } // can't look now, so it may well hold something
    let older = this.quarantine().length > 0;
    if (!files && !older) await walk(path.join(meta, 'versions'), () => { older = true; }).catch(() => {});
    return { files, size, older };
  }

  _isOurs() { return fs.existsSync(path.join(this.root, META_DIR)); }

  _watch() {
    const look = () => this._later('watch', 300, () => this.run(() => this._scan()));
    try {
      if (process.platform === 'linux') {
        this.watcher = new TreeWatch(this.root, { skip: (name) => name.toLowerCase() === META_DIR, onChange: look, onError: () => this._pollInstead() });
        return;
      }
      const w = fs.watch(this.root, { recursive: true }, (ev, file) => {
        if (file && String(file).toLowerCase().startsWith(META_DIR)) return;
        look();
      });
      w.on('error', () => { if (w === this.watcher) this._pollInstead(); });
      this.watcher = w;
    } catch { this._pollInstead(); }
  }

  /**
   * Put many files in place without being told about each step of it. On Windows
   * that makes it seven times as quick: every file is about ten reports, and each
   * holds up the next step. What you change meanwhile is found by the scan after.
   */
  async _unwatched(many, fn) {
    if (process.platform !== 'win32' || many < MANY || !this.watcher) return fn();
    this.watcher.close();
    this.watcher = null;
    try { return await fn(); } finally {
      if (!this.stopped) {
        this._watch();
        this._later('watch', 300, () => this.run(() => this._scan()));
      }
    }
  }

  /** The folder can't be watched, or not any more (e.g. its drive went away): scan on a short timer instead. */
  _pollInstead() {
    if (this.stopped) return;
    if (this.watcher) try { this.watcher.close(); } catch {}
    this.watcher = null;
    clearInterval(this.scanTimer);
    this.scanTimer = setInterval(() => this.run(() => this._scan()), POLL_SCAN_EVERY);
    this.timers.push(this.scanTimer);
  }

  /** A named one-shot timer; a newer call with the same name replaces it. Cleared on stop. */
  _later(name, ms, fn) {
    this.later = this.later || new Map();
    clearTimeout(this.later.get(name));
    if (this.stopped) return;
    this.later.set(name, setTimeout(() => { this.later.delete(name); fn(); }, ms));
  }

  stop() {
    this.stopped = true;
    this.timers.forEach(clearInterval);
    this.timers = [];
    if (this.later) { for (const t of this.later.values()) clearTimeout(t); this.later.clear(); }
    if (this.watcher) this.watcher.close();
    this.watcher = null;
  }

  /** App is closing: stop all work and save the index if a save was pending. */
  async shutdown() {
    this.stop();
    if (this.unsaved && this.root) await this._save().catch(() => {});
    await this.saving;
  }

  // ---------- local scanning ----------

  async _scan() {
    if (!this.root) return;
    const seen = new Set();
    const now = Date.now();
    let changed = false;
    let unstable = 0; // how long to wait before looking again
    const wait = (size) => { unstable = Math.max(unstable, size < 8e6 ? 450 : 1200); };
    const toHash = [];
    const doubles = new Set();
    const unread = []; // folders we couldn't look into: what they hold is unknown, not deleted

    const folders = new Set();
    const walk = async (relDir) => {
      folders.add(relDir);
      if (this.watcher && this.watcher.look) this.watcher.look(relDir); // on Linux each folder is watched by itself
      let dirents;
      try { dirents = await fsp.readdir(this.abs(relDir), { withFileTypes: true }); } catch (e) {
        if (!relDir || e.code !== 'ENOENT') unread.push(relDir ? `${keyOf(relDir)}/` : '');
        return;
      }
      const left = this._doublesIn(relDir, dirents);
      for (const d of dirents) {
        if (this.stopped) return;
        if (!relDir && d.name.toLowerCase() === META_DIR) continue;
        if (d.name.endsWith('.yinsi-part')) continue;
        const rel = relDir ? `${relDir}/${d.name}` : d.name;
        if (!validRel(rel)) continue;
        if (left.has(d.name)) { doubles.add(rel); continue; }
        const key = keyOf(rel);
        const known = this.index.get(key);
        if (known && !known.deleted && known.rel !== rel) { this._put(key, { ...known, rel }); changed = true; } // only its capitals changed
        if (d.isDirectory()) {
          seen.add(key);
          const e = this.index.get(key);
          if (!e || e.deleted || !e.dir) {
            this._put(key, { rel, dir: true, deleted: false, changedAt: after(e, now) });
            changed = true;
          }
          await walk(rel);
        } else if (d.isFile()) {
          const abs = this.abs(rel);
          let st;
          try { st = await fsp.stat(abs); } catch (e) {
            if (e.code !== 'ENOENT') seen.add(key); // it's there, just not readable now
            continue;
          }
          seen.add(key);
          const e = this.index.get(key);
          if (e && !e.deleted && !e.dir && e.size === st.size && e.mtime === st.mtimeMs) continue;
          // New or changed: wait until it looks the same on two scans in a row,
          // so we never index a file that's still being copied in.
          const sig = `${st.size}:${st.mtimeMs}`;
          if (this.observed.get(key) !== sig) { this.observed.set(key, sig); wait(st.size); continue; }
          toHash.push({ rel, key, abs, st, e });
        }
      }
    };
    await walk('');
    const hashNext = async () => {
      for (let f = toHash.pop(); f && !this.stopped; f = toHash.pop()) {
        const { rel, key, abs, st, e } = f;
        let hash;
        try { hash = await hashAny(abs, st.size); } catch { wait(st.size); continue; } // locked by another app
        this.observed.delete(key);
        if (e && !e.deleted && !e.dir && e.hash === hash) {
          e.size = st.size;
          e.mtime = st.mtimeMs;
          this._saveSoon();
          continue;
        }
        const was = e && !e.dir ? e : null;
        // Changed while Yinsi was closed: the file knows when, better than we do.
        const at = was && !was.deleted && st.mtimeMs > was.changedAt && st.mtimeMs < now ? st.mtimeMs : after(e, now);
        const past = was && was.hash && was.hash !== was.base ? [...(was.past || []), was.hash].slice(-PAST) : was && was.past;
        this._put(key, { rel, dir: false, size: st.size, mtime: st.mtimeMs, hash, deleted: false, changedAt: at, base: was ? was.base : '', past });
        changed = true;
      }
    };
    await Promise.all(Array.from({ length: 8 }, hashNext));
    if (this.stopped) return; // half a scan must not mark unseen files as deleted
    this.doubles = doubles;

    const gone = unread.includes('');
    if (gone && !this.rootGone) this.emit('error', new Error("it can't be reached right now, so syncing waits. Nothing is deleted."));
    if (!gone && this.rootGone && !this._isOurs()) { // back, but as a new folder
      this._later('restart', 0, () => this.start(this.root, this.peerFp).catch((e) => this.emit('error', e)));
      return;
    }
    this.rootGone = gone;
    if (gone) return;
    if (this.watcher && this.watcher.keep) this.watcher.keep(folders);

    const missing = [...this.index].filter(([key, e]) => !e.deleted && !seen.has(key) && !unread.some((p) => key.startsWith(p)));
    // Something gone while something new is still settling is most likely a
    // rename or a move: tell both in one go, so nothing is sent again.
    if (missing.length && unstable && (!this.goneSince || now - this.goneSince < 3000)) this.goneSince = this.goneSince || now;
    else {
      this.goneSince = 0;
      for (const [key, e] of missing) {
        e.deleted = true;
        e.changedAt = after(e, now);
        this.dirty.add(key);
        changed = true;
      }
    }
    if (unstable) this._later('unstable', unstable, () => this.run(() => this._scan()));
    if (changed) {
      this._saveSoon();
      this._sendIndexSoon();
      this.emit('changed');
    }
  }

  /**
   * Names in one folder that mean the same file on the other computer: one of
   * them is shared, the others stay here, untouched. Returns those others.
   */
  _doublesIn(relDir, dirents) {
    const left = new Set();
    const names = dirents.map((d) => d.name);
    if (new Set(names.map(keyOf)).size === names.length) return left;
    const first = new Map();
    for (const n of names.sort()) {
      const other = first.get(keyOf(n));
      const e = this.index.get(keyOf(relDir ? `${relDir}/${n}` : n));
      if (other === undefined) first.set(keyOf(n), n);
      else if (e && !e.deleted && e.rel.slice(e.rel.lastIndexOf('/') + 1) === n) { left.add(other); first.set(keyOf(n), n); } // the one we already share
      else left.add(n);
    }
    return left;
  }

  _saveSoon() {
    this.unsaved = true;
    this._later('save', 500, () => this._save().catch((e) => this.emit('error', e)));
  }

  _save() {
    const file = this._indexFile();
    const tmp = `${file}.tmp`;
    const text = JSON.stringify({ root: this.root, peer: this.whose, since: this.since, entries: [...this.index.values()] });
    this.unsaved = false;
    const p = Promise.resolve(this.saving).then(async () => { // one after the other
      await fsp.writeFile(tmp, text);
      await takePlace(tmp, file);
    });
    this.saving = p.catch(() => { this.unsaved = true; });
    return p;
  }

  _sendIndexSoon() {
    this._later('send', 60, () => this._sendIndexNow());
  }

  _sendIndexNow(fresh) {
    if (!this.root || this.stopped || this.rootGone || !this.ready) return;
    if (!this.both2) this.link.send({ t: 'sync-index', entries: [...this.index.values()].map(wire) });
    else if (fresh) this.link.send({ t: 'sync-digest', digest: digestOf(this.index) }); // they ask for all of it if they need to
    else if (this.dirty.size) this.link.send({ t: 'sync-changes', entries: [...this.dirty].map((k) => this.index.get(k)).filter(Boolean).map(wire) });
    this.dirty.clear();
  }

  _sendWholeIndex() {
    if (!this.root || this.stopped || this.rootGone) return;
    this.link.send({ t: 'sync-index', z: zlib.deflateSync(JSON.stringify([...this.index.values()].map(wire))).toString('base64') });
    this.dirty.clear();
  }

  // ---------- reconciling with the peer ----------

  _remoteWins(l, r) {
    if (r.changedAt !== l.changedAt) return r.changedAt > l.changedAt;
    return this.peerFp < this.myFp; // deterministic tie-break both sides agree on
  }

  _reconcile() {
    // Their renaming a folder is a move for each file in it here.
    let leaving = 0;
    for (const [key, r] of this.remote || []) if (r.deleted && !r.dir && this.index.get(key)?.deleted === false) leaving++;
    return this._unwatched(leaving, () => this._reconcileNow());
  }

  async _reconcileNow() {
    if (!this.remote || !this.link.connected || !this.root || this.stopped || this.rootGone) return;
    this._expirePulls();
    let changed = false;
    const fileDeletes = [];
    const dirDeletes = [];
    let heldChanged = false;
    for (const [key, h] of this.held) {
      // Held copies the other person has since changed or deleted are out of date.
      const r = this.remote.get(key);
      if (!r || r.deleted || r.dir || r.hash !== h.hash) { await this._dropHeld(key); heldChanged = true; }
    }
    const now = Date.now();
    let next = Infinity;
    for (const [key, w] of this.waits) if (this.remote.get(key)?.hash !== w.hash) this.waits.delete(key);
    let room = null; // only looked at when there is something to fetch
    const fits = async (key, r) => {
      if (room === null) { room = await roomIn(this.root); for (const p of this.pulling.values()) room -= Math.max(0, p.size - (this.transfers.get(p.transferId)?.done || 0)); } // still to come
      const here = r.size > SMALL ? await fsp.stat(this._part(r.hash)).then((st) => st.size, () => 0) : 0;
      if (r.size - here <= room) { room -= r.size - here; return true; }
      if (here) await fsp.rm(this._part(r.hash), { force: true }).catch(() => {}); // it would only keep the disk full
      this._couldnt(key, r.rel, r.hash, { code: 'ENOSPC' });
      return false;
    };
    const small = [];
    const seen = new Map();
    const busy = new Set([...this.pulling.values()].map((p) => p.hash)); // the same content twice: once is enough
    let pulls = 0;
    let batches = 0;
    for (const p of this.pulling.values()) if (p.how === 'batch') batches++; else pulls++;
    batches = Math.ceil(batches / BATCH_FILES);
    for (const [key, r] of this.remote) {
      const l = this.index.get(key);
      if (sameEntry(l, r)) {
        if (l && !l.dir && !l.deleted && l.base !== l.hash) { l.base = l.hash; delete l.past; this._saveSoon(); }
        continue;
      }
      if (!r.deleted && !r.dir && this.held.get(key)?.hash === r.hash) continue; // waiting for you, or discarded
      if (l && !this._remoteWins(l, r)) continue; // ours is newer; the peer will pull from us
      if (r.deleted) {
        if (!l || l.deleted) { this._put(key, { ...r }); changed = true; continue; }
        (l.dir ? dirDeletes : fileDeletes).push(r);
        continue;
      }
      if (r.dir) {
        if (await this._leadsAway(r.rel, seen)) continue;
        try {
          const rel = this._ours(r.rel);
          if (l && !l.deleted && !l.dir) await this._moveToVersions(l.rel);
          await fsp.mkdir(this.abs(rel), { recursive: true });
          this._put(key, { rel, dir: true, deleted: false, changedAt: r.changedAt });
          changed = true;
        } catch {}
        continue;
      }
      const p = this.pulling.get(key);
      if (p && p.hash === r.hash) continue;
      if (busy.has(r.hash) && r.size > SMALL) continue;
      const w = this.waits.get(key);
      if (w && w.until > now) { next = Math.min(next, w.until); continue; }
      if (await this._moveHere(key, r, seen)) { changed = true; continue; }
      if (this.both2 && r.size <= SMALL) { small.push([key, r]); continue; }
      if (pulls >= MAX_PULLS || await this._leadsAway(r.rel, seen) || !await fits(key, r)) continue;
      pulls++;
      busy.add(r.hash);
      const pull = { rel: r.rel, hash: r.hash, size: r.size, transferId: null, at: Date.now(), how: 'here' };
      this.pulling.set(key, pull);
      this._fetch(key, r, l, pull).catch(() => { if (this.pulling.get(key) === pull) this.pulling.delete(key); });
    }
    for (let i = 0; i < small.length && batches < MAX_BATCHES; batches++) {
      const files = [];
      for (let bytes = 0; i < small.length && files.length < BATCH_FILES && bytes < BATCH_BYTES; i++) {
        const [key, r] = small[i];
        if (await this._leadsAway(r.rel, seen) || !await fits(key, r)) continue;
        bytes += r.size;
        files.push({ rel: r.rel, hash: r.hash });
        this.pulling.set(key, { rel: r.rel, hash: r.hash, size: r.size, transferId: null, at: Date.now(), how: 'batch' });
      }
      if (files.length) this.link.send({ t: 'sync-gets', files });
    }
    await this._unwatched(fileDeletes.length, async () => {
      for (const r of fileDeletes) {
        try {
          const rel = this._ours(r.rel);
          await this._moveToVersions(rel);
          this._put(keyOf(r.rel), { ...r, rel });
          changed = true;
          this.emit('theirs', { rel: r.rel, how: 'removed' });
        } catch {}
      }
    });
    dirDeletes.sort((a, b) => b.rel.split('/').length - a.rel.split('/').length);
    for (const r of dirDeletes) {
      try {
        await fsp.rmdir(this.abs(this._ours(r.rel)));
        this._put(keyOf(r.rel), { ...r });
        changed = true;
      } catch (e) {
        if (e.code === 'ENOENT') { this._put(keyOf(r.rel), { ...r }); changed = true; }
        // Not empty: it holds files the peer doesn't know yet, so the folder stays.
      }
    }
    this.lastSync = Date.now();
    if (next < Infinity) this._later('again', next - Date.now() + 20, () => this.run(() => this._reconcile()));
    if (heldChanged) await this._saveHeld();
    if (changed) {
      this._saveSoon();
      this._sendIndexSoon();
    }
    if (changed || heldChanged) this.emit('changed');
    this._status();
  }

  /** Their file was renamed or moved, and ours with the same content is leaving too: move ours. */
  async _moveHere(key, r, seen) {
    if (!r.size) return false;
    if (!this.byHash) { // built once per round
      this.byHash = new Map();
      for (const [k, e] of this.index) if (!e.dir && !e.deleted && e.size) this.byHash.set(e.hash, k);
      this._later('byHash', 0, () => { this.byHash = null; });
    }
    const from = this.byHash.get(r.hash);
    const e = from && from !== key && this.index.get(from);
    const theirs = e && this.remote.get(from);
    if (!e || e.deleted || !theirs || !theirs.deleted || !this._remoteWins(e, theirs) || isHeld(r.rel) || this.index.get(key)?.deleted === false) return false;
    if (await this._leadsAway(r.rel, seen)) return false;
    try {
      const st = await fsp.stat(this.abs(e.rel));
      if (st.size !== e.size || st.mtimeMs !== e.mtime) return false;
      const rel = this._ours(r.rel);
      const to = this.abs(rel);
      if (await fsp.stat(to).catch(() => null)) return false;
      await fsp.mkdir(path.dirname(to), { recursive: true });
      await fsp.rename(this.abs(e.rel), to);
      this._put(key, { rel, dir: false, size: st.size, mtime: st.mtimeMs, hash: r.hash, deleted: false, changedAt: r.changedAt, base: r.hash });
      this._put(from, { ...theirs });
      this.byHash.delete(r.hash);
      this.emit('theirs', { rel: e.rel, how: 'removed' });
      this.emit('theirs', { rel: r.rel, how: 'added' });
      return true;
    } catch { return false; }
  }

  /** Get one big file: from this computer if its content is here, else its new pieces, else all of it. */
  async _fetch(key, r, l, pull) {
    const part = this._part(r.hash);
    const here = await this._contentHere(r);
    if (here) {
      const copy = path.join(this.root, META_DIR, 'tmp', `${crypto.randomUUID()}.yinsi-part`);
      try {
        await fsp.copyFile(here, copy);
        if (this.pulling.get(key) === pull && await hashFile(copy) === r.hash && this.pulling.get(key) === pull) { await this.run(() => this._install(r.rel, copy, { sha256: r.hash, meta: r })); return; }
      } finally { await fsp.rm(copy, { force: true, recursive: true, maxRetries: 5 }).catch(() => {}); } // also when Windows held a file for a moment; the next try makes its own
    }
    if (this.pulling.get(key) !== pull) return;
    pull.at = Date.now();
    const { size: got, mtimeMs } = await fsp.stat(part).catch(() => ({ size: 0 }));
    if (got === r.size && (this.wholeParts.get(r.hash) === mtimeMs || await hashFile(part) === r.hash)) { // all of it came before, but couldn't be put in place
      if (this.pulling.get(key) === pull) await this.run(() => this._install(r.rel, part, { sha256: r.hash, meta: r }));
      return;
    }
    const started = got > 0;
    if (this.both2 && !started && !this.whole.has(r.hash) && r.size >= WORTH_COMPARING && l && !l.dir && !l.deleted && l.size >= WORTH_COMPARING) {
      pull.how = 'compare';
      this.link.send({ t: 'sync-recipe-get', rel: r.rel, hash: r.hash });
    } else this._getWhole(pull);
  }

  _getWhole(pull) {
    pull.how = 'whole';
    pull.plan = null;
    pull.at = Date.now();
    this.link.send({ t: 'sync-get', rel: pull.rel, hash: pull.hash });
  }

  // Named by content, so a file that was half here when Yinsi closed goes on from there.
  _part(hash, extra = '') { return path.join(this.root, META_DIR, 'tmp', `${hash}${extra}.yinsi-part`); }

  async _contentHere(r) {
    for (const e of this.index.values()) {
      if (e.dir || e.deleted || e.hash !== r.hash) continue;
      const st = await fsp.stat(this.abs(e.rel)).catch(() => null);
      if (st && st.size === e.size && st.mtimeMs === e.mtime) return this.abs(e.rel);
    }
    return this.old.withContent(r.size, r.hash);
  }

  /** Their file as a list of pieces: work out which ones we lack, and ask for those. */
  async _onRecipe(m) {
    const key = keyOf(String(m.rel || ''));
    const pull = this.pulling.get(key);
    if (!pull || pull.hash !== m.hash || pull.how !== 'compare' || typeof m.list !== 'string') return;
    try {
      const mine = this.abs(this._ours(pull.rel));
      const plan = await chunks.compare(Buffer.from(m.list, 'base64'), pull.size, mine, chunks.pieceSize(pull.size));
      if (this.pulling.get(key) !== pull) return;
      if (plan.missing > pull.size * 0.9) { this._getWhole(pull); return; }
      pull.plan = plan;
      pull.at = Date.now();
      if (!plan.missing) { await this._joinUp(pull, null); return; }
      this.link.send({ t: 'sync-get', rel: pull.rel, hash: pull.hash, ranges: plan.ranges });
    } catch {
      this.whole.add(pull.hash);
      if (this.pulling.get(key) === pull) this._getWhole(pull);
    }
  }

  /** Put the new file together from ours and the pieces that came, and check all of it. */
  async _joinUp(pull, got) {
    const dest = path.join(this.root, META_DIR, 'tmp', `${crypto.randomUUID()}.yinsi-part`);
    const r = this.remote && this.remote.get(keyOf(pull.rel));
    try {
      const sha256 = await chunks.join(pull.plan, this.abs(this._ours(pull.rel)), got, dest);
      if (sha256 !== pull.hash || !r || r.hash !== pull.hash) throw new Error('Content does not match the shared index');
      if (this.pulling.get(keyOf(pull.rel)) !== pull) throw new Error('No longer wanted');
      const abs = await this.run(() => this._install(pull.rel, dest, { sha256, meta: r }));
      if (got) await fsp.rm(got, { force: true }).catch(() => {});
      return abs;
    } catch (e) {
      if (!e.kept) this.whole.add(pull.hash);
      await fsp.rm(dest, { force: true }).catch(() => {});
      if (got) await fsp.rm(got, { force: true }).catch(() => {});
      throw e;
    }
  }

  /** Drop pulls that will never finish (peer restarted, request lost). */
  _expirePulls() {
    const now = Date.now();
    for (const [key, p] of this.pulling) {
      if (!p.transferId) {
        if (p.how !== 'here' && now - p.at > 60_000 + (p.size || 0) / 20_000) this.pulling.delete(key);
        continue;
      }
      const v = this.transfers.get(p.transferId);
      if (!v || ['failed', 'canceled', 'declined'].includes(v.state)) this.pulling.delete(key);
      else if (v.state === 'waiting' && now - this.connectedAt > 20_000) {
        this.transfers.cancel(p.transferId);
        this.pulling.delete(key);
      }
    }
  }

  _onMessage(m) {
    if (m.t === 'sync-index' && (Array.isArray(m.entries) || typeof m.z === 'string')) {
      let entries = m.entries;
      if (!entries) try { entries = JSON.parse(zlib.inflateSync(Buffer.from(m.z, 'base64'), { maxOutputLength: 512 * 1024 * 1024 })); } catch { return; }
      if (!Array.isArray(entries)) return;
      this.remote = new Map();
      this._learn(entries);
    } else if (m.t === 'sync-digest') {
      if (this.lastRemote && digestOf(this.lastRemote) === m.digest) { this.remote = this.lastRemote; this._learn([]); } else this.link.send({ t: 'sync-index-please' });
    } else if (m.t === 'sync-index-please') {
      this.run(() => this._sendWholeIndex());
    } else if (m.t === 'sync-changes' && Array.isArray(m.entries)) {
      if (this.remote) this._learn(m.entries); // else all of it is on its way
    } else if (m.t === 'sync-gets' && Array.isArray(m.files)) {
      this.run(() => this._serveSmall(m.files.slice(0, BATCH_FILES)));
    } else if (m.t === 'sync-files' && Array.isArray(m.files)) {
      this.run(() => this._unwatched(m.files.length, () => this._installSmall(m)));
    } else if (m.t === 'sync-recipe-get') {
      this._serveRecipe(m).catch(() => this.link.send({ t: 'sync-missing', rel: m.rel, hash: m.hash }));
    } else if (m.t === 'sync-recipe') {
      this._onRecipe(m);
    } else if (m.t === 'sync-ask') {
      this._answer(m).catch((e) => ({ error: e.message })).then((result) => this.link.send({ t: 'sync-told', id: m.id, result }));
    } else if (m.t === 'sync-told') {
      const done = this.asks.get(m.id);
      this.asks.delete(m.id);
      if (done) done(m.result);
    } else if (m.t === 'sync-both') {
      this._onClash(m).catch(() => {});
    } else if (m.t === 'sync-settled') {
      this._settle(String(m.id), false).catch(() => {});
    } else if (m.t === 'sync-get') {
      this.run(() => this._serve(m));
    } else if (m.t === 'sync-missing') {
      const key = keyOf(String(m.rel || ''));
      if (this.pulling.get(key)?.hash === m.hash) this.pulling.delete(key);
    }
  }

  _learn(entries) {
    for (const e of entries) {
      if (!e || !validRel(e.rel)) continue;
      const entry = {
        rel: e.rel, dir: !!e.dir, deleted: !!e.deleted,
        changedAt: Number(e.changedAt) || 0,
        size: Number(e.size) || 0, mtime: Number(e.mtime) || 0,
        hash: typeof e.hash === 'string' ? e.hash : '',
        base: e.base === '' || isHash(e.base) ? e.base : undefined,
      };
      if (!entry.dir && !entry.deleted && !isHash(entry.hash)) continue;
      this.remote.set(keyOf(e.rel), entry);
    }
    this.run(() => this._reconcile());
  }

  /** Ask the other side something about its shared folder; null if it can't answer in time. */
  _ask(q, args, ms = 4000) {
    if (!this.both2 || !this.link.connected) return Promise.resolve(null);
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.asks.delete(id); resolve(null); }, ms);
      this.asks.set(id, (r) => { clearTimeout(timer); resolve(r); });
      this.link.send({ t: 'sync-ask', id, q, ...args });
    });
  }

  async _answer(m) {
    if (this.stopped) throw new Error('The shared folder isn\'t open right now.');
    // Older copies from when someone else had this folder are not theirs to see.
    const theirs = (v) => v.at >= this.since;
    for (const k of ['rel', 'dir']) if (validRel(m[k])) m[k] = this._ours(m[k]);
    if (m.q === 'versions') return (await this.versions(m.rel)).filter(theirs);
    if (m.q === 'deleted') {
      const list = await this.deleted(m.dir);
      if (!this.since) return list;
      const seen = await Promise.all(list.map(async (f) => (f.dir ? (await this.old.deletedUnder(f.rel)).some(theirs) : theirs(f))));
      return list.filter((f, i) => seen[i]);
    }
    if (m.q === 'restore') {
      if (this.since && !(await this.versions(m.rel)).some((v) => v.version === m.version && theirs(v))) throw new Error('No copy of it is left on that computer.');
      await this.restore(m.rel, String(m.version));
      return { ok: true };
    }
    if (m.q === 'undelete') return { ok: true, files: await this.undelete(m.rel, false, theirs) };
    if (m.q === 'settle') { await this.settle(String(m.clash), String(m.how)); return { ok: true }; }
    throw new Error('Unknown question');
  }

  async _serveSmall(files) {
    const out = [];
    const missing = [];
    for (const f of files) {
      const e = f && validRel(f.rel) && this.index.get(keyOf(f.rel));
      const data = e && !e.deleted && !e.dir && e.hash === f.hash && e.size <= SMALL ? await fsp.readFile(this.abs(e.rel)).catch(() => null) : null;
      if (!data || hashOf(data) !== e.hash) { missing.push({ rel: f && f.rel, hash: f && f.hash }); continue; }
      out.push({ rel: e.rel, hash: e.hash, mtime: e.mtime, changedAt: e.changedAt, data: data.toString('base64') });
    }
    this.link.send({ t: 'sync-files', files: out, missing });
    if (missing.length) this._sendIndexSoon();
  }

  async _installSmall(m) {
    for (const f of Array.isArray(m.missing) ? m.missing : []) {
      const key = keyOf(String((f && f.rel) || ''));
      if (this.pulling.get(key)?.hash === (f && f.hash)) this.pulling.delete(key);
    }
    for (const f of m.files) {
      const rel = f && validRel(f.rel);
      const p = rel && this.pulling.get(keyOf(rel));
      if (!p || p.hash !== f.hash || p.how !== 'batch' || typeof f.data !== 'string') continue; // only what we asked for
      const data = Buffer.from(f.data, 'base64');
      const part = path.join(this.root, META_DIR, 'tmp', `${crypto.randomUUID()}.yinsi-part`);
      try {
        await fsp.writeFile(part, data);
        await this._install(rel, part, { sha256: hashOf(data), meta: { hash: p.hash, mtime: Number(f.mtime) || Date.now(), changedAt: Number(f.changedAt) || Date.now() } });
      } catch (e) {
        await fsp.rm(part, { force: true }).catch(() => {});
        this._couldnt(keyOf(rel), rel, p.hash, e);
        this.pulling.delete(keyOf(rel));
      }
    }
  }

  async _serveRecipe(m) {
    const e = !this.stopped && validRel(m.rel) && this.index.get(keyOf(m.rel));
    const st = e && !e.deleted && !e.dir && e.hash === m.hash && await fsp.stat(this.abs(e.rel));
    if (!st || st.size !== e.size || st.mtimeMs !== e.mtime) throw new Error('Not that file any more');
    const list = await chunks.recipe(this.abs(e.rel), chunks.pieceSize(e.size));
    this.link.send({ t: 'sync-recipe', rel: e.rel, hash: e.hash, list: list.toString('base64') });
  }

  async _serve(m) {
    const rel = validRel(m.rel);
    const e = rel && this.index.get(keyOf(rel));
    if (!e || e.deleted || e.dir || e.hash !== m.hash) {
      this.link.send({ t: 'sync-missing', rel: m.rel, hash: m.hash });
      this._sendIndexSoon();
      return;
    }
    try {
      let at = 0;
      const ranges = Array.isArray(m.ranges) ? m.ranges.map(([off, len]) => {
        if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < at || len <= 0 || off + len > e.size) throw new Error('Bad ranges');
        at = off + len;
        return [off, len];
      }) : undefined;
      await this.transfers.sendFile(this.abs(e.rel), {
        kind: 'sync', ranges,
        meta: { rel: e.rel, hash: e.hash, mtime: e.mtime, changedAt: e.changedAt, pieces: ranges ? true : undefined },
      });
    } catch {
      this.link.send({ t: 'sync-missing', rel: m.rel, hash: m.hash });
    }
  }

  /** Accept only sync transfers for files we asked for. */
  _onOffer(v) {
    const rel = validRel(v.meta.rel);
    if (!rel) return null;
    const key = keyOf(rel);
    const p = this.pulling.get(key);
    if (!p || p.hash !== v.meta.hash || p.transferId) return null;
    if (!!v.meta.pieces !== !!p.plan || (p.plan && v.size !== p.plan.missing)) return null;
    p.transferId = v.id;
    this._status();
    if (p.plan) {
      return {
        keepPart: true,
        partPath: this._part(p.hash, `-${hashOf(JSON.stringify(p.plan.ranges)).slice(0, 12)}`),
        finalize: (part) => this._joinUp(p, part).finally(() => { if (this.pulling.get(key) === p) this.pulling.delete(key); }),
      };
    }
    return {
      keepPart: true,
      partPath: this._part(p.hash),
      finalize: (part, t) => this.run(() => this._install(rel, part, t)),
    };
  }

  async _install(rel, part, t) {
    rel = this._ours(rel);
    const key = keyOf(rel);
    const meta = t.meta;
    try {
      if (t.sha256 !== meta.hash) throw new Error('Content does not match the shared index');
      if (isHeld(rel)) return await this._hold(rel, part, meta);
      if (needsMark(rel)) await markFromElsewhere(part);
      const abs = this.abs(rel);
      let cur = null;
      try { cur = await fsp.stat(abs); } catch {}
      if (cur && cur.isDirectory()) throw new Error('A folder with that name exists here');
      let same = false;
      if (cur) {
        const e = this.index.get(key);
        const curHash = e && !e.deleted && e.size === cur.size && e.mtime === cur.mtimeMs ? e.hash : await hashFile(abs);
        same = curHash === meta.hash;
      }
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      if (same) await fsp.rename(part, abs);
      else {
        const l = this.index.get(key);
        const r = this.remote && this.remote.get(key);
        const clash = cur && r && r.hash === meta.hash && bothChanged(l, r);
        const kept = await this._replace(rel, part);
        if (clash && kept) await this._addClash(rel, l, r, kept);
      }
      const mt = new Date(meta.mtime);
      await fsp.utimes(abs, mt, mt).catch(() => {});
      const st = await fsp.stat(abs);
      this._put(key, {
        rel, dir: false, size: st.size, mtime: st.mtimeMs, hash: meta.hash, deleted: false,
        changedAt: Number(meta.changedAt) || Date.now(), base: meta.hash,
      });
      this.waits.delete(key);
      this.wholeParts.delete(meta.hash);
      const keep = this._part(meta.hash); // kept from an earlier try, and this time it came another way
      if (part !== keep && st.size > SMALL) await fsp.rm(keep, { force: true }).catch(() => {});
      this._sendIndexSoon(); // so they know we have it
      this.observed.delete(key);
      this._saveSoon();
      this.emit('changed');
      if (!same) this.emit('theirs', { rel, how: cur ? 'changed' : 'added' }); // what the other person did, once it is here
      return abs;
    } catch (e) {
      if (locked(e) && Number(meta.size ?? t.size) > SMALL) { // it is whole and right: keep it, so it isn't sent again
        const keep = this._part(meta.hash);
        e.kept = part === keep || await fsp.rename(part, keep).then(() => true, () => false);
        if (e.kept) await fsp.stat(keep).then((st) => this.wholeParts.set(meta.hash, st.mtimeMs), () => {});
      }
      this._couldnt(key, rel, meta.hash, e);
      throw e;
    } finally {
      this.pulling.delete(key);
      this._status();
      this._later('reconcile', 50, () => this.run(() => this._reconcile()));
    }
  }

  // ---------- quarantine ----------

  _heldDir() { return path.join(this.root, META_DIR, 'quarantine'); }

  async _loadHeld() {
    this.held = new Map();
    try {
      const list = JSON.parse(await fsp.readFile(path.join(this._heldDir(), 'held.json'), 'utf8'));
      for (const h of list) if (h && validRel(h.rel) && /^([0-9a-f-]{36}\.held)?$/.test(h.file)) this.held.set(keyOf(h.rel), h);
    } catch {}
  }

  async _saveHeld() {
    await fsp.mkdir(this._heldDir(), { recursive: true });
    const file = path.join(this._heldDir(), 'held.json');
    await fsp.writeFile(`${file}.tmp`, JSON.stringify([...this.held.values()]));
    await takePlace(`${file}.tmp`, file);
  }

  async _hold(rel, part, meta) {
    const key = keyOf(rel);
    const old = this.held.get(key);
    if (old) await this._dropHeld(key);
    await fsp.mkdir(this._heldDir(), { recursive: true });
    const file = `${crypto.randomUUID()}.held`; // no runnable extension while it waits
    await markFromElsewhere(part);
    await fsp.rename(part, path.join(this._heldDir(), file));
    const st = await fsp.stat(path.join(this._heldDir(), file));
    this.held.set(key, {
      rel, hash: meta.hash, size: st.size, mtime: Number(meta.mtime) || Date.now(),
      changedAt: Number(meta.changedAt) || Date.now(), file, at: Date.now(),
    });
    await this._saveHeld();
    this.emit('held', { rel });
    this.emit('changed');
    return null;
  }

  async _dropHeld(key) {
    const h = this.held.get(key);
    this.held.delete(key);
    if (h && h.file) await fsp.rm(path.join(this._heldDir(), h.file), { force: true }).catch(() => {});
  }

  /** Files waiting for you to release or discard them. */
  quarantine() {
    return [...this.held.values()].filter((h) => h.file).map(({ rel, size, at }) => ({ rel, size, at }));
  }

  /** Put a held file into the shared folder. Whatever is there now goes to version history. */
  release(rel) {
    return this.run(async () => {
      const key = keyOf(String(rel || ''));
      const h = this.held.get(key);
      if (!h || !h.file) throw new Error('That file is no longer waiting');
      const from = path.join(this._heldDir(), h.file);
      const to = this._ours(h.rel);
      const abs = this.abs(to);
      let cur = null;
      try { cur = await fsp.stat(abs); } catch {}
      if (cur && cur.isDirectory()) throw new Error('A folder with that name is in the way');
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await this._replace(to, from);
      const mt = new Date(h.mtime);
      await fsp.utimes(abs, mt, mt).catch(() => {});
      const st = await fsp.stat(abs);
      this._put(key, { rel: to, dir: false, size: st.size, mtime: st.mtimeMs, hash: h.hash, deleted: false, changedAt: h.changedAt, base: h.hash });
      this._sendIndexSoon();
      this.observed.delete(key);
      this.held.delete(key);
      await this._saveHeld();
      this._saveSoon();
      this.emit('changed');
      return abs;
    });
  }

  /**
   * Throw away your held copy. The other person's file is untouched, and the same
   * version won't be fetched again; if they change it, it's held again.
   */
  discard(rel) {
    return this.run(async () => {
      const key = keyOf(String(rel || ''));
      const h = this.held.get(key);
      if (!h || !h.file) return;
      await fsp.rm(path.join(this._heldDir(), h.file), { force: true }).catch(() => {});
      this.held.set(key, { ...h, file: '' });
      await this._saveHeld();
      this.emit('changed');
    });
  }

  /**
   * Put `from` in place as `rel`, keeping what was there in version history.
   * The file is swapped in one step, so nobody ever finds it missing: not a
   * program that has it open, and not our own scan if Yinsi is closed halfway.
   * Returns where the old one is kept, if there was one.
   */
  async _replace(rel, from) {
    const abs = this.abs(rel);
    let cur = null;
    try { cur = await fsp.stat(abs); } catch {}
    if (cur && cur.isFile()) {
      const kept = await this.old.pathFor(rel, cur.size);
      await fsp.link(abs, kept).catch(() => fsp.copyFile(abs, kept)); // a second name for it; a copy where links don't exist
      if (process.platform !== 'win32') await fsp.chmod(from, cur.mode & 0o777).catch(() => {}); // a script you may run stays one
      try { await fsp.rename(from, abs); return kept; } catch { await fsp.rm(kept, { force: true }).catch(() => {}); } // e.g. read-only
    }
    const kept = cur ? await this._moveToVersions(rel) : null;
    await fsp.rename(from, abs);
    return kept;
  }

  async _moveToVersions(rel) {
    const abs = this.abs(rel);
    let st;
    try { st = await fsp.stat(abs); } catch { return null; }
    const kept = await this.old.pathFor(rel, st.isFile() ? st.size : -1);
    await fsp.rename(abs, kept);
    return kept;
  }

  /** Old versions thin out with age, and half-received files nobody finished go after a week. */
  async _tidy() {
    if (this.stopped || !this._isOurs()) return;
    await this.old.tidy();
    const tmp = path.join(this.root, META_DIR, 'tmp');
    for (const n of await fsp.readdir(tmp).catch(() => [])) {
      const st = await fsp.stat(path.join(tmp, n)).catch(() => null);
      if (st && n.endsWith('.yinsi-part') && Date.now() - st.mtimeMs > PART_DAYS * 86_400_000) await fsp.rm(path.join(tmp, n), { force: true }).catch(() => {});
    }
  }

  // ---------- both changed ----------
  // Found by the side whose file was the older one: it has both, so it does
  // whatever either of you picks. The other side gets the same question.

  _clashFile() { return path.join(this.stateDir, 'sync-both.json'); }

  async _loadClashes() {
    this.clashes = new Map();
    this.settled = [];
    try {
      const saved = JSON.parse(await fsp.readFile(this._clashFile(), 'utf8'));
      if (saved.root !== this.root || saved.peer !== this.peerFp) return;
      for (const c of saved.open) this.clashes.set(c.id, c);
      this.settled = saved.settled;
    } catch {}
  }

  async _saveClashes() {
    this.settled = this.settled.slice(-100);
    await fsp.writeFile(`${this._clashFile()}.tmp`, JSON.stringify({ root: this.root, peer: this.peerFp, open: [...this.clashes.values()], settled: this.settled }));
    await takePlace(`${this._clashFile()}.tmp`, this._clashFile());
    this.emit('changed');
  }

  async _addClash(rel, l, r, kept) {
    for (const [id, c] of this.clashes) if (keyOf(c.rel) === keyOf(rel)) this.clashes.delete(id); // a newer one takes its place
    const id = hashOf(`${rel}|${l.hash}|${r.hash}`).slice(0, 24);
    const c = { id, rel, mine: true, version: path.basename(kept), oldAt: l.changedAt, oldSize: l.size, newAt: r.changedAt, newSize: r.size, at: Date.now() };
    this.clashes.set(id, c);
    this._tellClash(c);
    await this._saveClashes();
    this.emit('clash', { rel });
  }

  _tellClash({ id, rel, oldAt, oldSize, newAt, newSize }) {
    if (this.both2) this.link.send({ t: 'sync-both', id, rel, oldAt, oldSize, newAt, newSize });
  }

  async _onClash(m) {
    const id = String(m.id || '').slice(0, 40);
    if (!validRel(m.rel) || !id) return;
    if (this.settled.includes(id)) { this.link.send({ t: 'sync-settled', id }); return; }
    if (this.clashes.has(id) || this.clashes.size >= 500) return;
    for (const [other, c] of this.clashes) if (keyOf(c.rel) === keyOf(m.rel)) this.clashes.delete(other);
    this.clashes.set(id, { id, rel: m.rel, mine: false, oldAt: Number(m.oldAt) || 0, oldSize: Number(m.oldSize) || 0, newAt: Number(m.newAt) || 0, newSize: Number(m.newSize) || 0, at: Date.now() });
    await this._saveClashes();
    this.emit('clash', { rel: m.rel });
  }

  async _settle(id, tell) {
    if (!this.clashes.delete(id)) return;
    this.settled.push(id);
    if (tell) this.link.send({ t: 'sync-settled', id });
    await this._saveClashes();
  }

  /** Files both of you changed. older: whose version was put aside, 'me' or 'peer'. */
  bothChanged() {
    return [...this.clashes.values()].map((c) => ({ id: c.id, rel: c.rel, older: c.mine ? 'me' : 'peer', oldAt: c.oldAt, oldSize: c.oldSize, newAt: c.newAt, newSize: c.newSize }));
  }

  /** how: 'newer' (leave it as it is), 'older' (put that one back), 'both' (the older one next to it). */
  async settle(id, how) {
    const c = this.clashes.get(id);
    if (!c) return;
    if (!['newer', 'older', 'both'].includes(how)) throw new Error('Unknown choice');
    if (how !== 'newer' && !c.mine) { // they have the older one
      const r = await this._ask('settle', { clash: id, how }, 10_000);
      if (!r) throw new Error('The other version is on the other person\'s computer: choose it when you\'re both online.');
      if (r.error) throw new Error(r.error);
      return;
    }
    if (how === 'older') await this.restore(c.rel, c.version);
    if (how === 'both') {
      await this.run(async () => {
        const name = c.rel.split('/').pop();
        const ext = path.extname(name);
        const who = (this.myName || 'My').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim() || 'My';
        const to = await uniquePath(path.dirname(this.abs(c.rel)), `${name.slice(0, name.length - ext.length)} (${who === 'My' ? 'other' : `${who}'s`} version)${ext}`);
        await fsp.mkdir(path.dirname(to), { recursive: true });
        await fsp.copyFile(this.old.file(c.rel, c.version), to);
      });
      this.run(() => this._scan());
    }
    await this._settle(id, true);
  }

  /** At most ten times a second, however many files come in. */
  _status() {
    const now = Date.now();
    if (now - (this.saidAt || 0) < 100) { if (!this.later.has('status')) this._later('status', 100, () => this._status()); return; }
    this.saidAt = now;
    this.emit('status', this.status());
  }

  status() {
    return {
      root: this.root,
      pending: this.pulling.size,
      peerKnown: !!this.remote,
      lastSync: this.lastSync,
      files: [...this.index.values()].filter((e) => !e.deleted && !e.dir).length,
      held: this.quarantine().length,
      both: this.clashes.size,
    };
  }

  // ---------- operations for the UI ----------

  async list(relDir, { deleted } = {}) {
    const dir = validDir(relDir);
    if (dir === null) throw new Error('Invalid folder');
    const out = [];
    let dirents = [];
    try { dirents = await fsp.readdir(this.abs(dir), { withFileTypes: true }); } catch {}
    for (const d of dirents) {
      if (!dir && d.name.toLowerCase() === META_DIR) continue;
      if (d.name.endsWith('.yinsi-part')) continue;
      const rel = dir ? `${dir}/${d.name}` : d.name;
      if (!d.isDirectory() && !d.isFile()) continue;
      let st;
      try { st = await fsp.stat(this.abs(rel)); } catch { continue; }
      const key = keyOf(rel);
      const l = this.index.get(key);
      const r = this.remote && this.remote.get(key);
      let status = 'offline';
      if (!validRel(rel)) status = 'unsyncable';
      else if (this._isDouble(rel)) status = 'double';
      else if (this.pulling.has(key)) status = 'downloading';
      else if (this.remote) status = l && r && sameEntry(l, r) ? 'synced' : 'sending';
      out.push({ name: d.name, rel, dir: d.isDirectory(), size: st.size, mtime: st.mtimeMs, status });
    }
    // Files on their way here that don't exist locally yet.
    for (const p of this.pulling.values()) {
      const parent = p.rel.includes('/') ? p.rel.slice(0, p.rel.lastIndexOf('/')) : '';
      if (keyOf(parent) !== keyOf(dir) || out.some((o) => keyOf(o.rel) === keyOf(p.rel))) continue;
      const r = this.remote && this.remote.get(keyOf(p.rel));
      out.push({ name: p.rel.split('/').pop(), rel: p.rel, dir: false, size: r ? r.size : 0, mtime: r ? r.mtime : 0, status: 'downloading', incoming: true, transferId: p.transferId });
    }
    if (deleted) out.push(...(await this._deletedBoth(dir)).filter((f) => !out.some((o) => keyOf(o.rel) === keyOf(f.rel))));
    out.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    return out;
  }

  _isDouble(rel) {
    if (!this.doubles.size) return false;
    for (let at = rel; at; at = at.slice(0, Math.max(0, at.lastIndexOf('/')))) if (this.doubles.has(at)) return true;
    return false;
  }

  async upload(paths, relDir) {
    const dir = validDir(relDir);
    if (dir === null) throw new Error('Invalid folder');
    await this.run(async () => {
      for (const src of paths) {
        const st = await fsp.stat(src);
        const dest = await uniquePath(this.abs(dir), path.basename(src));
        if (st.isDirectory()) await fsp.cp(src, dest, { recursive: true, errorOnExist: false, force: false });
        else await fsp.copyFile(src, dest);
      }
    });
    this.run(() => this._scan());
  }

  async mkdir(relDir, name) {
    const dir = validDir(relDir);
    const rel = dir === null ? null : validRel(dir ? `${dir}/${name}` : String(name));
    if (!rel) throw new Error('That folder name is not allowed');
    await fsp.mkdir(this.abs(rel), { recursive: true });
    this.run(() => this._scan());
  }

  async remove(rel) {
    if (!validRel(rel)) throw new Error('Invalid path');
    await this.run(() => this._putAway(rel));
    this.run(() => this._scan());
  }

  /** A file goes to version history; a folder does so file by file, so each can come back on its own. */
  async _putAway(rel) {
    const abs = this.abs(rel);
    const st = await fsp.lstat(abs).catch(() => null);
    if (!st) return;
    if (!st.isDirectory()) { await this._moveToVersions(rel); return; }
    for (const n of await fsp.readdir(abs)) await this._putAway(`${rel}/${n}`);
    await fsp.rmdir(abs);
  }

  search(q) { return search(this, String(q || '')); }

  /** Older copies on this computer. */
  async versions(rel) {
    if (!validRel(rel)) throw new Error('Invalid path');
    return this.old.list(rel);
  }

  /**
   * Older copies on both computers. When you edit a file yourself, what it was
   * before is kept on the other person's computer, not on yours.
   */
  async allVersions(rel) {
    const here = (await this.versions(rel)).map((v) => ({ ...v, there: false }));
    const told = await this._ask('versions', { rel });
    const there = (Array.isArray(told) ? told : []).filter((v) => v && typeof v.version === 'string').map((v) => ({
      version: v.version, size: Number(v.size) || 0, savedAt: Number(v.savedAt) || 0, tag: String(v.tag), at: Number(v.at) || 0, there: true,
    })).filter((v) => !here.some((h) => h.size === v.size && Math.abs(h.savedAt - v.savedAt) < 2)); // the same one on both
    return [...here, ...there].sort((a, b) => b.savedAt - a.savedAt);
  }

  /** The file itself, one of its older copies on this computer, or the last copy of a deleted one. */
  async previewPath(rel, version) {
    if (!validRel(rel)) throw new Error('Invalid path');
    if (version) return this.old.file(rel, String(version));
    const abs = this.abs(rel);
    if (fs.existsSync(abs)) return abs;
    const [last] = await this.old.list(rel);
    if (!last) throw new Error('This file is gone');
    return this.old.file(rel, last.version);
  }

  /** What was deleted from a folder and can still come back from this computer. */
  async deleted(relDir) {
    const dir = validDir(relDir);
    if (dir === null) throw new Error('Invalid folder');
    return (await this.old.deletedIn(dir)).filter((f) => validRel(f.rel));
  }

  async _deletedBoth(dir) {
    const here = await this.deleted(dir);
    const told = await this._ask('deleted', { dir });
    const all = new Map(here.map((f) => [keyOf(f.rel), { ...f, there: false }]));
    for (const f of Array.isArray(told) ? told : []) {
      if (!f || !validRel(f.rel) || all.has(keyOf(f.rel)) || fs.existsSync(this.abs(this._ours(f.rel)))) continue;
      all.set(keyOf(f.rel), { name: f.rel.split('/').pop(), rel: f.rel, dir: !!f.dir, size: Number(f.size) || 0, at: Number(f.at) || 0, version: f.version, there: true });
    }
    return [...all.values()].map((f) => ({ name: f.name, rel: f.rel, dir: f.dir, size: f.size || 0, mtime: f.at, status: 'deleted', deleted: true, there: f.there }));
  }

  /** Bring back a deleted file, or everything deleted in a folder. Returns how many files came back. */
  async undelete(rel, there, which = () => true) {
    if (!validRel(rel)) throw new Error('Invalid path');
    if (there) {
      const r = await this._ask('undelete', { rel }, 15_000);
      if (!r) throw new Error('That copy is on the other person\'s computer: bring it back when you\'re both online.');
      if (r.error) throw new Error(r.error);
      return r.files;
    }
    const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
    const one = (await this.old.deletedIn(parent)).find((f) => keyOf(f.rel) === keyOf(rel));
    const files = (one && !one.dir ? [one] : await this.old.deletedUnder(rel)).filter(which);
    for (const f of files) if (validRel(f.rel)) await this.restore(f.rel, f.version);
    if (!files.length) throw new Error('No copy of it is left on this computer.');
    return files.length;
  }

  async restore(rel, version, there) {
    if (!validRel(rel)) throw new Error('Invalid version');
    if (there) {
      const r = await this._ask('restore', { rel, version }, 15_000);
      if (!r) throw new Error('That version is on the other person\'s computer: restore it when you\'re both online.');
      if (r.error) throw new Error(r.error);
      return;
    }
    const src = this.old.file(rel, version);
    await this.run(async () => {
      rel = this._ours(rel);
      const tmp = path.join(this.root, META_DIR, 'tmp', `${crypto.randomUUID()}.yinsi-part`);
      await fsp.mkdir(path.dirname(tmp), { recursive: true });
      await fsp.copyFile(src, tmp);
      const now = new Date();
      await fsp.utimes(tmp, now, now);
      await fsp.mkdir(path.dirname(this.abs(rel)), { recursive: true });
      await this._replace(rel, tmp);
    });
    this.run(() => this._scan());
  }

  absPath(rel) {
    const r = validDir(rel);
    if (r === null) throw new Error('Invalid path');
    return this.abs(r);
  }
}

module.exports = { SharedFolder, validRel, isHeld };
