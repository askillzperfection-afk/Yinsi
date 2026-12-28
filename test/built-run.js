'use strict';
// Does the app start as people get it? Starts a built copy with a data folder
// of its own, looks whether its page is really there, and closes it again.
//   node test/built-run.js                      the one scripts/build.js made here
//   node test/built-run.js /usr/bin/yinsi-app   any other
//   node test/built-run.js --npm                what "npx yinsi-app" starts: packed, installed in an empty folder
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execSync } = require('child_process');
const { port } = require('./ports');

const built = { win32: ['YinsiApp.exe'], darwin: ['YinsiApp.app', 'Contents', 'MacOS', 'YinsiApp'] }[process.platform] || ['YinsiApp'];
const npm = process.argv[2] === '--npm';
const program = path.resolve((!npm && process.argv[2]) || path.join(__dirname, '..', 'dist', `YinsiApp-${process.platform}-${process.arch}`, ...built));
const PORT = port(41990); // where Chromium answers questions about its page
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-built-'));
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Yinsi from npm, in a folder of its own: the program and what to start with it. */
function fromNpm() {
  const root = path.join(__dirname, '..');
  const at = path.join(base, 'npm');
  fs.mkdirSync(at);
  const sh = (cmd, cwd) => execSync(cmd, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  const file = sh(`npm pack --silent --pack-destination "${at}"`, root).trim().split('\n').pop();
  sh(`npm install --prefix "${at}" --prefer-offline --no-audit --no-fund "${path.join(at, file)}"`, at);
  const start = path.join(at, 'node_modules', 'yinsi-app', 'src', 'start.js');
  const said = execSync(`"${process.execPath}" "${start}" --version`, { encoding: 'utf8' });
  if (!said.startsWith('Yinsi ')) throw new Error(`--version said: ${said}`);
  return [process.execPath, [start]];
}

/** Asks the page of the running app one thing. */
function ask(address, expression) {
  return new Promise((resolve, reject) => {
    const s = new WebSocket(address);
    const limit = setTimeout(() => { s.close(); reject(new Error('the page does not answer')); }, 5000);
    s.onopen = () => s.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    s.onerror = () => { clearTimeout(limit); reject(new Error('the page can\'t be reached')); };
    s.onmessage = (m) => { clearTimeout(limit); s.close(); resolve(JSON.parse(m.data).result.result.value); };
  });
}

(async () => {
  // Nothing of it touches the real folders, or a Yinsi that is running.
  fs.mkdirSync(path.join(base, 'data', 'yinsi'), { recursive: true });
  fs.writeFileSync(path.join(base, 'data', 'yinsi', 'config.json'), JSON.stringify({
    name: 'Test', listenHost: '127.0.0.1', listenPort: PORT + 1, udpPort: PORT + 2, agentPort: PORT + 3, internetEnabled: false,
    sharedRoot: path.join(base, 'shared'), downloadsDir: path.join(base, 'downloads'),
  }));
  const env = { ...process.env, YINSI_USERDATA: path.join(base, 'data'), CLAUDE_CONFIG_DIR: path.join(base, 'claude'), CODEX_HOME: path.join(base, 'codex') };
  delete env.ELECTRON_RUN_AS_NODE;
  const [run, first] = npm ? fromNpm() : [program, []];
  const app = spawn(run, [...first, `--remote-debugging-port=${PORT}`], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let said = '';
  let over = '';
  let handedOver = false; // the command from npm ends while the app goes on
  app.stderr.on('data', (d) => { said += d; });
  app.on('error', (e) => { over = e.message; });
  app.on('exit', (code, signal) => { handedOver = npm && code === 0; if (!handedOver) over = over || `it closed by itself (${signal || code})`; });
  let seen = null;
  let page = null;
  let why = 'its page never came';
  const end = Date.now() + 60_000;
  while (!seen && !over && Date.now() < end) {
    await wait(250);
    try {
      const pages = await (await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
      page = pages.find((p) => p.type === 'page' && p.url.includes('/ui/index.html'));
      if (!page) continue;
      const r = JSON.parse(await ask(page.webSocketDebuggerUrl, `JSON.stringify({ visible: document.visibilityState, ready: typeof S === 'object' && !!S.config, words: document.body.innerText.trim().length })`));
      why = `its page isn't finished: ${JSON.stringify(r)}`;
      if (r.visible === 'visible' && r.ready && r.words > 50) seen = r;
    } catch (e) { why = e.message; }
  }
  if (seen) await wait(2000); // and does it stay?
  let good = !!seen && !over;
  const early = over; // what comes later is our own doing
  // Something of the system may be in the way, such as a question for the password. Then the screen shows it.
  if (!good && process.platform === 'darwin') {
    const shots = path.join(__dirname, '..', 'test-profiles', 'shots');
    fs.mkdirSync(shots, { recursive: true });
    try { execSync(`screencapture -x "${path.join(shots, `built-${npm ? 'npm' : 'app'}.png`)}"`, { timeout: 10_000 }); } catch (e) { console.log(`no picture of the screen: ${e.message}`); }
    // Where does it stand still? The Mac can say that of a program that runs.
    if (!npm && !over) {
      try {
        const where = execSync(`sample ${app.pid} 1`, { encoding: 'utf8', timeout: 30_000, maxBuffer: 64e6, stdio: ['ignore', 'pipe', 'ignore'] });
        fs.writeFileSync(path.join(shots, 'built-app-where.txt'), where);
        console.log(`where it stands:\n${where.split('\n').filter((l) => /Keychain|SecItem|SafeStorage|OSCrypt|securityd|main-thread/i.test(l)).slice(0, 15).join('\n')}`);
      } catch (e) { console.log(`where it stands can't be seen: ${e.message}`); }
    }
  }
  if (npm) {
    for (let i = 0; i < 50 && !handedOver && !over; i++) await wait(100);
    if (good && !handedOver) { good = false; why = 'the command didn\'t give the terminal back'; }
    // It isn't our own child any more, so it is asked to close.
    if (page) await ask(page.webSocketDebuggerUrl, 'window.close(), 1').catch(() => {});
    let there = true;
    for (let i = 0; i < 50 && there; i++) { await wait(100); there = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(5000) }).then(() => true, () => false); }
    if (there) { good = false; why = 'it did not close'; }
  } else if (!over) {
    app.kill();
    for (let i = 0; i < 50 && !over; i++) await wait(100);
    if (!over) app.kill('SIGKILL');
  }
  await wait(500);
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  // Newer Ubuntus refuse it there. Then the command has to say what to do instead.
  if (npm && !good && process.platform === 'linux' && said.includes('install the .deb')) console.log('PASS  this Linux lets nothing from npm close off its pages, and the command says so');
  else if (good) console.log(`PASS  the built app starts and shows its page (${npm ? 'from npm' : program})`);
  else { console.log(`FAIL  the built app: ${early && !seen ? early : why}\n${said.split('\n').slice(-20).join('\n')}`); process.exitCode = 1; }
})().catch((e) => { console.error(e); process.exit(1); });
