'use strict';
// Pairing with one invite: who gets in with it, who doesn't, and the number
// that shows if someone sits in between.
//   node test/invite-test.js
process.env.YINSI_TEST = '1'; // only the private DHT below, never the public one
const assert = require('assert');
const crypto = require('crypto');
const dgram = require('dgram');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { Core } = require('../src/core/core');
const { port } = require('./ports');
const { Dht } = require('../src/core/dht');
const invites = require('../src/core/invite');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-invite-'));
const PORT = Number(process.env.INVITE_PORT) || port(41860);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(f, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await f()) return; await sleep(25); }
  throw new Error(`Timed out waiting for: ${what}`);
}
async function step(name, fn) {
  const t0 = Date.now();
  let limit;
  try {
    await Promise.race([fn(), new Promise((_, rej) => { limit = setTimeout(() => rej(new Error('Step took over 60 s')), 60_000); })]);
    console.log(`PASS  Invite: ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) {
    console.log(`FAIL  Invite: ${name}: ${e.stack}`);
    process.exitCode = 1;
  } finally { clearTimeout(limit); }
}

const dht = [];
let bootstrap;
let ports = 0;
const all = [];
async function mk(name, was) { // was: the same person again, after a restart
  const n = was ? was.n : ports++;
  const X = new Core(path.join(BASE, name, 'data'), {
    name, listenHost: '127.0.0.1', listenPort: PORT + n * 2, udpPort: PORT + n * 2 + 1, internetEnabled: true, dhtBootstrap: bootstrap,
    sharedRoot: path.join(BASE, name, 'shared'), downloadsDir: path.join(BASE, name, 'downloads'),
  });
  X.n = n;
  await X.init();
  all.push(X);
  return X;
}
const id = (X) => X.identity.fingerprint;
const linked = (X, Y) => until(() => X.link.connected && Y.link.connected && X.config.peerFingerprint === id(Y) && Y.config.peerFingerprint === id(X), 40_000, `${X.config.name} and ${Y.config.name} connected`);
const number = (X) => (X.publicConfig().check || {}).number;
const numbered = (X, Y) => until(() => number(X) && number(Y), 5000, 'both have a number');
const paired = (X) => !!X.config.peerFingerprint;

(async () => {
  for (let i = 0; i < 8; i++) {
    const sock = dgram.createSocket('udp4');
    await new Promise((r) => { sock.bind(0, '127.0.0.1', r); });
    const d = new Dht({ serve: true, send: (b, port, host) => sock.send(b, port, host) });
    sock.on('message', (b, r) => d.onMessage(b, r));
    dht.push({ sock, d, port: sock.address().port });
  }
  for (const x of dht) for (const y of dht) if (x !== y) x.d._learn({ id: y.d.id, host: '127.0.0.1', port: y.port });
  bootstrap = dht.map((x) => `127.0.0.1:${x.port}`);

  await step('no two scripts of the page use the same name: the later one would quietly take over', async () => {
    const ui = path.join(__dirname, '..', 'src', 'ui');
    const names = new Map();
    const files = [...fs.readFileSync(path.join(ui, 'index.html'), 'utf8').matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    for (const f of files) for (const [, n] of fs.readFileSync(path.join(ui, f), 'utf8').matchAll(/^(?:async )?(?:function\*?|const|let|var|class) ([\w$]+)/gm)) names.set(n, [...(names.get(n) || []), f]);
    assert(files.length > 8 && names.size > 200, 'the page is built differently now');
    assert.deepStrictEqual([...names].filter(([, f]) => f.length > 1), []);
  });

  const A = await mk('ann');
  await step('the guide about your AI is over once, also after a restart', async () => {
    assert.strictEqual(A.publicConfig().guided, false);
    await A.updateConfig({ guided: true });
    await A.updateConfig({ keepHistory: true });
    assert.strictEqual(A.publicConfig().guided, true);
    assert.match(fs.readFileSync(path.join(A.dataDir, 'config.json'), 'utf8'), /"guided": ?true/);
    assert.strictEqual(A.agentsState().peerAnywhere, 'off');
  });
  const B = await mk('ben');

  await step('the text survives a chat app, and a damaged one is refused in plain words', async () => {
    const made = { fp: id(A), secret: crypto.randomBytes(16).toString('hex'), until: Math.floor(Date.now() / 1000 + 600) * 1000 };
    const code = invites.writeCode(made);
    assert(/^YINSI-[A-Z2-7]+$/.test(code), code);
    for (const t of [code, code.toLowerCase(), `Hello Ben,\n> ${code.slice(0, 40)}\r\n${code.slice(40)}\nsee you soon`, invites.message(code), `Get it with npx yinsi-app\n\n${code}`]) assert.deepStrictEqual(invites.readCode(t), made);
    assert(invites.message(code).includes(`${require('../package.json').homepage}\n`), 'says where to get Yinsi, as an address of its own that chat apps make a link of');
    assert.throws(() => invites.readCode('hello'), /no invite in this text/);
    assert.throws(() => invites.readCode(code.slice(0, -6)), /isn't complete/);
    assert.throws(() => invites.readCode(code.replace(/.$/, (c) => (c === 'A' ? 'Q' : 'A')).replace(/-(.)/, (m, c) => `-${c}${c === 'B' ? 'C' : 'B'}`)), /isn't complete/);
    await assert.rejects(B.acceptInvite(invites.writeCode({ ...made, until: Date.now() - 1000 })), /is over/);
    const own = (await A.makeInvite()).code;
    await assert.rejects(A.acceptInvite(own), /your own invite/);
    assert(!paired(A) && !paired(B));
    await A.updateConfig({ internetEnabled: false });
    await assert.rejects(A.makeInvite(), /Turn it on in Settings/);
    await A.updateConfig({ internetEnabled: true });
  });

  const told = [];
  let code;
  await step('one text connects two people who had nothing of each other', async () => {
    A.on('guest', (name) => told.push(name));
    code = (await A.makeInvite()).code;
    assert.strictEqual(A.publicConfig().invite.code, code);
    assert.strictEqual(A.status().internet.state, 'inviting');
    await B.acceptInvite(`Join me: ${code}`);
    await linked(A, B);
    await until(() => told.length, 5000, 'ann is told who came');
    assert.deepStrictEqual(told, ['ben']);
    await until(() => !B.config.joining, 3000, 'ben is done with it');
    assert.strictEqual(A.config.invite, null);
    const { secret } = invites.readCode(code);
    for (const X of [A, B]) {
      await until(async () => !(await fsp.readFile(path.join(X.dataDir, 'config.json'), 'utf8')).includes(secret), 3000, 'the secret is gone from the disk');
      assert(!JSON.stringify(X.publicConfig()).includes(secret));
    }
    const at = invites.place(secret);
    const items = dht.flatMap((x) => [...x.d.items.values()]).map((x) => x.v);
    assert(items.some((v) => invites.open(at, v) === id(B)), 'the answer was left there');
    for (const v of items) assert(!v.includes(Buffer.from(id(B), 'hex')) && !v.toString('latin1').includes(id(B).slice(0, 16)), 'an identity code can be read in the DHT');
  });

  await step('both see the same number, and keep it after a drop and a restart', async () => {
    await numbered(A, B);
    const n = number(A);
    assert(/^\d{6}$/.test(n) && n === number(B), `${n} and ${number(B)}`);
    A.link.conn.destroy();
    await until(() => !A.link.connected || !B.link.connected, 3000, 'dropped');
    await linked(A, B);
    await sleep(400);
    assert.deepStrictEqual([number(A), number(B)], [n, n]);
    assert.strictEqual((await A.compared(true)).check.checked > 0, true);
    assert.strictEqual(B.publicConfig().check.checked, 0, 'each looks for themselves');
    await A.shutdown();
    await until(() => !B.link.connected, 40_000, 'closed');
    const A2 = await mk('ann', A);
    await linked(A2, B);
    await sleep(400);
    assert.deepStrictEqual([number(A2), number(B)], [n, n]);
    assert(A2.publicConfig().check.checked, 'ann has to look again');
    await B.compared(false); // it was different, or so ben says
    assert(!paired(B));
    await until(() => !A2.link.connected, 5000, 'let go');
  });

  // These don't touch each other, so they run at the same time.
  const steps = [];
  steps.push(step('an invite works once', async () => {
    const [C, D, E] = [await mk('cem'), await mk('dee'), await mk('eva')];
    const once = (await C.makeInvite()).code;
    await D.acceptInvite(once);
    await linked(C, D);
    await E.acceptInvite(once);
    await sleep(8000);
    assert(C.config.peerFingerprint === id(D) && C.link.connected && D.link.connected, 'the first one was pushed out');
    assert(!E.link.connected);
  }));

  steps.push(step('withdrawn, replaced, over, or with another secret: nobody gets in', async () => {
    const [F, G, H, I] = [await mk('fay'), await mk('gus'), await mk('hal'), await mk('ida')];
    const withdrawn = (await F.makeInvite()).code;
    await F.withdrawInvite();
    assert.strictEqual(F.publicConfig().invite, null);
    const replaced = (await F.makeInvite()).code;
    const good = (await F.makeInvite()).code;
    assert(new Set([withdrawn, replaced, good]).size === 3);
    await G.acceptInvite(withdrawn);
    await H.acceptInvite(replaced);
    await I.acceptInvite(invites.writeCode({ ...invites.readCode(good), secret: crypto.randomBytes(16).toString('hex') })); // knows only who made it
    await sleep(8000);
    assert(!paired(F) && F.publicConfig().invite.code === good);
    // Over while someone was still on the way: the one who made it decides.
    F.config.invite.until = Date.now() + 500;
    F.internet.configure(F._internetCfg());
    await sleep(600);
    assert.strictEqual(F.publicConfig().invite, null);
    await until(() => F.config.invite === null, 7000, 'cleared');
    await I.acceptInvite(good);
    await sleep(7000);
    assert(!paired(F));
  }));

  steps.push(step('someone who puts their own invite in its place shows up as two numbers', async () => {
    const [J, K, M1, M2] = [await mk('jon'), await mk('kim'), await mk('mal1'), await mk('mal2')];
    await M1.acceptInvite((await J.makeInvite()).code); // what Jon sent never reached Kim
    await K.acceptInvite((await M2.makeInvite()).code); // Kim got this one
    await Promise.all([linked(J, M1), linked(M2, K)]);
    await Promise.all([numbered(J, M1), numbered(M2, K)]);
    assert.notStrictEqual(number(J), number(K));
  }));

  steps.push(step('while an invite is out, you stay with the person you have; then the folder you chose counts', async () => {
    const [N, O, P, Q] = [await mk('ned'), await mk('ola'), await mk('pia'), await mk('quy')];
    const root = N.config.sharedRoot;
    await O.acceptInvite((await N.makeInvite()).code);
    await linked(N, O);
    await fsp.writeFile(path.join(root, 'plan.md'), 'for ola');
    N.shared.run(() => N.shared._scan());
    await until(() => fs.existsSync(path.join(O.config.sharedRoot, 'plan.md')), 10_000, 'ola has the plan');
    const next = (await N.makeInvite()).code; // nothing chosen: someone new gets nothing of this
    assert.strictEqual((await P.lookAtInvite(next)).folder, null);
    await sleep(1500);
    assert(N.link.connected && N.config.peerFingerprint === id(O), 'let go too early');
    await P.acceptInvite(next);
    await linked(N, P);
    assert.strictEqual(N.config.sharedRoot, `${root} 2`);
    await sleep(500);
    assert(!fs.existsSync(path.join(P.config.sharedRoot, 'plan.md')));
    // Back with Ola, who made the invite this time: the folder of the two of them, whatever is said about someone new.
    const back = (await O.makeInvite()).code;
    assert.deepStrictEqual(await N.lookAtInvite(back), { folder: { back: root }, name: 'ola' });
    await N.acceptInvite(back, { sharedFolder: 'keep' });
    await linked(N, O);
    assert.strictEqual(N.config.sharedRoot, root);
    await Q.acceptInvite((await N.makeInvite({ folder: 'keep' })).code);
    await linked(N, Q);
    assert.strictEqual(N.config.sharedRoot, root);
    await until(() => fs.existsSync(path.join(Q.config.sharedRoot, 'plan.md')), 10_000, 'the plan went along');
  }));
  await Promise.all(steps);

  await step('nobody in between can try numbers until they match', async () => {
    const [lo, hi] = [id(A), id(B)].sort();
    const mkCheck = (mine, theirs, state = null) => {
      const c = new invites.Check({ mine, theirs, state, send: (m) => c.out.push(m), save: (st) => { c.saved = { ...st }; } });
      c.out = [];
      return c;
    };
    const part = () => crypto.randomBytes(32).toString('hex');
    // Not a sum of the two identity codes: those can be tried at home until they fit.
    const talk = () => {
      const [x, y] = [mkCheck(lo, hi), mkCheck(hi, lo)];
      x.begin();
      while (x.out.length || y.out.length) { for (const m of x.out.splice(0)) y.take(m); for (const m of y.out.splice(0)) x.take(m); }
      assert(/^\d{6}$/.test(x.number) && x.number === y.number);
      return x.number;
    };
    assert(new Set([talk(), talk(), talk()]).size > 1, 'the same number each time');
    // The one who starts shows a hash first, and the part behind it only once.
    const first = mkCheck(lo, hi);
    first.begin();
    assert.deepStrictEqual(first.out.map((m) => m.step), [1]);
    first.take({ step: 2, v: part() });
    const shown = first.out.pop();
    assert(shown.step === 3 && first.number);
    first.take({ step: 2, v: part() }); // now that it is known, another answer
    assert(first.out.every((m) => m.v !== shown.v) && !first.number, 'the same part was used again');
    // The other one is bound by the hash it got.
    const second = mkCheck(hi, lo);
    second.begin();
    assert.strictEqual(second.out.length, 0);
    second.take({ step: 3, v: part() });
    second.take({ step: 1, v: part() });
    second.take({ step: 3, v: part() }); // not what the hash was of
    assert.strictEqual(second.number, '');
    // Starting again gives a new part each time, and soon stops. A restart of Yinsi doesn't help.
    const parts = new Set();
    let answers = 0;
    let c = second;
    for (let i = 0; i < 40; i++) {
      if (i === 5) c = mkCheck(hi, lo, c.saved);
      c.take({ step: 1, v: part() });
      for (const m of c.out.splice(0)) { parts.add(m.v); answers++; }
    }
    assert(parts.size <= 10, `${parts.size} tries`);
    assert(answers > 2 && answers === parts.size, `${answers} answers with ${parts.size} parts`);
    for (let i = 0; i < 40; i++) first.take({ step: 2, v: part() });
    assert(new Set(first.out.filter((m) => m.step === 1).map((m) => m.v)).size <= 10);
    for (const bad of [{}, { step: 1 }, { step: 1, v: 5 }, { step: 2, v: 'zz' }, { step: 9, v: part() }]) { first.take(bad); second.take(bad); }
  });

  await Promise.all(all.map((x) => x.shutdown()));
  dht.forEach((x) => { x.d.close(); x.sock.close(); });
  await fsp.rm(BASE, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  process.exit();
})().catch((e) => { console.log(`FAIL  Invite: ${e.stack}`); process.exit(1); });
