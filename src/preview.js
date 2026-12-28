'use strict';
// Previews of shared files. The page can't read the disk: it asks for one file
// and gets either its text, or an address (yinsi-file://…) that serves just
// that file, for the picture, sound, video or PDF viewer in the page. An
// address stops working when a few newer ones have been handed out.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { FILE_SCHEME } = require('./sealed'); // registered there, together with the apps' scheme
const { isText } = require('./core/sharedsearch');

const TYPES = {
  picture: { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', ico: 'image/x-icon', svg: 'image/svg+xml' },
  video: { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/mp4' },
  sound: { mp3: 'audio/mpeg', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac' },
  pdf: { pdf: 'application/pdf' },
};
const TEXT_MOST = 256 * 1024;
const PICTURE_MOST = 80 * 1024 * 1024;
const KEEP = 6;

const open = new Map(); // token -> { file, type }

async function preview(file, name) {
  const st = await fsp.stat(file);
  if (!st.isFile()) throw new Error('Not a file');
  const ext = path.extname(name).slice(1).toLowerCase();
  const out = { size: st.size, mtime: st.mtimeMs };
  const kind = Object.keys(TYPES).find((k) => TYPES[k][ext]);
  if (kind && st.size && !(kind === 'picture' && st.size > PICTURE_MOST)) {
    const token = crypto.randomUUID();
    open.set(token, { file, type: TYPES[kind][ext] });
    for (const old of open.keys()) { if (open.size <= KEEP) break; open.delete(old); }
    return { ...out, kind, url: `${FILE_SCHEME}://file/${token}` };
  }
  if (!isText(name) && ext) return { ...out, kind: '' };
  const fd = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(TEXT_MOST, st.size));
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    const data = buf.subarray(0, bytesRead);
    if (data.length > 1 && data[0] === 0xff && data[1] === 0xfe) return { ...out, kind: 'text', text: data.toString('utf16le', 2), cut: st.size > bytesRead };
    if (data.includes(0)) return { ...out, kind: '' }; // not text after all
    return { ...out, kind: 'text', text: data.toString('utf8').replace(/^\uFEFF/, ''), cut: st.size > bytesRead };
  } finally { await fd.close(); }
}

async function serve(req) {
  const f = open.get(new URL(req.url).pathname.slice(1));
  const st = f && req.method === 'GET' ? await fsp.stat(f.file).catch(() => null) : null;
  if (!st) return new Response('', { status: 404 });
  const headers = { 'Content-Type': f.type, 'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };
  let start = 0;
  let end = st.size - 1;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(end, Number(m[2])); } else start = Math.max(0, st.size - Number(m[2]));
    if (start > end) return new Response('', { status: 416, headers: { 'Content-Range': `bytes */${st.size}` } });
    headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['Content-Length'] = String(end - start + 1);
  const stream = fs.createReadStream(f.file, { start, end });
  stream.on('error', () => {}); // the viewer went away, or the file did
  return new Response(Readable.toWeb(stream), { status: m ? 206 : 200, headers });
}

module.exports = { preview, serve, FILE_SCHEME };
