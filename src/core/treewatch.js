'use strict';
// Tells when something in a folder changes, however deep, on Linux. Node's own
// way there watches every file by itself, and hears nothing more of a file once
// another took its place, which is how every received file arrives. So this
// watches each folder: the scan, which goes through all of them anyway, says
// which there are.
const fs = require('fs');
const path = require('path');

class TreeWatch {
  /** onChange: something changed, somewhere. onError: it can't be watched (e.g. the system allows no more). */
  constructor(root, { skip, onChange, onError }) {
    Object.assign(this, { root, skip, onChange, onError, folders: new Map(), closed: false });
    this._add('');
  }

  _add(rel) {
    const w = fs.watch(path.join(this.root, rel), (event, name) => {
      if (this.closed) return;
      if (!rel && name && this.skip(String(name))) return;
      // Another folder may have taken this one's place: the next scan watches it anew.
      if (event === 'rename' && name) this._drop(rel ? `${rel}/${name}` : String(name));
      this.onChange();
    });
    w.on('error', () => { if (this.folders.get(rel) === w) this._drop(rel); if (!this.closed) this.onChange(); });
    this.folders.set(rel, w);
  }

  _drop(rel) {
    if (!this.folders.has(rel)) return;
    for (const [f, w] of this.folders) if (f === rel || f.startsWith(`${rel}/`)) { w.close(); this.folders.delete(f); }
  }

  /** The scan is about to look into this folder. Before, not after, so nothing falls in between. */
  look(rel) {
    if (this.closed || this.folders.has(rel)) return;
    try { this._add(rel); } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR' && e.code !== 'EACCES') this.onError(e);
    }
  }

  /** The folders there are, after a scan of everything. */
  keep(rels) {
    for (const [f, w] of this.folders) if (f && !rels.has(f)) { w.close(); this.folders.delete(f); }
  }

  close() {
    this.closed = true;
    for (const w of this.folders.values()) w.close();
    this.folders.clear();
  }
}

module.exports = { TreeWatch };
