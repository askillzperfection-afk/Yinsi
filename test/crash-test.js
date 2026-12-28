'use strict';
// What is left after a crash, a power cut or a disk that is full: nothing that
// was said is lost with it, and Yinsi starts again.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
process.env.YINSI_TEST = '1';
const { Core } = require('../src/core/core');
const { port } = require('./ports');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-crash-test-'));
const TROUBLE = process.env.PART === 'trouble'; // files that can't be written, beside the rest
const PORTS = TROUBLE ? { ann: port(42641), ben: port(42642) } : { ann: port(42621), ben: port(42622) };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(10);
  }
}
const dir = (name) => path.join(BASE, name);
const mk = (name, opts) => new Core(path.join(dir(name), 'data'), {
  name, listenHost: '127.0.0.1', listenPort: PORTS[name], internetEnabled: false,
  sharedRoot: path.join(dir(name), 'shared'), downloadsDir: path.join(dir(name), 'downloads'),
}, opts);
const log = (c, name) => fs.readFileSync(path.join(c.dataDir, name), 'utf8');

let failed = 0;
async function step(name, fn) {
  if (name.startsWith('Trouble') !== TROUBLE || (process.env.ONLY && !name.includes(process.env.ONLY))) return;
  const t0 = Date.now();
  let limit;
  try {
    await Promise.race([fn(), new Promise((_, no) => { limit = setTimeout(() => no(new Error('Took longer than a minute')), 60_000); })]);
    console.log(`PASS  ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.stack}`); }
  clearTimeout(limit);
}

(async () => {
  const A = mk('ann');
  let B = mk('ben');
  await A.init();
  await B.init();
  await A.updateConfig({ peerFingerprint: B.identity.fingerprint, peerAddress: `127.0.0.1:${PORTS.ben}` });
  await B.updateConfig({ peerFingerprint: A.identity.fingerprint, peerAddress: `127.0.0.1:${PORTS.ann}` });
  const linked = () => until(() => A.link.connected && B.link.connected && A.line.ready && B.line.ready && B.peerHas('xfer-keep'), 20000, 'connected');
  await linked();

  await step('Crash: what comes without a break is saved all the same', async () => {
    let on = true;
    const talk = (async () => { for (let i = 0; on; i++) { A.sendChat(`chat ${i}`); A.line.act('agent', 'note', { text: `ai ${i}`, tab: 'aaaaaaaa' }); await sleep(15); } })();
    await sleep(1500);
    const [chat, ai] = [log(B, 'chat-history.log'), log(B, 'agent-board.log')]; // what a crash right now would leave
    on = false;
    await talk;
    assert(chat.includes('"chat 20"') && ai.includes('"ai 20"'), 'nothing was saved while they went on');
  });

  await step('Crash: "delivered" means it is saved over there', async () => {
    const m = A.sendChat('is it safe?');
    const { send } = B.link; // looked at when it is said, not when it gets there
    let saved = null;
    B.link.send = function (x) { if (x.t === 'chat-ack' && x.id === m.id) saved = log(B, 'chat-history.log').includes('is it safe?'); return send.call(this, x); };
    await until(() => m.status === 'delivered', 5000, 'the receipt');
    delete B.link.send;
    assert(saved, 'said to be delivered, but only in memory');
  });

  await step('Crash: half a line at the end doesn\'t take the next one with it', async () => {
    await B.shutdown();
    for (const f of ['chat-history.log', 'agent-board.log']) await fsp.appendFile(path.join(B.dataDir, f), '{"id":"cut off","from":"peer","text":"half a mess');
    B = mk('ben');
    await B.init();
    await linked();
    A.sendChat('after the cut');
    B.line.act('agent', 'note', { text: 'ai after the cut', tab: 'aaaaaaaa' });
    await until(() => B.messages.some((m) => m.text === 'after the cut'), 5000, 'the message');
    await B.shutdown();
    B = mk('ben');
    await B.init();
    await linked();
    assert(B.messages.some((m) => m.text === 'after the cut'), 'the chat message is gone after a restart');
    assert(B.line.events.some((e) => e.body.text === 'ai after the cut'), 'the AI\'s message is gone after a restart');
  });

  await step('Crash: a full disk, and then room again: nothing is missing', async () => {
    const { appendFile } = fsp;
    const notices = [];
    const note = (n) => notices.push(n.text);
    B.on('notice', note);
    fsp.appendFile = async (file, body) => { // half of it still fits
      if (!String(file).startsWith(B.dataDir)) return appendFile(file, body);
      await appendFile(file, body.slice(0, body.length >> 1));
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    };
    for (let i = 0; i < 4; i++) { A.sendChat(`full ${i}`); A.line.act('agent', 'note', { text: `ai full ${i}`, tab: 'aaaaaaaa' }); await sleep(150); }
    fsp.appendFile = appendFile;
    A.sendChat('room again');
    await until(() => log(B, 'chat-history.log').includes('room again') && log(B, 'agent-board.log').includes('ai full 3'), 15000, 'saved once there is room');
    B.off('notice', note);
    assert(notices.length >= 1 && notices.length <= 2, `said ${notices.length} times: ${notices[0]}`);
    await B.shutdown();
    B = mk('ben');
    await B.init();
    await linked();
    for (let i = 0; i < 4; i++) assert(B.messages.some((m) => m.text === `full ${i}`) && B.line.events.some((e) => e.body.text === `ai full ${i}`), `number ${i} is gone`);
  });

  await step('Crash: what waits for your OK, or was refused, is never given to your AI by a crash, a full disk or a change of person', async () => {
    const gate = () => JSON.parse(log(B, 'agent-gate.json'));
    const seqOf = (text) => B.line.events.find((e) => e.body.text === text)?.seq;
    await B.agentsConfig({ allow: 'ask' });
    for (let i = 0; i < 1500; i++) A.line.act('agent', 'note', { text: `may I ${i}`, tab: 'aaaaaaaa' });
    await until(() => B.line.heldIn() === 1500, 10000, 'all of them wait');
    B.line.letThrough(seqOf('may I 0'), false);
    await sleep(400);
    assert(gate().refused.includes(seqOf('may I 0')), 'the refusal is not saved yet');

    const { rename } = fsp;
    fsp.rename = async (a, b) => { if (String(b).endsWith('agent-gate.json')) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); return rename(a, b); };
    A.line.act('agent', 'note', { text: 'in a full disk', tab: 'aaaaaaaa' });
    await sleep(700);
    fsp.rename = rename;
    await until(() => log(B, 'agent-board.log').includes('in a full disk'), 15000, 'it is saved');
    assert(gate().held.includes(seqOf('in a full disk')), 'saved without the fact that it waits');

    const reach = () => B.line.unread().filter((e) => /^may I|full disk/.test(e.body.text)).length;
    assert.strictEqual(reach(), 0);
    const { peerFp } = B.line;
    B.line.setPeer('f'.repeat(64));
    assert.strictEqual(B.line.heldIn(), 0);
    B.line.setPeer(peerFp);
    assert.strictEqual(reach(), 0, 'after someone else in between');
    assert.strictEqual(B.line.heldIn(), 1500);
    B.link.conn.destroy();
    await linked();
    await B.agentsConfig({ allow: 'code' });
  });

  await step('Crash: deleting a message while others arrive keeps the others', async () => {
    const { rename } = fsp;
    fsp.rename = async (...a) => { if (String(a[1]).endsWith('chat-history.log')) await sleep(1500); return rename(...a); }; // a long history on a slow disk
    const gone = A.sendChat('not this one').id;
    await until(() => B.messages.some((m) => m.id === gone), 5000, 'it arrives');
    const deleting = B.deleteForMe(gone);
    for (let i = 0; i < 5; i++) { A.sendChat(`meanwhile ${i}`); await sleep(250); }
    await deleting;
    fsp.rename = rename;
    await until(() => B.messages.some((m) => m.text === 'meanwhile 4'), 5000, 'the last one');
    await B.shutdown();
    B = mk('ben');
    await B.init();
    await linked();
    assert.strictEqual(B.messages.filter((m) => /^meanwhile/.test(m.text)).length, 5);
    assert(!B.messages.some((m) => m.id === gone), 'the deleted one is back');
  });

  // Looking through what is here of a file of many GB takes longer than the
  // eight seconds after which Yinsi asks about it again. Made slow here instead.
  const slowly = async (fn) => {
    const file = path.join(BASE, `big-${crypto.randomBytes(3).toString('hex')}.bin`);
    await fsp.writeFile(file, crypto.randomBytes(60e6));
    const { sendBinary } = A.link;
    A.link.sendBinary = async function (id, d) { await sleep(25); return sendBinary.call(this, id, d); };
    const { createReadStream } = fs;
    let slow = 0;
    fs.createReadStream = (p, o) => {
      const s = createReadStream(p, o);
      if (!String(p).endsWith('.yinsi-part')) return s;
      slow++;
      const { on } = s;
      s.on = (e, f) => on.call(s, e, e === 'end' ? () => setTimeout(f, 1200) : f);
      return s;
    };
    try {
      const { id } = await A.sendFile(file);
      await until(() => B.transfers.get(id), 5000, 'the offer');
      await B.transfers.accept(id, B.config.downloadsDir);
      await until(() => B.transfers.get(id).done > 20e6, 15000, 'some of it');
      A.link.conn.destroy();
      await until(() => slow === 1, 15000, 'looking through it');
      await fn(id, file);
    } finally { fs.createReadStream = createReadStream; delete A.link.sendBinary; }
  };

  await step('Crash: a big file is taken up once, however long that takes', () => slowly(async (id, file) => {
    await sleep(600);
    const t = B.transfers.in.get(id);
    B.transfers._autoAccept(t, t.plan); // as after eight seconds
    await until(() => ['done', 'failed'].includes(B.transfers.get(id).state), 20000, 'the end of it');
    const v = B.transfers.get(id);
    assert.strictEqual(v.state, 'done', v.error);
    assert(fs.readFileSync(v.path).equals(fs.readFileSync(file)));
  }));

  await step('Crash: called off or paused while it is being taken up, it stays so', async () => {
    await slowly(async (id) => {
      await B.transfers.cancel(id);
      await sleep(2000);
      assert.strictEqual(B.transfers.get(id).state, 'canceled');
    });
    await slowly(async (id) => {
      await B.transfers.pause(id, true);
      await sleep(2000);
      assert.strictEqual(B.transfers.get(id).state, 'paused');
      await B.transfers.pause(id, false);
      await until(() => B.transfers.get(id).state === 'done', 20000, 'going on afterwards');
    });
  });

  await step('Crash: damaged settings are said and put aside, and your key and chats stay', async () => {
    const vault = { encrypt: (s) => Buffer.from(`x${s}`), decrypt: (b) => { if (b[0] !== 120) throw new Error('no'); return b.subarray(1).toString(); } };
    for (const [v, file] of [[null, 'config.json'], [vault, 'config.json.enc']]) {
      const name = v ? 'ann' : 'ben';
      const data = path.join(BASE, `damaged-${name}`);
      const over = { name: 'x', listenHost: '127.0.0.1', listenPort: PORTS.ann + 5, internetEnabled: false, sharedRoot: path.join(BASE, 'd-shared'), downloadsDir: path.join(BASE, 'd-down') };
      let c = new Core(data, over, { vault: v });
      await c.init();
      const { fingerprint } = c.identity;
      c.sendChat('still here');
      await c.shutdown();
      await fsp.writeFile(path.join(data, file), Buffer.alloc(900)); // what a power cut can leave
      c = new Core(data, over, { vault: v });
      await c.init();
      assert.strictEqual(c.identity.fingerprint, fingerprint);
      assert(c.messages.some((m) => m.text === 'still here'));
      assert(c.startNotices.some((n) => /settings were damaged/.test(n.text)), 'not a word about it');
      assert(fs.readdirSync(data).some((f) => f.startsWith(`${file}.`) && f.endsWith('.unreadable')));
      await c.shutdown();
    }
  });

  const shared = (name, file) => path.join(dir(name), 'shared', file);
  const put = (file, size) => { const data = crypto.randomBytes(size); fs.writeFileSync(shared('ann', file), data); return data; };
  const same = (file, data) => { try { return fs.readFileSync(shared('ben', file)).equals(data); } catch { return false; } };
  /** Run fn, and count what Ben says and what Ben asks for. */
  const counted = async (fn) => {
    const said = [];
    const listen = (n) => said.push(n.text);
    B.on('notice', listen);
    const { send } = B.link;
    let asked = 0;
    B.link.send = function (m) { if (/^sync-(get|recipe-get)/.test(m.t)) asked++; return send.call(this, m); };
    try { await fn(said, () => asked); } finally { B.off('notice', listen); B.link.send = send; }
  };

  await step('Trouble: a file that is open in another program is tried now and then, and said once', async () => {
    for (const [file, size] of [['plan.xlsx', 5000], ['budget.xlsx', 400_000]]) {
      const first = put(file, size);
      await until(() => same(file, first), 20000, 'the first version');
      const { rename } = fsp;
      let held = true;
      const busy = () => Object.assign(new Error(`EBUSY: resource busy or locked, rename '${file}'`), { code: 'EBUSY' });
      fsp.rename = async (a, b) => { if (held && [a, b].includes(shared('ben', file))) throw busy(); return rename(a, b); };
      try {
        await counted(async (said, asked) => {
          const next = put(file, size);
          await until(() => said.length, 10000, 'a word about it');
          await sleep(5000);
          assert(asked() <= 4, `asked for ${asked()} times`);
          assert.strictEqual(said.length, 1, said.join('\n'));
          assert(said[0].includes(`"${file}"`) && /open in another program/.test(said[0]) && !/EBUSY/.test(said[0]), said[0]);
          held = false;
          await until(() => same(file, next), 15000, 'the new version, once it is closed');
        });
      } finally { fsp.rename = rename; }
    }
  });

  await step('Trouble: a virus scanner that holds a file for a moment doesn\'t cost a setting', async () => {
    const { rename } = fsp;
    const held = new Map();
    fsp.rename = async (from, to) => { const n = held.get(to) || 0; held.set(to, n + 1); if (n < 5) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }); return rename(from, to); };
    try { await A.updateConfig({ name: 'Anna' }); await A.shared._save(); await A.shared._saveHeld(); await A.shared._saveClashes(); } finally { fsp.rename = rename; }
    const mine = [...held].filter(([to]) => to.startsWith(dir('ann'))); // Ben may be in the middle of it
    assert(mine.length >= 4 && mine.every(([, n]) => n > 5), `all were held: ${JSON.stringify(mine)}`);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(A.dataDir, 'config.json'), 'utf8')).name, 'Anna');
  });

  await step('Trouble: a file there is no room for isn\'t fetched, small ones still are, and it comes once there is room', async () => {
    const { statfs } = fsp;
    fsp.statfs = async () => ({ bsize: 1, blocks: 60e6, bavail: 5e6 });
    try {
      await counted(async (said) => {
        const big = put('film.bin', 6e6);
        const little = put('note.txt', 500);
        await until(() => same('note.txt', little), 10000, 'the small one');
        await until(() => said.length, 10000, 'a word about it');
        await sleep(3000);
        assert(!fs.existsSync(shared('ben', 'film.bin')));
        assert(said.length === 1 && /no room on the disk for "film.bin"/.test(said[0]), said.join('\n'));
        fsp.statfs = statfs;
        await until(() => same('film.bin', big), 20000, 'the big one, once there is room');
      });
      fsp.statfs = async () => ({ bsize: 1, blocks: 60e6, bavail: 5e6 });
      const file = path.join(dir('ann'), 'movie.bin');
      fs.writeFileSync(file, crypto.randomBytes(6e6));
      const { id } = await A.sendFile(file);
      await until(() => B.transfers.get(id), 5000, 'the offer');
      await assert.rejects(B.transfers.accept(id, B.config.downloadsDir), /isn't enough room on the disk: it needs 6\.0 MB, and 3\.8 MB can be used/);
      fsp.statfs = statfs;
      await B.transfers.accept(id, B.config.downloadsDir);
      await until(() => B.transfers.get(id).state === 'done', 20000, 'the file, once there is room');
    } finally { fsp.statfs = statfs; }
  });

  await step('Trouble: a disk that fills up meanwhile isn\'t kept full by half a file', async () => {
    const { createWriteStream } = fs;
    let full = true;
    let tries = 0;
    fs.createWriteStream = (file, o) => {
      const w = createWriteStream(file, o);
      if (!full || !String(file).endsWith('.yinsi-part')) return w;
      tries++;
      const { _write } = w;
      let n = 0;
      w._writev = null;
      w._write = function (d, enc, done) { n += d.length; return n > 2e6 ? done(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })) : _write.call(this, d, enc, done); };
      return w;
    };
    try {
      await counted(async (said) => {
        B.shared.saidFull = 0; // said a moment ago, in the step before
        const data = put('show.bin', 7e6);
        await until(() => said.length, 10000, 'a word about it');
        await sleep(4500);
        assert(tries <= 3, `fetched ${tries} times`);
        assert(said.length === 1 && !/ENOSPC/.test(said[0]), said.join('\n'));
        const left = fs.readdirSync(shared('ben', '.yinsi/tmp'));
        assert.deepStrictEqual(left, [], 'half of it stayed');
        full = false;
        await until(() => same('show.bin', data), 35000, 'all of it, once there is room');
      });
    } finally { fs.createWriteStream = createWriteStream; }
  });

  await step('Trouble: renaming a folder with many files is one job, not one for each file', async () => {
    fs.mkdirSync(shared('ann', 'many'));
    for (let i = 0; i < 600; i++) fs.writeFileSync(shared('ann', `many/${i}.txt`), `file ${i}`);
    await until(() => fs.existsSync(shared('ben', 'many')) && fs.readdirSync(shared('ben', 'many')).length === 600, 30000, 'all of them');
    await sleep(1000);
    const { rename } = fsp;
    let slowly = 0;
    let moves = 0;
    fsp.rename = (a, b) => { if (String(a).startsWith(shared('ben', 'many'))) { moves++; if (B.shared.watcher) slowly++; } return rename(a, b); };
    try {
      fs.renameSync(shared('ann', 'many'), shared('ann', 'renamed'));
      await until(() => fs.existsSync(shared('ben', 'renamed')) && fs.readdirSync(shared('ben', 'renamed')).length === 600 && !fs.existsSync(shared('ben', 'many')), 30000, 'the new name');
    } finally { fsp.rename = rename; }
    assert(moves > 0);
    if (process.platform === 'win32') assert(slowly < moves / 10, `${slowly} of ${moves} were looked at one by one, which takes minutes with thousands`);
  });

  await A.shutdown();
  await B.shutdown();
  await fsp.rm(BASE, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log(`FAIL  crash tests: ${e.stack}`); process.exit(1); });
