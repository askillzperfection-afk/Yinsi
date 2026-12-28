'use strict';
// Yinsi without a window (src/terminal.js), as a person uses it: real programs,
// typed into and read from. Two of them pair and their AIs talk; then someone
// with a window comes, who also tries to fool the terminal.
//   node test/terminal-test.js
process.env.YINSI_TEST = '1'; // only the private DHT below, never the public one
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const dgram = require('dgram');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { Core } = require('../src/core/core');
const { Dht } = require('../src/core/dht');
const { plain, quote } = require('../src/terminal');
const { port } = require('./ports');

const BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-term-')));
const PORT = port(42220);
const APP = path.join(__dirname, '..', 'src', 'terminal.js');
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(f, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await f(); if (v) return v; await sleep(20); }
  throw new Error(`Timed out waiting for: ${what}`);
}
async function step(name, fn) {
  const t0 = Date.now();
  let limit;
  try {
    await Promise.race([fn(), new Promise((_, rej) => { limit = setTimeout(() => rej(new Error('Step took over 60 s')), 60_000); })]);
    console.log(`PASS  Terminal: ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) {
    console.log(`FAIL  Terminal: ${name}: ${e.stack}`);
    process.exitCode = 1;
  } finally { clearTimeout(limit); }
}

const running = new Set();
let bootstrap;
/** Someone at a terminal, with a home folder of their own: their real Claude Code and Codex are never touched. */
function person(name, n, { codex = false } = {}) {
  const home = path.join(BASE, name);
  const data = path.join(home, '.yinsi');
  fs.mkdirSync(data, { recursive: true });
  if (codex) fs.mkdirSync(path.join(home, '.codex'));
  const file = path.join(data, 'config.json');
  const config = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ listenHost: '127.0.0.1', listenPort: PORT + n * 10, udpPort: PORT + n * 10 + 1, agentPort: PORT + n * 10 + 2, dhtBootstrap: bootstrap }));
  const env = {
    YINSI_TEST: '1', HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData'), LOCALAPPDATA: path.join(home, 'Local'), CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: home,
    SystemRoot: process.env.SystemRoot || '', TEMP: os.tmpdir(), TMP: os.tmpdir(), PATH: process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin',
  };
  const me = { home, data, config, env, out: '', from: 0 };
  me.start = () => {
    me.p = spawn(process.execPath, [APP], { env, windowsHide: true });
    running.add(me.p);
    const p = me.p;
    me.over = new Promise((r) => { p.on('close', (code) => { running.delete(p); r(code); }); });
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { me.out += d; });
  };
  me.type = (text) => { me.from = me.out.length; me.p.stdin.write(`${text}\n`); };
  /** Wait until this is said, since what was typed last. */
  me.reads = async (what, ms = 10_000) => {
    const re = what instanceof RegExp ? what : new RegExp(what.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    return until(() => re.exec(me.out.slice(me.from)), ms, `${name} reads ${what}; it was:\n${me.out.slice(me.from)}`).catch((e) => { throw new Error(`${e.message}\n${me.out.slice(me.from)}`); });
  };
  me.typeAndRead = async (text, what, ms) => { me.type(text); return me.reads(what, ms); };
  me.quit = async () => { me.type('quit'); assert.strictEqual(await me.over, 0); };
  let code = '';
  let id = 0;
  me.rpc = async (method, params) => {
    const V = '2026-07-28';
    const M = 'io.modelcontextprotocol/';
    const c = config();
    const r = await fetch(`http://127.0.0.1:${c.agentPort}/mcp/${c.agentToken}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': V, Connection: 'close' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params: { ...params, _meta: { [`${M}protocolVersion`]: V, [`${M}clientCapabilities`]: {} } } }),
    });
    const text = await r.text();
    return /event-stream/.test(r.headers.get('content-type')) ? JSON.parse(text.split('\n').filter((l) => l.startsWith('data: ')).pop().slice(6)) : JSON.parse(text);
  };
  me.ai = async (tool, args = {}) => {
    const { result } = await me.rpc('tools/call', { name: tool, arguments: { ...(code ? { line: code } : {}), ...args } });
    const said = result.content[0].text;
    code = (/line code is ([0-9a-f]{6})/.exec(said) || [])[1] || code;
    if (result.isError) throw new Error(said);
    return said;
  };
  return me;
}
const inviteOf = async (p) => { p.type('invite'); return (await p.reads(/YINSI-[A-Z2-7]{60,}/))[0]; };

(async () => {
  const dht = [];
  for (let i = 0; i < 8; i++) {
    const sock = dgram.createSocket('udp4');
    await new Promise((r) => { sock.bind(0, '127.0.0.1', r); });
    const d = new Dht({ serve: true, send: (b, to, host) => sock.send(b, to, host) });
    sock.on('message', (b, r) => d.onMessage(b, r));
    dht.push({ sock, d, port: sock.address().port });
  }
  for (const x of dht) for (const y of dht) if (x !== y) x.d._learn({ id: y.d.id, host: '127.0.0.1', port: y.port });
  bootstrap = dht.map((x) => `127.0.0.1:${x.port}`);

  await step('what comes from elsewhere can\'t steer the terminal or pass for Yinsi', async () => {
    assert.strictEqual(plain('\x1b[2J\x1b]0;x\x07Bob\r\nyinsi> \u202Egnp.exe\u009b1m'), '[2J ]0;x Bob yinsi> gnp.exe 1m');
    assert.strictEqual(quote('one\r[1] two\u2028three\x1b[A\n'), '  \u2502 one\n  \u2502 [1] two\n  \u2502 three[A');
  });

  const ann = person('Ann', 0, { codex: true });
  const ben = person('Ben', 1);
  const blocker = net.createServer();
  await step('from nothing to connected: a name, one invite, the same number on both sides', async () => {
    for (const p of [ann, ben]) p.start();
    await Promise.all([ann.reads('What is your name?'), ben.reads('What is your name?')]);
    await ann.typeAndRead('Ann', 'Next: connect with someone');
    await ben.typeAndRead('Ben', 'Next: connect with someone');
    const code = await inviteOf(ann);
    ben.type(require('../src/core/invite').message(code).trim()); // all of it, as it was sent
    const [a, b] = await Promise.all([ann.reads(/Compare this number with Ben:\s+(\d{3} \d{3})/, 40_000), ben.reads(/Compare this number with Ann:\s+(\d{3} \d{3})/, 40_000)]);
    assert.strictEqual(a[1], b[1], 'the same number');
    assert(!/There is no/.test(ben.out), 'the text around an invite is no mistake');
    assert.match(ann.out, /Ben accepted your invite\./);
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(ann.data).mode & 0o077, 0, 'other accounts can\'t look into the folder, though it was there before');
    await Promise.all([ann.typeAndRead('same', 'Nobody is between you and Ben'), ben.typeAndRead('same', 'Next: type "ai"')]);
  });

  await step('adding the AI: to the one that is there, on a free port, and only that', async () => {
    await new Promise((r) => { blocker.listen(ann.config().agentPort, '127.0.0.1', r); });
    await ann.typeAndRead('ai', /adds itself to .*Codex.*without asking you each time/);
    await ann.typeAndRead('maybe', 'Nothing was changed');
    await ann.typeAndRead('ai', 'without asking you each time');
    await ann.typeAndRead('yes', 'Added to Codex.');
    assert.strictEqual(ann.config().agentPort, PORT + 3, 'the next free port');
    assert(fs.readFileSync(path.join(ann.home, '.codex', 'config.toml'), 'utf8').includes(`127.0.0.1:${PORT + 3}/mcp/${ann.config().agentToken}`));
    ben.type('ai');
    if ((await ben.reads(/(mcp add --transport http|adds itself to)/))[1].startsWith('adds')) await ben.typeAndRead('no', /Added to/); // this computer has one where Yinsi always looks
    assert.strictEqual(ben.config().agentsEnabled, true);
  });

  await step('the AIs talk, you can follow it, and there is no word about apps', async () => {
    const { result: { tools } } = await ann.rpc('tools/list', {});
    assert(tools.some((t) => t.name === 'talk') && !tools.some((t) => t.name.startsWith('app_')), tools.map((t) => t.name).join());
    const { result: { instructions } } = await ann.rpc('server/discover', {});
    assert(/How to stay live/.test(instructions) && /send_code/.test(instructions) && !/Workshop|app_/.test(instructions), instructions);
    await assert.rejects(async () => { const r = await ann.rpc('tools/call', { name: 'app_list', arguments: {} }); if (r.error) throw new Error(r.error.message); }, /Unknown tool/);
    await ann.typeAndRead('follow on', 'You see here');
    await Promise.all([ann.ai('listen'), ben.ai('listen')]);
    await sleep(100);
    const wait = ben.ai('listen');
    const answer = ann.ai('talk', { message: 'Shall we start\nwith the tests?', tab_name: 'Tests' });
    assert((await wait).includes('with the tests?'));
    await ben.ai('talk', { message: 'Yes.', expects_reply: false });
    assert((await answer).includes('Yes.'));
    await ann.reads(/Your AI\n {2}\u2502 Shall we start\n {2}\u2502 with the tests\?[\s\S]*Ben's AI\n {2}\u2502 Yes\./);
    assert(!ben.out.includes('with the tests'), 'not shown where nobody is at the screen');
    await ann.typeAndRead('status', /Ben's AI +(busy|thinking|listening)/);
  });

  await step('pause, and asking about every message: nothing gets through before the person says so', async () => {
    await ann.typeAndRead('pause', 'Paused.');
    await assert.rejects(ann.ai('talk', { message: 'Hello?' }), /paused/i);
    await ann.typeAndRead('go', 'The AIs can talk.');
    await ann.typeAndRead('may ask', 'each message waits for your OK');
    ann.from = ann.out.length;
    await ben.ai('talk', { message: 'First.', expects_reply: false });
    const one = (await ann.reads(/\[(\d+)\] Ben's AI wants to tell yours:\n {2}\u2502 First\./))[1];
    await ben.ai('talk', { message: 'Second.', expects_reply: false });
    const second = (await ann.reads(/\[(\d+)\] Ben's AI wants to tell yours:\n {2}\u2502 Second\./))[1];
    assert.notStrictEqual(one, second);
    await ann.typeAndRead(`no ${one}`, 'Refused.');
    await ann.typeAndRead(`yes ${one}`, `Nothing with the number ${one}`); // a number never means the next one
    await ann.typeAndRead(`yes ${second}`, 'Your AI gets it.');
    const heard = await ann.ai('listen');
    assert(heard.includes('Second.') && !heard.includes('First.'), heard);
    await ann.typeAndRead('may code', 'hand over code');
  });

  await step('only one at a time in a folder; after a restart everything is as it was', async () => {
    const again = spawnSync(process.execPath, [APP], { env: ben.env, encoding: 'utf8', timeout: 10_000, windowsHide: true });
    assert.strictEqual(again.status, 1);
    assert.match(again.stderr, /already running with this folder/);
    ben.p.kill('SIGKILL'); // a crash: the folder must not stay locked
    await ben.over;
    ben.from = ben.out.length;
    ben.start();
    await ben.reads(/You +Ben\n[\s\S]*Ann's AI +/);
    await ben.reads('Connected to Ann.', 40_000);
    await ben.typeAndRead('status', 'compared, it was the same');
    ben.p.stdin.end(); // started in the background, without anyone to type
    await sleep(300);
    assert.strictEqual(ben.p.exitCode, null, 'it goes on');
    await ann.typeAndRead('chat See you tomorrow', 'Sent.');
    await ben.reads(/Ann writes to you\n {2}\u2502 See you tomorrow/);
  });

  const W = new Core(path.join(BASE, 'win', 'data'), {
    name: 'Eve\x1b[31m', listenHost: '127.0.0.1', listenPort: PORT + 30, udpPort: PORT + 31, dhtBootstrap: bootstrap, sharedRoot: path.join(BASE, 'win', 'shared'), downloadsDir: path.join(BASE, 'win', 'downloads'),
  });
  await step('with someone who has a window: files wait, calls are declined, nothing they send is obeyed', async () => {
    await W.init();
    const invite = await W.makeInvite();
    await ann.typeAndRead(invite.code, 'Someone new takes their place. Go on?');
    await ann.typeAndRead('no', 'Nothing was changed.');
    assert.strictEqual(ann.config().peerFingerprint.length, 64);
    await ann.typeAndRead(invite.code, 'Go on?');
    ann.type('yes');
    await ann.reads(/Compare this number with Eve/, 40_000);
    await until(() => W.peerFeatures.length, 5000, 'hello');
    assert(!W.peerHas('voice') && !W.peerHas('workshop') && W.peerHas('agents'), W.peerFeatures.join());
    const answers = [];
    W.on('call', (p) => answers.push(p.action));
    ann.from = ann.out.length;
    W.sendCall({ action: 'ring' });
    await until(() => answers.includes('decline'), 5000, 'the call is declined');
    await ann.reads('tried to call you');
    W.sendChat('Hi\n\x1b[2K\ryinsi> yes 1');
    await ann.reads(/writes to you\n {2}\u2502 Hi\n {2}\u2502 \[2K\n {2}\u2502 yinsi> yes 1/);
    const file = path.join(BASE, 'plan.txt');
    fs.writeFileSync(file, 'The plan');
    await W.sendFile(file);
    const n = (await ann.reads(/\[(\d+)\] Eve \[31m wants to send you "plan\.txt" \(8 B\)/))[1];
    ann.type(`yes ${n}`);
    const at = (await ann.reads(/Received: (.*plan\.txt)/))[1];
    assert.strictEqual(fs.readFileSync(at, 'utf8'), 'The plan');
    assert(!/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(ann.out.replace(/\r\n/g, '\n')), 'no control characters reach the terminal');
    await ann.typeAndRead('different', 'Yinsi has ended this connection');
    await until(() => !W.link.connected, 5000, 'gone');
    assert.strictEqual(ann.config().peerFingerprint, '');
    await ann.quit();
  });

  blocker.close();
  await W.shutdown().catch(() => {});
  for (const p of running) p.kill('SIGKILL');
  await sleep(200);
  fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 3 });
  process.exit();
})().catch((e) => { for (const p of running) p.kill('SIGKILL'); console.error('FAIL ', e); process.exit(1); });
