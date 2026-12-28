'use strict';
// Works out the colours of every theme and writes src/ui/themes.css and
// src/core/themes.json. Run it after changing a theme: node scripts/make-themes.js
//
// Silver is Yinsi's own look: its greys are written down as they are. The number in
// a name only says where it stands between dark and light; the grey itself is softer
// (nothing near black, no pure white text), so that it is easy on the eyes for hours.
// A theme is the same greys, just as light, with some of its hue in them: a little
// in the dark ones and in text, more in the accents.
const fs = require('fs');
const path = require('path');

const THEMES = [
  { id: 'silver', name: 'Silver' },
  { id: 'midnight', name: 'Midnight', hue: 257, tint: 0.062 },
  { id: 'pine', name: 'Pine', hue: 160, tint: 0.05 },
  { id: 'plum', name: 'Plum', hue: 306, tint: 0.058 },
  { id: 'rose', name: 'Rose', hue: 10, tint: 0.056 },
  { id: 'sand', name: 'Sand', hue: 64, tint: 0.05 },
];

// name, colour in Silver, how much of the tint it takes, [how light instead (0 to 1)]
const COLOURS = [
  ['tone-255', [255, 255, 255], 0.35, 0.975], ['tone-250', [250, 250, 250], 0.55, 0.955], ['tone-244', [232, 232, 234], 0.22],
  ['tone-228', [224, 224, 227], 0.8], ['tone-212', [212, 212, 216], 0.8], ['tone-201', [201, 201, 207], 0.9], ['tone-161', [187, 187, 192], 0.55],
  ['tone-119', [158, 158, 165], 0.9], ['tone-113', [152, 152, 158], 0.55], ['tone-107', [146, 146, 152], 0.6], ['tone-82', [130, 130, 137], 0.6],
  ['tone-80', [106, 106, 111], 0.6], ['tone-74', [98, 98, 103], 0.6], ['tone-63', [88, 88, 93], 0.55], ['tone-60', [84, 84, 89], 0.5], ['tone-51', [74, 74, 79], 0.5],
  ['tone-44', [69, 69, 73], 0.45], ['tone-40', [65, 65, 69], 0.45], ['tone-39', [64, 64, 68], 0.45], ['tone-36', [62, 62, 66], 0.45], ['tone-34', [60, 60, 64], 0.45],
  ['tone-35', [61, 61, 65], 0.45], ['tone-28', [56, 56, 60], 0.4], ['tone-24', [50, 50, 53], 0.4], ['tone-23', [48, 48, 51], 0.4], ['tone-22', [47, 47, 50], 0.4], ['tone-20', [45, 45, 48], 0.4], ['tone-18', [43, 43, 46], 0.38],
  ['tone-19', [44, 44, 47], 0.38], ['tone-17', [41, 41, 44], 0.38], ['tone-16', [40, 40, 43], 0.36], ['tone-11', [35, 35, 37], 0.34], ['tone-10', [33, 33, 35], 0.32], ['tone-9', [32, 32, 34], 0.32],
  ['tone-8', [31, 31, 33], 0.3], ['tone-6', [28, 28, 30], 0.3], ['tone-4', [20, 20, 22], 0.26],
  ['accent-1', [250, 250, 250], 0.55, 0.955], ['accent-2', [228, 228, 231], 1.05, 0.885], ['accent-3', [161, 161, 170], 1.5],
  ['glow-1', [212, 212, 216], 2.1, 0.66], ['glow-2', [161, 161, 170], 2.1, 0.58],
];

const lin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const gam = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
/** How light a colour looks (the L of OKLCH). */
function lightness([r, g, b]) {
  const [x, y, z] = [r, g, b].map((v) => lin(v / 255));
  const l = Math.cbrt(0.4122214708 * x + 0.5363325363 * y + 0.0514459929 * z);
  const m = Math.cbrt(0.2119034982 * x + 0.6806995451 * y + 0.1073969566 * z);
  const s = Math.cbrt(0.0883024619 * x + 0.2817188376 * y + 0.6299787005 * z);
  return 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
}
/** OKLCH to red, green and blue, with less colour where a screen can't show it. */
function rgb(L, C, hue) {
  for (let c = C; ; c -= 0.001) {
    const a = Math.max(0, c) * Math.cos((hue * Math.PI) / 180);
    const b = Math.max(0, c) * Math.sin((hue * Math.PI) / 180);
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const out = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
    if (c <= 0 || out.every((v) => v >= -0.0005 && v <= 1.0005)) return out.map((v) => Math.round(gam(Math.min(1, Math.max(0, v))) * 255));
  }
}

const colours = (t) => Object.fromEntries(COLOURS.map(([name, grey, share, light]) => [name, t.hue === undefined ? grey : rgb(light || lightness(grey), t.tint * share, t.hue)]));
const hex = (c) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;

const css = ['/* Made by scripts/make-themes.js: change the themes there, not here. */'];
const list = {};
for (const t of THEMES) {
  const c = colours(t);
  const vars = Object.entries(c).map(([k, v]) => `--${k}: ${v.join(', ')};`);
  const lines = [];
  while (vars.length) lines.push(`  ${vars.splice(0, 6).join(' ')}`);
  css.push(`${t.id === 'silver' ? ':root, ' : ''}[data-theme=${t.id}] {\n${lines.join('\n')}\n}`);
  // What the main program needs before there is a page: the window's back and its buttons.
  list[t.id] = { name: t.name, back: hex(c['tone-9']), buttons: hex(c['tone-212']) };
}
fs.writeFileSync(path.join(__dirname, '..', 'src', 'ui', 'themes.css'), `${css.join('\n')}\n`);
fs.writeFileSync(path.join(__dirname, '..', 'src', 'core', 'themes.json'), `${JSON.stringify(list, null, 2)}\n`);
