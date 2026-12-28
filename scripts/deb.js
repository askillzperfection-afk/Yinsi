'use strict';
// Makes an installer for Ubuntu, Debian and their relatives, on such a system:
//   node scripts/deb.js            dist/yinsi-app_0.1.0-1_amd64.deb
//   sudo apt install ./dist/yinsi-app_0.1.0-1_amd64.deb
// Installed, the app gets what a folder you unpacked can't have on newer
// Ubuntus: permission for the sandbox that Chromium keeps web pages in.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { version, description, desktopName } = require('../package.json');
const RELEASE = require('../src/release.json');
const { options } = require('./build');
const { tile } = require('../src/ui/logo');

const NAME = desktopName.replace(/\.desktop$/, ''); // the desktop finds the entry of a running window by it
const HOME = `/opt/${NAME}`;
const ARCH = { x64: 'amd64', arm64: 'arm64' };

// The names before and after Debian's and Ubuntu's change to 64-bit times.
const NEEDS = ['libasound2t64 | libasound2', 'libatspi2.0-0t64 | libatspi2.0-0', 'libc6 (>= 2.25)', 'libgbm1', 'libgtk-3-0t64 | libgtk-3-0', 'libnotify4', 'libnss3', 'libsecret-1-0', 'libxss1', 'libxtst6', 'xdg-utils'];

/** Every file of the package but the app itself: [path, content, mode]. */
function files(arch, size) {
  const profile = `abi <abi/4.0>,
include <tunables/global>

# Allows everything, as without a profile. It is here because newer Ubuntus let
# only programs with one make the closed-off space Chromium keeps pages in.
profile ${NAME} ${HOME}/YinsiApp flags=(unconfined) {
  userns,
  include if exists <local/${NAME}>
}
`;
  return [
    ['DEBIAN/control', `Package: ${NAME}
Version: ${version}-${RELEASE.number}
Architecture: ${ARCH[arch]}
Maintainer: Alex C. <noreply@yinsi.invalid>
Installed-Size: ${size}
Depends: ${NEEDS.join(', ')}
Section: net
Priority: optional
Description: Private line between two people and their coding agents
 ${description}
`, 0o644],
    // The profile goes in only where the system understands it.
    ['DEBIAN/postinst', `#!/bin/sh
set -e
if [ "$1" = configure ] && command -v apparmor_parser >/dev/null 2>&1; then
  if apparmor_parser --skip-kernel-load --skip-cache ${HOME}/apparmor-profile >/dev/null 2>&1; then
    install -m 644 ${HOME}/apparmor-profile /etc/apparmor.d/${NAME}
    if [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" = Y ]; then apparmor_parser --replace --write-cache /etc/apparmor.d/${NAME} || true; fi
  fi
fi
`, 0o755],
    ['DEBIAN/postrm', `#!/bin/sh
set -e
if [ "$1" = remove ] || [ "$1" = purge ]; then
  if [ -f /etc/apparmor.d/${NAME} ]; then
    if [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" = Y ]; then apparmor_parser --remove /etc/apparmor.d/${NAME} >/dev/null 2>&1 || true; fi
    rm -f /etc/apparmor.d/${NAME}
  fi
fi
`, 0o755],
    [`${HOME}/apparmor-profile`, profile, 0o644],
    [`/usr/share/applications/${desktopName}`, `[Desktop Entry]
Type=Application
Name=Yinsi
Comment=A private line between two people and their coding agents
Exec=${HOME}/YinsiApp
Icon=${NAME}
Terminal=false
Categories=Network;InstantMessaging;
StartupWMClass=${NAME}
`, 0o644],
    [`/usr/share/icons/hicolor/scalable/apps/${NAME}.svg`, tile(), 0o644],
    [`/usr/share/doc/${NAME}/copyright`, fs.readFileSync(path.join(__dirname, '..', 'LICENSE'), 'utf8'), 0o644],
  ];
}

async function make(arch) {
  if (!ARCH[arch]) throw new Error(`No package for ${arch}.`);
  try { execFileSync('dpkg-deb', ['--version'], { stdio: 'ignore' }); } catch { throw new Error('This needs a system with dpkg: Ubuntu, Debian or a relative (WSL will do).'); }
  const { packager } = require('@electron/packager');
  process.umask(0o022); // nobody but root may change what is installed
  const [app] = await packager(options('linux', arch));
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-deb-'));
  try {
    fs.chmodSync(tree, 0o755);
    const home = path.join(tree, HOME);
    fs.mkdirSync(path.dirname(home), { recursive: true });
    fs.cpSync(app, home, { recursive: true, verbatimSymlinks: true });
    let size = 0;
    for (const d of fs.readdirSync(home, { recursive: true, withFileTypes: true })) {
      const f = path.join(d.parentPath, d.name);
      if (d.isSymbolicLink()) continue;
      const st = fs.statSync(f);
      size += st.size;
      fs.chmodSync(f, d.isDirectory() || st.mode & 0o100 ? 0o755 : 0o644);
    }
    fs.chmodSync(home, 0o755);
    fs.chmodSync(path.join(home, 'chrome-sandbox'), 0o4755); // the way in for systems without the other one
    for (const [name, content, mode] of files(arch, Math.ceil(size / 1024))) {
      const f = path.join(tree, name);
      fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o755 });
      fs.writeFileSync(f, content);
      fs.chmodSync(f, mode);
    }
    fs.mkdirSync(path.join(tree, 'usr', 'bin'), { mode: 0o755 });
    fs.symlinkSync(`${HOME}/YinsiApp`, path.join(tree, 'usr', 'bin', NAME));
    const deb = path.join(path.dirname(app), `${NAME}_${version}-${RELEASE.number}_${ARCH[arch]}.deb`);
    execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', tree, deb], { stdio: ['ignore', 'ignore', 'inherit'] });
    return deb;
  } finally { fs.rmSync(tree, { recursive: true, force: true }); }
}

module.exports = { files, make, NAME, HOME };

if (require.main === module) make(process.argv[2] || process.arch).then((deb) => console.log('Built:', deb), (e) => { console.error(e.message); process.exit(1); });
