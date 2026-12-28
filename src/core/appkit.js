'use strict';
// Puts a Workshop app's page together: Yinsi's kit first, then the app itself.
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'apps');
const read = (f) => fs.readFileSync(path.join(DIR, f), 'utf8');

/** One of Yinsi's own apps, with the files next to it that it names put inside: an app is a single page. */
const load = (file) => read(file).replace(/<script src="([a-z-]+\.js)"><\/script>/g, (_, f) => `<script>\n${read(f)}</script>`);

const BUILTINS = [
  { id: 'chess', name: 'Chess', kind: 'game', about: 'Live, or a move whenever you like. Against each other, your AI or the computer.', load: () => load('chess.html') },
  { id: 'puzzle', name: 'Daily puzzle', kind: 'game', about: 'One new puzzle a day, the same for both of you.', load: () => load('puzzle.html') },
  { id: 'hockey', name: 'Air hockey', kind: 'game', about: 'Fast and live. First to seven.', load: () => load('hockey.html') },
  { id: 'arena', name: 'AI Arena', kind: 'game', about: 'Your AI competes: chess, code, words and debate. You coach.', load: () => load('arena.html') },
];

function buildPage(page, info) {
  const json = JSON.stringify(info).replace(/[<\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  // Browsers put this in the head and carry on with the app's own head and body.
  return `<!doctype html><meta charset="utf-8"><style>${read('../ui/themes.css')}${read('kit.css')}</style><script>window.yinsiInfo = ${json};</script><script>${read('kit.js')}</script>\n${page}`;
}

/** Lines of ours before the app's own first one: what the browser calls line 160 may be line 9 of the app. */
let before = 0;
const linesBefore = () => before || (before = buildPage('', {}).split('\n').length - 1);

const guide = () => read('guide.md');

module.exports = { BUILTINS, buildPage, linesBefore, guide };
