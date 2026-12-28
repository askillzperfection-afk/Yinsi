'use strict';
// The files for the download page (scripts/release.js), used as people use
// them: unpacked or installed, started, closed.
//   node test/download-run.js        for the system this runs on
// On Linux it installs the .deb and removes it again, so it needs sudo. On
// Windows it does the same with the setup file, unless Yinsi App is installed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');
const { port } = require('./ports');

const from = path.join(__dirname, '..', 'dist', 'release');
const file = (end) => { const f = fs.readdirSync(from).find((x) => x.endsWith(end)); if (!f) throw new Error(`No ${end} in dist/release: run node scripts/release.js first.`); return path.join(from, f); };
const run = (program, args) => execFileSync(program, args, { stdio: ['ignore', 'ignore', 'inherit'] });
const start = (program) => { if (spawnSync(process.execPath, [path.join(__dirname, 'built-run.js'), program], { stdio: 'inherit' }).status) process.exitCode = 1; };
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** The setup file: installed, started, installed again and removed while Yinsi is open. */
async function setup() {
  const at = path.join(process.env.LOCALAPPDATA, 'Programs', 'Yinsi App');
  const link = path.join(process.env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Yinsi App.lnk');
  const entry = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{AEB08560-5D07-413F-BFEF-F8984DBE82BE}_is1';
  const listed = () => spawnSync('reg', ['query', entry], { stdio: 'ignore' }).status === 0;
  const there = () => fs.existsSync(at) || fs.existsSync(link) || listed();
  if (there()) { console.log('SKIP  the setup file: Yinsi App is installed here, and stays as it is'); return; }
  const quiet = ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'];
  const remover = path.join(at, 'unins000.exe');
  // Folders of its own, and no internet.
  const data = path.join(dir, 'data');
  fs.mkdirSync(path.join(data, 'yinsi'), { recursive: true });
  fs.writeFileSync(path.join(data, 'yinsi', 'config.json'), JSON.stringify({
    name: 'Test', listenHost: '127.0.0.1', listenPort: port(42001), udpPort: port(42002), agentPort: port(42003), internetEnabled: false,
    sharedRoot: path.join(dir, 'shared'), downloadsDir: path.join(dir, 'downloads'),
  }));
  const env = { ...process.env, YINSI_USERDATA: data, CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), CODEX_HOME: path.join(dir, 'codex') };
  /** Does something to an open Yinsi. It has to close by itself, with its last things written down. */
  const whileOpen = async (what, program, args) => {
    const open = spawn(path.join(at, 'YinsiApp.exe'), [], { stdio: 'ignore', env });
    const closed = new Promise((r) => { open.on('exit', r); });
    try {
      await wait(6000);
      const since = Date.now();
      execFileSync(program, args, { stdio: 'ignore', env });
      if (await Promise.race([closed, wait(5000).then(() => 'open')]) !== 0) throw new Error(`${what} didn't close the open Yinsi`);
      const apps = path.join(data, 'yinsi', 'workshop', 'apps.json.enc'); // it writes this when it closes
      if (!fs.existsSync(apps) || fs.statSync(apps).mtimeMs < since) throw new Error(`${what} cut the open Yinsi off`);
    } finally { open.kill(); }
  };
  try {
    run(file('-setup.exe'), quiet);
    if (!fs.existsSync(link) || !listed()) throw new Error('the setup file left Yinsi out of the start menu or the list of apps');
    start(path.join(at, 'YinsiApp.exe'));
    await whileOpen('a newer one', file('-setup.exe'), quiet);
    await whileOpen('removing it', remover, quiet);
  } finally { if (fs.existsSync(remover)) spawnSync(remover, quiet); }
  for (let i = 0; i < 40 && there(); i++) await wait(250); // it finishes by itself
  if (there()) throw new Error('removing it left something behind');
  console.log('PASS  the setup file installs, renews and removes Yinsi, also while it is open');
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-download-'));

(async () => {
  try {
    if (process.platform === 'win32') {
      run('powershell', ['-NoProfile', '-Command', `$ProgressPreference='SilentlyContinue'; Expand-Archive -LiteralPath '${file('.zip')}' -DestinationPath '${dir}'`]); // as Explorer does
      start(path.join(dir, 'Yinsi', 'YinsiApp.exe'));
      await setup();
    } else if (process.platform === 'darwin') {
      const disk = path.join(dir, 'disk');
      run('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', disk, file('.dmg')]);
      try { run('ditto', [path.join(disk, 'Yinsi App.app'), path.join(dir, 'Yinsi App.app')]); } finally { run('hdiutil', ['detach', '-force', disk]); }
      start(path.join(dir, 'Yinsi App.app', 'Contents', 'MacOS', 'YinsiApp'));
    } else {
      run('tar', ['-xzf', file('.tar.gz'), '-C', dir]);
      if (!(fs.statSync(path.join(dir, 'Yinsi', 'YinsiApp')).mode & 0o100)) throw new Error('the unpacked app can\'t be started');
      run('sudo', ['apt-get', 'install', '-y', '-qq', file('.deb')]);
      try { start('/opt/yinsi-app/YinsiApp'); } finally { run('sudo', ['apt-get', 'remove', '-y', '-qq', 'yinsi-app']); }
      if (fs.existsSync('/opt/yinsi-app')) throw new Error('removing it left something behind');
    }
  } catch (e) { console.error(`FAIL  the download: ${e.message}`); process.exitCode = 1; } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
})();
