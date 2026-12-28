#!/usr/bin/env node
'use strict';
// What "npx yinsi-app" runs. Opens Yinsi in a window of its own and gives the
// terminal back; "npx yinsi-app terminal" is Yinsi without a window.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const RELEASE = require('./release.json');
const { version } = require('../package.json');

const HELP = `Yinsi: two people and their coding agents, connected directly.

  yinsi-app             open Yinsi
  yinsi-app terminal    Yinsi without a window, for servers and terminals
  yinsi-app --version`;
const EARLY = 3000; // an app that can't start has closed by then

/** What to say when the window can't open, from what the app said. */
function reason(said) {
  if (/sandbox/i.test(said) && process.platform === 'linux') return 'This Linux doesn\'t let programs from npm close off their pages, which Yinsi needs to be safe. On Ubuntu, Debian and relatives, install the .deb from the download page instead. Without a window it works here too: yinsi-app terminal';
  if (/error while loading shared libraries: (\S+?):/.test(said)) return `This computer lacks something a window needs: ${/libraries: (\S+?):/.exec(said)[1]}. The .deb from the download page brings what it needs. Without a window it works here too: yinsi-app terminal`;
  return `Yinsi closed right after it started.\n${said.trim().split('\n').slice(-8).join('\n')}`;
}

async function open(args) {
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) throw new Error('There is no screen here to open a window on. Without one: yinsi-app terminal');
  const engine = path.dirname(require.resolve('electron/package.json'));
  if (!process.env.ELECTRON_OVERRIDE_DIST_PATH && !fs.existsSync(path.join(engine, 'path.txt'))) console.log('The first start fetches what Yinsi runs on (Electron, over 100 MB). Only once.');
  const program = require('electron'); // fetches it if it isn't there, and checks what came
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; // set in the terminals of some editors
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-start-'));
  const log = path.join(dir, 'said');
  const fd = fs.openSync(log, 'w');
  try {
    // On its own, so it stays open when this terminal closes.
    const app = spawn(program, [path.join(__dirname, '..'), ...args], { env, detached: true, stdio: ['ignore', 'ignore', fd] });
    const code = await new Promise((resolve, reject) => {
      app.on('error', reject);
      app.on('exit', (c, signal) => resolve(signal || c));
      setTimeout(resolve, EARLY, 0);
    });
    app.unref();
    if (code) throw new Error(reason(fs.readFileSync(log, 'utf8')));
  } finally {
    fs.closeSync(fd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log('Yinsi is open in its own window. You can close this terminal.');
}

async function main() {
  const [first, ...rest] = process.argv.slice(2);
  if (first === 'terminal') return require('./terminal').start(rest);
  if (first === '--version') return console.log(`Yinsi ${version}, release ${RELEASE.number} (${RELEASE.date})`);
  if (first && !first.startsWith('--')) { console.log(HELP); process.exitCode = 1; return; }
  if (first === '--help') return console.log(HELP);
  await open(process.argv.slice(2));
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { reason };
