'use strict';
// The library: books, references and guidance for the agents, kept in the
// shared folder's "Library" subfolder so both computers have the same copy.
// Files in "Library/Guidance" are the humans' rules for the agents; everything
// else is reference material. People add files; agents can only search,
// read and propose additions.
//
// EPUB, HTML, Markdown and plain text are turned into text split at headings,
// and searched by keyword (BM25). No embeddings, nothing leaves the computer.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');

const DIR = 'Library';
const GUIDANCE = 'Guidance';
const TYPES = /\.(md|markdown|txt|html?|xhtml|epub)$/i;
const CHUNK = 1400;
const MAX_FILE = 80 * 1024 * 1024;
const MAX_UNPACKED = 64 * 1024 * 1024; // the text of an EPUB: far more than any book has
const STOP = new Set('a an and are as at be but by for from has have if in into is it its of on or that the their then there these this to was were will with not no can you your we our they he she i'.split(' '));

/** Is this file in the shared folder one of the rules for the agents? */
function isRule(rel) {
  const p = String(rel).toLowerCase().split('/');
  return p.length > 2 && p[0] === DIR.toLowerCase() && p[1] === GUIDANCE.toLowerCase() && TYPES.test(rel);
}

// ---------- zip (for EPUB) ----------
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  let total = 0;
  for (let i = 0; i < Math.min(count, 5000); i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    entries.set(name, { method, csize, off });
    p += 46 + nlen + elen + clen;
  }
  return {
    names: [...entries.keys()],
    read(name) {
      const e = entries.get(name);
      if (!e) return null;
      const start = e.off + 30 + buf.readUInt16LE(e.off + 26) + buf.readUInt16LE(e.off + 28);
      let data = buf.subarray(start, start + e.csize);
      if (e.method !== 0 && e.method !== 8) return null;
      if (e.method === 8) { // what it says its size is may not be true
        try { data = zlib.inflateRawSync(data, { maxOutputLength: MAX_UNPACKED - total + 1 }); } catch (err) {
          if (err.code !== 'ERR_BUFFER_TOO_LARGE') throw err;
          total = MAX_UNPACKED;
        }
      }
      if ((total += data.length) > MAX_UNPACKED) throw new Error('EPUB is too large once unpacked');
      return data;
    },
  };
}

// ---------- HTML to text with Markdown headings ----------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©' };
function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const c = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(c) && c > 0 && c < 0x110000 ? String.fromCodePoint(c) : '';
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

/** Without its tags. Like every step here it looks at each part once: a big or broken page must not hold up Yinsi. */
function plain(html) {
  let out = '';
  let at = 0;
  for (;;) {
    const i = html.indexOf('<', at);
    const end = i < 0 ? -1 : html.indexOf('>', i + 1);
    if (end < 0) return out + html.slice(at);
    out += html.slice(at, i);
    at = end + 1;
  }
}

/** What is inside the first <name …> … </name>. */
function inside(html, name) {
  const open = new RegExp(`<${name}\\b`, 'i').exec(html);
  const from = open ? html.indexOf('>', open.index) : -1;
  if (from < 0) return '';
  const rest = html.slice(from + 1);
  const end = rest.search(new RegExp(`</${name}>`, 'i'));
  return end < 0 ? '' : rest.slice(0, end);
}

const SKIP = new Set(['script', 'style', 'noscript', 'svg', 'head', 'template']);
const BLOCK = new Set('p div section article blockquote tr table ul ol dl dt dd header footer figure figcaption main aside'.split(' '));

function htmlToText(html) {
  const title = decode(inside(html, 'title')).replace(/\s+/g, ' ').trim();
  const ends = new Map(); // tag -> where it closes next, as far as we have looked
  const closing = (name, from) => {
    let e = ends.get(name);
    if (!e || (e.at >= 0 && e.at < from)) {
      const re = new RegExp(name === '!--' ? '-->' : `</${name}>`, 'gi');
      re.lastIndex = from;
      const m = re.exec(html);
      ends.set(name, e = m ? { at: m.index, after: re.lastIndex } : { at: -1 });
    }
    return e.at < 0 ? null : e;
  };
  const pres = [];
  const out = [];
  let at = 0;
  let code = -1; // where the open <code> closes
  for (;;) {
    const i = html.indexOf('<', at);
    if (i < 0) break;
    out.push(html.slice(at, i));
    if (html.startsWith('<!--', i)) {
      const e = closing('!--', i + 4);
      if (e) { at = e.after; continue; }
    }
    const gt = html.indexOf('>', i + 1);
    if (gt < 0) { at = i; break; } // not a tag, and none after it
    const [, slash, tag] = /^<(\/?)([a-z][a-z0-9]*)?/i.exec(html.slice(i, Math.min(gt, i + 20)));
    const name = (tag || '').toLowerCase();
    at = gt + 1;
    if (!slash && (SKIP.has(name) || name === 'pre' || /^h[1-6]$/.test(name))) {
      const e = closing(name, at);
      if (!e) continue;
      const body = html.slice(at, e.at);
      at = e.after;
      if (name === 'pre') out.push(`\n\n\u0000PRE${pres.push(decode(plain(body))) - 1}\u0000\n\n`);
      else if (!SKIP.has(name)) out.push(`\n\n${'#'.repeat(Number(name[1]))} ${plain(body).replace(/\s+/g, ' ').trim()}\n\n`);
    } else if (name === 'li' && !slash) out.push('\n- ');
    else if (name === 'br' && !slash) out.push('\n');
    else if (BLOCK.has(name)) out.push('\n\n');
    else if (name === 'td' || name === 'th') out.push(' | ');
    else if (name === 'code') {
      if (slash && i === code) { out.push('`'); code = -1; } else if (!slash && code < i) {
        const e = closing('code', at);
        if (e) { out.push('`'); code = e.at; }
      }
    }
  }
  out.push(html.slice(at));
  const text = decode(out.join(''))
    .split('\n').map((l) => l.replace(/[ \t\f\v\u00a0]+/g, ' ').trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\u0000PRE(\d+)\u0000/g, (m, i) => {
      const p = pres[Number(i)] || '';
      let n = p.length;
      while (p[n - 1] === '\n') n--;
      return `\`\`\`\n${p.slice(0, n)}\n\`\`\``;
    });
  return { title, text: text.trim() };
}

function epubToText(buf) {
  const zip = readZip(buf);
  const str = (name) => { const b = zip.read(name); return b ? b.toString('utf8') : null; };
  const container = str('META-INF/container.xml');
  const opfPath = container && (/full-path="([^"]+)"/.exec(container) || [])[1];
  const opf = opfPath && str(opfPath);
  if (!opf) throw new Error('EPUB has no package file');
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const title = decode(inside(opf, 'dc:title')).trim();
  const items = new Map();
  for (const m of opf.matchAll(/<item\b[^<>]*>/gi)) {
    const id = (/\bid="([^"]+)"/.exec(m[0]) || [])[1];
    const href = (/\bhref="([^"]+)"/.exec(m[0]) || [])[1];
    if (id && href) items.set(id, decodeURIComponent(href));
  }
  const parts = [];
  for (const m of opf.matchAll(/<itemref\b[^<>]*>/gi)) {
    const id = (/\bidref="([^"]+)"/.exec(m[0]) || [])[1];
    const href = items.get(id);
    if (!href) continue;
    items.delete(id); // each chapter once
    const html = str(path.posix.normalize(base + href));
    if (html) parts.push(htmlToText(html).text);
  }
  return { title, text: parts.join('\n\n') };
}

// ---------- splitting and search ----------
function words(s) {
  return (s.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_'.-]*[\p{L}\p{N}]|[\p{L}\p{N}]/gu) || [])
    .filter((w) => w.length > 1 && !STOP.has(w));
}

/** Split text at Markdown headings, then into pieces of about CHUNK characters at paragraph breaks. */
function chunk(text) {
  const out = [];
  const trail = [];
  let buf = [];
  let len = 0;
  let inCode = false;
  const push = () => {
    const t = buf.join('\n').trim();
    if (t) out.push({ heading: trail.filter(Boolean).join(' › '), text: t });
    buf = [];
    len = 0;
  };
  for (const line of text.split('\n')) {
    if (/^```/.test(line)) inCode = !inCode;
    const h = !inCode && line.length < 1000 && /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (h) {
      push();
      const level = h[1].length;
      trail.length = level - 1;
      trail[level - 1] = h[2].trim();
      continue;
    }
    if (!inCode && line.trim() === '' && len > CHUNK) push();
    buf.push(line);
    len += line.length + 1;
    if (len > CHUNK * 3) push(); // very long paragraphs
  }
  push();
  return out;
}

class Library {
  constructor() {
    this.root = '';
    this.docs = new Map(); // rel -> { rel, title, shelf, size, mtime, chunks, words }
    this.chunks = [];
    this.df = new Map();
    this.avgLen = 1;
    this.dirty = true;
    this.building = null;
  }

  setRoot(sharedRoot) {
    const r = sharedRoot ? path.join(sharedRoot, DIR) : '';
    if (r !== this.root) { this.root = r; this.docs.clear(); this.dirty = true; }
  }

  invalidate() { this.dirty = true; }

  async ensureFolders() {
    if (!this.root) return;
    await fsp.mkdir(path.join(this.root, GUIDANCE), { recursive: true });
  }

  async _walk(dir, rel, out) {
    let ents;
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const d of ents) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) await this._walk(path.join(dir, d.name), r, out);
      else if (d.isFile() && TYPES.test(d.name)) out.push(r);
    }
  }

  async _load(rel, st) {
    const file = path.join(this.root, ...rel.split('/'));
    const ext = path.extname(rel).toLowerCase();
    let title = '';
    let text = '';
    if (ext === '.epub') {
      ({ title, text } = epubToText(await fsp.readFile(file)));
    } else {
      const raw = await fsp.readFile(file, 'utf8');
      if (/\.(html?|xhtml)$/.test(ext)) ({ title, text } = htmlToText(raw));
      else text = raw.replace(/\r\n/g, '\n');
    }
    if (!title) title = (/^#\s+(.+)$/m.exec(text) || [])[1] || path.basename(rel, ext);
    const shelf = rel.split('/')[0].toLowerCase() === GUIDANCE.toLowerCase() ? 'guidance' : 'reference';
    const chunks = chunk(text);
    return {
      rel, title: title.trim().slice(0, 200), shelf, size: st.size, mtime: st.mtimeMs, text,
      chunks, words: text.split(/\s+/).filter(Boolean).length,
    };
  }

  /** Bring the index up to date with the folder (only changed files are re-read). */
  refresh() {
    if (!this.dirty) return Promise.resolve();
    if (this.building) return this.building;
    this.building = (async () => {
      this.dirty = false;
      const rels = [];
      if (this.root) await this._walk(this.root, '', rels);
      const next = new Map();
      for (const rel of rels) {
        let st;
        try { st = await fsp.stat(path.join(this.root, ...rel.split('/'))); } catch { continue; }
        if (st.size > MAX_FILE) continue;
        const old = this.docs.get(rel);
        if (old && old.size === st.size && old.mtime === st.mtimeMs) { next.set(rel, old); continue; }
        try { next.set(rel, await this._load(rel, st)); } catch (e) {
          next.set(rel, { rel, title: path.basename(rel), shelf: 'reference', size: st.size, mtime: st.mtimeMs, text: '', chunks: [], words: 0, error: e.message });
        }
      }
      this.docs = next;
      this.chunks = [];
      this.df = new Map();
      let total = 0;
      for (const d of this.docs.values()) {
        d.chunks.forEach((c, i) => {
          const tf = new Map();
          for (const w of words(`${c.heading} ${c.text}`)) tf.set(w, (tf.get(w) || 0) + 1);
          const len = [...tf.values()].reduce((a, b) => a + b, 0) || 1;
          total += len;
          for (const w of tf.keys()) this.df.set(w, (this.df.get(w) || 0) + 1);
          this.chunks.push({ doc: d, i, tf, len });
        });
      }
      this.avgLen = this.chunks.length ? total / this.chunks.length : 1;
    })().finally(() => { this.building = null; });
    return this.building;
  }

  async list() {
    await this.refresh();
    return [...this.docs.values()].sort((a, b) => (a.shelf === b.shelf ? a.rel.localeCompare(b.rel) : a.shelf === 'guidance' ? -1 : 1))
      .map((d) => ({
        rel: d.rel, title: d.title, shelf: d.shelf, size: d.size, words: d.words, sections: d.chunks.length, error: d.error || '',
        headings: [...new Set(d.chunks.map((c) => c.heading.split(' › ').find((h) => h !== d.title) || '').filter(Boolean))].slice(0, 8),
      }));
  }

  async search(query, limit = 5) {
    await this.refresh();
    const q = [...new Set(words(String(query || '')))];
    if (!q.length) return [];
    const N = this.chunks.length;
    const k1 = 1.2;
    const b = 0.75;
    const scored = [];
    for (const c of this.chunks) {
      let score = 0;
      for (const w of q) {
        const f = c.tf.get(w);
        if (!f) continue;
        const df = this.df.get(w) || 0;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * c.len) / this.avgLen));
      }
      if (score > 0) scored.push({ c, score: c.doc.shelf === 'guidance' ? score * 1.2 : score });
    }
    scored.sort((x, y) => y.score - x.score);
    return scored.slice(0, Math.max(1, Math.min(10, limit))).map(({ c, score }) => {
      const ch = c.doc.chunks[c.i];
      const heading = ch.heading.split(' › ').filter((h, k) => !(k === 0 && h === c.doc.title)).join(' › ');
      return { ref: `${c.doc.rel}#${c.i + 1}`, title: c.doc.title, heading, shelf: c.doc.shelf, score: Math.round(score * 100) / 100, snippet: snippet(ch.text, q) };
    });
  }

  /** A section by ref ("file#3"), or the start of a file; up to maxChars. */
  async read(ref, maxChars = 6000) {
    await this.refresh();
    const m = /^(.*?)(?:#(\d+))?$/.exec(String(ref || '').trim());
    const d = this.docs.get(m[1]) || [...this.docs.values()].find((x) => x.rel.toLowerCase() === m[1].toLowerCase() || x.title.toLowerCase() === m[1].toLowerCase());
    if (!d) throw new Error(`No library file "${m[1]}". Use library_list or library_search for refs.`);
    let i = m[2] ? Number(m[2]) - 1 : 0;
    if (i < 0 || i >= d.chunks.length) throw new Error(`${d.rel} has sections 1 to ${d.chunks.length}`);
    let out = '';
    const start = i;
    while (i < d.chunks.length && (out.length === 0 || out.length + d.chunks[i].text.length < maxChars)) {
      const c = d.chunks[i];
      out += `${out ? '\n\n' : ''}[${d.rel}#${i + 1}${c.heading ? ` · ${c.heading}` : ''}]\n${c.text}`;
      i++;
    }
    if (out.length > maxChars) out = `${out.slice(0, maxChars)}…`;
    return { title: d.title, shelf: d.shelf, from: start + 1, to: i, of: d.chunks.length, text: out, next: i < d.chunks.length ? `${d.rel}#${i + 1}` : '' };
  }

  async guidance(maxChars = 20000) {
    await this.refresh();
    const docs = [...this.docs.values()].filter((d) => d.shelf === 'guidance').sort((a, b) => a.rel.localeCompare(b.rel));
    let out = '';
    for (const d of docs) out += `${out ? '\n\n' : ''}=== ${d.rel} ===\n${d.text}`;
    return { files: docs.map((d) => d.rel), text: out.length > maxChars ? `${out.slice(0, maxChars)}…` : out };
  }

  /** Save an approved proposal as a Markdown file; returns its path inside Library. */
  async addMarkdown(title, body, source) {
    await this.ensureFolders();
    const safe = String(title).replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[. ]+$/, '') || 'Untitled';
    let name = `${safe}.md`;
    for (let n = 2; fs.existsSync(path.join(this.root, name)); n++) name = `${safe} (${n}).md`;
    const text = `# ${title}\n\n${source ? `Source: ${source}\n\n` : ''}${body || ''}\n`;
    await fsp.writeFile(path.join(this.root, name), text);
    this.dirty = true;
    return `${DIR}/${name}`;
  }
}

function snippet(text, q) {
  const lower = text.toLowerCase();
  let at = -1;
  for (const w of q) { const i = lower.indexOf(w); if (i >= 0 && (at < 0 || i < at)) at = i; }
  const start = Math.max(0, at - 120);
  const s = text.slice(start, start + 320).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${s}${start + 320 < text.length ? '…' : ''}`;
}

module.exports = { Library, isRule, htmlToText, epubToText, chunk, readZip, LIBRARY_DIR: DIR, GUIDANCE_DIR: GUIDANCE };
