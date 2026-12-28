'use strict';
// The shared folder and file transfers between two current copies of Yinsi:
// only what changed is sent, both-changed files are asked about, deleted files
// come back, and transfers pause and survive a restart.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
process.env.YINSI_TEST = '1';
const { Core } = require('../src/core/core');
const { port } = require('./ports');
const { PeerLink } = require('../src/core/link');
const { OldVersions } = require('../src/core/oldversions');
const chunks = require('../src/core/chunks');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-shared-test-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = 1024 * 1024;
const PART = { transfers: 'Transfers', shared: 'Shared', told: 'Told', crowd: 'Crowd' }[process.env.PART] || '';
const PORTS = { Transfers: { ann: port(42613), ben: port(42614) }, Told: { ann: port(42615), ben: port(42616) }, Crowd: { ann: port(42617), ben: port(42618) } }[PART] || { ann: port(42611), ben: port(42612) }; // the parts run side by side
const DAY = 86_400_000;

async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(50);
  }
}

function mk(name) {
  const dir = path.join(BASE, name);
  return new Core(path.join(dir, 'data'), {
    name: name[0].toUpperCase() + name.slice(1), listenHost: '127.0.0.1', listenPort: PORTS[name],
    sharedRoot: path.join(dir, 'shared'), downloadsDir: path.join(dir, 'downloads'), keepHistory: true,
  });
}

// File data that crossed the line, and a brake on it: loopback is too quick to stop anything halfway.
let crossed = 0;
let brake = 0;
const { sendBinary } = PeerLink.prototype;
PeerLink.prototype.sendBinary = async function (id, data) {
  crossed += data.length;
  if (brake) await sleep(brake);
  return sendBinary.call(this, id, data);
};

let failed = 0;
async function step(name, fn) {
  if (PART && !name.startsWith(PART)) return;
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const t0 = Date.now();
  let limit;
  try {
    await Promise.race([fn(), new Promise((_, no) => { limit = setTimeout(() => no(new Error('Took longer than a minute')), 60_000); })]);
    console.log(`PASS  ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) { failed++; console.log(`FAIL  ${name}: ${e.stack}`); }
  clearTimeout(limit);
}

(async () => {
  let A = mk('ann');
  let B = mk('ben');
  await A.init();
  await B.init();
  await A.updateConfig({ peerFingerprint: B.identity.fingerprint, peerAddress: `127.0.0.1:${PORTS.ben}` });
  await B.updateConfig({ peerFingerprint: A.identity.fingerprint, peerAddress: `127.0.0.1:${PORTS.ann}` });
  const linked = () => until(() => A.link.connected && B.link.connected && A.peerHas('sync-2') && B.peerHas('sync-2'), 20000, 'connected');
  await linked();
  const a = (...p) => path.join(A.config.sharedRoot, ...p);
  const b = (...p) => path.join(B.config.sharedRoot, ...p);
  const read = (f) => fsp.readFile(f, 'utf8').catch(() => null);
  const same = async (rel) => { const [x, y] = await Promise.all([a(rel), b(rel)].map((f) => fsp.readFile(f).catch(() => null))); return x && y && x.equals(y); };
  const put = async (rel, data) => { await fsp.mkdir(path.dirname(a(rel)), { recursive: true }); await fsp.writeFile(a(rel), data); await until(() => same(rel), 20000, `${rel} on both`); await calm(); };
  const base = (C, rel) => { const e = C.shared.index.get(rel.toLowerCase()); return e && !e.deleted && e.base === e.hash; };
  /** Both sides know that they have the same. */
  const calm = () => until(() => {
    const live = [...A.shared.index.values()].filter((e) => !e.deleted && !e.dir);
    return !A.shared.pulling.size && !B.shared.pulling.size && live.every((e) => base(A, e.rel) && base(B, e.rel));
  }, 20000, 'both to be calm');
  /** File data that crossed the line during fn. */
  const sent = async (fn) => {
    const was = crossed;
    await fn();
    return crossed - was;
  };
  const apart = async () => { A.link.stop(); await until(() => !A.link.connected && !B.link.connected, 5000, 'apart'); };
  const together = async () => { A.link.start(); await linked(); };
  const scan = async (C) => { for (let i = 0; i < 2; i++) await C.shared.run(() => C.shared._scan()); };

  await step('Shared: a change in a big file sends just the changed part', async () => {
    const data = crypto.randomBytes(20 * MB);
    await put('Big/film.bin', data);
    let n = await sent(async () => {
      crypto.randomFillSync(data, 9 * MB, 100_000);
      await fsp.writeFile(a('Big/film.bin'), data);
      await until(() => same('Big/film.bin'), 20000, 'changed file');
    });
    assert(n > 0 && n < MB, `${n} bytes for a change of 100 KB`);
    n = await sent(async () => {
      await fsp.writeFile(b('Big/film.bin'), Buffer.concat([data.subarray(0, 500), Buffer.from('a few more bytes'), data.subarray(500)]));
      await until(() => same('Big/film.bin'), 20000, 'longer file');
    });
    assert(n > 0 && n < MB, `${n} bytes for an insertion`);
    await calm();
  });

  await step('Shared: a renamed or moved file, and a copy, are not sent again', async () => {
    await put('Big/two.bin', crypto.randomBytes(5 * MB));
    const n = await sent(async () => {
      await fsp.rename(a('Big/two.bin'), a('Big/renamed.bin'));
      await until(async () => await same('Big/renamed.bin') && !fs.existsSync(b('Big/two.bin')), 20000, 'renamed');
      await fsp.mkdir(a('Else'));
      await fsp.rename(a('Big/renamed.bin'), a('Else/two.bin'));
      await until(async () => await same('Else/two.bin') && !fs.existsSync(b('Big/renamed.bin')), 20000, 'moved');
      await fsp.copyFile(a('Else/two.bin'), a('Else/copy.bin'));
      await until(() => same('Else/copy.bin'), 20000, 'copied');
    });
    assert.strictEqual(n, 0);
    await calm();
  });

  await step('Shared: many small files arrive whole, with odd names and empty ones', async () => {
    await fsp.mkdir(a('Many'));
    for (let i = 0; i < 450; i++) await fsp.writeFile(a('Many', `f ${i} é.txt`), i % 50 ? crypto.randomBytes(i * 7) : '');
    await until(async () => (await fsp.readdir(b('Many')).catch(() => [])).length === 450, 30000, '450 files');
    for (const i of [0, 1, 77, 449]) assert(await same(`Many/f ${i} é.txt`));
    await calm();
  });

  await step('Shared: both changed the same file: the newer stays, both are asked, each answer works', async () => {
    for (const how of ['newer', 'older', 'both']) {
      const rel = `Both/${how}.txt`;
      await put(rel, 'start');
      await apart();
      await fsp.writeFile(a(rel), 'from ann');
      await scan(A);
      await sleep(60);
      await fsp.writeFile(b(rel), 'from ben, later');
      await scan(B);
      await together();
      await until(() => A.shared.clashes.size === 1 && B.shared.clashes.size === 1, 15000, 'the question on both sides');
      assert.strictEqual(await read(a(rel)), 'from ben, later');
      assert.strictEqual(A.shared.bothChanged()[0].older, 'me');
      assert.strictEqual(B.shared.bothChanged()[0].older, 'peer');
      const C = how === 'newer' ? A : B; // B hasn't got the older one: it asks A to do it
      await C.shared.settle(C.shared.bothChanged()[0].id, how);
      await until(() => !A.shared.clashes.size && !B.shared.clashes.size, 5000, 'settled on both');
      await until(async () => await read(a(rel)) === (how === 'older' ? 'from ann' : 'from ben, later') && await same(rel), 15000, how);
      if (how === 'both') await until(async () => await read(b('Both/both (Ann\'s version).txt')) === 'from ann', 15000, 'both kept');
      await calm();
    }
  });

  await step('Shared: taking turns, or editing twice, is not "both changed"', async () => {
    await put('turns.txt', '0');
    for (let i = 1; i <= 4; i++) {
      const [me, other] = i % 2 ? [a, b] : [b, a];
      await fsp.writeFile(me('turns.txt'), `turn ${i}`);
      await until(async () => await read(other('turns.txt')) === `turn ${i}`, 15000, `turn ${i}`);
    }
    await calm();
    await apart();
    for (let i = 0; i < 3; i++) { await fsp.writeFile(a('turns.txt'), `alone ${i}`); await scan(A); }
    await together();
    await until(async () => await read(b('turns.txt')) === 'alone 2', 15000, 'last edit');
    await calm();
    assert.strictEqual(A.shared.clashes.size + B.shared.clashes.size, 0);
  });

  await step('Told: a rule for the AIs from the other person counts at once, and you are told', async () => {
    const dir = (...p) => path.join('Library', 'Guidance', ...p);
    const [toldA, toldB] = [[], []];
    A.on('told', (n) => toldA.push(n.text));
    B.on('told', (n) => toldB.push(n.text));
    const says = () => B.record.latest(1).list.map((e) => [e.says, e.text])[0];
    const told = async (what) => { await until(() => toldB.length, 5000, what); await sleep(200); assert.strictEqual(toldB.length, 1, what); return toldB.pop(); };
    const where = `in Library${path.sep}Guidance in the shared folder.`;

    await put(dir('House.md'), '# House\n\nTests first.');
    assert((await B.library.guidance()).text.includes('Tests first.'), 'it waits');
    assert.strictEqual(await told('added'), `Ann added rules for the AIs: "House.md". They are ${where}`);
    assert.deepStrictEqual(says(), ['Ann added rules for the AIs', 'House.md']);
    await put(dir('House.md'), '# House\n\nTests last.');
    assert.strictEqual(await told('changed'), `Ann changed rules for the AIs: "House.md". They are ${where}`);
    // Several at once make one note, and one entry for the whole hour: they can't push out what you decided.
    const n = B.record.list.length;
    await fsp.mkdir(a(dir('team')), { recursive: true });
    for (let i = 0; i < 30; i++) await fsp.writeFile(a(dir('team', `${i}.md`)), `Rule ${i}`);
    await until(() => same(dir('team', '29.md')), 10_000, 'all there');
    await calm();
    await until(() => toldB.length, 5000, 'many');
    await sleep(1200);
    assert(toldB.length <= 2 && /^Ann added rules for the AIs: \d+ files\. They are/.test(toldB[0]), toldB.join('\n')); // two if a scan came halfway
    toldB.length = 0;
    assert(B.record.list.length === n && says()[0] === 'Ann changed rules for the AIs' && /^team\/\d+\.md, team\//.test(says()[1]), says().join());
    // Moved out of the folder, and deleted.
    await fsp.rename(a(dir('House.md')), a('House.md'));
    await until(async () => await read(b('House.md')) && !fs.existsSync(b(dir('House.md'))), 10_000, 'moved');
    assert.strictEqual(await told('moved out'), `Ann removed rules for the AIs: "House.md". They were ${where}`);
    await fsp.rm(a(dir('team', '3.md')));
    await until(() => !fs.existsSync(b(dir('team', '3.md'))), 10_000, 'deleted');
    assert.strictEqual(await told('deleted'), `Ann removed rules for the AIs: "team/3.md". They were ${where}`);
    // Nothing about the rest of the library, other kinds of files, or what you do yourself.
    await put(path.join('Library', 'Book.md'), 'A book');
    await put(dir('picture.png'), 'x');
    await sleep(1200);
    assert.deepStrictEqual([toldA, toldB], [[], []]);
    A.removeAllListeners('told');
    B.removeAllListeners('told');
  });

  await step('Told: project settings that can start programs arrive at once, and you are told', async () => {
    const [toldA, toldB] = [[], []];
    A.on('told', (n) => toldA.push(n.text));
    B.on('told', (n) => toldB.push(n.text));
    const told = async (what) => { await until(() => toldB.length, 5000, what); await sleep(200); assert.strictEqual(toldB.length, 1, what); return toldB.pop(); };
    const newest = (k) => B.record.latest(k).list.map((e) => [e.says, e.text]);
    const look = 'Have a look before you open that project.';
    await put('app/.mcp.json', '{}');
    assert.strictEqual(await told('added'), `Ann added project settings that can start programs: "app/.mcp.json". ${look}`);
    assert.deepStrictEqual(newest(1), [['Ann added project settings that can start programs', 'app/.mcp.json']]);
    await put('app/.mcp.json', '{ "mcpServers": {} }');
    assert.strictEqual(await told('changed'), `Ann changed project settings that can start programs: "app/.mcp.json". ${look}`);
    // A rule in between makes an entry of its own, but going back and forth doesn't fill the record.
    const n = B.record.list.length;
    await put('Library/Guidance/Between.md', 'x');
    await told('a rule');
    await put('app/.vscode/tasks.json', '{}');
    await told('settings again');
    assert.deepStrictEqual(newest(2), [['Ann changed project settings that can start programs', 'app/.vscode/tasks.json, app/.mcp.json'], ['Ann changed rules for the AIs', newest(2)[1][1]]]);
    assert(B.record.list.length === n && newest(2)[1][1].startsWith('Between.md, '), newest(3).join('\n'));
    // Something you decide in between is never moved or merged.
    B.record.add('pause');
    await put('app/.claude/settings.json', '{}');
    await told('after yours');
    assert.deepStrictEqual(newest(3).map(([s]) => s), ['Ann added project settings that can start programs', 'You paused the line', 'Ann changed project settings that can start programs']);
    // Deleting them starts nothing. Nor do the other files of a project, or what you do yourself.
    await fsp.rm(a('app', '.mcp.json'));
    await until(() => !fs.existsSync(b('app', '.mcp.json')), 10_000, 'deleted');
    for (const f of ['app/.git/HEAD', 'app/.git/hooks/pre-commit.sample', 'app/src/config', 'app/.claude/CLAUDE.md', 'app/package.json']) await put(f, f);
    await sleep(1200);
    assert.deepStrictEqual([toldA, toldB], [[], []]);
    A.removeAllListeners('told');
    B.removeAllListeners('told');
    const { startsPrograms } = require('../src/core/filetypes');
    for (const f of ['.git/config', 'a/b/.git/config', 'a/.git', 'a/.GIT/Hooks/pre-push', 'a/.git/modules/lib/x/config', 'a/.git/worktrees/w/config.worktree', '.claude/settings.local.json', 'a/.claude/hooks/x.js', '.vscode/settings.json', 'a/.cursor/mcp.json', '.devcontainer/devcontainer.json', 'a/.devcontainer.json', '.husky/pre-commit']) assert(startsPrograms(f), f);
    for (const f of ['config', 'git/config', 'a/x.git/config2', '.git/refs/heads/config', '.git/logs/refs/heads/hooks/x', '.git/index', 'a.mcp.json', '.vscode/extensions.json', 'hooks/pre-push', '.gitignore', 'settings.json']) assert(!startsPrograms(f), f);
  });

  await step('Shared: a change is noticed at once, also in what came from the other side or took another\'s place', async () => {
    // the safety scan comes once a minute: what takes longer than this wasn't noticed
    const quick = async (rel, what) => { await sleep(700); await fsp.writeFile(b(rel), what); await until(async () => await read(a(rel)) === what, 6000, `${rel}: ${what}`); };
    await put('noticed/deep/one.txt', 'from ann');
    await quick('noticed/deep/one.txt', 'edited where it came to');
    await put('noticed/deep/one.txt', 'ann once more');
    await quick('noticed/deep/one.txt', 'and ben once more');
    await fsp.rename(b('noticed', 'deep'), path.join(BASE, 'deep-away')); // the folder goes, another of that name comes
    await fsp.mkdir(b('noticed', 'deep', 'er'), { recursive: true });
    await fsp.writeFile(b('noticed', 'deep', 'er', 'two.txt'), 'new');
    await until(() => same('noticed/deep/er/two.txt'), 10000, 'the new folder');
    await quick('noticed/deep/er/two.txt', 'edited in the new folder');
    await fsp.rename(b('noticed'), b('noticed too'));
    await until(() => same('noticed too/deep/er/two.txt'), 10000, 'the folder with another name');
    await quick('noticed too/deep/er/two.txt', 'edited under the other name');
    if (process.platform === 'linux') {
      const live = [...B.shared.index.values()].filter((e) => e.dir && !e.deleted).length;
      await scan(B);
      assert.strictEqual(B.shared.watcher.folders.size, live + 1, 'each folder watched once, and the shared folder itself');
    }
    await fsp.rm(b('noticed too'), { recursive: true });
    await until(() => !fs.existsSync(a('noticed too')), 10000, 'gone on both');
    await calm();
  });

  await step('Shared: older copies on the other computer are listed and can be restored', async () => {
    await put('mine.txt', 'one');
    await fsp.writeFile(a('mine.txt'), 'two');
    await until(async () => await read(b('mine.txt')) === 'two', 15000, 'edit');
    await calm();
    assert.strictEqual((await A.shared.versions('mine.txt')).length, 0);
    const [v] = await A.shared.allVersions('mine.txt');
    assert(v && v.there, 'the copy on Ben\'s side is not listed');
    await A.shared.restore('mine.txt', v.version, v.there);
    await until(async () => await read(a('mine.txt')) === 'one', 15000, 'restored on A');
    await calm();
  });

  await step('Shared: deleted files and folders show up again and come back', async () => {
    await put('Gone/x.txt', 'x');
    await put('Gone/deep/y.txt', 'y');
    await put('Gone/stays.txt', 's');
    await A.shared.remove('Gone/x.txt');
    await until(() => !fs.existsSync(b('Gone/x.txt')), 15000, 'gone on B');
    const x = (await B.shared.list('Gone', { deleted: true })).find((f) => f.name === 'x.txt');
    assert(x && x.deleted && x.size === 1);
    assert(!(await B.shared.list('Gone')).some((f) => f.deleted));
    await B.shared.undelete('Gone/x.txt');
    await until(async () => await read(a('Gone/x.txt')) === 'x', 15000, 'x back on A');
    await calm();
    await A.shared.remove('Gone');
    await until(() => !fs.existsSync(b('Gone')), 15000, 'folder gone on B');
    const dir = (await A.shared.list('', { deleted: true })).find((f) => f.rel === 'Gone');
    assert(dir && dir.dir && dir.deleted);
    assert.strictEqual(await A.shared.undelete('Gone'), 3);
    await until(async () => await read(b('Gone/deep/y.txt')) === 'y' && await read(b('Gone/x.txt')) === 'x', 15000, 'all back on B');
    await calm();
  });

  await step('Shared: a folder an earlier copy put away whole can be restored too', async () => {
    const root = path.join(BASE, 'legacy');
    const old = new OldVersions(root, '.yinsi');
    const dir = path.join(old.dir, 'Work', 'Plans~20261201-101112-013', 'deep');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, 'z.txt'), 'z');
    await fsp.writeFile(path.join(dir, '..', 'noext'), 'n');
    await old.adopt();
    assert.deepStrictEqual((await old.deletedUnder('Work/Plans')).map((f) => f.rel).sort(), ['Work/Plans/deep/z.txt', 'Work/Plans/noext']);
    assert.deepStrictEqual(await fsp.readdir(path.join(old.dir, 'Work')), ['Plans']);
  });

  await step('Shared: old versions thin out with age, and nothing else is touched', async () => {
    const root = path.join(BASE, 'thin');
    const old = new OldVersions(root, '.yinsi');
    const now = Date.now();
    const p = (n, w = 2) => String(n).padStart(w, '0');
    const name = (days) => { const d = new Date(now - days * DAY); return `plan~${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}.txt`; };
    await fsp.mkdir(path.join(old.dir, 'sub', 'ancient'), { recursive: true });
    const days = Array.from({ length: 400 }, (_, i) => i);
    for (const d of days) await fsp.writeFile(path.join(old.dir, 'sub', name(d)), 'x');
    await fsp.writeFile(path.join(old.dir, 'sub', 'notes of my own.txt'), 'x');
    await fsp.writeFile(path.join(old.dir, 'sub', 'ancient', name(500)), 'x');
    await old.tidy(now);
    const left = await old.list('sub/plan.txt');
    const age = left.map((v) => Math.round((now - v.at) / DAY));
    assert(days.slice(0, 31).every((d) => age.includes(d)), 'lost one of the last 30 days');
    const later = age.filter((d) => d > 31);
    assert(later.length >= 46 && later.length <= 50, `${later.length} weekly copies`);
    assert(Math.max(...age) <= 365);
    assert(fs.existsSync(path.join(old.dir, 'sub', 'notes of my own.txt')));
    assert(!fs.existsSync(path.join(old.dir, 'sub', 'ancient')));
    assert.strictEqual(await old.tidy(now), 0, 'a second round removed more');
  });

  await step('Crowd: what you change while many files come in or go is not missed', async () => {
    const N = 900;
    for (let i = 0; i < N; i++) { if (i < 9) await fsp.mkdir(a('crowd', String(i)), { recursive: true }); await fsp.writeFile(a('crowd', String(i % 9), `f${i}.js`), `// ${i}`); }
    await fsp.writeFile(a('crowd', 'setup.exe'), 'MZ');
    const here = () => [...B.shared.index.values()].filter((e) => /^crowd\/\d\/f/.test(e.rel) && !e.deleted).length;
    let paused = 0;
    const before = B.shared._unwatched;
    B.shared._unwatched = function (many, fn) { return before.call(this, many, () => { if (!this.watcher) paused++; return fn(); }); };
    await until(() => here() > 100, 20000, 'the first ones');
    assert(here() < N, 'still coming in');
    await fsp.writeFile(b('mine meanwhile.txt'), 'written meanwhile');
    await until(async () => here() === N && await read(a('mine meanwhile.txt')) === 'written meanwhile', 20000, 'all of theirs, and mine there');
    if (process.platform === 'win32') assert(paused > 0, 'it really was paused');
    assert(B.shared.quarantine().some((h) => h.rel === 'crowd/setup.exe') && !fs.existsSync(b('crowd', 'setup.exe')), 'the program among them waits');
    const watching = async (what) => { await sleep(1500); await fsp.writeFile(b('later.txt'), what); await until(async () => await read(a('later.txt')) === what, 6000, `watching again: ${what}`); }; // the safety scan comes once a minute
    await watching('after they came');
    await fsp.rm(a('crowd'), { recursive: true });
    await until(() => here() < N, 20000, 'the first ones gone');
    await fsp.writeFile(b('mine as well.txt'), 'written while they went');
    await until(async () => !here() && await read(a('mine as well.txt')) === 'written while they went', 20000, 'all gone, and mine there');
    await watching('after they went');
    B.shared._unwatched = before;
    for (const f of ['mine meanwhile.txt', 'mine as well.txt', 'later.txt']) await fsp.rm(a(f));
    await until(() => !fs.existsSync(b('later.txt')) && !fs.existsSync(b('mine as well.txt')), 10000, 'tidied up');
  });

  await step('Shared: search finds names first, then text inside files', async () => {
    await put('Find/Budget 2026.txt', 'nothing here');
    await put('Find/notes.md', 'line one\nthe Budget for spring is ready\nend');
    await put('Find/picture.png', 'budget');
    const r = await A.shared.search('budget');
    assert.deepStrictEqual(r.hits.map((h) => h.name), ['Budget 2026.txt', 'notes.md']);
    const t = r.hits[1].text;
    assert.strictEqual(t.line.slice(t.from, t.from + t.len), 'Budget');
    assert.strictEqual(t.n, 2);
    assert.strictEqual((await A.shared.search('spring budget')).hits.length, 1);
    assert.strictEqual((await A.shared.search('  ')).hits.length, 0);
  });

  await step('Shared: a copy that can\'t be put in its place the first time leaves nothing behind', async () => {
    await put('Twice/one.bin', crypto.randomBytes(5 * MB));
    await until(() => same('Twice/one.bin'), 10000, 'the first');
    await calm();
    const was = B.shared._install;
    let refused = 0;
    B.shared._install = async function (rel, ...more) {
      if (rel !== 'Twice/two.bin' || refused++) return was.call(this, rel, ...more);
      this._later('reconcile', 50, () => this.run(() => this._reconcile()));
      throw new Error('EPERM: held by another program');
    };
    await fsp.copyFile(a('Twice', 'one.bin'), a('Twice', 'two.bin'));
    await until(() => same('Twice/two.bin'), 10000, 'the second try');
    B.shared._install = was;
    assert(refused > 1, 'it was refused once');
    // Held by a virus scanner at the last moment: the whole file is kept for the next try, which finds the same content next door.
    const into = B.shared._replace;
    let held = 0;
    B.shared._replace = async function (...x) { if (x[0] === 'Twice/three.bin' && !held++) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); return into.apply(this, x); };
    await fsp.copyFile(a('Twice', 'one.bin'), a('Twice', 'three.bin'));
    await until(() => same('Twice/three.bin'), 15000, 'the third');
    B.shared._replace = into;
    assert(held > 1, 'it was held once');
    await calm();
    assert.deepStrictEqual((await fsp.readdir(b('.yinsi', 'tmp'))).filter((f) => f.endsWith('-part')), []);
  });

  await step('Shared: a synced file that was half here when Yinsi closed goes on from there', async () => {
    const data = crypto.randomBytes(60 * MB);
    brake = 10;
    const half = new Promise((res) => B.transfers.on('update', (v) => { if (v.kind === 'sync' && v.done > 10 * MB && v.done < 45 * MB) res(); }));
    await fsp.writeFile(a('half.bin'), data);
    await half;
    await B.shutdown();
    B = mk('ben');
    const n = await sent(async () => {
      await B.init();
      await linked();
      await until(() => same('half.bin'), 30000, 'the rest');
    });
    assert(n < data.length * 0.9, `${n} bytes sent for the second half`);
    // On a busy computer a copy can still be on its way out; nothing may stay.
    await until(async () => !(await fsp.readdir(b('.yinsi', 'tmp'))).some((f) => f.endsWith('-part')), 5000, 'nothing left over');
    await calm();
  });

  // ---------- transfers in the chat ----------
  const file = path.join(BASE, 'send me.bin');
  await fsp.writeFile(file, crypto.randomBytes(80 * MB));
  brake = 10;
  const start = async () => {
    const offer = new Promise((res) => B.transfers.once('offer', res));
    const v = await A.sendFile(file);
    const o = await offer;
    return { v, o };
  };
  const at = (C, id) => C.transfers.get(id);
  const arrived = async (id) => { const t = await until(() => at(B, id).state === 'done' && at(B, id), 30000, 'arrived'); assert((await fsp.readFile(t.path)).equals(await fsp.readFile(file))); await until(() => at(A, id).state === 'done', 5000, 'A knows'); };
  const part = (C, id, n = 5 * MB) => new Promise((res) => { const h = (v) => { if (v.id === id && v.done >= n && ['sending', 'receiving'].includes(v.state)) { C.transfers.off('update', h); res(); } }; C.transfers.on('update', h); });

  await step('Transfers: either side can pause, and either can go on', async () => {
    for (const [stops, goes] of [['A', 'A'], ['B', 'B'], ['A', 'B'], ['B', 'A']]) {
      const C = { A, B };
      const { v } = await start();
      const some = part(B, v.id);
      B.transfers.accept(v.id, B.config.downloadsDir);
      await some;
      await C[stops].transfers.pause(v.id, true);
      await until(() => at(A, v.id).state === 'paused' && at(B, v.id).state === 'paused', 5000, 'paused on both');
      const done = at(B, v.id).done;
      await sleep(300);
      assert.strictEqual(at(B, v.id).done, done, 'data still arrives');
      assert(done < 80 * MB);
      await C[goes].transfers.pause(v.id, false);
      await arrived(v.id);
    }
  });

  await step('Transfers: a paused one stays paused when the link drops', async () => {
    const { v } = await start();
    const some = part(B, v.id);
    B.transfers.accept(v.id, B.config.downloadsDir);
    await some;
    await B.transfers.pause(v.id, true);
    await until(() => at(A, v.id).state === 'paused', 5000, 'A paused');
    await apart();
    await together();
    await sleep(800);
    assert.strictEqual(at(A, v.id).state, 'paused');
    assert.strictEqual(at(B, v.id).state, 'paused');
    await B.transfers.pause(v.id, false);
    await arrived(v.id);
  });

  await step('Transfers: gone on while the link was down', async () => {
    for (const C of [() => A, () => B]) {
      const { v } = await start();
      const some = part(B, v.id);
      B.transfers.accept(v.id, B.config.downloadsDir);
      await some;
      await B.transfers.pause(v.id, true);
      await until(() => at(A, v.id).state === 'paused', 5000, 'A paused');
      await apart();
      await C().transfers.pause(v.id, false);
      await together();
      await arrived(v.id);
    }
  });

  await step('Transfers: a file goes on after either side restarts Yinsi', async () => {
    for (const who of ['A', 'B']) {
      const { v } = await start();
      const some = part(B, v.id);
      B.transfers.accept(v.id, B.config.downloadsDir);
      await some;
      if (who === 'A') { await A.shutdown(); A = mk('ann'); await A.init(); } else { await B.shutdown(); B = mk('ben'); await B.init(); }
      await linked();
      await arrived(v.id);
      assert.strictEqual(B.messages.filter((m) => m.transferId === v.id).length, 1, 'shown twice');
      assert.strictEqual(A.messages.filter((m) => m.transferId === v.id).length, 1, 'shown twice');
    }
  });

  await step('Transfers: an offer not answered yet can still be accepted after a restart', async () => {
    const { v } = await start();
    await sleep(400);
    await B.shutdown();
    B = mk('ben');
    await B.init();
    await linked();
    assert.strictEqual(at(B, v.id).state, 'offered');
    await sleep(300);
    B.transfers.accept(v.id, B.config.downloadsDir);
    await arrived(v.id);
  });

  await step('Transfers: canceled while the other was away is canceled there too', async () => {
    const { v } = await start();
    const some = part(B, v.id);
    B.transfers.accept(v.id, B.config.downloadsDir);
    await some;
    await B.shutdown();
    await A.transfers.cancel(v.id);
    B = mk('ben');
    await B.init();
    await linked();
    await until(() => ['canceled', 'failed'].includes(at(B, v.id).state), 15000, 'B lets go');
    // It says so a moment before the unfinished file is gone.
    await until(async () => !(await fsp.readdir(B.config.downloadsDir)).some((f) => f.endsWith('yinsi-part')), 5000, 'the unfinished file is gone');
  });

  await step('Shared: a link in the folder is left alone, and nothing outside is touched or deleted', async () => {
    const out = path.join(BASE, 'ben-outside');
    await fsp.mkdir(out);
    await fsp.writeFile(path.join(out, 'keep.txt'), 'outside');
    await fsp.symlink(out, b('linked'), 'junction'); // only on ben's side
    await fsp.mkdir(a('linked', 'deep'), { recursive: true });
    await fsp.writeFile(a('linked', 'keep.txt'), 'from ann');
    await fsp.writeFile(a('linked', 'deep', 'new.txt'), 'from ann');
    await fsp.writeFile(a('beside.txt'), 'x');
    await until(() => same('beside.txt'), 15000, 'the rest goes on');
    await sleep(500);
    await scan(B);
    await scan(A);
    await sleep(500);
    assert.deepStrictEqual([await read(path.join(out, 'keep.txt')), (await fsp.readdir(out)).length], ['outside', 1]);
    assert.deepStrictEqual([await read(a('linked', 'keep.txt')), await read(a('linked', 'deep', 'new.txt'))], ['from ann', 'from ann']); // it was deleted there
    await (process.platform === 'win32' ? fsp.rmdir : fsp.unlink)(b('linked')); // the link, not what it leads to
    await scan(B);
    B.shared.run(() => B.shared._reconcile());
    await until(() => same('linked/deep/new.txt'), 15000, 'it comes once the link is gone');
    await fsp.writeFile(a('really~1.txt'), 'a name like a short one');
    await until(() => same('really~1.txt'), 15000, 'an ordinary name with ~1');
    // Windows' own short name for a folder that has another.
    if (fs.existsSync(b('YINSI~1'))) assert.strictEqual(await B.shared._leadsAway('YINSI~1/versions/x.txt', new Map()), true);
    await calm();
  });

  await step('Shared: a computer whose clock is years ahead doesn\'t stop a file from syncing', async () => {
    await apart();
    await fsp.writeFile(a('clock.txt'), 'one, from the future');
    await scan(A);
    A.shared.index.get('clock.txt').changedAt = Date.now() + 3 * 365 * DAY; // as ann's computer would have written it
    await together();
    await until(() => same('clock.txt'), 15000, 'ann\'s file');
    await calm();
    await fsp.writeFile(b('clock.txt'), 'two, from ben');
    await until(async () => await read(a('clock.txt')) === 'two, from ben', 15000, 'ben\'s change');
    await calm();
    await fsp.rm(b('clock.txt'));
    await until(() => !fs.existsSync(a('clock.txt')), 15000, 'ben\'s deletion');
  });

  // ---------- a peer that doesn't play by the rules ----------
  brake = 0;
  await step('Shared: files nobody asked for, bad pieces and wild ranges are refused', async () => {
    const data = Buffer.from('not asked for');
    const hash = crypto.createHash('sha256').update(data).digest('hex');
    A.link.send({ t: 'sync-files', files: [{ rel: 'surprise.txt', hash, mtime: 1, changedAt: Date.now(), data: data.toString('base64') }, { rel: '../out.txt', hash, data: data.toString('base64') }, null, 7] });
    A.link.send({ t: 'sync-get', rel: 'mine.txt', hash: A.shared.index.get('mine.txt').hash, ranges: [[0, 1e12]] });
    A.link.send({ t: 'sync-get', rel: 'mine.txt', hash: A.shared.index.get('mine.txt').hash, ranges: 'x' });
    A.link.send({ t: 'sync-recipe', rel: 'mine.txt', hash, list: 'AAAA' });
    A.link.send({ t: 'sync-index', z: 'bm90IHppcHBlZA==' });
    A.link.send({ t: 'sync-gets', files: [{ rel: '../../data/config.json', hash }, null, 3] });
    A.link.send({ t: 'sync-changes', entries: [null, 4, { rel: '../evil.txt', hash, changedAt: 9e15 }] });
    A.link.send({ t: 'sync-both', id: 'x', rel: '../evil.txt' });
    for (const q of [{ q: 'versions', rel: '../x' }, { q: 'restore', rel: 'mine.txt', version: '..\\..\\mine~20260101-000000-000.txt' }, { q: 'undelete', rel: '../..' }, { q: 'deleted', dir: '..' }, { q: 'nonsense' }]) {
      const r = await A.shared._ask(q.q, q);
      assert(r && r.error, `${q.q} was answered: ${JSON.stringify(r)}`);
    }
    await sleep(500);
    assert(!fs.existsSync(b('surprise.txt')) && !fs.existsSync(path.join(BASE, 'ben', 'out.txt')) && !fs.existsSync(path.join(BASE, 'ben', 'evil.txt')));
    assert.strictEqual(B.shared.clashes.size, 0);
    assert(A.link.connected);
    await fsp.writeFile(a('after.txt'), 'still works');
    await until(() => same('after.txt'), 15000, 'sync still works');
    await assert.rejects(chunks.compare(Buffer.alloc(21), 5, a('after.txt'), 32768));
  });

  await A.shutdown();
  await B.shutdown();
  await sleep(200);
  fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 5 });
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
