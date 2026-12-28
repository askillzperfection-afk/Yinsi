'use strict';
// Finding programs on this computer: where Claude Code and Codex are, and which
// program is at the other end of a connection. Each system has its own way.
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const inside = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };

/**
 * The folders programs are looked for in. An app that is started from the Dock
 * or a menu doesn't get the list your terminal has, so the usual ones are added.
 */
function programDirs({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const win = platform === 'win32';
  const dirs = String(env.PATH || env.Path || '').split(win ? ';' : ':').map((d) => d.replace(/^"|"$/g, '')).filter((d) => path.isAbsolute(d)); // never the folder Yinsi happens to run in
  if (win && env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'));
  dirs.push(path.join(home, '.local', 'bin'));
  if (!win) dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
  return [...new Set(dirs)];
}

/** Claude Code, or '' if it isn't found. The desktop app brings its own copy, in a folder for each version. */
function findClaude({ env = process.env, home = os.homedir(), platform = process.platform } = {}) {
  const win = platform === 'win32';
  const exe = win ? 'claude.exe' : 'claude';
  const apps = win ? inside(path.join(env.LOCALAPPDATA || '', 'Claude-Data')).map((n) => path.join(env.LOCALAPPDATA || '', 'Claude-Data', n))
    : [platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Claude') : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Claude')];
  const found = [];
  for (const app of apps) {
    const cc = path.join(app, 'claude-code');
    for (const ver of inside(cc)) {
      for (const at of ['', ...inside(path.join(cc, ver))]) {
        for (const f of [path.join(cc, ver, at, exe), path.join(cc, ver, at, 'Contents', 'MacOS', exe)]) {
          try { const st = fs.statSync(f); if (st.isFile()) found.push({ f, at: st.mtimeMs }); } catch {}
        }
      }
    }
  }
  if (found.length) return found.sort((a, b) => b.at - a.at)[0].f;
  for (const d of programDirs({ env, home, platform })) {
    if (isFile(path.join(d, exe))) return path.join(d, exe);
    const npm = path.join(d, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', exe); // on Windows npm only puts a script in the folder itself
    if (win && isFile(npm)) return npm;
  }
  return '';
}

/** A program's path the way a terminal here takes it, to put a command behind. */
const inTerminal = (exe, platform = process.platform) => (platform === 'win32' ? `& "${exe}"` : `'${exe.replace(/'/g, "'\\''")}'`);

// ---------- which program is at the other end of a connection ----------

const run = (exe, args) => new Promise((resolve) => {
  execFile(exe, args, { windowsHide: true, timeout: 2000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => resolve(String(out || '')));
});

/** Windows: netstat's list, with the program's number at the end of each line. */
function fromNetstat(text, from, to) {
  const m = new RegExp(`127\\.0\\.0\\.1:${from}\\s+127\\.0\\.0\\.1:${to}\\s.*?(\\d+)\\s*$`, 'm').exec(text);
  return m ? Number(m[1]) : 0;
}

/** Mac: lsof -F names a program ("p123") and then its connections ("n127.0.0.1:from->127.0.0.1:to"). */
function fromLsof(text, from, to) {
  let pid = 0;
  for (const line of text.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1)) || 0;
    else if (line[0] === 'n' && line.trim().endsWith(`127.0.0.1:${from}->127.0.0.1:${to}`)) return pid;
  }
  return 0;
}

/** Linux: the kernel's list has a number for each connection ("inode"), not the program. */
function inodeOf(text, from, to) {
  const hex = (n) => `0100007F:${n.toString(16).toUpperCase().padStart(4, '0')}`;
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length > 9 && f[1].endsWith(hex(from)) && f[2].endsWith(hex(to))) return f[9];
  }
  return '';
}

/** Linux: the program that has that connection open. Only your own programs can be looked into, which is enough. */
async function holderOf(inode, io = fsp) {
  if (!inode || inode === '0') return 0;
  const pids = (await io.readdir('/proc').catch(() => [])).filter((n) => /^\d+$/.test(n));
  let found = 0;
  let next = 0;
  await Promise.all(Array.from({ length: 16 }, async () => {
    while (next < pids.length && !found) {
      const pid = pids[next++];
      for (const fd of await io.readdir(`/proc/${pid}/fd`).catch(() => [])) {
        if (found) return;
        if (await io.readlink(`/proc/${pid}/fd/${fd}`).catch(() => '') === `socket:[${inode}]`) found = Number(pid);
      }
    }
  }));
  return found;
}

/** Which program on this computer is at the other end of a connection (0: can't tell). */
async function callerPid({ remotePort: from, localPort: to }) {
  if (!from) return 0;
  if (process.platform === 'win32') return fromNetstat(await run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe'), ['-ano', '-p', 'TCP']), from, to);
  if (process.platform === 'darwin') return fromLsof(await run('/usr/sbin/lsof', ['-nP', '-a', `-iTCP:${from}`, '-sTCP:ESTABLISHED', '-Fpn']), from, to);
  if (process.platform !== 'linux') return 0;
  for (const list of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const inode = inodeOf(await fsp.readFile(list, 'utf8').catch(() => ''), from, to);
    if (inode) return holderOf(inode);
  }
  return 0;
}

module.exports = { isFile, inside, programDirs, findClaude, inTerminal, callerPid, fromNetstat, fromLsof, inodeOf, holderOf };
