'use strict';
// What each system does its own way: finding Claude Code, telling which program
// is at the other end of a connection, and which files are programs. The ways of
// the other systems are tried with what they would answer.
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const assert = require('assert');
const programs = require('../src/core/programs');
const files = require('../src/core/filetypes');
const claude = require('../src/core/claude-settings');
const { abilities, lockedWords } = require('../src/system');
const { Access } = require('../src/access');
const { options } = require('../scripts/build');
const deb = require('../scripts/deb');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-programs-test-'));
let failed = 0;
async function step(name, fn) {
  const t0 = Date.now();
  try { await fn(); console.log(`PASS  ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`); } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.stack}`); }
}
const make = (...p) => { const f = path.join(BASE, ...p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, ''); return f; };

(async () => {
  await step('What calls can do on each system, and what its app says when it asks', async () => {
    const can = (platform, release, env = {}) => { const a = abilities({ platform, release, env }); return [a.computerSound, a.hideFromCapture, a.ownPicker].map(Number).join(''); };
    assert.strictEqual(can('win32', '10.0.26300'), '111');
    assert.strictEqual(can('darwin', '23.1.0'), '001', 'macOS 14.1 has no sound yet');
    for (const r of ['23.2.0', '24.0.0', '25.3.0']) assert.strictEqual(can('darwin', r), '101', r);
    assert.strictEqual(can('linux', '6.8.0-45-generic', { XDG_SESSION_TYPE: 'x11' }), '001');
    assert.strictEqual(can('linux', '6.8.0-45-generic', { XDG_SESSION_TYPE: 'wayland' }), '000');
    assert.strictEqual(can('linux', '6.8.0-45-generic', { WAYLAND_DISPLAY: 'wayland-0' }), '000');
    const mac = options('darwin', 'arm64');
    for (const what of ['Microphone', 'Camera', 'AudioCapture']) assert(mac.extendInfo[`NS${what}UsageDescription`].startsWith('Yinsi '), what);
    assert(mac.osxSign && !options('win32').osxSign && !options('linux').extendInfo);
  });

  await step('The app carries no npm packages, and its code needs none', async () => {
    const src = path.join(__dirname, '..', 'src');
    const own = [...require('module').builtinModules, 'electron'];
    for (const f of fs.readdirSync(src, { recursive: true }).filter((x) => x.endsWith('.js'))) {
      for (const [, name] of fs.readFileSync(path.join(src, f), 'utf8').matchAll(/\brequire\('([^'./][^']*)'\)/g)) assert(own.includes(name.replace(/^node:/, '')), `${f} needs ${name}`);
    }
    for (const platform of ['win32', 'darwin', 'linux']) {
      const out = (p) => options(platform).ignore.some((r) => r.test(p));
      assert(out('/node_modules') && out('/node_modules/undici/index.js'), platform);
      for (const p of ['/package.json', '/src/main.js', '/src/start.js', '/src/ui/index.html', '/LICENSE', '/HANDBOOK.md']) assert(!out(p), p);
    }
  });

  await step('The icon files are there for every system, and whole', async () => {
    const fs = require('fs');
    const root = path.join(__dirname, '..');
    const png = (b, at = 0) => b.readUInt32BE(at) === 0x89504e47 && b.readUInt32BE(at + 16); // its width
    assert.strictEqual(png(fs.readFileSync(path.join(root, 'src', 'icon.png'))), 256);
    const ico = fs.readFileSync(options('win32').icon);
    const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => {
      const e = 6 + 16 * i;
      const at = ico.readUInt32LE(e + 12);
      const size = ico[e] || 256;
      assert.strictEqual(size < 256 ? ico.readUInt32LE(at) === 40 && ico.readInt32LE(at + 4) : png(ico, at), size, 'only the largest is a PNG');
      return size;
    });
    for (const s of [16, 24, 32, 48, 256]) assert(sizes.includes(s), `${s} pixels`);
    const icns = fs.readFileSync(options('darwin').icon);
    assert(icns.toString('latin1', 0, 4) === 'icns' && icns.readUInt32BE(4) === icns.length);
    const mac = [];
    for (let at = 8; at < icns.length; at += icns.readUInt32BE(at + 4)) mac.push(png(icns, at + 8));
    for (const s of [32, 128, 256, 512, 1024]) assert(mac.includes(s), `${s} pixels`);
  });

  await step('The Linux package says what it needs, and its scripts are sound', async () => {
    const all = new Map(deb.files('x64', 1234).map(([name, content, mode]) => [name, { content, mode }]));
    const control = all.get('DEBIAN/control').content;
    assert(/^Architecture: amd64$/m.test(control) && /^Installed-Size: 1234$/m.test(control) && /^Version: \d+\.\d+\.\d+-\d+$/m.test(control), control);
    assert(control.endsWith('\n') && !/\n\n|\r|undefined/.test(control), 'one block, as dpkg wants it');
    assert(all.get(`/usr/share/applications/${require('../package.json').desktopName}`).content.includes(`Exec=${deb.HOME}/YinsiApp\n`));
    assert(/^<svg .*M39 40C45 57.*<\/svg>\s*$/s.test(all.get(`/usr/share/icons/hicolor/scalable/apps/${deb.NAME}.svg`).content), 'the sign');
    for (const s of ['postinst', 'postrm']) {
      const { content, mode } = all.get(`DEBIAN/${s}`);
      assert(content.startsWith('#!/bin/sh\nset -e\n') && mode === 0o755, s);
      if (process.platform !== 'win32') require('child_process').execFileSync('sh', ['-n'], { input: content });
    }
    assert(all.get(`${deb.HOME}/apparmor-profile`).content.includes(`${deb.HOME}/YinsiApp flags=(unconfined)`));
  });

  await step('A Mac is asked only when needed, and an earlier no gets the card', async () => {
    const state = {};
    const did = [];
    let say = true;
    let sees = 'denied';
    const mac = new Access({ status: (k) => state[k], ask: async (k) => { did.push(k); return say; }, look: async () => { did.push('look'); state.screen = sees; if (sees === 'denied') throw new Error('Failed to get sources.'); } });
    for (const k of ['microphone', 'camera']) {
      for (const [is, answer, asks] of [['granted', 'ok', 0], ['not-determined', 'ok', 1], ['denied', 'blocked', 0], ['restricted', 'managed', 0]]) {
        state[k] = is; did.length = 0; say = true;
        assert.strictEqual(await mac.check(k), answer, `${k} ${is}`);
        assert.strictEqual(did.length, asks, `${k} ${is}`);
      }
      state[k] = 'not-determined'; say = false;
      assert.strictEqual(await mac.check(k), 'no');
    }
    did.length = 0; state.screen = 'denied';
    assert.strictEqual(await mac.check('screen'), 'blocked');
    assert.deepStrictEqual(did, ['look'], 'looking puts Yinsi in the list');
    sees = 'granted'; state.screen = 'denied';
    assert.strictEqual(await mac.check('screen'), 'ok');
    did.length = 0;
    assert.strictEqual(await mac.check('screen'), 'ok');
    assert.strictEqual(did.length, 0);
    for (const k of ['microphone', 'camera', 'screen', 'sound']) assert(mac.address(k).startsWith('x-apple.systempreferences:') && mac.list(k), k);
    for (const k of ['sound', 'contacts', '__proto__', undefined]) await assert.rejects(() => mac.check(k), String(k));
    assert.throws(() => mac.address('https://example.com'));
  });

  await step('After "Deny" a Mac is told how to get its key, not that the files are from elsewhere', async () => {
    const denied = lockedWords('darwin', false);
    assert(/open Yinsi again/.test(denied.detail) && /"Always Allow"/.test(denied.detail) && !/different (account|computer)/.test(denied.detail));
    assert(denied.detail.indexOf('Always Allow') < denied.detail.indexOf('start fresh'), 'starting fresh comes last');
    for (const [platform, hasKey] of [['darwin', true], ['win32', true], ['win32', false], ['linux', true], ['linux', false]]) assert(/different account/.test(lockedWords(platform, hasKey).detail), platform);
    assert(/key store/.test(lockedWords('linux', false).detail) && !/key store/.test(lockedWords('win32', false).detail));
  });

  await step('Claude Code is found where each system keeps it, the newest of the desktop app first', async () => {
    const find = (platform, more = {}) => { const home = path.join(BASE, platform); return programs.findClaude({ platform, home, env: { PATH: '', LOCALAPPDATA: path.join(home, 'Local'), APPDATA: path.join(home, 'Roaming'), ...more } }); };
    // /usr/bin and the like are looked at for real, so a computer that has it there says so
    for (const p of ['win32', 'darwin', 'linux']) assert(!find(p).startsWith(BASE), p);
    const npm = make('win32', 'Roaming', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    assert.strictEqual(find('win32'), npm);
    for (const p of ['win32', 'darwin', 'linux']) {
      const own = make(p, '.local', 'bin', p === 'win32' ? 'claude.exe' : 'claude');
      if (p !== 'win32') assert.strictEqual(find(p), own, p);
    }
    const inPath = make('win32', 'tools', 'claude.exe');
    assert.strictEqual(find('win32', { PATH: `relative;"${path.dirname(inPath)}"` }), inPath);
    for (const [p, dir, tail] of [['win32', ['Local', 'Claude-Data', 'one', 'claude-code'], ['abc', 'claude.exe']], ['darwin', ['Library', 'Application Support', 'Claude', 'claude-code'], ['claude.app', 'Contents', 'MacOS', 'claude']], ['linux', ['.config', 'Claude', 'claude-code'], ['claude']]]) {
      const old = make(p, ...dir, '2.0.1', ...tail);
      fs.utimesSync(old, 1000, 1000);
      const now = make(p, ...dir, '2.0.2', ...tail);
      assert.strictEqual(find(p), now, p);
    }
    assert.strictEqual(programs.inTerminal('C:\\a b\\claude.exe', 'win32'), '& "C:\\a b\\claude.exe"');
    assert.strictEqual(programs.inTerminal("/Users/o'neil/claude", 'darwin'), "'/Users/o'\\''neil/claude'");
  });

  await step('which program is at the other end of a connection, asked in each system\'s way', async () => {
    const net = '  TCP    127.0.0.1:47870        127.0.0.1:50123        ESTABLISHED     11\r\n  TCP    127.0.0.1:50123        127.0.0.1:47870        ESTABLISHED     22\r\n';
    assert.strictEqual(programs.fromNetstat(net, 50123, 47870), 22);
    assert.strictEqual(programs.fromNetstat(net, 5012, 47870), 0);
    const lsof = 'p11\nf20\nn127.0.0.1:47870->127.0.0.1:50123\np22\nf7\nn127.0.0.1:50122->127.0.0.1:47870\nf9\nn127.0.0.1:50123->127.0.0.1:47870\n';
    assert.strictEqual(programs.fromLsof(lsof, 50123, 47870), 22);
    assert.strictEqual(programs.fromLsof(lsof, 50124, 47870), 0);
    const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';
    const line = (a, b, inode) => `   0: ${a} ${b} 01 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0000000000000000 20 4 30 10 -1\n`;
    assert.strictEqual(programs.inodeOf(head + line('0100007F:BAFE', '0100007F:C3CB', 501) + line('0100007F:C3CB', '0100007F:BAFE', 502), 50123, 47870), '502'); // C3CB is 50123, BAFE is 47870
    assert.strictEqual(programs.inodeOf(head + line('0000000000000000FFFF00000100007F:C3CB', '0000000000000000FFFF00000100007F:BAFE', 503), 50123, 47870), '503');
    assert.strictEqual(programs.inodeOf(head, 50123, 47870), '');
    const proc = { '/proc': ['1', '22', '33', 'net', 'self'], '/proc/22/fd': ['0', '9'], '/proc/33/fd': ['4'] };
    const links = { '/proc/22/fd/9': 'socket:[502]', '/proc/33/fd/4': 'socket:[501]' };
    const io = { readdir: async (d) => { if (!proc[d]) throw new Error('EACCES'); return proc[d]; }, readlink: async (f) => { if (!links[f]) throw new Error('ENOENT'); return links[f]; } };
    assert.deepStrictEqual([await programs.holderOf('502', io), await programs.holderOf('999', io), await programs.holderOf('0', io), await programs.holderOf('', io)], [22, 0, 0, 0]);
    // The real thing, on the system this runs on: this test is the program at the other end.
    const srv = http.createServer(async (req, res) => res.end(String(await programs.callerPid(req.socket))));
    await new Promise((r) => { srv.listen(0, '127.0.0.1', r); });
    assert.strictEqual(await (await fetch(`http://127.0.0.1:${srv.address().port}/`)).text(), String(process.pid));
    srv.close();
  });

  await step('programs and installers of every system wait, scripts and documents don\'t', async () => {
    for (const n of ['a.exe', 'a.dmg', 'a.PKG', 'a.command', 'a.webloc', 'a.deb', 'a.AppImage', 'a.desktop', 'a.flatpakref', 'a.run']) assert(files.isHeld(n) && files.runsWhenOpened(n), n);
    for (const n of ['a.sh', 'a.zsh', 'a.applescript', 'Tool.app']) assert(!files.isHeld(n) && files.runsWhenOpened(n), n);
    for (const n of ['a.js.map', 'a.txt', 'a.md', 'a.c', 'a.rs', 'a.swift', 'a.toml', 'Makefile', 'run', 'desktop', 'a.run.xml', 'a.tools', 'a.bundle']) assert(!files.isHeld(n) && !files.runsWhenOpened(n), n);
  });

  if (process.platform !== 'win32') {
    await step('Claude Code\'s settings stay as private as they were', async () => {
      const f = make('settings.json');
      for (const mode of [0o600, 0o644]) { fs.chmodSync(f, mode); claude.allowTalk(mode === 0o600, f); assert.strictEqual(fs.statSync(f).mode & 0o777, mode); }
    });
  }

  fs.rmSync(BASE, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
