'use strict';
// Makes the files for the download page, for the system this runs on:
//   node scripts/release.js        dist/release/Yinsi-windows-x64-setup.exe and so on
// The names carry no version, so a link to the newest one always stays the same.
// .github/workflows/release.yml runs it on all systems when a version is tagged.
// On Windows it needs Inno Setup 6 (https://jrsoftware.org), which GitHub's
// computers have. YINSI_ISCC names its ISCC.exe if it is in an unusual place.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { options } = require('./build');
const { version, homepage } = require('../package.json');

const OUT = path.resolve(__dirname, '..', 'dist', 'release');
const run = (program, args) => execFileSync(program, args, { stdio: ['ignore', 'ignore', 'inherit'] });

/** The built app under the name people see, in a folder of its own. */
function lay(app, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-release-'));
  fs.cpSync(app, path.join(dir, name), { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  return dir;
}

/** The program that makes the setup file. */
function iscc() {
  const program = process.env.YINSI_ISCC || path.join(process.env['ProgramFiles(x86)'] || '', 'Inno Setup 6', 'ISCC.exe');
  if (!fs.existsSync(program)) throw new Error('The setup file for Windows needs Inno Setup 6: https://jrsoftware.org/isdl.php');
  return program;
}

const make = {
  /** A setup file, and one folder in a zip for who doesn't want to install. */
  win32(app, arch) {
    const name = `Yinsi-windows-${arch}-setup`;
    const given = { Version: version, From: app, Out: OUT, Name: name, Icon: options(process.platform, arch).icon, Page: homepage };
    run(iscc(), ['/Qp', ...Object.entries(given).map(([k, v]) => `/D${k}=${v}`), path.join(__dirname, 'setup.iss')]);
    const dir = lay(app, 'Yinsi');
    const file = path.join(OUT, `Yinsi-windows-${arch}.zip`);
    // The zip program that is part of Windows.
    try { run(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-a', '-c', '-f', file, '-C', dir, 'Yinsi']); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    return [path.join(OUT, `${name}.exe`), file];
  },
  /** The usual window: drag Yinsi onto Applications. */
  darwin(app, arch) {
    const dir = lay(path.join(app, 'YinsiApp.app'), 'Yinsi App.app');
    const file = path.join(OUT, `Yinsi-mac-${arch === 'arm64' ? 'apple-silicon' : 'intel'}.dmg`);
    try {
      run('codesign', ['--verify', '--deep', '--strict', path.join(dir, 'Yinsi App.app')]); // a broken signature would say "damaged"
      fs.symlinkSync('/Applications', path.join(dir, 'Applications'));
      run('hdiutil', ['create', '-volname', 'Yinsi', '-srcfolder', dir, '-format', 'UDZO', '-ov', file]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    return [file];
  },
  async linux(app, arch) {
    const deb = path.join(OUT, `Yinsi-linux-${arch}.deb`);
    fs.renameSync(await require('./deb').make(arch), deb);
    const dir = lay(app, 'Yinsi');
    const tar = path.join(OUT, `Yinsi-linux-${arch}.tar.gz`);
    try { run('tar', ['--owner=0', '--group=0', '-czf', tar, '-C', dir, 'Yinsi']); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    return [deb, tar];
  },
};

(async () => {
  const { platform, arch } = process;
  if (!make[platform]) throw new Error(`There is no download for ${platform}.`);
  if (platform === 'win32') iscc(); // before anything is made
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const { packager } = require('@electron/packager');
  const [app] = await packager(options(platform, arch));
  for (const f of await make[platform](app, arch)) console.log(`Made: ${path.relative(process.cwd(), f)} (${(fs.statSync(f).size / 1e6).toFixed(0)} MB)`);
})().catch((e) => { console.error(e.message); process.exit(1); });
