'use strict';
// Pairing with someone else: what was meant for the first person never goes to
// the next one, also after a restart, and is still there for the first. And
// what strangers and odd files can't do to Yinsi.
//   node test/pairing-test.js
const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const net = require('net');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Core } = require('../src/core/core');
const { port } = require('./ports');
const vaultIo = require('../src/core/vault');
const { Library, htmlToText, epubToText } = require('../src/core/library');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-pairing-'));
const PORT = port(41760);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(f, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await sleep(20); }
  throw new Error(`Timed out waiting for: ${what}`);
}
const mk = (name, n) => new Core(path.join(BASE, name, 'data'), {
  name, listenHost: '127.0.0.1', listenPort: PORT + n, sharedRoot: path.join(BASE, name, 'shared'), downloadsDir: path.join(BASE, name, 'downloads'), keepHistory: true,
});
async function step(name, fn) {
  const t0 = Date.now();
  let limit;
  try {
    await Promise.race([fn(), new Promise((_, rej) => { limit = setTimeout(() => rej(new Error('Step took over 60 s')), 60_000); })]);
    console.log(`PASS  Pairing: ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) {
    console.log(`FAIL  Pairing: ${name}: ${e.stack}`);
    process.exitCode = 1;
  } finally { clearTimeout(limit); }
}
const to = (X, Y) => X.updateConfig({ peerFingerprint: Y.identity.fingerprint, peerAddress: `127.0.0.1:${Y.config.listenPort}` });
const linked = (X, Y) => until(() => X.link.connected && Y.link.connected && X.peerHas('agents') && Y.peerHas('agents'), 20_000, 'connected');
const heard = (X) => X.line.events.map((e) => (e.body && e.body.text) || '').filter(Boolean);
const said = (X) => X.line.view.list.map((e) => e.body.text).filter(Boolean);

(async () => {
  // Someone who connects and says nothing is hung up on. Runs beside the rest: it takes a while.
  const D = mk('dora', 3);
  await D.init();
  const silent = step('a connection that says nothing is closed', async () => {
    const open = new Set();
    for (let i = 0; i < 20; i++) { const s = net.connect(PORT + 3, '127.0.0.1'); open.add(s); s.on('error', () => {}); s.on('close', () => open.delete(s)); }
    await until(() => new Promise((r) => { D.link.server.getConnections((e, n) => r(n === 20)); }), 5000, 'all connected');
    await until(() => !open.size, 20_000, 'all closed');
  });

  let A = mk('ann', 0);
  const B = mk('bea', 1);
  const C = mk('cem', 2);
  for (const x of [A, B, C]) await x.init();
  const file = path.join(BASE, 'for-bea.txt');
  await fsp.writeFile(file, 'only for bea');
  const got = []; // everything the second person is sent
  C.link.on('message', (m) => got.push(JSON.stringify(m)));

  await step('what was for the first person never reaches the next one', async () => {
    A.line.act('agent', 'note', { kind: 'note', text: 'BEA before anyone was there' }); // for whoever comes first
    await to(A, B);
    await to(B, A);
    await linked(A, B);
    A.line.act('agent', 'note', { kind: 'note', text: 'BEA hello' });
    const m = A.sendChat('BEA delivered');
    await until(() => m.status === 'delivered' && heard(B).length === 2, 5000, 'bea has it');
    B.line.act('agent', 'note', { kind: 'note', text: 'from bea' });
    await until(() => heard(A).includes('from bea'), 5000, 'ann has the answer');
    B.link.stop();
    await until(() => !A.link.connected, 5000, 'apart');
    A.sendChat('BEA not delivered');
    A.editMessage(m.id, 'BEA changed');
    A.line.act('agent', 'note', { kind: 'note', text: 'BEA later' });
    await A.sendFile(file);

    await to(A, C);
    await to(C, A);
    await linked(A, C);
    assert.deepStrictEqual(said(A), [], 'the AI is shown the talk with someone else');
    A.line.act('agent', 'note', { kind: 'note', text: 'CEM hello' });
    A.sendChat('CEM hello');
    await until(() => heard(C).includes('CEM hello') && C.messages.some((x) => x.text === 'CEM hello'), 5000, 'cem has his');
    A.editMessage(m.id, 'BEA changed again'); // while the other one is connected
    assert.deepStrictEqual(said(A), ['CEM hello']);
  });

  await step('also not after a restart', async () => {
    await A.shutdown();
    await until(() => !C.link.connected, 5000, 'ann closed');
    A = mk('ann', 0);
    await A.init();
    await linked(A, C);
    A.line.act('agent', 'note', { kind: 'note', text: 'CEM again' });
    await until(() => heard(C).includes('CEM again'), 5000, 'the numbering goes on');
    await sleep(500);
    const wrong = got.filter((x) => /BEA|for-bea/.test(x));
    assert(!wrong.length, wrong.join('\n').slice(0, 500));
    assert.deepStrictEqual(heard(C), ['CEM hello', 'CEM again']);
    assert.strictEqual(C.messages.filter((x) => x.from === 'peer').length, 1);
  });

  await step('the first person still gets everything, and nothing of the next', async () => {
    await to(A, B);
    B.link.start();
    await linked(A, B);
    await until(() => heard(B).includes('BEA later') && B.messages.some((x) => x.text === 'BEA not delivered') && B.messages.some((x) => x.text === 'BEA changed again'), 8000, 'the rest for bea');
    await until(() => B.messages.some((x) => x.name === 'for-bea.txt'), 8000, 'the file is offered');
    assert.deepStrictEqual(heard(B).filter((x) => /CEM/.test(x)), []);
    assert(!B.messages.some((x) => /CEM/.test(x.text || '')));
    assert.deepStrictEqual(said(A), ['BEA before anyone was there', 'BEA hello', 'from bea', 'BEA later']);
    const f = B.messages.find((x) => x.name === 'for-bea.txt');
    await B.transfers.accept(f.transferId, B.config.downloadsDir);
    await until(() => fs.existsSync(path.join(B.config.downloadsDir, 'for-bea.txt')), 8000, 'and arrives');
  });

  // ---------- the shared folder ----------

  let E = mk('eve', 4);
  const F = mk('fay', 5);
  const G = mk('gus', 6);
  const H = mk('hal', 7);
  for (const x of [E, F, G, H]) await x.init();
  const root = E.config.sharedRoot;
  const second = `${root} 2`;
  const put = async (X, rel, text, at) => {
    const f = path.join(X.config.sharedRoot, rel);
    await fsp.mkdir(path.dirname(f), { recursive: true });
    await fsp.writeFile(f, text);
    if (at) await fsp.utimes(f, at, at);
    X.shared.run(() => X.shared._scan());
  };
  const read = (X, rel, dir = X.config.sharedRoot) => { try { return fs.readFileSync(path.join(dir, rel), 'utf8'); } catch { return null; } };
  const has = (X, rel, text) => until(() => read(X, rel) === text, 10_000, `${X.config.name} has ${rel}: ${text}`);
  const pair = async (X, Y, how) => { await X.updateConfig({ peerFingerprint: Y.identity.fingerprint, peerAddress: `127.0.0.1:${Y.config.listenPort}`, sharedFolder: how }); await to(Y, X); await linked(X, Y); };
  const told = []; // what the next person is sent about files
  G.link.on('message', (m) => { if (/^sync-/.test(m.t)) told.push(m.z ? zlib.inflateSync(Buffer.from(m.z, 'base64')).toString() : JSON.stringify(m)); });

  await step('someone new starts with an empty shared folder, and the first person\'s stays as it is', async () => {
    assert.strictEqual(await E.folderFor(F.identity.fingerprint), null, 'asked about the first person ever');
    await pair(E, F);
    await put(E, 'plan.md', 'plan of fay');
    await put(E, 'Designs/a.txt', 'a');
    await put(E, 'edited.txt', 'first');
    await put(E, 'gone.txt', 'gone soon');
    for (const [f, t] of [['plan.md', 'plan of fay'], ['Designs/a.txt', 'a'], ['edited.txt', 'first'], ['gone.txt', 'gone soon']]) await has(F, f, t);
    await put(F, 'edited.txt', 'second'); // so that E keeps an older copy
    await has(E, 'edited.txt', 'second');
    await E.shared.remove('gone.txt');
    await has(F, 'gone.txt', null);

    for (const x of [F, E]) assert.strictEqual(await E.folderFor(x.identity.fingerprint), null, 'nothing new to ask');
    assert.strictEqual(await E.folderFor('12 34'), null);
    assert.deepStrictEqual(await E.folderFor(G.identity.fingerprint), { files: 3, size: 18, name: 'fay' });

    await put(G, 'gone.txt', 'of gus', new Date('2024-01-01'));
    await pair(E, G);
    assert.strictEqual(E.config.sharedRoot, second);
    await has(E, 'gone.txt', 'of gus');
    await put(E, 'new.txt', 'for gus');
    await has(G, 'new.txt', 'for gus');
    await sleep(600);
    assert(told.length && !told.some((x) => /plan\.md|Designs|edited/.test(x)), 'told about files of the first person');
    assert.deepStrictEqual(fs.readdirSync(root).sort(), ['.yinsi', 'Designs', 'Library', 'edited.txt', 'plan.md']);
    assert.strictEqual(read(E, 'plan.md', root), 'plan of fay');
  });

  await step('each person gets their own shared folder back, also after a restart', async () => {
    await put(F, 'plan.md', 'fay went on'); // while E is with someone else
    await E.shutdown();
    await until(() => !G.link.connected, 5000, 'closed');
    E = mk('eve', 4);
    await E.init();
    await linked(E, G);
    assert.strictEqual(E.config.sharedRoot, second);
    assert.deepStrictEqual(await E.folderFor(F.identity.fingerprint), { back: root });
    await pair(E, F);
    assert.strictEqual(E.config.sharedRoot, root);
    await has(E, 'plan.md', 'fay went on');
    await sleep(600);
    assert.strictEqual(read(F, 'plan.md'), 'fay went on', 'an older copy won');
    assert.strictEqual(E.shared.bothChanged().length + F.shared.bothChanged().length, 0);
    assert(!fs.existsSync(path.join(F.config.sharedRoot, 'new.txt')) && !fs.existsSync(path.join(F.config.sharedRoot, 'gone.txt')));
    await pair(E, G);
    assert.strictEqual(E.config.sharedRoot, second);
    await pair(E, F);
  });

  await step('the files can go along, without what was deleted or replaced before', async () => {
    await put(H, 'gone.txt', 'of hal', new Date('2024-01-01'));
    await put(H, 'plan.md', 'plan of hal', new Date('2024-01-01'));
    await pair(E, H, 'keep');
    assert.strictEqual(E.config.sharedRoot, root);
    await has(H, 'Designs/a.txt', 'a');
    await has(E, 'gone.txt', 'of hal'); // what was deleted before says nothing about this one
    await until(() => E.shared.bothChanged().length === 1 && H.shared.bothChanged().length === 1, 8000, 'asked which plan stays');
    assert.strictEqual(read(E, 'plan.md'), read(H, 'plan.md'));
    assert.deepStrictEqual(await H.shared._ask('versions', { rel: 'edited.txt' }), []);
    const [old] = await E.shared.versions('edited.txt');
    assert(old, 'E still has it');
    assert((await H.shared._ask('restore', { rel: 'edited.txt', version: old.version })).error);
    await E.shared.remove('Designs/a.txt');
    await has(H, 'Designs/a.txt', null);
    assert((await H.shared._ask('deleted', { dir: 'Designs' })).some((f) => f.name === 'a.txt'), 'what is deleted now can be seen');
    assert((await E.folderFor(F.identity.fingerprint)).files >= 3, 'it is not the first person\'s any more');
  });

  // ---------- odd files in the library ----------

  await step('broken pages and overstuffed books don\'t hold up the library', async () => {
    const page = '<head><title>T &amp; x</title></head><h1 class=a>One <b>two</b></h1><p>a<br/>b <code>x&lt;y</code></p><!-- no --><script>if(a<b)c()</script><pre>\n a <i>b</i>\n\n</pre><ul><li>1<li>2</ul>1 < 2';
    assert.deepStrictEqual(htmlToText(page), { title: 'T & x', text: '# One two\n\na\nb `x<y`\n\n```\n\n a b\n```\n\n- 1\n- 2\n\n1 < 2' });
    const t0 = Date.now();
    for (const x of ['<', '<script ', '<title ', '<h1>', '<pre>', '<!--', '<code>']) htmlToText(`${x.repeat(300_000 / x.length)}x`);
    assert(Date.now() - t0 < 5000, `${Date.now() - t0} ms`); // it was minutes

    const zip = (files) => {
      const parts = [];
      const list = [];
      let off = 0;
      for (const [name, data] of files) {
        const z = zlib.deflateRawSync(data);
        const n = Buffer.from(name);
        const h = Buffer.alloc(30);
        h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(z.length, 18); h.writeUInt16LE(n.length, 26);
        parts.push(h, n, z);
        const c = Buffer.alloc(46); // says it is 0 bytes once unpacked
        c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(z.length, 20); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
        list.push(c, n);
        off += 30 + n.length + z.length;
      }
      const cd = Buffer.concat(list);
      const e = Buffer.alloc(22);
      e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
      return Buffer.concat([...parts, cd, e]);
    };
    const book = (chapter, times) => zip([['META-INF/container.xml', Buffer.from('<rootfile full-path="o.opf"/>')], ['o.opf', Buffer.from(`<item id="a" href="a.html"/>${'<itemref idref="a"/>'.repeat(times)}`)], ['a.html', chapter]]);
    assert.strictEqual(epubToText(book(Buffer.from('<p>Once.</p>'), 5000)).text, 'Once.');
    assert.throws(() => epubToText(book(Buffer.alloc(70 * 1024 * 1024, 'a'), 1)), /too large once unpacked/);
    const L = new Library();
    L.setRoot(path.join(BASE, 'books'));
    await L.ensureFolders();
    await fsp.writeFile(path.join(BASE, 'books', 'Library', 'huge.epub'), book(Buffer.alloc(70 * 1024 * 1024, 'a'), 1));
    await fsp.writeFile(path.join(BASE, 'books', 'Library', 'fine.epub'), book(Buffer.from('<h1>Fine</h1><p>Lamport</p>'), 1));
    assert((await L.search('lamport'))[0].ref.startsWith('fine.epub'));
    assert.match((await L.list()).find((d) => d.rel === 'huge.epub').error, /too large/);
  });

  await step('when Windows can\'t unlock the saved files, they are not taken for missing', async () => {
    const f = path.join(BASE, 'locked.json');
    await fsp.writeFile(`${f}.enc`, 'x');
    await assert.rejects(vaultIo.readText(null, f), (e) => e.code === 'VAULT_LOCKED');
    assert.strictEqual(await vaultIo.readText(null, path.join(BASE, 'none.json')), null);
  });

  await silent;
  await Promise.all([A, B, C, D, E, F, G, H].map((x) => x.shutdown()));
  await fsp.rm(BASE, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  process.exit();
})().catch((e) => { console.log(`FAIL  Pairing: ${e.stack}`); process.exit(1); });
