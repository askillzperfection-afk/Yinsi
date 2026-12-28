'use strict';
// Makes the icon files of every system from src/ui/logo.js. Only needed after the
// drawing there has changed:
//   npx electron scripts/icons.js
// assets/icon.ico (Windows), icon.icns (Mac), src/icon.png (the window; the Linux
// package draws its own)
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');
const { tile } = require('../src/ui/logo');

const ROOT = path.join(__dirname, '..');
const ICO = [16, 20, 24, 32, 40, 48, 64, 128, 256];
const ICNS = [['ic11', 32], ['ic12', 64], ['ic07', 128], ['ic13', 256], ['ic08', 256], ['ic14', 512], ['ic09', 512], ['ic10', 1024]];

/** Bare pixels, upside down and with a mask below, as in the first Windows icons: not every program reads small PNGs. */
function bmp(size, rgba) {
  const head = Buffer.alloc(40);
  head.writeUInt32LE(40, 0);
  head.writeInt32LE(size, 4);
  head.writeInt32LE(size * 2, 8);
  head.writeUInt16LE(1, 12);
  head.writeUInt16LE(32, 14);
  const line = Math.ceil(size / 32) * 4;
  const body = Buffer.alloc(size * size * 4);
  const mask = Buffer.alloc(line * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const from = ((size - 1 - y) * size + x) * 4;
    const to = (y * size + x) * 4;
    body[to] = rgba[from + 2]; body[to + 1] = rgba[from + 1]; body[to + 2] = rgba[from]; body[to + 3] = rgba[from + 3];
    if (!rgba[from + 3]) mask[y * line + (x >> 3)] |= 0x80 >> (x & 7);
  }
  return Buffer.concat([head, body, mask]);
}

/** Pictures of several sizes in one file, as Windows wants them. */
function ico(pics) {
  const head = Buffer.alloc(6 + 16 * pics.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(pics.length, 4);
  let at = head.length;
  pics.forEach(({ size, data }, i) => {
    const e = 6 + 16 * i;
    head[e] = size % 256; // 0 stands for 256
    head[e + 1] = size % 256;
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8);
    head.writeUInt32LE(at, e + 12);
    at += data.length;
  });
  return Buffer.concat([head, ...pics.map((p) => p.data)]);
}

/** The same for a Mac. */
function icns(pics) {
  const part = (type, data) => { const h = Buffer.alloc(8); h.write(type, 0, 'latin1'); h.writeUInt32BE(data.length + 8, 4); return Buffer.concat([h, data]); };
  return part('icns', Buffer.concat(pics.map(({ type, png }) => part(type, png))));
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  await win.loadURL('data:text/html,<meta charset=utf-8>');
  const draw = async (size, how, bare) => {
    const src = `data:image/svg+xml;base64,${Buffer.from(tile(how).replace(/width="128" height="128"/, `width="${size}" height="${size}"`)).toString('base64')}`;
    const got = await win.webContents.executeJavaScript(`(async () => { const i = new Image(); i.src = ${JSON.stringify(src)}; await i.decode(); const c = document.createElement('canvas'); c.width = c.height = ${size}; const g = c.getContext('2d'); g.drawImage(i, 0, 0, ${size}, ${size}); return ${bare ? `Array.from(g.getImageData(0, 0, ${size}, ${size}).data)` : `c.toDataURL('image/png')`}; })()`);
    return bare ? Buffer.from(got) : Buffer.from(got.split(',')[1], 'base64');
  };
  const out = path.join(ROOT, 'assets');
  fs.mkdirSync(out, { recursive: true });
  const windows = [];
  for (const size of ICO) windows.push({ size, data: size < 256 ? bmp(size, await draw(size, { tiny: size <= 24 }, true)) : await draw(size) });
  fs.writeFileSync(path.join(out, 'icon.ico'), ico(windows));
  const mac = [];
  for (const [type, size] of ICNS) mac.push({ type, png: await draw(size, { margin: 9 }) });
  fs.writeFileSync(path.join(out, 'icon.icns'), icns(mac));
  fs.writeFileSync(path.join(ROOT, 'src', 'icon.png'), await draw(256));
  console.log('Made the icons.');
  app.exit(0);
}).catch((e) => { console.error(e); app.exit(1); });
