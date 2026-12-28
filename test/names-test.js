'use strict';
// The shared folder between two computers that see names differently: Linux
// tells capitals apart and Windows and Mac don't, and an accented letter can be
// written in two ways that look the same. On Windows a folder can be made to
// tell capitals apart, so this runs there too.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const assert = require('assert');
const { execFileSync } = require('child_process');
process.env.YINSI_TEST = '1';
const { Core } = require('../src/core/core');
const { port } = require('./ports');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-names-test-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORTS = { win: port(42651), lin: port(42652) };

async function until(fn, ms, what) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(50);
  }
}

/** A folder where Readme and README are two names, as on Linux. */
function tellsApart(dir) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') try { execFileSync(path.join(process.env.SystemRoot, 'System32', 'fsutil.exe'), ['file', 'setCaseSensitiveInfo', dir, 'enable'], { stdio: 'ignore' }); } catch {}
  fs.writeFileSync(path.join(dir, 'x'), '');
  const apart = !fs.existsSync(path.join(dir, 'X'));
  fs.rmSync(path.join(dir, 'x'));
  return apart;
}

let failed = 0;
async function step(name, fn) {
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
  const mk = (name) => new Core(path.join(BASE, name, 'data'), {
    name, listenHost: '127.0.0.1', listenPort: PORTS[name], internetEnabled: false,
    sharedRoot: path.join(BASE, name, 'shared'), downloadsDir: path.join(BASE, name, 'downloads'),
  });
  const apart = tellsApart(path.join(BASE, 'lin', 'shared'));
  const W = mk('win');
  const L = mk('lin');
  await W.init();
  await L.init();
  await W.updateConfig({ peerFingerprint: L.identity.fingerprint, peerAddress: `127.0.0.1:${PORTS.lin}` });
  await L.updateConfig({ peerFingerprint: W.identity.fingerprint, peerAddress: `127.0.0.1:${PORTS.win}` });
  await until(() => W.link.connected && L.link.connected && W.peerHas('sync-2') && L.peerHas('sync-2'), 20000, 'connected');
  const w = (...p) => path.join(W.config.sharedRoot, ...p);
  const l = (...p) => path.join(L.config.sharedRoot, ...p);
  const read = (f) => fsp.readFile(f, 'utf8').catch(() => null);
  const names = async (dir) => (await fsp.readdir(dir)).filter((n) => n !== '.yinsi').sort();
  const status = async (C, rel, dir = '') => ((await C.shared.list(dir)).find((f) => f.rel === rel) || {}).status;
  const both = (C, rel) => until(async () => (await status(C, rel, rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '')) === 'synced', 15000, `${rel} synced`);

  if (apart) {
    await step('Names: two files that differ only in capitals: one is shared, the other is left alone and says so', async () => {
      await fsp.writeFile(l('README.md'), 'the loud one');
      await until(async () => await read(w('README.md')) === 'the loud one', 15000, 'the first one there');
      await fsp.writeFile(l('Readme.md'), 'the quiet one');
      await sleep(4000); // some rounds
      let changes = 0;
      const count = () => { changes++; };
      L.shared.on('theirs', count);
      W.shared.on('theirs', count);
      for (let i = 0; i < 6; i++) { await L.shared.run(() => L.shared._scan()); await sleep(300); }
      L.shared.off('theirs', count);
      W.shared.off('theirs', count);
      assert.strictEqual(changes, 0, 'they keep taking turns');
      assert.strictEqual(await read(w('README.md')), 'the loud one');
      assert.deepStrictEqual([await read(l('README.md')), await read(l('Readme.md'))], ['the loud one', 'the quiet one']);
      assert.deepStrictEqual([await status(L, 'README.md'), await status(L, 'Readme.md')], ['synced', 'double']);
      await fsp.rename(l('Readme.md'), l('Quiet.md')); // the way out
      await until(async () => await read(w('Quiet.md')) === 'the quiet one', 15000, 'shared under its own name');
    });

    await step('Names: two new ones at once settle on one, folders too', async () => {
      for (const [f, t] of [['Two.txt', '1'], ['two.txt', '2'], ['Docs/a.txt', 'A'], ['docs/b.txt', 'B']]) { await fsp.mkdir(path.dirname(l(f)), { recursive: true }); await fsp.writeFile(l(f), t); }
      await until(async () => await read(w('Two.txt')) === '1' && await read(w('Docs', 'a.txt')) === 'A', 15000, 'the first of each');
      await sleep(1500);
      assert(!fs.existsSync(w('Docs', 'b.txt')));
      assert.deepStrictEqual([await status(L, 'two.txt'), await status(L, 'docs'), await status(L, 'docs/b.txt', 'docs'), await status(L, 'Docs')], ['double', 'double', 'double', 'synced']);
      assert.deepStrictEqual([await read(l('two.txt')), await read(l('docs', 'b.txt'))], ['2', 'B'], 'what isn\'t shared stays where it is');
    });

    await step('Names: a file that comes in with other capitals takes the place of ours, in our folder', async () => {
      await fsp.mkdir(l('Work'));
      await fsp.writeFile(l('Work', 'Plan.txt'), 'one');
      await both(W, 'Work/Plan.txt');
      await both(L, 'Work/Plan.txt');
      await fsp.rename(w('Work'), w('WORK'));
      await fsp.rename(w('WORK', 'Plan.txt'), w('WORK', 'PLAN.txt'));
      await fsp.writeFile(w('WORK', 'PLAN.txt'), 'two, from Windows');
      await fsp.writeFile(w('WORK', 'new.txt'), 'new');
      await fsp.writeFile(w('WORK', 'big.bin'), Buffer.alloc(700_000, 7));
      await until(async () => await read(l('Work', 'Plan.txt')) === 'two, from Windows' && await read(l('Work', 'new.txt')) === 'new' && fs.existsSync(l('Work', 'big.bin')), 15000, 'in the folder that was there');
      assert(!fs.existsSync(l('WORK')) && (await names(l('Work'))).length === 3, 'no second folder or file');
      const kept = await L.shared.allVersions('Work/Plan.txt');
      assert(kept.some((v) => !v.there), 'what it was before is kept');
      const other = Buffer.alloc(700_000, 7);
      other.write('changed');
      await fsp.writeFile(w('WORK', 'big.bin'), other); // sent as pieces
      await until(async () => (await fsp.readFile(l('Work', 'big.bin'))).equals(other), 15000, 'only its new pieces');
      await fsp.rm(w('WORK', 'new.txt'));
      await fsp.rename(w('WORK', 'big.bin'), w('WORK', 'moved.bin'));
      await until(async () => (await names(l('Work'))).join() === 'Plan.txt,moved.bin', 15000, 'deleted and moved here as well');
      await W.shared.restore('WORK/new.txt', (await W.shared.allVersions('WORK/new.txt')).find((v) => v.there).version, true);
      await until(async () => await read(l('Work', 'new.txt')) === 'new', 15000, 'brought back from the other computer');
      await until(async () => await read(w('WORK', 'new.txt')) === 'new', 15000, 'there as well');
      await sleep(1500);
      await fsp.rm(w('WORK'), { recursive: true });
      await until(() => !fs.existsSync(l('Work')), 15000, 'the whole folder gone').catch(async (e) => { throw new Error(`${e.message}: ${await names(l('Work'))} | ${fs.existsSync(w('WORK'))}`); });
    });

    await step('Names: only the capitals changed: nothing is lost, and later changes still go across', async () => {
      await fsp.mkdir(l('Case'));
      await fsp.writeFile(l('Case', 'note.txt'), 'one');
      await both(W, 'Case/note.txt');
      await fsp.rename(l('Case'), l('case'));
      await fsp.rename(l('case', 'note.txt'), l('case', 'Note.txt'));
      await L.shared.run(() => L.shared._scan());
      await sleep(1500);
      assert.strictEqual(await read(w('Case', 'note.txt')), 'one');
      await fsp.writeFile(l('case', 'Note.txt'), 'two');
      await until(async () => await read(w('Case', 'note.txt')) === 'two', 15000, 'the change');
      await fsp.writeFile(w('Case', 'note.txt'), 'three');
      await until(async () => await read(l('case', 'Note.txt')) === 'three', 15000, 'and back');
      assert.deepStrictEqual(await names(l('case')), ['Note.txt']);
      assert(!fs.existsSync(l('Case')));
    });
  } else console.log('SKIP  capitals: no folder here tells them apart');

  await step('Names: an accent written in two ways is one file', async () => {
    const one = 'Caf\u00e9'; // é as one sign
    const two = 'Cafe\u0301'; // e and an accent, as a Mac may write it
    await fsp.mkdir(w(one));
    await fsp.writeFile(w(one, `${one}.txt`), 'one');
    await both(L, `${one}/${one}.txt`);
    await fsp.rename(l(one), l(two));
    await fsp.rename(l(two, `${one}.txt`), l(two, `${two}.txt`));
    await L.shared.run(() => L.shared._scan());
    await sleep(1500);
    assert.strictEqual(await read(w(one, `${one}.txt`)), 'one', 'not taken for deleted');
    await fsp.writeFile(w(one, `${one}.txt`), 'two');
    await until(async () => await read(l(two, `${two}.txt`)) === 'two', 15000, 'the change in the file that is there');
    assert.deepStrictEqual(await names(l(two)), [`${two}.txt`]);
    assert.strictEqual((await L.shared.search(one.toUpperCase())).hits.length, 2, 'found either way');
    assert((await L.shared.allVersions(`${one}/${one}.txt`)).some((v) => !v.there));
  });

  if (process.platform !== 'win32') {
    await step('Names: a script you may run stays one when the other person changes it', async () => {
      await fsp.writeFile(l('go.sh'), 'echo 1', { mode: 0o755 });
      await both(W, 'go.sh');
      await fsp.writeFile(w('go.sh'), 'echo 2');
      await until(async () => await read(l('go.sh')) === 'echo 2', 15000, 'the change');
      assert.strictEqual((await fsp.stat(l('go.sh'))).mode & 0o777, 0o755);
    });
  }

  await W.shutdown();
  await L.shutdown();
  fs.rmSync(BASE, { recursive: true, force: true, maxRetries: 5 });
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log(`FAIL  ${e.stack}`); process.exit(1); });
