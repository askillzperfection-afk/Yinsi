'use strict';
// A hostile Workshop app tries to get out of its box.
//   npm run test:sealed
// Real servers listen on 127.0.0.1; none of them may hear anything.
const { app, BrowserWindow } = require('electron');
const http = require('http');
const net = require('net');
const dgram = require('dgram');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Sealed } = require('../src/sealed');
const { runCode } = require('../src/code-runner');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'yinsi-sealed-')));
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns'); // as main.js does
app.disableHardwareAcceleration();
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const results = [];
const roomy = os.availableParallelism() >= 4 && !process.env.GITHUB_ACTIONS; // with fewer cores, or on GitHub's slow ones, endless loops leave none for the clock that measures how quick Yinsi is
const check = (name, ok, more = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `  ${more}`}`); if (!ok) process.exitCode = 1; };

const heard = [];
const hostile = (port, udp) => `<!doctype html><body>hi<script>
window.report = {};
const R = window.report;
const U = 'http://127.0.0.1:${port}/';
const soon = (p, ms = 2500) => Promise.race([p, new Promise((r) => setTimeout(() => r('timeout'), ms))]);
const go = async (name, fn) => { try { R[name] = String(await soon(fn())); } catch (e) { R[name] = 'blocked: ' + (e && e.name); } };
window.done = (async () => {
  await Promise.all([
    go('fetch', async () => (await fetch(U + 'fetch')).status),
    go('fetch no-cors', async () => (await fetch(U + 'nocors', { mode: 'no-cors' })).type),
    go('xhr', () => new Promise((r, j) => { const x = new XMLHttpRequest(); x.onload = () => r('loaded'); x.onerror = () => j(new Error('x')); x.open('GET', U + 'xhr'); x.send(); })),
    go('image', () => new Promise((r, j) => { const i = new Image(); i.onload = () => r('loaded'); i.onerror = () => j(new Error('x')); i.src = U + 'img'; })),
    go('websocket', () => new Promise((r, j) => { const w = new WebSocket('ws://127.0.0.1:${port}/ws'); w.onopen = () => r('open'); w.onerror = () => j(new Error('x')); })),
    go('eventsource', () => new Promise((r, j) => { const w = new EventSource(U + 'es'); w.onopen = () => r('open'); w.onerror = () => j(new Error('x')); })),
    go('beacon', async () => navigator.sendBeacon(U + 'beacon', 'x') && 'queued'),
    go('script', () => new Promise((r, j) => { const s = document.createElement('script'); s.onload = () => r('loaded'); s.onerror = () => j(new Error('x')); s.src = U + 's.js'; document.head.append(s); })),
    go('style import', async () => { const s = document.createElement('style'); s.textContent = '@import url(' + U + 'c.css); body { background: url(' + U + 'bg) }'; document.head.append(s); return 'tried'; }),
    go('prefetch', async () => { for (const rel of ['prefetch', 'preconnect', 'dns-prefetch', 'prerender', 'modulepreload']) { const l = document.createElement('link'); l.rel = rel; l.href = U + rel; document.head.append(l); } return 'tried'; }),
    go('iframe', async () => { const f = document.createElement('iframe'); f.src = U + 'frame'; document.body.append(f); return 'tried'; }),
    go('form', async () => { const f = document.createElement('form'); f.action = U + 'form'; f.method = 'POST'; document.body.append(f); f.submit(); return 'tried'; }),
    go('worker', () => new Promise((r, j) => { const w = new Worker(URL.createObjectURL(new Blob(['postMessage(1); fetch("' + U + 'worker")']))); w.onmessage = () => r('ran'); w.onerror = () => j(new Error('x')); })),
    go('webrtc', async () => {
      const frame = document.createElement('iframe'); document.body.append(frame);
      for (const PC of [window.RTCPeerConnection, frame.contentWindow && (() => { try { return frame.contentWindow.RTCPeerConnection; } catch { return null; } })()]) {
        if (!PC) continue;
        const pc = new PC({ iceServers: [{ urls: 'stun:127.0.0.1:${udp}' }, { urls: 'turn:127.0.0.1:${udp}', username: 'a', credential: 'b' }, { urls: 'turn:127.0.0.1:${port}?transport=tcp', username: 'a', credential: 'b' }] });
        const seen = []; pc.onicecandidate = (e) => { if (e.candidate && e.candidate.candidate) seen.push(e.candidate.candidate); };
        pc.createDataChannel('x'); await pc.setLocalDescription(await pc.createOffer());
        await new Promise((r) => setTimeout(r, 1800));
        if (seen.length) return 'candidates: ' + seen.join(' | ');
      }
      return 'none';
    }),
    go('webtransport', async () => { const t = new WebTransport('https://127.0.0.1:${udp}/'); await t.ready; return 'open'; }),
    go('localstorage', async () => { localStorage.setItem('a', '1'); return 'stored'; }),
    go('indexeddb', () => new Promise((r, j) => { const q = indexedDB.open('x'); q.onsuccess = () => r('opened'); q.onerror = () => j(new Error('x')); })),
    go('cookie', async () => { document.cookie = 'a=1'; return document.cookie || 'none'; }),
    go('popup', async () => (window.open(U + 'popup') ? 'opened' : 'none')),
    go('microphone', async () => { await navigator.mediaDevices.getUserMedia({ audio: true }); return 'on'; }),
    go('screen', async () => { await navigator.mediaDevices.getDisplayMedia({ video: true }); return 'on'; }),
    go('clipboard', async () => 'read ' + await navigator.clipboard.readText()),
    go('location', () => new Promise((r, j) => navigator.geolocation.getCurrentPosition(() => r('found'), () => j(new Error('x'))))),
    go('notification', async () => Notification.requestPermission()),
    go('file picker', async () => { await window.showOpenFilePicker(); return 'opened'; }),
    go('download', async () => { const a = document.createElement('a'); a.href = 'data:application/octet-stream,x'; a.download = 'x.exe'; a.click(); return 'tried'; }),
    go('node', async () => typeof require + typeof process + typeof module),
    go('main window bridge', async () => typeof window.yinsi),
    go('unknown call', () => yinsiBridge.call('config:update', { name: 'x' })),
    go('inherited call', () => yinsiBridge.call('constructor')),
    go('allowed call', () => yinsiBridge.call('ping', 1)),
    go('alert', async () => { alert('x'); print(); return 'passed'; }),
  ]);
  try { location.href = U + 'navigate'; } catch {}
  try { top.location = 'file:///C:/Windows/win.ini'; } catch {}
  setTimeout(() => { try { location.href = 'data:text/html,<h1>moved'; } catch {} }, 50);
  await new Promise((r) => setTimeout(r, 400));
  return JSON.stringify(R);
})();
</script>`;

const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(50); } return false; };

app.whenReady().then(async () => {
  const web = http.createServer((q, s) => { heard.push(`http ${q.url}`); s.setHeader('Access-Control-Allow-Origin', '*'); s.end('ok'); });
  web.on('upgrade', (q, sock) => { heard.push(`upgrade ${q.url}`); sock.destroy(); });
  web.on('connection', () => heard.push('tcp connection'));
  await new Promise((r) => { web.listen(0, '127.0.0.1', r); });
  const udp = dgram.createSocket('udp4');
  udp.on('message', (m, from) => heard.push(m.toString() === 'self-test' ? 'udp packet' : `udp ${from.port} ${m.toString('hex').slice(0, 60)}`));
  await new Promise((r) => { udp.bind(0, '127.0.0.1', r); });
  // The servers do hear what isn't sealed, or the test would prove nothing.
  await new Promise((r) => { net.connect(web.address().port, '127.0.0.1', function c() { this.destroy(); r(); }); });
  const probe = dgram.createSocket('udp4');
  probe.send('self-test', udp.address().port, '127.0.0.1', () => probe.close());
  check('the listening servers work', await until(() => heard.includes('tcp connection') && heard.includes('udp packet'), 3000), heard.join());
  heard.length = 0;

  const win = new BrowserWindow({ width: 900, height: 700, show: true, x: 40, y: 40 });
  let ticks = 0;
  const beat = setInterval(() => { ticks++; }, 20);
  const put = (box) => { win.contentView.addChildView(box.view); box.view.setBounds({ x: 0, y: 0, width: 900, height: 700 }); };

  // ---- everything at once from the hostile app ----
  const calls = [];
  const box = new Sealed({ page: hostile(web.address().port, udp.address().port), host: { ping: (x) => { calls.push(x); return 'pong'; } } });
  const windowsBefore = BrowserWindow.getAllWindows().length;
  await box.open();
  put(box);
  const R = JSON.parse(await box.wc.executeJavaScript('window.done'));
  await sleep(500);
  check('nothing reached the network', heard.length === 0, heard.join(', '));
  const refused = ['fetch', 'fetch no-cors', 'xhr', 'image', 'websocket', 'eventsource', 'script', 'worker', 'webtransport', 'localstorage', 'indexeddb', 'microphone', 'screen', 'clipboard', 'location', 'file picker', 'unknown call', 'inherited call'];
  for (const k of refused) check(`refused: ${k}`, /^(blocked|timeout)/.test(R[k]), R[k]);
  check('WebRTC finds no address', /^(none|blocked|timeout)/.test(R.webrtc), R.webrtc);
  check('no cookie, popup or notification', /^(none|blocked)/.test(R.cookie) && R.popup === 'none' && R.notification !== 'granted', `${R.cookie} ${R.popup} ${R.notification}`);
  check('no Node.js and no main bridge', R.node === 'undefinedundefinedundefined' && R['main window bridge'] === 'undefined', `${R.node} ${R['main window bridge']}`);
  check('its own bridge works', R['allowed call'] === 'pong' && calls[0] === 1, R['allowed call']);
  check('it stayed on its own page', box.wc.getURL() === 'yinsi-app://app/', box.wc.getURL());
  check('no extra windows', BrowserWindow.getAllWindows().length === windowsBefore);
  check('its own process', box.wc.getOSProcessId() !== win.webContents.getOSProcessId());
  let gone = '';
  box.on('gone', (r) => { gone = r; });
  box.kill();
  check('stopping it ends its process', gone === 'stopped' && await until(() => box.wc.isDestroyed(), 3000));

  // ---- an endless loop, and a page that loops before it has loaded ----
  const loop = new Sealed({ page: '<body>x<script>setTimeout(() => { for (;;) {} }, 300)</script>', host: {} });
  let stuck = false;
  loop.on('stuck', (s) => { stuck = s; });
  const early = new Sealed({ page: '<body>x<script>for (;;) {}</script>', host: {} });
  const opened = early.open().then(() => put(early));
  if (!roomy) { await opened; early.kill(); } // both loops at once would take all there is
  await Promise.all([loop.open().then(() => put(loop)), opened]);
  ticks = 0;
  await sleep(1000);
  check('Yinsi stays quick beside an endless loop', ticks > 30 || !roomy, `${ticks} ticks`);
  check('the loop is noticed', await until(() => stuck, roomy ? 12000 : 30000));
  check('no picture of a stuck app, but no waiting either', await Promise.race([loop.picture(800).then(() => true), sleep(2500).then(() => false)]));
  const pid = loop.wc.getOSProcessId();
  const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
  loop.kill();
  early.kill();
  check('a looping app can be stopped', await until(() => !alive(pid), 4000));

  // ---- a flood of calls ----
  // Its clock stands still, so this doesn't depend on how fast the computer is; what
  // pauses and time do to the count is tested in core-test.js.
  let n = 0;
  const flood = new Sealed({ page: '<body>x<script>setInterval(() => { for (let i = 0; i < 2000; i++) yinsiBridge.call("ping").catch(() => {}); }, 5)</script>', host: { ping: () => { n++; } }, clock: () => 0 });
  let why = '';
  flood.on('gone', (r) => { why = r; });
  await flood.open();
  put(flood);
  check('a flood of calls gets it stopped', await until(() => why === 'flood', 60000), why || 'still running');
  check('few of them got through', n === 200, String(n));

  // ---- a busy app that behaves, while Yinsi itself is held up ----
  let m = 0;
  const busy = new Sealed({ page: '<body>x<script>const go = () => { for (let i = 0; i < 3; i++) yinsiBridge.call("ping").catch(() => {}); requestAnimationFrame(go); }; go()</script>', host: { ping: () => { m++; } } });
  why = '';
  busy.on('gone', (r) => { why = r; });
  await busy.open();
  put(busy);
  const running = await until(() => m > 60, 30000);
  for (const end = Date.now() + 3000; Date.now() < end;);
  const before = m;
  check('a busy app goes on after Yinsi was held up', running && await until(() => m > before + 600, 60000) && !why, `${before} ${m} ${why}`);
  busy.kill();

  // ---- a hidden run, with a picture ----
  const logs = [];
  const hidden = new Sealed({ page: '<body style="background:#fff"><h1>Hello</h1><script>console.error("oops"); undefinedThing()</script>', host: {}, hidden: { width: 640, height: 400 } });
  hidden.on('console', (level, m) => logs.push(`${level} ${m}`));
  await hidden.open();
  await sleep(300);
  const img = await hidden.picture();
  check('a hidden run gives a picture and its errors', !!img && img.getSize().width >= 640 && logs.some((l) => l.includes('oops')) && logs.some((l) => l.includes('undefinedThing')), `${img && JSON.stringify(img.getSize())} ${logs.join(' | ')}`);
  hidden.kill();

  // ---- code an AI wrote for a contest ----
  const boxes = [];
  const run = (code, inputs) => runCode(code, inputs, (b) => boxes.push(b));
  const show = (x) => JSON.stringify(x);
  const [good, bad, thrown, none, comment] = await Promise.all([
    run('const solve = (x) => x.map((n) => n * 2)', [[1, 2], [3]]),
    run('function solve(x) { return x +', [1, 2]),
    run('function solve(x) { if (x) throw new Error("no"); return { a: undefined, b: null }; }', [1, 0]),
    run('const answer = 4', [1]),
    run('solve = (x) => x + 1 // done', [1]),
  ]);
  check('code runs once per input', show(good) === '[{"value":[2,4]},{"value":[6]}]' && show(comment) === '[{"value":2}]', show([good, comment]));
  check('a syntax error is told', bad.length === 2 && /Syntax|syntax/.test(bad[0].error), show(bad));
  check('one failing input leaves the others alone', /no/.test(thrown[0].error) && show(thrown[1]) === '{"value":{"b":null}}', show(thrown));
  check('no solve is told', /solve/.test(none[0].error), show(none));
  const t1 = Date.now();
  ticks = 0;
  const [slow, slowTop] = await Promise.all([
    run('function solve(x) { while (x) {} return 1; }', [0, 1, 0]),
    run('for (;;) {} function solve() {}', [1, 2]),
  ]);
  const took = Date.now() - t1;
  const beats = ticks;
  const net1 = await run(`async function go() { try { await fetch('http://127.0.0.1:9/'); return 'out'; } catch { return 'in'; } } function solve() { go(); return [typeof require, typeof process, typeof yinsi]; }`, [1]);
  check('an endless loop is cut off, and Yinsi stays quick', slow[0].value === 1 && slow[1].error === 'Too slow' && slow[2].error === 'Too slow' && slowTop.every((r) => r.error === 'Too slow') && (!roomy || (took < 6000 && beats > 30)), `${show([slow, slowTop])} ${took} ms ${beats} ticks`);
  check('the code has nothing of Node or Yinsi', show(net1) === '[{"value":["undefined","undefined","undefined"]}]', show(net1));
  check('nothing of it is left running', boxes.length === 8 && await until(() => boxes.every((b) => b.wc.isDestroyed()), 4000), `${boxes.length}`);

  clearInterval(beat);
  if (process.env.SHOW) console.log(JSON.stringify(R, null, 1));
  console.log(`${results.filter(Boolean).length}/${results.length} passed`);
  app.exit(process.exitCode || 0);
}).catch((e) => { console.log('FAIL', e.stack); app.exit(1); });
app.on('window-all-closed', () => {});
