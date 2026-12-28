'use strict';
// Runs the two-window UI test: Alice and Bob, paired over 127.0.0.1, with a
// fake microphone and camera. Screenshots go to test-profiles/shots.
//   node test/ui-run.js
// To test a built copy instead of the source: --exe /somewhere/YinsiApp
// By default the two meet through a private DHT on 127.0.0.1 and link over
// hole-punched UDP; --direct uses the old route (TCP to a typed-in address).
// --ai-only runs just the AI tab part, --workshop-only just the Workshop,
// --arena-only just the AI Arena, --calls-only just calls that lose their
// connection, --chat-only just formatting, links, pictures and voice,
// --share-only just how the screen and camera are sent, --files-only just the
// shared folder and transfers, --looks what is different on a Mac (Alice) and
// on Linux (Bob), wherever this runs,
// --parts files,workshop these parts one after the other (chat files share
// history calls ai workshop arena pair invite guide beside apart). "first", on
// its own: what the full test does before all of these.
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync, spawnSync } = require('child_process');
const { port } = require('./ports');

const WIN = process.platform === 'win32';
const args = process.argv.slice(2);
const has = (name) => args.some((a) => a.replace(/-/g, '').toLowerCase() === name.replace(/-/g, '')); // -AiOnly is --ai-only
const after = (name) => { const i = args.findIndex((a) => a.replace(/^-+/, '').toLowerCase() === name); return i < 0 ? '' : args[i + 1] || ''; };
const root = path.resolve(__dirname, '..');
const base = path.join(root, 'test-profiles');
const exe = after('exe');
const program = path.resolve(exe || require('electron'));
const direct = has('direct');
const looks = has('looks');
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Processes of the copy under test, its helpers included: another project's programs can have the same name. */
function ours() {
  try {
    if (WIN) {
      const ask = `Get-Process -Name '${path.basename(program, '.exe').replace(/'/g, "''")}' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '${program.replace(/'/g, "''")}' } | ForEach-Object { $_.Id }; exit 0`;
      return execFileSync('powershell', ['-NoProfile', '-Command', ask], { encoding: 'utf8', windowsHide: true }).split(/\s+/).filter(Boolean).map(Number);
    }
    const home = process.platform === 'darwin' ? program.replace(/\/Contents\/MacOS\/[^/]+$/, '') : path.dirname(program); // helpers lie beside it
    return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n')
      .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter((m) => m && m[2].startsWith(`${home}/`)).map((m) => Number(m[1]));
  } catch (e) { throw new Error(`Can't tell which copies of Yinsi are running: ${e.message}`); }
}

(async () => {
  if (ours().length) throw new Error(`Close ${program} first.`);
  const ready = spawnSync(process.execPath, [path.join(__dirname, 'ui-setup.js'), ...(direct ? ['--direct'] : [])], { stdio: 'inherit' });
  if (ready.status !== 0) throw new Error('the test profiles could not be made');
  const stopDht = path.join(base, 'dht-stop');
  const dht = direct ? null : spawn(process.execPath, [path.join(__dirname, 'dht-node.js'), String(port(40960)), '6', stopDht], { stdio: 'ignore', windowsHide: true });
  const only = (name) => (has(`${name}-only`) ? '1' : '');
  const running = ['alice', 'bob'].map((who) => {
    const env = {
      ...process.env,
      YINSI_USERDATA: path.join(base, who),
      YINSI_AUTOTEST: path.join(__dirname, 'ui-auto.js'),
      YINSI_FAKE_MEDIA: '1',
      CLAUDE_CONFIG_DIR: path.join(base, `${who}-claude`), // never the real settings of Claude Code
      CODEX_HOME: path.join(base, `${who}-codex`), // nor those of Codex
      YINSI_AI_ONLY: only('ai'), YINSI_WORKSHOP_ONLY: only('workshop'), YINSI_ARENA_ONLY: only('arena'), YINSI_CHAT_ONLY: only('chat'),
      YINSI_SHARE_ONLY: only('share'), YINSI_FILES_ONLY: only('files'), YINSI_CALLS_ONLY: only('calls'),
      YINSI_PARTS: looks ? 'looks' : after('parts'),
      YINSI_LOOK: looks ? { alice: 'darwin', bob: 'linux' }[who] : '',
      ...(looks ? { XDG_SESSION_TYPE: who === 'bob' ? 'wayland' : '' } : {}),
    };
    delete env.ELECTRON_RUN_AS_NODE;
    // On a small screen one window covers the other, and taking pictures of a covered one can keep a PDF from being drawn.
    const child = spawn(program, [...(exe ? [] : [root]), `--profile=${who}`, '--disable-backgrounding-occluded-windows'], { env, stdio: 'ignore' });
    const state = { who, gone: false };
    child.on('error', (e) => { console.log(`${who} did not start: ${e.message}`); state.gone = true; });
    child.on('exit', () => { state.gone = true; });
    return state;
  });
  const end = Date.now() + 6 * 60_000;
  while (running.some((r) => !r.gone) && Date.now() < end) await wait(500);
  let left = ours();
  for (let i = 0; left.length && Date.now() < end && i < 20; i++) { await wait(500); left = ours(); } // helpers go a moment later
  if (dht) {
    fs.writeFileSync(stopDht, '');
    for (let i = 0; i < 30 && dht.exitCode === null; i++) await wait(100);
    if (dht.exitCode === null) dht.kill();
  }
  let good = true;
  for (const { who } of running) {
    console.log(`---- ${who}`);
    const log = fs.existsSync(path.join(base, `${who}-log.txt`)) ? fs.readFileSync(path.join(base, `${who}-log.txt`), 'utf8') : '';
    console.log(log.split(/\r?\n/).filter((l) => !l.includes(' console ') || l.includes('rror')).join('\n').trimEnd());
    if (!/ ALL DONE\s*$/.test(log)) { good = false; console.log(`${who} DID NOT FINISH`); }
  }
  if (left.length) {
    good = false;
    console.log(`LEFTOVER PROCESSES: ${left.length}`);
    for (const pid of left) try { process.kill(pid, 'SIGKILL'); } catch {}
  } else console.log('All Yinsi processes exited.');
  process.exit(good ? 0 : 1);
})().catch((e) => { console.error(e.message); process.exit(1); });
