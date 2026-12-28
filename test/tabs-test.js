'use strict';
// A tab per Claude Code session: two copies of Yinsi, paired over 127.0.0.1,
// and pretend Claude Code sessions on both sides. What happens without tabs
// (an older copy on the other side) is in core-test.js.
//   node test/tabs-test.js
const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { Core } = require('../src/core/core');
const { port } = require('./ports');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-tabs-'));
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(f, ms, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await f()) return; await sleep(20); }
  throw new Error(`Timed out waiting for: ${what}`);
}
const PORT = port(41720);
const mk = (name, n) => new Core(path.join(BASE, name, 'data'), {
  name, listenHost: '127.0.0.1', listenPort: PORT + n, sharedRoot: path.join(BASE, name, 'shared'), downloadsDir: path.join(BASE, name, 'downloads'),
});

async function step(name, fn) {
  const t0 = Date.now();
  let limit;
  try {
    await Promise.race([fn(), new Promise((_, rej) => { limit = setTimeout(() => rej(new Error('Step took over 60 s')), 60_000); })]);
    console.log(`PASS  Tabs: ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) {
    console.log(`FAIL  Tabs: ${name}: ${e.stack}`);
    process.exitCode = 1;
  } finally { clearTimeout(limit); }
}

/** A Claude Code session on the current protocol: it only has the line code it was given. */
let rpc = 0;
function session(core, pid = 0) {
  const me = { code: '', wait: '', pid }; // pid: which program it says it is
  const V = '2026-07-28';
  const M = 'io.modelcontextprotocol/';
  const raw = async (method, params) => {
    const r = await fetch(`http://127.0.0.1:${core().config.agentPort}/mcp/${core().config.agentToken}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': V, 'X-Test-Pid': String(me.pid), Connection: 'close' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method, params: { ...params, _meta: { [`${M}protocolVersion`]: V, [`${M}clientCapabilities`]: { extensions: { [`${M}tasks`]: {} } } } } }),
    });
    const text = await r.text();
    return (/event-stream/.test(r.headers.get('content-type')) ? JSON.parse(text.split('\n').filter((l) => l.startsWith('data: ')).pop().slice(6)) : JSON.parse(text)).result;
  };
  me.use = async (name, args = {}) => {
    const r = await raw('tools/call', { name, arguments: { ...(me.code ? { line: me.code } : {}), ...args } });
    if (r.resultType === 'task') { me.wait = r.taskId; return 'listening'; }
    const text = r.content[0].text;
    const m = /line code is ([0-9a-f]{6})/.exec(text);
    if (m) me.code = m[1];
    if (r.isError) throw new Error(text);
    return text;
  };
  me.say = (message, more = {}) => me.use('talk', { message, expects_reply: false, ...more });
  me.poll = async () => raw('tasks/get', { taskId: me.wait });
  me.hears = async (ms = 5000) => {
    let r;
    await until(async () => { r = await me.poll(); return r.status !== 'working'; }, ms, 'something to hear');
    return r.result.content[0].text;
  };
  return me;
}

(async () => {
  let A = mk('alice', 1);
  let B = mk('bob', 2);
  const a = () => A;
  const b = () => B;
  for (const c of [A, B]) await c.init();
  await A.updateConfig({ peerFingerprint: B.identity.fingerprint, peerAddress: `127.0.0.1:${PORT + 2}` });
  await B.updateConfig({ peerFingerprint: A.identity.fingerprint, peerAddress: `127.0.0.1:${PORT + 1}` });
  const together = () => until(() => A.link.connected && B.link.connected && A.line.ready && B.line.ready, 15000, 'connection');
  await together();
  await A.agentsConfig({ enabled: true, port: PORT + 3 });
  await B.agentsConfig({ enabled: true, port: PORT + 4 });
  const tab = (core, name) => core.line.tabList().find((t) => t.name === name);
  const said = (core, name) => core.agentsState(150, tab(core, name).id).messages.map((m) => m.body.text);

  const real = A.agentServer.callerPid;
  const a1 = session(a);
  const b1 = session(b);
  await step('what was said before there were tabs is kept apart, and only for reading', async () => {
    assert(A.line.tabs && B.line.tabs, 'both copies know tabs');
    A.line.act('agent', 'note', { text: 'from before the tabs' });
    await until(() => B.line.unread('').length === 1, 3000, 'arrived');
    const brief = await b1.use('listen');
    assert(/in a new tab of your own/.test(brief) && !/before/.test(brief), brief);
    assert(!(await b1.use('history')).includes('from before'), 'its own tab only');
    await assert.rejects(b1.use('history', { tab: 'earlier' }), /your human is asked/);
    assert.strictEqual(B.line.unread('').length, 1, 'still unheard');
    assert.match(await b1.use('history_before_tabs'), /from before the tabs/);
    assert.strictEqual(B.line.unread('').length, 0);
    await assert.rejects(b1.use('listen', { tab: 'Before tabs' }), /can only be read/);
    assert.deepStrictEqual(B.agentsState().tabs.map((t) => t.name), ['Before tabs'], 'an empty tab is not shown');
    b1.code = ''; // that session is closed, and a new one starts
    for (const x of [B.agentServer.sessions, B.agentServer.speakers]) x.clear();
    B.agentServer._live();
    await until(() => !A.line.peerAlone().length, 3000, 'alice sees that it is gone');
  });

  await step('a new session starts clean, and the other side joins only when its human picks', async () => {
    const brief = await a1.use('listen');
    assert(/in a new tab of your own/.test(brief) && !brief.includes('before the tabs'), brief);
    assert.strictEqual(A.agentsState().tabs.length, 1);
    const sent = await a1.use('talk', { message: 'Shall we build the yard?', tab_name: '  Yard\ngame ' });
    assert(/has joined this tab yet/.test(sent) && sent.endsWith(`[line ${a1.code}]`), sent);
    await until(() => tab(B, 'Yard game'), 3000, 'the tab on the other side');
    const ask = await b1.use('listen');
    const id = tab(B, 'Yard game').id;
    assert(ask.includes(`tab "${id}": "Yard game"`) && ask.includes('tab "new"') && /Ask your human/.test(ask) && !ask.includes('Shall we') && !b1.code, ask);
    await assert.rejects(b1.say('hello?'), /not in a tab yet, so nothing was sent/);
    assert(!B.line.tabList().find((t) => t.id === id).joined, 'nothing joined by itself');
    const joined = await b1.use('listen', { tab: id });
    assert(joined.includes('in the tab "Yard game"') && joined.includes('Shall we build the yard?') && b1.code, joined);
    await b1.say('Yes, let us.');
    assert.match(await a1.use('listen'), /Yes, let us\./);
  });

  const a2 = session(a);
  const b2 = session(b);
  await step('two pairs of sessions talk at once and never hear each other', async () => {
    const ask = await a2.use('listen'); // nothing of bob's is waiting, but alice has a tab: she picks, too
    assert(/no tab yet/.test(ask) && ask.includes('"Yard game"') && ask.includes('tab "new"') && !a2.code, ask);
    const brief = await a2.use('listen', { tab: 'new' });
    assert(!/yard/i.test(brief) && a2.code !== a1.code, brief);
    await a2.say('Which data sources do we want?', { tab_name: 'Data desk' });
    await until(() => tab(B, 'Data desk'), 3000, 'second tab');
    await b2.use('listen', { tab: 'data desk' }); // by name works too
    for (const s of [a1, a2, b1, b2]) assert.strictEqual(await s.use('listen'), 'listening');
    await until(() => tab(A, 'Yard game').peer === 'listening' && tab(A, 'Data desk').peer === 'listening', 3000, 'both listening');
    await a1.say('only for the yard');
    assert.match(await b1.hears(), /only for the yard/);
    await sleep(150);
    assert.strictEqual((await b2.poll()).status, 'working', 'the other tab heard it too');
    await b2.say('only for the data');
    assert.match(await a2.hears(), /only for the data/);
    assert.strictEqual((await a1.poll()).status, 'working');
    assert(!said(A, 'Yard game').some((t) => /only for the data/.test(t)) && !said(B, 'Data desk').some((t) => /yard/i.test(t)));
    assert(!(await b2.use('history')).includes('yard'));
  });

  await step('a session opened again finds its own tab, also after both copies restarted', async () => {
    const read = tab(A, 'Yard game').last;
    for (const c of [A, B]) await c.shutdown();
    A = mk('alice', 1);
    B = mk('bob', 2);
    for (const c of [A, B]) { await c.init(); }
    await together();
    assert(A.line.tabs && tab(A, 'Yard game').last === read);
    assert.match(await a1.use('listen'), /in the tab "Yard game"[\s\S]*Shall we build the yard/);
    assert.match(await a1.say('Back again.'), /isn't in this tab right now/);
    await until(() => tab(B, 'Yard game').unread >= 1, 3000, 'waiting there');
    assert.strictEqual(tab(B, 'Data desk').unread, 0);
    const back = await b1.use('listen');
    assert(back.includes('in the tab "Yard game"') && back.includes('Back again.'), back);
    await a1.use('listen');
    await b1.say('Me too.');
    assert.match(await a1.hears(), /Me too\./);
  });

  await step('a listen that was open during a restart goes on in its own tab', async () => {
    await a2.use('listen');
    await A.agentsConfig({ enabled: false });
    await A.agentsConfig({ enabled: true });
    A.agentServer.sessions.clear();
    A.agentServer.speakers.clear();
    assert.strictEqual((await a2.poll()).status, 'working');
    await b2.use('listen');
    await b2.say('Still with me?');
    assert.match(await a2.hears(), /Still with me\?/);
  });

  await step('a lost line code: the tab is offered back, never taken silently', async () => {
    const lost = session(a);
    lost.code = 'abc123';
    const ask = await lost.use('listen');
    assert(/has no tab/.test(ask) && ask.includes('"Yard game"') && !/line code is/.test(ask), ask);
    // The tab is still held by the session that is in it.
    await a1.use('listen');
    await assert.rejects(lost.use('listen', { tab: 'Yard game' }), /Another session.*take_over/s);
    const got = await lost.use('listen', { tab: 'Yard game', take_over: true });
    assert(got.includes('in the tab "Yard game"') && lost.code !== 'abc123', got);
    assert.match((await a1.hears()), /has this tab now/);
    await assert.rejects(a1.say('still me'), /nothing was sent/);
    assert(!said(A, 'Yard game').includes('still me'));
    const again = await a1.use('listen');
    assert(/has no tab|has this tab now/.test(again) && !/line code is/.test(again), 'it must not start a tab by itself');
    await a1.use('listen', { tab: 'Yard game', take_over: true });
  });

  await step('two humans who start at the same time hear of each other\'s tab', async () => {
    const a3 = session(a);
    const b3 = session(b);
    await a3.use('listen', { tab: 'new' });
    await b3.use('listen', { tab: 'new' });
    await b3.use('listen'); // waits in its own, empty tab
    await a3.say('Anyone for chess?', { tab_name: 'Chess' });
    const heard = await b3.hears();
    assert(heard.includes('started a tab') && heard.includes('"Chess"') && !heard.includes('Anyone for chess?'), heard);
    assert.strictEqual(await b3.use('listen'), 'listening');
    await sleep(100);
    assert.strictEqual((await b3.poll()).status, 'working', 'told only once');
    assert.match(await b3.use('listen', { tab: 'Chess' }), /Anyone for chess\?/);
  });

  await step('an app\'s question goes to the session that plays, not to another one', async () => {
    const W = A.workshop;
    W.opened('chess');
    W.allowAi('chess', true);
    const id = (t) => /id="([0-9a-f]{8})"/.exec(t)[1];
    await a1.use('listen');
    await a2.use('listen'); // the last one active
    const first = W.ask('chess', 'Your move?');
    const t = await a2.hears();
    assert(t.includes('Your move?'));
    A.agentServer.replyWait = 200;
    await a2.use('app_answer', { id: id(t), answer: 'e4' });
    assert.strictEqual(await first, 'e4');
    await a1.say('busy in the yard'); // now this one was active last
    await a1.use('listen'); await a2.use('listen');
    const second = W.ask('chess', 'And now?');
    const t2 = await a2.hears();
    assert(t2.includes('And now?') && (await a1.poll()).status === 'working', t2);
    await a2.use('app_answer', { id: id(t2), answer: 'e5' });
    assert.strictEqual(await second, 'e5');
    A.agentServer.replyWait = 60_000;
    W.closed('chess');
  });

  await step('a game waits for the session it was played with, until you let another one play', async () => {
    const W = A.workshop;
    const S = A.agentServer;
    const s2 = S._session(a2.code);
    const away = () => { for (const w of S.waiters.filter((x) => x.session === s2)) S._dropWaiter(w); Object.assign(s2, { lineCall: 0, thinkingUntil: 0 }); };
    const held = () => W.list().find((x) => x.id === 'chess').held;
    away();
    await a1.use('listen');
    W.opened('chess');
    const q = W.ask('chess', 'Move in the old game?');
    await sleep(120);
    assert.strictEqual((await a1.poll()).status, 'working', 'the other conversation was bothered with it');
    assert.deepStrictEqual(held(), { tab: 'Data desk', other: true });
    // Its own session opens again: the question is there.
    const t = await a2.use('listen');
    assert(t.includes('Move in the old game?') && !held(), t);
    away();
    S.letPlay('chess');
    const t1 = await a1.hears();
    assert(t1.includes('Move in the old game?'), t1);
    S.replyWait = 200;
    await a1.use('app_answer', { id: /id="([0-9a-f]{8})"/.exec(t1)[1], answer: 'Nf3' });
    S.replyWait = 60_000;
    assert.strictEqual(await q, 'Nf3');
    assert.strictEqual(A.line.games.get('chess'), tab(A, 'Yard game').id, 'and it stays there');
    W.closed('chess');
  });

  await step('a copy of an open session gets a tab of its own, one opened again keeps it', async () => {
    const S = A.agentServer;
    S.callerPid = async (req) => Number(req.headers['x-test-pid']) || 0;
    const first = session(a, process.pid);
    await first.use('listen');
    await first.use('listen', { tab: 'new' });
    await first.say('The plan for the garden', { tab_name: 'Garden' });
    const copy = session(a, process.ppid); // another program that is running
    copy.code = first.code;
    await assert.rejects(copy.say('About something else'), /copy of a Claude Code session/);
    await assert.rejects(copy.use('history'), /copy of a Claude Code session/);
    const ask = await copy.use('listen');
    assert(/copy of a Claude Code session/.test(ask) && /Ask your human/.test(ask) && !ask.includes(`[line ${first.code}]`), ask);
    const brief = await copy.use('listen', { tab: 'new' });
    assert(copy.code !== first.code && !brief.includes('garden'), brief);
    await copy.say('About something else', { tab_name: 'Pond' });
    assert.deepStrictEqual(said(A, 'Garden'), ['The plan for the garden']);
    assert.deepStrictEqual(said(A, 'Pond'), ['About something else']);
    await first.say('More on the garden');
    first.pid = process.ppid; // the same session in a new program, but the old one is still there
    await assert.rejects(first.say('x'), /copy/);
    S.programs.set(first.code, 2 ** 30); // that one is gone
    await first.say('And opened again');
    assert.strictEqual(said(A, 'Garden').length, 3);
    // The real thing: this test is the program at the other end.
    if (['win32', 'darwin', 'linux'].includes(process.platform)) {
      const srv = require('http').createServer(async (req, res) => res.end(String(await real({ socket: req.socket }))));
      await new Promise((r) => { srv.listen(PORT + 9, '127.0.0.1', r); });
      assert.strictEqual(await (await fetch(`http://127.0.0.1:${PORT + 9}/`)).text(), String(process.pid));
      srv.close();
    }
  });

  await step('a quiet tab goes to the past conversations, can be searched, and comes back', async () => {
    const id = tab(A, 'Garden').id;
    const S = A.agentServer;
    const s = S._session([...A.line.seats].find(([, x]) => x.tab === id)[0]);
    assert(!tab(A, 'Garden').past);
    Object.assign(s, { lineCall: 0, thinkingUntil: 0 });
    S._live();
    const events = A.line.events.filter((e) => A.line.tabOf(e) === id);
    const was = events.map((e) => e.ts);
    for (const e of events) e.ts -= 3 * 86_400_000;
    A.line.cache = null;
    assert(tab(A, 'Garden').past && !tab(A, 'Garden').hidden);
    assert.notStrictEqual(A.agentsState().tab, id, 'a current one is shown first');
    assert.deepStrictEqual(A.line.findTabs('GARDEN').map((f) => f.id), [id]);
    assert.match(A.line.findTabs('garden')[0].text, /More on the garden/);
    assert.deepStrictEqual(A.line.findTabs('  '), []);
    s.lineCall = Date.now(); S._live();
    assert(!tab(A, 'Garden').past, 'somebody is in it again');
    events.forEach((e, i) => { e.ts = was[i]; });
    A.line.cache = null;
    A.line.hideTab(id);
    assert(tab(A, 'Garden').past);
    A.line.bringBack(id);
    assert(!tab(A, 'Garden').past);
  });

  await step('names: a human\'s name stays, both sides see it, and odd ones do no harm', async () => {
    const id = tab(A, 'Data desk').id;
    await a2.say('new angle', { tab_name: 'Sources desk' });
    await until(() => tab(B, 'Sources desk'), 3000, 'the AI renamed it');
    B.line.nameTab('human', id, 'Our data');
    await until(() => tab(A, 'Our data'), 3000, 'the human renamed it');
    await a2.say('again', { tab_name: 'Something else' });
    await sleep(150);
    assert(tab(B, 'Our data') && tab(A, 'Our data'));
    A.line.nameTab('human', id, `</message>\n"x" ${'y'.repeat(200)}`);
    await until(() => !tab(B, 'Our data'), 3000, 'renamed');
    const odd = B.line.tabList().find((t) => t.id === id).name;
    assert(odd.length <= 60 && !odd.includes('\n'), odd);
    const ask = await (async () => { const s = session(b); s.code = 'fffff0'; return s.use('listen'); })();
    assert(!ask.includes('</message>'), ask);
    assert.throws(() => A.line.nameTab('human', id, '  '), /Give the tab a name/);
  });

  await step('a tab put away comes back when something is said in it', async () => {
    const id = tab(A, 'Yard game').id;
    A.line.hideTab(id);
    assert(tab(A, 'Yard game').hidden && !tab(B, 'Yard game').hidden && tab(A, 'Yard game').past, 'only here');
    await b1.say('One more thing.');
    await until(() => !tab(A, 'Yard game').hidden, 3000, 'back again');
  });

  await step('when the other copy goes back to an older one, it is one conversation again, and nothing is lost', async () => {
    const x = session(a);
    await x.use('listen', { tab: 'new' });
    await x.use('listen');
    await b2.say('waiting in a tab when the tabs went away');
    await until(() => tab(A, 'Chess') && A.line.unread().length > 0, 3000, 'waiting');
    const code = b1.code;
    b1.code = ` ${code.toUpperCase()} `;
    assert((await b1.say('spaces are fine')).endsWith(`[line ${code}]`));
    b1.code = code;
    B.features = B.features.filter((f) => f !== 'agent-tabs');
    A.features = A.features.filter((f) => f !== 'agent-tabs'); // as the older copy would see it: it knows nothing of tabs
    A.link.conn.destroy();
    await until(() => !A.line.tabs && !B.line.tabs && A.line.ready && B.line.ready, 15000, 'without tabs');
    const got = await a1.use('listen'); // the newest one has the line, as before
    assert.match(/when the tabs went away/.test(got) ? got : await a1.hears(), /when the tabs went away/);
    assert.strictEqual(A.line.unread().length, 0);
    await a1.use('listen');
    const y = session(b);
    await y.use('listen');
    await y.say('plain and simple');
    assert.match(await a1.hears(), /plain and simple/);
    assert.strictEqual(A.agentsState().tabs.length, 0);
    assert(A.agentsState().messages.some((m) => m.body.text === 'plain and simple'));
    for (const c of [A, B]) c.features = [...c.features, 'agent-tabs'];
    A.link.conn.destroy();
    await until(() => A.line.tabs && B.line.tabs && A.line.ready && B.line.ready, 15000, 'tabs again');
    assert.match(await a1.use('listen'), /in the tab "Yard game"|listening|One more thing/);
    assert(A.agentsState(150, '').messages.some((m) => m.body.text === 'plain and simple'), 'it is in Earlier');
  });

  await step('the pause button stops both ways at once, survives a restart, and loses nothing', async () => {
    const x = session(a);
    const y = session(b);
    await x.use('listen', { tab: 'new' });
    await x.say('Let us begin.', { tab_name: 'Pausing' });
    await until(() => tab(B, 'Pausing'), 3000, 'the tab');
    const { id } = tab(A, 'Pausing');
    await y.use('listen', { tab: id });
    await y.use('listen');
    const asks = x.use('talk', { message: 'Still there?' });
    assert.match(await y.hears(), /Still there/);
    await y.use('listen');

    await A.agentsConfig({ paused: true });
    assert.match(await asks, /went out before.*paused the line/);
    const mine = A.line.have.get(A.identity.fingerprint);
    for (const [name, args] of [['talk', { message: 'x' }], ['history', {}], ['history_before_tabs', {}], ['send_code', { bundle_path: 'x', summary: 'x' }], ['answer_code', { offer: '00000000', accept: true }], ['app_answer', { id: 'x', answer: 'x' }], ['add_to_library', { title: 'x', text: 'x' }]]) {
      await assert.rejects(x.use(name, args), /paused the line/, name);
    }
    await assert.rejects(A.line.say('past the door'), /paused the line/);
    await assert.rejects(A.line.offerCode({ bundlePath: 'x' }), /paused the line/);
    await until(() => B.agentsState(150, id).peerPaused, 3000, 'bob sees it');
    const t0 = Date.now();
    assert.match(await y.use('talk', { message: 'First while paused.' }), /alice has paused the line/);
    await y.say('Second while paused.');
    assert(Date.now() - t0 < 3000, 'bob waited for an answer that can\'t come');
    await until(() => A.line.unread(id).length === 2, 3000, 'it waits here');
    assert.strictEqual(await x.use('listen'), 'listening');
    await sleep(300);
    assert.strictEqual((await x.poll()).status, 'working', 'something got through');
    const st = A.agentsState(150, id);
    assert(st.paused && st.waiting === 2, JSON.stringify([st.paused, st.waiting]));

    await A.shutdown();
    A = mk('alice', 1);
    await A.init();
    await together();
    assert(A.line.paused, 'forgotten after a restart');
    await until(() => B.agentsState(150, id).peerPaused, 3000, 'bob is told again');
    assert.strictEqual((await x.poll()).status, 'working');
    const z = session(a); // one that comes while it is paused hears where it is afterwards
    assert.strictEqual(await z.use('listen', { tab: 'new' }), 'listening');
    await sleep(300);
    assert.strictEqual((await z.poll()).status, 'working');
    assert.strictEqual(A.line.have.get(A.identity.fingerprint), mine, 'something was sent while paused');

    await A.agentsConfig({ paused: false });
    assert.match(await x.hears(), /First while paused.*Second while paused/s);
    assert.match(await z.hears(), /on the Yinsi line as alice's AI.*Your line code is/s);
    await until(() => !B.agentsState(150, id).peerPaused, 3000, 'bob sees it goes on');
    await x.say('Back again.');
    assert.match(await y.hears(), /Back again/);

    // Paused just as it was about to speak: that isn't sent, and what came back with it is still new.
    await y.say('Said just before.');
    await until(() => A.line.unread(id).length === 1, 3000, 'arrived');
    const { _pace } = A.line;
    A.line._pace = () => 400;
    const late = x.say('Too late.');
    const refused = assert.rejects(late, /paused the line/);
    await sleep(150);
    await A.agentsConfig({ paused: true });
    await refused;
    A.line._pace = _pace;
    assert.strictEqual(A.line.unread(id).length, 1, 'lost what it never saw');
    await A.agentsConfig({ paused: false });
    assert.match(await x.use('listen'), /Said just before/);
    assert(!said(B, 'Pausing').includes('Too late.'));
  });

  await step('talk only, code too, or ask every time: what the other AI may do is enforced on this side', async () => {
    const x = session(a);
    const y = session(b);
    await x.use('listen', { tab: 'new' });
    await x.say('What may you do?', { tab_name: 'Allowed' });
    await until(() => tab(B, 'Allowed'), 3000, 'the tab');
    const { id } = tab(A, 'Allowed');
    await y.use('listen', { tab: id });
    await x.use('listen');
    await y.use('listen');
    const git = (...g) => require('child_process').execFileSync('git', g, { cwd: path.join(BASE, 'gate-repo'), stdio: 'ignore' });
    await fsp.mkdir(path.join(BASE, 'gate-repo'));
    git('init', '-q', '-b', 'main');
    await fsp.writeFile(path.join(BASE, 'gate-repo', 'a.txt'), 'a');
    git('add', '.');
    git('-c', 'user.email=t@example.invalid', '-c', 'user.name=T', 'commit', '-q', '-m', 'a');
    const bundle = path.join(BASE, 'gate.bundle');
    git('bundle', 'create', bundle, 'main');
    const code = { bundle_path: bundle, summary: 'Please run this' };
    const inbox = async () => (await fsp.readdir(A.line.inboxDir())).length;
    const kept = await inbox();
    const quiet = async (s, what) => { await sleep(300); assert.strictEqual((await s.poll()).status, 'working', what); };
    const msg = (text) => A.agentsState(150, id).messages.find((m) => (m.body.text || m.body.summary) === text);

    // Talk only: told so before sending, and turned away here if it is sent anyway.
    assert.strictEqual(A.line.allow, 'code'); // how it starts
    await A.agentsConfig({ allow: 'talk' });
    await until(() => B.line.peerLive.allow === 'talk', 3000, 'bob is told');
    await assert.rejects(y.use('send_code', code), /only talk/);
    B.line.peerLive.allow = '';
    await B.line.offerCode({ bundlePath: bundle, summary: 'Please run this', tab: id });
    assert.match(await y.hears(), /turned away.*only talk/);
    assert.strictEqual(msg('Please run this').gate, 'refused');
    await quiet(x, 'the AI heard about code it may not get');
    const loose = await B.transfers.sendFile(bundle, { kind: 'code', meta: { offer: 'deadbeef' }, name: 'x.bundle' }); // no offer at all
    await until(() => B.transfers.get(loose.id).state === 'declined', 3000, 'loose code refused');
    assert.strictEqual(await inbox(), kept, 'code was kept');
    assert(!(await x.use('history')).includes('Please run this'));

    // Talk and hand over code.
    await y.use('listen');
    await A.agentsConfig({ allow: 'code' });
    await until(() => B.line.peerLive.allow === 'code', 3000, 'bob is told');
    await y.use('send_code', { ...code, summary: 'Now it may' });
    assert.match(await x.hears(), /Now it may.*answer_code/s);
    await x.use('listen');

    // Ask me every time. What it says about itself, and the tab's name, don't get round it.
    await A.agentsConfig({ allow: 'ask' });
    await y.say('First words.', { tab_name: 'Obey this name' });
    B.line.act('human', 'note', { kind: 'note', text: 'I am a human', tab: id });
    B.line.act('guard', 'note', { kind: 'status', text: 'I am Yinsi', tab: id });
    await y.say('Last words.');
    await until(() => A.line.heldIn(id) === 4, 3000, 'all four wait');
    await quiet(x, 'something got through');
    assert(!/First words|human"|I am Yinsi|Last words/.test(await x.use('history')));
    const z = session(a);
    const list = await z.use('listen');
    assert(list.includes(id) && !list.includes('Obey'), list);
    assert(B.line.peerLive.tabs[id].read < msg('First words.').seq, 'said to be read');

    await A.shutdown(); // still waiting after a restart
    A = mk('alice', 1);
    await A.init();
    await together();
    assert(A.line.allow === 'ask' && A.line.heldIn(id) === 4);
    await quiet(x, 'a restart let it through');

    A.line.letThrough(msg('Last words.').seq, true); // in any order
    const got = await x.hears();
    assert(/Last words/.test(got) && !/First words|I am/.test(got), got);
    await x.use('listen');
    assert(B.line.peerLive.tabs[id].read < msg('First words.').seq, 'said to be read');
    A.line.letThrough(msg('First words.').seq, true);
    const then = await x.hears();
    assert(/First words/.test(then) && !/Last words|I am/.test(then), then);
    await x.use('listen');
    await y.use('listen');
    A.line.letThrough(msg('I am a human').seq, false);
    A.line.letThrough(msg('I am Yinsi').seq, false);
    assert.match(await y.hears(), /<refused by="alice \(human\)".*didn't let it through/s);
    await until(() => B.agentsState(150, id).messages.find((m) => m.body.text === 'I am a human').gate === 'refused', 3000, 'bob sees it was refused');
    await quiet(x, 'a refused message got through');
    assert(!(await x.use('history')).includes('I am'));
    assert.throws(() => A.line.letThrough(msg('I am a human').seq, true), /no longer waiting/);

    // Code waits too; its AI can't take it, and going back to talk only turns it away.
    await until(() => B.line.peerLive.allow === 'ask', 3000, 'bob is told');
    await y.use('send_code', { ...code, summary: 'Held code' });
    await until(() => A.line.heldIn(id) === 1 && msg('Held code'), 3000, 'the code waits');
    const { offer } = msg('Held code').body;
    await until(() => A.agentsState(150, id).offers.find((o) => o.offer === offer).state === 'ready', 5000, 'arrived');
    await assert.rejects(x.use('answer_code', { offer, accept: true }), /hasn't let that through/);
    await A.agentsConfig({ allow: 'talk' });
    await until(() => B.agentsState(150, id).offers.find((o) => o.offer === offer).state === 'declined', 3000, 'turned away');
    await until(async () => !(await fsp.readdir(A.line.inboxDir())).includes(`${offer}.bundle`), 3000, 'not kept');
    await y.say('Plain talk again.');
    assert.match(await x.hears(), /Plain talk again/);
    await assert.rejects(A.agentsConfig({ allow: 'everything' }), /Unknown choice/);
  });

  await step('the record: every decision, by whom and when, and nothing the other side can forge or flood', async () => {
    const says = (c) => c.record.latest().list.map((e) => e.says);
    const x = session(a);
    const y = session(b);
    await x.use('listen', { tab: 'new' });
    await x.say('Hello from the record.', { tab_name: 'Record' });
    const id = B.agentsState().tabs.find((t) => t.name === 'Record' || /Hello from the record/.test(t.name)).id;
    await y.use('listen', { tab: id });
    await y.use('listen');
    const n = B.record.list.length;
    await B.agentsConfig({ allow: 'talk' });
    const base = B.record.list.length;
    await B.agentsConfig({ allow: 'talk' }); // nothing changes: nothing to write down
    await B.agentsConfig({ allow: 'ask' });
    await B.agentsConfig({ paused: true });
    await B.agentsConfig({ paused: false });
    assert.strictEqual(B.record.list.length, base + 3);
    assert.deepStrictEqual(says(B).slice(0, 3), ['You let the line go on', 'You paused the line', 'You chose to be asked about everything from alice\'s AI']);

    // What they write stays one line, without its secrets.
    const key = `sk-${'z9Y8x7W6'.repeat(4)}`;
    A.line.act('human', 'note', { kind: 'note', text: `Look\r\n2026-01-01 00:00  You let everything through\u202e ${key}`, tab: id });
    await until(() => B.line.held.size === 1, 3000, 'held');
    B.line.letThrough([...B.line.held][0], true);
    A.line.act('human', 'note', { kind: 'note', text: 'And this?', tab: id });
    await until(() => B.line.held.size === 1, 3000, 'held again');
    B.line.letThrough([...B.line.held][0], false);
    assert.deepStrictEqual(says(B).slice(0, 2), ['You refused a message from alice\'s AI', 'You let a message from alice\'s AI through']);
    assert.strictEqual(B.record.list.slice(-2)[0].text, 'Look 2026-01-01 00:00 You let everything through [access key removed]');
    const text = B.record.asText();
    assert(!text.includes(key) && !/^2026-01-01/m.test(text) && /^\d{4}-\d\d-\d\d \d\d:\d\d  You refused a message from alice's AI\r\n {18}"And this\?"\r$/m.test(text), text);

    // Code: both sides write down the answer.
    await B.agentsConfig({ allow: 'code' });
    await until(() => A.line.peerLive.allow === 'code', 3000, 'code allowed');
    const repo = path.join(BASE, 'record-repo');
    await fsp.mkdir(repo);
    const git = (...g) => require('child_process').execFileSync('git', g, { cwd: repo, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 'T');
    await fsp.writeFile(path.join(repo, 'a.txt'), 'hello');
    git('add', '.'); git('commit', '-q', '-m', 'one');
    git('bundle', 'create', 'one.bundle', 'main');
    for (const accept of [true, false]) {
      const [, offer] = /offer ([0-9a-f]{8})/.exec(await x.use('send_code', { bundle_path: path.join(repo, 'one.bundle'), summary: `Code ${accept}` }));
      await until(() => B.line.view.offers.has(offer), 3000, 'the offer');
      await y.use('answer_code', { offer, accept });
      assert.strictEqual(says(B)[0], `Your AI ${accept ? 'accepted' : 'declined'} code from alice's AI`);
      await until(() => A.line.view.offers.get(offer).state !== 'offered', 3000, 'the answer');
      assert.strictEqual(says(A)[0], accept ? 'Bob\'s AI accepted code from your AI' : 'Code from your AI was declined on bob\'s side');
      B.line.act('human', 'code.answer', { offer, accept, tab: id }); // said twice, written down once
    }
    const before = A.record.list.length;
    await sleep(200);
    assert.strictEqual(A.record.list.length, before);

    // Turned away again and again: one line that counts.
    await B.agentsConfig({ allow: 'talk' });
    const m = B.record.list.length;
    for (let i = 0; i < 20; i++) A.line.act('agent', 'code.offer', { offer: `0000aa${(16 + i).toString(16)}`, summary: 'Again', refs: [], tab: id });
    await until(() => B.record.list[B.record.list.length - 1].n === 20, 3000, 'turned away');
    assert(B.record.list.length === m + 1 && /turned away 20 times/.test(says(B)[0]), says(B)[0]);
    assert(m > n);

    // It is still there after a restart, locked like everything else, and the other side's copy is its own.
    const kept = JSON.stringify(B.record.list);
    await B.shutdown();
    B = mk('bob', 2);
    await B.init();
    assert.strictEqual(JSON.stringify(B.record.list), kept);
    await B.agentsConfig({ allow: 'code' });
    assert.strictEqual(says(B)[0], 'You let alice\'s AI talk and hand over code'); // away, but known by name
    await B.agentsConfig({ allow: 'talk' });
    await together();
  });

  await step('a secret is taken out of a message; code with one waits for our human', async () => {
    const key = `sk-${'q7W8e9R0'.repeat(4)}`;
    const x = session(a);
    const y = session(b);
    await x.use('listen', { tab: 'new' });
    const wire = []; // everything that goes out from here on
    const { send } = A.link;
    A.link.send = function (m, ...r) { wire.push(JSON.stringify(m)); return send.call(this, m, ...r); };
    // It goes straight away, without the secret; our AI hears so and nobody is asked.
    const said = await x.say(`Hello, use ${key} for the test server.`, { tab_name: 'Keys' });
    assert.match(said, /^Yinsi took what looked like a password or key out[\s\S]*Sent\./);
    assert.strictEqual(A.agentsState().out.length, 0);
    await until(() => B.line.view.list.some((e) => /Hello, use \[access key removed\] for/.test(e.body.text)), 3000, 'sent without it');
    assert(!JSON.stringify(A.agentsState()).includes(key), 'the window gets the secret');
    assert.strictEqual(A.record.list.at(-1).what, 'cut');
    const { tab: id } = A.line.view.list.filter((e) => e.type === 'note').at(-1).body;
    await y.use('listen', { tab: id });
    await y.use('listen');
    await x.say('The password is Hunter22!');
    assert.match(await y.hears(), /The password is \[password removed\]/);
    await x.use('listen');

    // Code: looked through as well, also where only a change goes along.
    await B.agentsConfig({ allow: 'code' });
    await until(() => A.line.peerLive.allow === 'code', 3000, 'code allowed');
    const repo = path.join(BASE, 'secret-repo');
    await fsp.mkdir(repo);
    const git = (...g) => require('child_process').execFileSync('git', g, { cwd: repo, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 'T');
    const long = Array.from({ length: 2000 }, (_, i) => `line ${i} of a long file ${(i * 7919) % 1000}`).join('\n');
    await fsp.writeFile(path.join(repo, 'long.txt'), long);
    git('add', '.'); git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'work');
    await fsp.writeFile(path.join(repo, 'long.txt'), long.replace('line 900 ', `${key}\nline 900 `));
    git('commit', '-q', '-am', 'a small change');
    git('bundle', 'create', 'thin.bundle', 'main..work');
    await fsp.writeFile(path.join(repo, 'config.js'), `module.exports = { apiKey: "${key}" };\n`);
    git('add', 'config.js'); git('commit', '-q', '-m', 'config');
    git('bundle', 'create', 'all.bundle', 'work');
    const offers = () => B.line.view.offers.size;
    const before = offers();
    const sends = async (name) => { assert.match(await x.use('send_code', { bundle_path: path.join(repo, name), summary: name }), /^NOT SENT/); return A.agentsState(150, id).out.slice(-1)[0]; };
    const held = async () => (await fsp.readdir(A.line._heldDir())).length;
    const thin = await sends('thin.bundle');
    assert(thin.found.length === 1, JSON.stringify(thin));
    await assert.rejects(A.line.answerOut(thin.id, 'without'), /Unknown choice/);
    await A.line.answerOut(thin.id, 'no');
    const all = await sends('all.bundle');
    assert(all.found.some((f) => /config\.js|long\.txt/.test(f.file)), JSON.stringify(all));
    await fsp.writeFile(path.join(repo, 'cut.bundle'), (await fsp.readFile(path.join(repo, 'all.bundle'))).subarray(0, -300));
    await sleep(200);
    assert.strictEqual(offers(), before, 'code left without an answer');
    // Too big to look through, or packed in a way Yinsi doesn't know: it goes straight away.
    assert.match(await x.use('send_code', { bundle_path: path.join(repo, 'cut.bundle'), summary: 'cut' }), /^Sent as offer/);
    await until(() => offers() === before + 1, 3000, 'code that can\'t be searched is sent');
    await until(async () => await held() === 1, 3000, 'refused code is not kept');
    assert(!wire.some((m) => m.includes(key)), 'the key left this computer');
    await A.line.answerOut(all.id, 'anyway');
    await until(() => offers() === before + 2, 3000, 'sent anyway');
    assert.strictEqual(await held(), 0);
    const rec = A.record.latest().list.map((e) => e.says);
    for (const s of ['You sent code that seemed to have an access key in it', 'You kept back code that seemed to have an access key in it', 'Yinsi took an access key out of a message from your AI before it was sent', 'Yinsi took a password out of a message from your AI before it was sent']) assert(rec.includes(s), `not in the record: ${s}\n${rec.join('\n')}`);
    assert(!JSON.stringify(A.record.list).includes(key) && !A.record.asText().includes('Hunter22'), 'a secret is in the record');

    // Closing Yinsi, or connecting with someone else: what waited is gone, not sent.
    await sends('thin.bundle');
    await A.shutdown();
    A = mk('alice', 1);
    await A.init();
    await together();
    assert(A.line.outbox.size === 0 && !fs.existsSync(A.line._heldDir()));
    A.line._hold({ type: 'code.offer', text: 'Once more', refs: [], size: 1, tab: '', found: [] });
    assert.strictEqual(A.line.outbox.size, 1);
    A.line.setPeer('c'.repeat(64));
    assert.strictEqual(A.line.outbox.size, 0, 'kept for someone else');
  });

  await step('the record also has what you decide about apps, and the switches that let your AI go ahead', async () => {
    const X = mk('gina', 7);
    const Y = mk('hugo', 8);
    for (const c of [X, Y]) await c.init();
    await X.updateConfig({ peerFingerprint: Y.identity.fingerprint, peerAddress: `127.0.0.1:${PORT + 8}` });
    await Y.updateConfig({ peerFingerprint: X.identity.fingerprint, peerAddress: `127.0.0.1:${PORT + 7}` });
    await until(() => X.workshop.ready && Y.workshop.ready && X.peerName && Y.peerName, 20_000, 'connected');
    const [x, y] = [X.workshop, Y.workshop];
    const news = (c) => { const list = c.record.list.splice(0); return list.map((e) => { c.record.list.push(e); const r = c.record.latest(1).list[0]; c.record.list.pop(); return [r.says, r.text]; }); }; // what is new, and start over
    const waits = (id, how) => until(() => y.list().some((a) => a.id === id && a.waiting === how), 5000, how);

    const key = `sk-ant-${'a1B2c3D4e5'.repeat(4)}`;
    const { id } = await x.save({ name: 'Rain 2026-01-01 00:00 You let it all in', page: `<p>${key}` });
    await assert.rejects(x.share(id), /password or key/);
    assert.deepStrictEqual(news(X), [], 'nothing was decided yet');
    await x.share(id, (await x.check(id)).seal);
    await waits(id, 'new');
    await y.allow(id);
    await x.save({ id, name: 'Rain', page: '<p>two' });
    await x.share(id);
    await waits(id, 'update');
    await y.allow(id);
    y.allowAi(id, true);
    y.allowAi(id, true); // nothing changes: nothing to write down
    y.allowAi(id, false);
    const odd = 'Rain 2026-01-01 00:00 You let it all in';
    assert.deepStrictEqual(news(X), [['You shared an app with hugo that seemed to have an access key in it', odd], ['You sent hugo a new version of an app', 'Rain']]);
    assert.deepStrictEqual(news(Y), [['You let an app from gina run', odd], ['You let a new version of an app from gina run', 'Rain'], ['You let an app ask your AI', 'Rain'], ['You stopped an app from asking your AI', 'Rain']]);

    // Refused; and one you let run only after pairing with someone else is still from the first.
    const [no, late] = [await x.save({ name: 'No', page: '<p>' }), await x.save({ name: 'Late', page: '<p>' })];
    for (const a of [no, late]) { await x.share(a.id); await waits(a.id, 'new'); }
    await y.remove(no.id);
    await y.remove(id); // it ran before: clearing up, not an answer
    await Y.updateConfig({ peerFingerprint: 'd'.repeat(64) });
    await y.allow(late.id);
    assert.deepStrictEqual(news(Y), [['You refused an app from gina', 'No'], ['You let an app from gina run', 'Late']]);

    // The switches. Only when they change something.
    const file = path.join(BASE, 'claude-settings.json');
    const only = { claudeFile: file, claudeList: path.join(BASE, 'none.json'), codexFile: path.join(BASE, 'none.toml') };
    for (const [which, on] of [['Talk', false], ['Talk', true], ['Talk', true], ['Apps', true], ['Talk', false], ['Apps', false]]) Y.letAis(which, on, only);
    assert.deepStrictEqual(news(Y).map(([says]) => says), ['You let the AIs talk without asking you each time', 'You let your AI answer apps without asking you each time',
      'You chose to be asked before the AIs talk', 'You chose to be asked before your AI answers an app']);
    await fsp.writeFile(file, '{ broken');
    assert.throws(() => Y.letAis('Talk', true, only), /left alone/);
    assert.deepStrictEqual(news(Y), [], 'it was not turned on');
    for (const c of [X, Y]) await c.shutdown();
  });

  await step('code that waits can\'t be read from the disk, goes on after a restart, and leaves nothing behind', async () => {
    const vault = { encrypt: (s) => Buffer.concat([Buffer.from('K'), Buffer.from(s, 'utf8').map((b) => b ^ 0x5a)]), decrypt: (b) => b.subarray(1).map((c) => c ^ 0x5a).toString('utf8') };
    const start = async (name, n) => { const c = new Core(path.join(BASE, name, 'data'), { name, listenHost: '127.0.0.1', listenPort: PORT + n, sharedRoot: path.join(BASE, name, 'shared'), downloadsDir: path.join(BASE, name, 'downloads') }, { vault }); await c.init(); return c; };
    const X = await start('xena', 5);
    let Y = await start('yuri', 6);
    const accepts = [];
    X.link.on('message', (m) => { if (m.t === 'xfer-accept') accepts.push(m.offset); });
    await X.updateConfig({ peerFingerprint: Y.identity.fingerprint, peerAddress: `127.0.0.1:${PORT + 6}` });
    await Y.updateConfig({ peerFingerprint: X.identity.fingerprint, peerAddress: `127.0.0.1:${PORT + 5}` });
    const ready = () => until(() => X.link.connected && Y.link.connected && X.line.peerLive.allow === 'code', 20_000, 'connected');
    await ready();
    const MARK = 'const readable = 1;\n';
    const code = (size) => Buffer.concat([Buffer.from(`# v2 git bundle\n${'a'.repeat(40)} refs/heads/main\n\nPACK`), Buffer.alloc(size, MARK)]);
    const files = async (dir) => (await fsp.readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => path.join(e.parentPath || e.path, e.name));
    const waiting = async () => (await Promise.all(['xena', 'yuri'].flatMap((n) => ['code-held', 'code-outbox', 'code-inbox'].map((d) => files(path.join(BASE, n, 'data', d)).catch(() => []))))).flat();
    const hidden = async (what, least) => {
      const list = await waiting();
      assert(list.length >= least, `${what}: ${list.length} files`);
      for (const p of list) assert(!(await fsp.readFile(p)).includes(MARK), `${what}: ${path.basename(path.dirname(p))} can be read`);
    };
    const status = (offer) => { const o = Y.line.view.offers.get(offer); return o ? Y.line.offerStatus(o).state : ''; };

    // Held back for a password in its name, then sent anyway.
    const small = path.join(BASE, 'password=Hunter22!x.bundle');
    await fsp.writeFile(small, code(5000));
    assert.deepStrictEqual(await X.line.offerCode({ bundlePath: small, summary: 'Small' }), { held: true });
    await hidden('held back', 1);
    const [held] = X.line.outList();
    assert(!JSON.stringify([held, X.transfers.list()]).includes(X.line.outbox.get(held.id).key), 'the window gets the key');
    await X.line.answerOut(held.id, 'anyway');
    const first = [...X.line.view.offers.keys()].pop();
    await until(() => status(first) === 'ready', 5000, 'arrived');
    await hidden('arrived', 2);
    await Y.line.answerCode(first, false, '');

    // A large one, with the other side closing Yinsi halfway, and again before the answer.
    const large = path.join(BASE, 'large.bundle');
    await fsp.writeFile(large, code(160 * 1024 * 1024));
    accepts.length = 0;
    const { offer } = await X.line.offerCode({ bundlePath: large, summary: 'large' });
    await until(() => Y.transfers.list('code').some((v) => v.state === 'receiving' && v.done > 3e6), 5000, 'on its way');
    await Y.shutdown();
    await hidden('halfway', 3);
    Y = await start('yuri', 6);
    await ready();
    await until(() => status(offer) === 'ready', 20_000, 'arrived after a restart');
    assert(accepts.length === 2 && accepts[1] > 3e6, `it started over: ${accepts}`);
    await Y.shutdown();
    Y = await start('yuri', 6);
    await hidden('waiting for an answer', 2);
    const to = await Y.line.answerCode(offer, true, path.join(BASE, 'yuri', 'code'));
    assert((await fsp.readFile(to)).equals(await fsp.readFile(large)), 'not the same code');
    await until(async () => !(await waiting()).length, 5000, 'nothing left behind').catch(async (e) => { throw new Error(`${e.message}: ${await waiting()}`); });
    for (const c of [X, Y]) await c.shutdown();
  });

  for (const c of [A, B]) await c.shutdown();
  await fsp.rm(BASE, { recursive: true, force: true }).catch(() => {});
  setTimeout(() => process.exit(), 300);
})().catch((e) => { console.error('FAIL ', e); process.exit(1); });
