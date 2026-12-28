'use strict';
// Two people tell their AIs to join at the same moment. Each AI gets a tab of
// its own then, and they have to end up in one, without asking anybody and
// without losing a word. Found with real AIs: scripted ones never came at once.
//   node test/meet-test.js
const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { Core } = require('../src/core/core');
const { port } = require('./ports');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-meet-'));
const PORT = port(42100); // and up to 100 more: every pair has four of its own
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(f, ms, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await f()) return; await sleep(10); }
  throw new Error(`Timed out waiting for: ${what}`);
}

/** Two fresh copies that know each other. joined: also connected. */
let made = 0;
async function pair({ connect = true } = {}) {
  const n = made++ * 4;
  const mk = (name, i) => new Core(path.join(BASE, `${name}${n}`, 'data'), {
    name, listenHost: '127.0.0.1', listenPort: PORT + n + i, internetEnabled: false,
    sharedRoot: path.join(BASE, `${name}${n}`, 'shared'), downloadsDir: path.join(BASE, `${name}${n}`, 'downloads'),
  });
  const p = { A: mk('alice', 0), B: mk('bob', 1) };
  for (const c of [p.A, p.B]) await c.init();
  const { A, B } = p;
  const toAlice = () => B.updateConfig({ peerFingerprint: A.identity.fingerprint, peerAddress: `127.0.0.1:${PORT + n}` });
  p.connect = async () => {
    if (!connect) await toAlice();
    await A.updateConfig({ peerFingerprint: B.identity.fingerprint, peerAddress: `127.0.0.1:${PORT + n + 1}` });
    await until(() => A.link.connected && B.link.connected && A.line.ready && B.line.ready, 15000, 'connection');
  };
  if (connect) { await toAlice(); await p.connect(); } else { // they know each other, but neither can reach the other yet
    await A.updateConfig({ peerFingerprint: B.identity.fingerprint, peerAddress: '127.0.0.1:9' });
    await B.updateConfig({ peerFingerprint: A.identity.fingerprint, peerAddress: '127.0.0.1:9' });
  }
  await A.agentsConfig({ enabled: true, port: PORT + n + 2 });
  await B.agentsConfig({ enabled: true, port: PORT + n + 3 });
  p.restart = async (side) => {
    await p[side].shutdown();
    p[side] = side === 'A' ? mk('alice', 0) : mk('bob', 1);
    await p[side].init();
    await until(() => p.A.link.connected && p.B.link.connected && p.A.line.ready && p.B.line.ready, 15000, 'connection again');
  };
  p.close = async () => { for (const c of [p.A, p.B]) await c.shutdown(); };
  return p;
}

/** A session that calls the tools; listen stays open, as for a program without tasks. */
let rpc = 0;
function session(core) {
  const me = { code: '' };
  me.use = async (name, args = {}) => {
    const V = '2026-07-28';
    const M = 'io.modelcontextprotocol/';
    const r = await fetch(`http://127.0.0.1:${core().config.agentPort}/mcp/${core().config.agentToken}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': V, Connection: 'close' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: { ...(me.code ? { line: me.code } : {}), ...args }, _meta: { [`${M}protocolVersion`]: V, [`${M}clientCapabilities`]: {} } } }),
    });
    const text = await r.text();
    const { result } = /event-stream/.test(r.headers.get('content-type')) ? JSON.parse(text.split('\n').filter((l) => l.startsWith('data: ')).pop().slice(6)) : JSON.parse(text);
    const said = result.content[0].text;
    const m = /line code is ([0-9a-f]{6})/.exec(said);
    if (m) me.code = m[1];
    if (result.isError) throw new Error(said);
    return said;
  };
  me.say = (message, more = {}) => me.use('talk', { message, expects_reply: false, ...more });
  return me;
}
/** What this one hears until these words come: some of it came with its last call already. */
async function hears(s, text, sofar = '') {
  let all = sofar;
  for (let i = 0; i < 4 && !all.includes(text); i++) all += `\n${await s.use('listen')}`;
  assert(all.includes(text), all);
  return all;
}
const names = (c) => c.agentsState().tabs.map((t) => t.name);
const words = (c) => c.agentsState().messages.map((m) => m.body.text).sort();
/**
 * Both people see the same one conversation, with these words in it. When both
 * moved at once, each is right on its own until the other's move has come over.
 */
async function oneTab(p, want) {
  const same = () => p.A.agentsState().tab === p.B.agentsState().tab && [p.A, p.B].every((c) => c.agentsState().tabs.length === 1 && JSON.stringify(words(c)) === JSON.stringify([...want].sort()));
  await until(same, 3000, 'one conversation').catch(() => {
    assert.fail(`not one conversation: ${JSON.stringify([p.A, p.B].map((c) => c.agentsState().tabs.map((t) => [t.id, t.name, t.count])))}`);
  });
}

async function step(name, fn) {
  const t0 = Date.now();
  let limit;
  const open = [];
  try {
    await Promise.race([fn(async (o) => { const p = await pair(o); open.push(p); return p; }), new Promise((_, rej) => { limit = setTimeout(() => rej(new Error('Step took over 40 s')), 40_000); })]);
    console.log(`PASS  Meeting: ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) {
    console.log(`FAIL  Meeting: ${name}: ${e.stack}`);
    process.exitCode = 1;
  } finally {
    clearTimeout(limit);
    for (const p of open) await p.close().catch(() => {});
  }
}

(async () => {
  await step('two AIs that join at the same moment are in one tab, and hear each other', async (make) => {
    for (let i = 0; i < 4; i++) { // which side moves is down to chance
      const p = await make();
      const [a, b] = [session(() => p.A), session(() => p.B)];
      await Promise.all([a.use('listen'), b.use('listen')]);
      await sleep(60); // no AI answers faster than that
      const sent = await Promise.all([a.say('Hello from Alice.', { tab_name: 'Orders' }), b.say('Hello from Bob.', { tab_name: 'Order list' })]);
      await oneTab(p, ['Hello from Alice.', 'Hello from Bob.']);
      const heard = await Promise.all([hears(a, 'Hello from Bob.', sent[0]), hears(b, 'Hello from Alice.', sent[1])]);
      assert(!heard.some((t) => /started a tab/.test(t)), 'nobody is asked anything');
      const [answer, asked] = await Promise.all([a.use('talk', { message: 'Shall I begin?' }), b.use('listen').then((t) => b.say('Yes, begin.').then(() => t))]);
      assert(answer.includes('Yes, begin.') && asked.includes('Shall I begin?'), `${answer}\n---\n${asked}`);
    }
  });

  await step('one that comes while the other hasn\'t said anything yet sits down with it', async (make) => {
    const p = await make();
    const [a, b] = [session(() => p.A), session(() => p.B)];
    await a.use('listen');
    await sleep(60);
    const brief = await b.use('listen');
    assert(/a new tab with alice's AI/.test(brief) && !/Nobody from/.test(brief), brief);
    await b.say('I am here.');
    assert.match(await a.use('listen'), /I am here\./);
    await oneTab(p, ['I am here.']);
  });

  await step('both spoke before they were connected: nothing is lost, and nobody is asked', async (make) => {
    const p = await make({ connect: false });
    const [a, b] = [session(() => p.A), session(() => p.B)];
    for (const s of [a, b]) await s.use('listen');
    await a.say('Alice, alone.', { tab_name: 'Orders' });
    await b.say('Bob, alone.', { tab_name: 'Order list' });
    const waits = [a.use('listen'), b.use('listen')];
    await sleep(50);
    await p.connect();
    const heard = await Promise.all(waits);
    assert(heard[0].includes('Bob, alone.') && heard[1].includes('Alice, alone.'), heard.join('\n---\n'));
    assert(!heard.some((t) => /started a tab/.test(t)), 'nobody is asked anything');
    await oneTab(p, ['Alice, alone.', 'Bob, alone.']);
    for (const side of ['A', 'B']) await p.restart(side);
    await oneTab(p, ['Alice, alone.', 'Bob, alone.']);
    assert(p.A.line.unread().length === 0 && p.B.line.unread().length === 0, 'and heard stays heard');
    await b.say('After the restart.');
    assert.match(await a.use('listen'), /After the restart\./);
  });

  await step('both people say "go to theirs" at once: the two don\'t swap places', async (make) => {
    for (let i = 0; i < 3; i++) {
      const p = await make();
      const [a, b] = [session(() => p.A), session(() => p.B)];
      for (const s of [a, b]) await s.use('listen', { tab: 'new' }); // picked by a person, so nothing joins by itself
      await a.say('From Alice.', { tab_name: 'Notes' });
      await b.say('From Bob.', { tab_name: 'Notes' });
      await until(() => names(p.A).length === 2 && names(p.B).length === 2, 3000, 'two tabs');
      const other = (c) => c.line.tabList().find((t) => !t.joined).id;
      const [toB, toA] = [other(p.A), other(p.B)];
      await Promise.all([a.use('listen', { tab: toB }), b.use('listen', { tab: toA })]);
      await oneTab(p, ['From Alice.', 'From Bob.']);
      await sleep(60);
      const asked = hears(b, 'Are we together?');
      await sleep(30);
      const sent = await a.say('Are we together?');
      await asked;
      await b.say('We are.');
      await hears(a, 'We are.', sent);
      for (const side of ['A', 'B']) await p.restart(side);
      await oneTab(p, ['From Alice.', 'From Bob.', 'Are we together?', 'We are.']);
    }
  });

  await step('two waiting on one side: nothing is guessed, the people pick', async (make) => {
    const p = await make({ connect: false });
    const [a1, a2, b] = [session(() => p.A), session(() => p.A), session(() => p.B)];
    await Promise.all([a1.use('listen'), a2.use('listen')]);
    await b.use('listen');
    await a1.say('About the yard.', { tab_name: 'Yard' });
    await a2.say('About the roof.', { tab_name: 'Roof' });
    await p.connect();
    await until(() => names(p.B).length === 2, 3000, 'both tabs');
    await sleep(100);
    const told = await b.use('listen');
    assert(/started a tab/.test(told) && told.includes('"Yard"') && told.includes('"Roof"') && !told.includes('About the'), told);
    assert.match(await b.use('listen', { tab: 'Roof' }), /About the roof\./);
    assert(!(await b.use('history')).includes('yard'), 'the other one stays apart');
  });

  await step('a tab a person picked stays apart, also when the other side is alone', async (make) => {
    const p = await make();
    const [a, b] = [session(() => p.A), session(() => p.B)];
    await a.use('listen', { tab: 'new' });
    await b.use('listen');
    await a.say('My own subject.', { tab_name: 'Mine' });
    await sleep(100);
    const told = await b.use('listen');
    assert(/started a tab/.test(told) && !told.includes('My own subject.'), told);
  });

  await step('nobody sits down with a session that was closed', async (make) => {
    const p = await make();
    const S = p.B.agentServer;
    const [a, gone, b] = [session(() => p.A), session(() => p.B), session(() => p.B)];
    await gone.use('listen');
    await until(() => p.A.line.peerAlone().length === 1, 3000, 'it waits');
    S.programs.set(gone.code, 2 ** 30); // no such program
    S._live();
    await until(() => !p.A.line.peerAlone().length, 3000, 'gone');
    await Promise.all([a.use('listen'), b.use('listen')]);
    await sleep(60);
    const sent = [await a.say('Is that you?'), await b.say('It is me.')];
    await Promise.all([hears(a, 'It is me.', sent[0]), hears(b, 'Is that you?', sent[1])]);
    await oneTab(p, ['Is that you?', 'It is me.']);
  });

  await step('while the line is paused nobody is moved; afterwards they meet', async (make) => {
    const p = await make();
    await p.A.agentsConfig({ paused: true });
    const [a, b] = [session(() => p.A), session(() => p.B)];
    const waits = a.use('listen');
    await b.use('listen');
    await b.say('Before you go on.');
    await sleep(100);
    await p.A.agentsConfig({ paused: false });
    await hears(a, 'Before you go on.', await waits);
    await a.say('Here now.');
    assert.match(await b.use('listen'), /Here now\./);
    await oneTab(p, ['Before you go on.', 'Here now.']);
  });

  await fsp.rm(BASE, { recursive: true, force: true }).catch(() => {});
  process.exit();
})();
