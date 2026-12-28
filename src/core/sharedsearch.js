'use strict';
// Search in the shared folder: names first, then what's inside text files.
// Every word must appear; reading stops after a few seconds, so a huge folder
// gives the hits found so far rather than none.

const fsp = require('fs').promises;
const { keyOf } = require('./names');

const TEXT = /\.(txt|md|markdown|csv|tsv|json|jsonc|xml|ya?ml|toml|ini|cfg|conf|log|html?|css|scss|less|js|mjs|cjs|ts|tsx|jsx|vue|svelte|py|rb|php|java|kt|c|h|cc|cpp|hpp|cs|go|rs|swift|lua|r|sql|sh|bash|ps1|bat|cmd|tex|srt|vtt|env|gitignore|diff|patch)$/i;
const MOST = 200;
const MOST_TIME = 3000;
const BIGGEST = 2 * 1024 * 1024;

const isText = (name) => TEXT.test(name);

/** The line around a hit, with where the hit is in it. */
function lineAt(text, at, len) {
  const start = Math.max(text.lastIndexOf('\n', at - 1) + 1, at - 60);
  let end = text.indexOf('\n', at);
  if (end < 0) end = text.length;
  end = Math.min(end, at + len + 120);
  const raw = text.slice(start, end);
  const lead = raw.length - raw.trimStart().length;
  let n = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < at; i = text.indexOf('\n', i + 1)) n++;
  return { line: raw.trim(), from: at - start - lead, len, n };
}

async function search(shared, q) {
  const words = keyOf(q).split(/\s+/).filter(Boolean).slice(0, 8);
  if (!words.length) return { hits: [], more: false };
  const names = [];
  const inside = [];
  for (const e of shared.index.values()) {
    if (e.deleted) continue;
    const low = keyOf(e.rel);
    const name = low.slice(low.lastIndexOf('/') + 1);
    const base = { rel: e.rel, name: e.rel.split('/').pop(), dir: !!e.dir, size: e.size || 0, mtime: e.mtime || e.changedAt };
    if (words.every((w) => low.includes(w)) && words.some((w) => name.includes(w))) names.push({ ...base, first: name.startsWith(words[0]) });
    else if (!e.dir && e.size <= BIGGEST && isText(name)) inside.push(base);
  }
  names.sort((a, b) => (b.first - a.first) || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel));
  const hits = names.slice(0, MOST);
  const end = Date.now() + MOST_TIME;
  let cutOff = names.length > MOST;
  inside.sort((a, b) => b.mtime - a.mtime);
  const found = [];
  let next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < inside.length && hits.length + found.length < MOST) {
      if (Date.now() > end) { cutOff = true; return; }
      const f = inside[next++];
      const text = await fsp.readFile(shared.abs(f.rel), 'utf8').catch(() => '');
      const low = text.toLowerCase();
      if (!words.every((w) => low.includes(w))) continue;
      const whole = low.indexOf(words.join(' '));
      const at = whole >= 0 ? whole : low.indexOf(words[0]);
      found.push({ ...f, text: lineAt(text, at, whole >= 0 ? words.join(' ').length : words[0].length) });
    }
    if (next < inside.length) cutOff = true;
  }));
  found.sort((a, b) => b.mtime - a.mtime);
  return { hits: [...hits, ...found].slice(0, MOST), more: cutOff };
}

module.exports = { search, isText };
