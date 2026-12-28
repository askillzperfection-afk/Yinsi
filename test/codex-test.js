'use strict';
// Codex on the line: its settings file, how a session is recognised, and how
// Yinsi wakes one that has ended its turn. The Codex sessions are pretend ones
// that send what Codex 0.180.0 sends. No real settings are read or changed.
//   node test/codex-test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-codex-'));
process.env.CODEX_HOME = path.join(BASE, 'home');
process.env.CLAUDE_CONFIG_DIR = path.join(BASE, 'claude');
const { Core } = require('../src/core/core');
const { port } = require('./ports');
const codex = require('../src/core/codex');
const { TOOLS, INSTRUCTIONS } = require('../src/core/mcp');

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(f, ms, what) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await f()) return; await sleep(15); }
  throw new Error(`Timed out waiting for: ${what}`);
}
async function step(name, fn) {
  const t0 = Date.now();
  let limit;
  try {
    await Promise.race([fn(), new Promise((_, rej) => { limit = setTimeout(() => rej(new Error('Step took over 60 s')), 60_000); })]);
    console.log(`PASS  Codex: ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) {
    console.log(`FAIL  Codex: ${name}: ${e.stack}`);
    process.exitCode = 1;
  } finally { clearTimeout(limit); }
}

const PORT = port(41920);
const mk = (name, n) => new Core(path.join(BASE, name, 'data'), {
  name, listenHost: '127.0.0.1', listenPort: PORT + n, sharedRoot: path.join(BASE, name, 'shared'), downloadsDir: path.join(BASE, name, 'downloads'), internetEnabled: false,
});
const URL_ = 'http://127.0.0.1:1/mcp/abc';

let rpc = 0;
async function post(core, body, headers = {}) {
  const r = await fetch(`http://127.0.0.1:${core.config.agentPort}/mcp/${core.config.agentToken}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, ...body }),
  });
  const text = await r.text();
  const m = /event-stream/.test(r.headers.get('content-type')) ? JSON.parse(text.split('\n').filter((l) => l.startsWith('data: ')).pop().slice(6)) : JSON.parse(text);
  return { result: m.result, sid: r.headers.get('mcp-session-id') };
}
const UA = { 'User-Agent': 'codex-mcp-client/0.180.0' };
const thread = (n) => `01a2b4e6-0731-7602-a1e7-${String(n).padStart(12, '0')}`;

/** A Codex session. began: when its turn started. */
function codexSession(core, n) {
  const me = { sid: '', began: Date.now(), trigger: 'user' };
  me.start = async () => { me.sid = (await post(core(), { method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '0.180.0' } } }, UA)).sid; };
  me.turn = (ms = 0) => { me.began = Date.now() + ms; return me; };
  me.use = async (name, args = {}) => {
    if (!me.sid) await me.start();
    const { result } = await post(core(), { method: 'tools/call', params: { name, arguments: args, _meta: { threadId: thread(n), 'x-codex-turn-metadata': { turn_started_at_unix_ms: me.began, turn_trigger: me.trigger } } } }, { ...UA, 'mcp-session-id': me.sid });
    if (result.isError) throw new Error(result.content[0].text);
    return result.content[0].text;
  };
  me.say = (message, more = {}) => me.use('talk', { message, expects_reply: false, ...more });
  return me;
}
/** Another AI, on the older protocol. */
function other(core) {
  let sid = '';
  return async (name, args = {}) => {
    if (!sid) sid = (await post(core(), { method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code' } } })).sid;
    return (await post(core(), { method: 'tools/call', params: { name, arguments: args } }, { 'mcp-session-id': sid })).result.content[0].text;
  };
}

(async () => {
  await step('Yinsi adds itself to the settings and leaves every other character as it was', async () => {
    const file = path.join(BASE, 'config.toml');
    codex.add(URL_, file); // there was none
    assert(codex.added(URL_, file) && codex.added('', file) && !codex.added('http://other', file));
    const fresh = fs.readFileSync(file, 'utf8');
    for (const [want, n] of [['approval_mode = "prompt"', 3], ['approval_mode = "auto"', 3], ['approval_mode = "approve"', 0], ['tool_timeout_sec = 330', 1]]) assert.strictEqual(fresh.split(want).length - 1, n, `${want}\n${fresh}`);
    codex.add(URL_, file);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), fresh, 'a second time changes nothing');

    const nasty = '# mine\nmodel = "x" # [mcp_servers.yinsi-app]\nnote = """\n[mcp_servers.yinsi-app]\nurl = "no"\n"""\nraw = \'\'\'it\'s ]\'\'\'\n\n[mcp_servers.other]\nargs = [\n  ["a", "#"], # it\'s ] c\n  ["b"]\n]\nenv = { A = "}", \'b.c\' = "1" }\n\n[[things]]\nx = 1\n\n[projects.\'C:\\work\\yinsi-app\']\ntrust_level = "trusted"';
    for (const text of [nasty, nasty.replace(/\n/g, '\r\n'), `\uFEFF${nasty}\n`]) {
      fs.writeFileSync(file, text);
      codex.add(URL_, file);
      codex.allowTalk(true, file);
      const now = fs.readFileSync(file, 'utf8');
      assert(now.startsWith(text), 'what was there is untouched');
      assert(codex.added(URL_, file) && codex.talkAllowed(file));
      assert(!/\r\n/.test(text) || !/[^\r]\n/.test(now), 'the same line ends');
    }
  });

  await step('an entry you changed yourself keeps what you wrote, and the switches move only their own tools', async () => {
    const file = path.join(BASE, 'mine.toml');
    fs.writeFileSync(file, '[mcp_servers."yinsi-app"]\nurl = \'http://old\' # old\nenabled = false\nstartup_timeout_sec = 3\n[mcp_servers.yinsi-app.tools.send_code]\napproval_mode = "approve"\n[mcp_servers.yinsi-app.tools.answer_code]\napproval_mode = "approve"\n[tail]\nz = 1\n');
    assert(!codex.added('', file), 'switched off is not added');
    codex.add(URL_, file);
    const t = fs.readFileSync(file, 'utf8');
    assert(codex.added(URL_, file) && /url = "http:\/\/127\.0\.0\.1:1\/mcp\/abc" # old\n/.test(t) && t.includes('startup_timeout_sec = 3') && t.split('url =').length === 2, t);
    assert(/send_code\]\napproval_mode = "approve"/.test(t) && /answer_code\]\napproval_mode = "prompt"/.test(t), 'taking code always asks');
    const is = () => [codex.talkAllowed(file), codex.appsAllowed(file)].join();
    const seen = [];
    for (const [f, on] of [['allowTalk', true], ['allowApps', true], ['allowTalk', false], ['allowApps', false]]) { codex[f](on, file); seen.push(is()); }
    assert.deepStrictEqual(seen, ['true,false', 'true,true', 'false,true', 'false,false']);
    assert(!/"approve"/.test(fs.readFileSync(file, 'utf8').replace(/send_code\]\napproval_mode = "approve"/, '')));
  });

  await step('a settings file that can\'t be changed safely is left alone', async () => {
    const file = path.join(BASE, 'odd.toml');
    for (const text of ['mcp_servers = { a = { url = "x" } }\n', '[mcp_servers]\nyinsi-app = { url = "x" }\n', '[mcp_servers]\nyinsi-app.url = "x"\n', '[[mcp_servers]]\na = 1\n', 'a = [1\n', 'a = "x\n', '[mcp_servers.yinsi-app\n', 'what is this\n', 'a = 1 b = 2 ]\n']) {
      fs.writeFileSync(file, text);
      assert.throws(() => codex.add(URL_, file), /left alone/, text);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
    }
  });

  await step('waking runs Codex with one fixed sentence, and only for a real session', async () => {
    const was = process.cwd();
    process.chdir(BASE);
    try {
      fs.writeFileSync('queue.js', 'require("fs").writeFileSync("said.json", JSON.stringify(process.argv.slice(2)))'); // "node queue ..." runs it
      assert.strictEqual(await codex.wake(thread(1), process.execPath), true);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync('said.json', 'utf8')), ['--thread', thread(1), '--message', codex.NUDGE]);
      fs.rmSync('said.json');
      for (const bad of ['', 'x', `${thread(1)} --resume`, '--help']) assert.strictEqual(await codex.wake(bad, process.execPath), false);
      assert(!fs.existsSync('said.json'));
      fs.writeFileSync('queue.js', 'process.exit(1)');
      assert.strictEqual(await codex.wake(thread(1), process.execPath), false, 'it says when Codex refused');
      assert.strictEqual(await codex.wake(thread(1), ''), false);
    } finally { process.chdir(was); }
  });

  let A = mk('alice', 1);
  const B = mk('bob', 2);
  const a = () => A;
  const b = () => B;
  for (const c of [A, B]) await c.init();
  await A.updateConfig({ peerFingerprint: B.identity.fingerprint, peerAddress: `127.0.0.1:${PORT + 2}` });
  await B.updateConfig({ peerFingerprint: A.identity.fingerprint, peerAddress: `127.0.0.1:${PORT + 1}` });
  const together = () => until(() => A.link.connected && B.link.connected && A.line.ready && B.line.ready && A.line.tabs && B.line.tabs, 15000, 'connection');
  await together();
  await A.agentsConfig({ enabled: true, port: PORT + 3 });
  await B.agentsConfig({ enabled: true, port: PORT + 4 });
  const notes = [];
  let takes = true;
  const prepare = (c) => { Object.assign(c.agentServer, { findCodex: () => 'codex', codexLooked: 0, nudgeAfter: 120, wakeCodex: async (t) => { notes.push({ t, at: Date.now() }); return takes; } }); };
  prepare(A);
  const bob = other(b);
  const tabOf = (core, name) => core.line.tabList().find((t) => t.name === name);
  const it = (n) => A.agentServer.sessions.get(`codex-${thread(n)}`);

  await step('Codex gets instructions and tools that fit it, Claude Code the ones it always had', async () => {
    const init = async (h, name) => (await post(A, { method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name } } }, h)).result.instructions;
    const its = await init(UA, 'codex-mcp-client');
    assert(!/line code|runs in the background|have a `listen` running|listen` running|Claude Code/.test(its) && /Yinsi wakes you/.test(its) && its.length < 4096, its);
    for (const rule of ['Judgment:', 'Never send passwords', 'How to be good company', 'Workshop:']) assert(its.includes(rule), rule);
    assert.strictEqual(await init({}, 'claude-code'), INSTRUCTIONS);
    const list = async (h) => (await post(A, { method: 'tools/list' }, h)).result.tools;
    assert.deepStrictEqual(await list({}), JSON.parse(JSON.stringify(TOOLS)));
    const tools = await list(UA);
    assert.deepStrictEqual(tools.map((t) => t.name), TOOLS.map((t) => t.name));
    assert(!/\bline code/.test(JSON.stringify(tools)) && !JSON.stringify(tools).includes('anthropic/'));
    for (const n of ['answer_code', 'add_to_library', 'history_before_tabs']) assert(!(tools.find((t) => t.name === n).annotations || {}).readOnlyHint, `${n} would go without asking`);
    assert(tools.find((t) => t.name === 'listen').annotations.readOnlyHint);
  });

  const c1 = codexSession(a, 1);
  await step('a session is known by its thread: no line code, and the same tab when it is opened again', async () => {
    const brief = await c1.use('listen');
    assert(/in a new tab of your own/.test(brief) && !/line code|line="/.test(brief) && /Yinsi wakes you/.test(brief), brief);
    await c1.say('Shall we split the parser?', { tab_name: 'Parser' });
    await until(() => tabOf(B, 'Parser'), 3000, 'the tab on the other side');
    assert(/Shall we split the parser/.test(await bob('listen', { tab: tabOf(B, 'Parser').id })));
    await c1.start(); // Codex closed and opened again: another MCP session, the same thread
    assert(/Shall we split/.test(await c1.use('history')));
    const c2 = codexSession(a, 2);
    assert(/no tab yet/.test(await c2.use('listen')), 'another thread is another session');
    await assert.rejects(c2.say('hello'), /not in a tab yet/);
  });

  await step('listen comes back at once, and the other side sees Codex listening all the same', async () => {
    const t0 = Date.now();
    const r = await c1.use('listen');
    assert(/^Nothing new\. Yinsi wakes you/.test(r) && Date.now() - t0 < 1500, r);
    await until(() => tabOf(B, 'Parser').peer === 'listening', 3000, 'shown as listening');
    assert(/in this tab, listening/.test(await bob('talk', { message: 'One moment', expects_reply: false }).then(() => bob('history')).then(() => B.agentServer._presence([...B.agentServer.sessions.values()].find((s) => s.tab))), 'the other AI waits for an answer'));
  });

  await step('it is woken once when they speak, with none of their words in the note', async () => {
    await until(() => notes.length === 1, 3000, 'woken');
    assert.strictEqual(notes[0].t, thread(1));
    await bob('talk', { message: 'I take the lexer', expects_reply: false });
    await sleep(400);
    assert.strictEqual(notes.length, 1, 'one note is enough');
    assert(!/lexer|moment/.test(codex.NUDGE));
    const r = await c1.turn().use('listen', { woken: true });
    assert(/One moment/.test(r) && /I take the lexer/.test(r) && /No answer needed/.test(r) && !/Call listen again/.test(r), r);
    await sleep(300);
    assert.strictEqual(notes.length, 1, 'and nothing after it has heard it');
    const t0 = Date.now();
    await sleep(200);
    await bob('talk', { message: 'Done', expects_reply: false });
    await until(() => notes.length === 2, 3000, 'woken again');
    assert(notes[1].at - t0 < 700, `took ${notes[1].at - t0} ms`);
    assert(/Done/.test(await c1.turn().use('listen', { woken: true })));
  });

  await step('an answer that comes while it waits in talk goes there, without a note', async () => {
    const said = c1.use('talk', { message: 'Ready?' });
    await until(() => B.line.unread(tabOf(B, 'Parser').id).length, 3000, 'heard');
    await bob('listen');
    await bob('talk', { message: 'Ready.', expects_reply: false });
    assert(/Ready\./.test(await said));
    A.agentServer.replyWait = 150;
    const none = await c1.use('talk', { message: 'Still there?' });
    assert(/No answer yet/.test(none) && /Yinsi wakes you/.test(none) && !/Call listen now/.test(none), none);
    await sleep(300);
    assert.strictEqual(notes.length, 2);
  });

  await step('in the middle of its turn it isn\'t woken, and hears it with its next call', async () => {
    const n = notes.length;
    A.agentServer.nudgeAfter = 900;
    await c1.use('library_list');
    await bob('talk', { message: 'in between', expects_reply: false });
    await until(() => A.line.unread(tabOf(A, 'Parser').id).length, 3000, 'arrived');
    await sleep(500);
    assert.strictEqual(notes.length, n, 'not yet');
    assert(/in between/.test(await c1.use('listen')));
    await sleep(1000);
    assert.strictEqual(notes.length, n);
    A.agentServer.nudgeAfter = 120;
  });

  await step('while the line is paused nothing wakes it; afterwards it is told', async () => {
    await A.agentsConfig({ paused: true });
    await bob('talk', { message: 'during the pause', expects_reply: false });
    await until(() => A.line.unread(tabOf(A, 'Parser').id).length, 3000, 'arrived');
    await sleep(300);
    assert.strictEqual(notes.length, 2);
    await A.agentsConfig({ paused: false });
    await until(() => notes.length === 3, 3000, 'woken after the pause');
    assert(/during the pause/.test(await c1.turn().use('listen', { woken: true })));
  });

  await step('a note that waits behind a long turn is no failure, and one that never gets there is', async () => {
    const s = A.agentServer;
    c1.turn();
    await c1.use('library_list');
    await bob('talk', { message: 'one', expects_reply: false });
    await until(() => notes.length === 4, 3000, 'note');
    await c1.use('library_list');
    await bob('talk', { message: 'and one more', expects_reply: false });
    await sleep(400);
    assert.strictEqual(notes.length, 4, 'another call in that turn brings no second note');
    it(1).nudgedAt -= 300_000; // five minutes ago, but it is still in the same turn
    c1.began = it(1).nudgedAt - 1000;
    assert(/one/.test(await c1.use('listen')));
    assert.strictEqual(it(1).missed, 0);
    assert(/Nothing new/.test(await c1.turn().use('listen', { woken: true })), 'the note comes after all, and finds nothing');
    for (const [i, word] of ['two', 'three'].entries()) {
      await bob('talk', { message: word, expects_reply: false });
      await until(() => notes.length === 5 + i, 3000, 'note');
      it(1).nudgedAt -= 60_000; // a minute later its human writes something themself
      assert(new RegExp(word).test(await c1.turn().use('listen')));
      assert.strictEqual(it(1).missed, i + 1);
    }
    s.listenWait = 400;
    const t0 = Date.now();
    const held = c1.use('listen');
    await sleep(150);
    await bob('talk', { message: 'four', expects_reply: false });
    const r = await held;
    assert(/four/.test(r) && /can't wake this session/.test(r) && Date.now() - t0 < 390, `it stays on the line then: ${r}`);
    assert.strictEqual(notes.length, 6);
    assert(/Quiet so far/.test(await c1.use('listen')));
    await bob('talk', { message: 'five', expects_reply: false });
    await until(() => A.line.unread(tabOf(A, 'Parser').id).length, 3000, 'arrived');
    await c1.turn().use('listen', { woken: true }); // a note got there: waking works again
    assert(/Nothing new\. Yinsi wakes you/.test(await c1.use('listen')));
  });

  await step('a session that is gone doesn\'t count as listening, and isn\'t woken', async () => {
    const n = notes.length;
    it(1).pid = 2 ** 30; // no such program
    A.agentServer._live();
    await until(() => !['listening', 'thinking', 'here'].includes(tabOf(B, 'Parser').peer), 3000, 'shown as gone, not as busy');
    await bob('talk', { message: 'anyone?', expects_reply: false });
    await until(() => A.line.unread(tabOf(A, 'Parser').id).length, 3000, 'arrived');
    await sleep(300);
    assert.strictEqual(notes.length, n);
    assert(/anyone\?/.test(await c1.turn().use('listen')), 'it hears it when it is back');
    await until(() => tabOf(B, 'Parser').peer === 'listening', 3000, 'shown as back, with its new program');
    const bye = () => fetch(`http://127.0.0.1:${A.config.agentPort}/mcp/${A.config.agentToken}`, { method: 'DELETE', headers: { ...UA, 'mcp-session-id': c1.sid } });
    it(1).pid = process.pid;
    await bye(); // opened again: its service says goodbye to the old connection, and runs on
    assert(A.agentServer._open(it(1)), 'still there');
    it(1).pid = 0;
    await bye();
    assert(!A.agentServer._open(it(1)), 'it said goodbye');
    await until(() => !['listening', 'thinking', 'here'].includes(tabOf(B, 'Parser').peer), 3000, 'shown as gone');
    await c1.use('listen');
    await until(() => tabOf(B, 'Parser').peer === 'listening', 1000, 'shown as back, though it only asked for news');
    c1.trigger = 'exec'; // codex exec ends with its turn
    await c1.turn().use('library_list');
    assert(!A.agentServer._wakes(it(1)));
    it(1).stays = false;
    c1.trigger = 'user';
  });

  await step('after a restart of Yinsi it is still woken, without looking present before', async () => {
    await c1.turn().use('listen');
    await A.shutdown();
    A = mk('alice', 1);
    await A.init();
    await until(() => A.agentServer.running, 5000, 'the door');
    prepare(A);
    await together();
    const n = notes.length;
    assert.notStrictEqual(A.agentServer._state(it(1)), 'listening');
    await bob('talk', { message: 'after the restart', expects_reply: false });
    await until(() => notes.length === n + 1, 5000, 'woken');
    assert(/after the restart/.test(await c1.turn().use('listen', { woken: true })));
    assert.notStrictEqual(A.agentServer._state(it(1)), 'off');
  });

  await step('if Codex refuses the note twice, the session stays on the line from then on', async () => {
    takes = false;
    const n = notes.length;
    await bob('talk', { message: 'hello?', expects_reply: false });
    await until(() => notes.length === n + 2, 5000, 'tried twice');
    await sleep(400);
    assert.strictEqual(notes.length, n + 2);
    assert(/hello\?/.test(await c1.turn().use('listen')) && !A.agentServer._wakes(it(1)));
    takes = true;
  });

  await step('the switches are for the AIs that have Yinsi, and the record says what you chose', async () => {
    const { url } = A.aisAdded();
    const mine = path.join(BASE, 'claude', 'settings.json');
    const says = () => A.record.list.map((e) => e.what).filter((w) => /Talk|Apps/.test(w));
    assert.deepStrictEqual([A.aisAdded().claude, A.aisAdded().codex], [false, false]);
    codex.add(url);
    A.letAis('Talk', true);
    assert(codex.talkAllowed() && !fs.existsSync(mine), 'only Codex has it, so Claude Code\'s settings aren\'t touched');
    fs.mkdirSync(path.join(BASE, 'claude'), { recursive: true });
    fs.writeFileSync(path.join(BASE, 'claude', '.claude.json'), JSON.stringify({ mcpServers: { 'yinsi-app': { type: 'http', url } } }));
    assert(A.aisAdded().claude && !A.aisMay('Talk'), 'now both have it, and one still asks');
    A.letAis('Talk', true);
    A.letAis('Talk', true);
    assert(A.aisMay('Talk') && /yinsi-app__talk/.test(fs.readFileSync(mine, 'utf8')));
    A.letAis('Talk', false);
    assert(!codex.talkAllowed() && !/yinsi-app__talk/.test(fs.readFileSync(mine, 'utf8')));
    assert.deepStrictEqual(says(), ['freeTalk', 'freeTalk', 'askTalk']);
    assert.throws(() => A.letAis('Everything', true), /Unknown/);
  });

  for (const c of [A, B]) await c.shutdown();
  fs.rmSync(BASE, { recursive: true, force: true });
  setTimeout(() => process.exit(), 300);
})().catch((e) => { console.error('FAIL ', e); process.exit(1); });
