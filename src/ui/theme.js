'use strict';
// Which colours Yinsi wears. themes.css holds them; the name on the page picks one.
// This runs before anything is drawn, so Yinsi opens in the right colours.
document.documentElement.dataset.theme = new URLSearchParams(location.search).get('theme') || 'silver';

// Which system this is, for the few things that look or are called different there.
const SYSTEM = new URLSearchParams(location.search).get('os') || 'win32';
document.documentElement.dataset.os = SYSTEM;
/** A text written for Windows, in the words of this system. */
function ownWords(text) {
  if (SYSTEM === 'win32') return text;
  const mac = SYSTEM === 'darwin';
  return text.replace('File Explorer', mac ? 'Finder' : 'your files').replace('In Explorer', mac ? 'In Finder' : 'In its folder')
    .replace('Windows default', 'System default').replace('Ctrl+', mac ? '⌘' : 'Ctrl+');
}

/** Change the colours here and in the small windows. The main program does its own part: window buttons, border, apps. */
function wearTheme(id) {
  const now = document.documentElement.dataset;
  if (!id || now.theme === id) return;
  now.theme = id;
  for (const w of [preview && preview.win, pop.win]) if (w && !w.closed) w.document.documentElement.dataset.theme = id;
}
