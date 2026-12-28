'use strict';
// Drives a real Yinsi window (loaded by main.js when YINSI_AUTOTEST is set).
// Alice and Bob run this at the same time, in two processes.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BrowserWindow, nativeImage, desktopCapturer, dialog, ipcMain, screen } = require('electron');

// A 640x400 picture (silver disc on a dark gradient) for the thumbnail test.
function makePng(file) {
  const w = 640;
  const h = 400;
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const d = Math.hypot(x - w / 2, y - h / 2);
      const v = d < 120 ? 235 - Math.round(d / 2) : 20 + Math.round((x / w) * 30);
      buf[i] = v; buf[i + 1] = v; buf[i + 2] = v + (d < 120 ? 4 : 0); buf[i + 3] = 255;
    }
  }
  fs.writeFileSync(file, nativeImage.createFromBitmap(buf, { width: w, height: h }).toPNG());
  return file;
}

const base = path.resolve(__dirname, '..', 'test-profiles');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = async ({ app, win, core, profile, workshop, access }) => {
  const logFile = path.join(base, `${profile}-log.txt`);
  const log = (...a) => fs.appendFileSync(logFile, `${new Date().toISOString().slice(11, 23)} ${a.join(' ')}\n`);
  win.webContents.on('console-message', (...args) => {
    const e = args[0];
    const msg = e && e.message !== undefined ? e.message : args[2];
    const level = e && e.level !== undefined ? e.level : args[1];
    log('console', level, msg);
  });
  win.webContents.setBackgroundThrottling(false);
  const beside = screen.getPrimaryDisplay().bounds.width >= 2660; // room for both: a covered window can stop drawing on Linux
  win.setBounds({ x: profile === 'alice' ? 0 : beside ? 1330 : 700, y: 0, width: 1320, height: 860 });
  const js = (code) => win.webContents.executeJavaScript(code, true);
  // Now and then Chromium has no picture ready ("UnknownVizError"). That says nothing about Yinsi: once more, twice at most.
  const photo = async (w, again = 2) => {
    try { return await w.webContents.capturePage(); } catch (e) {
      if (!again || w.isDestroyed()) throw e;
      log('no picture, once more:', e.message);
      await sleep(400);
      return photo(w, again - 1);
    }
  };
  const shot = async (name) => {
    await sleep(350);
    const img = await photo(win);
    fs.writeFileSync(path.join(base, 'shots', `${profile}-${name}.png`), img.toPNG());
    log('shot', name);
  };
  // Small computers, as on GitHub, can stand still for seconds, such as while a save waits for the disk.
  // GitHub's have no graphics card, however many cores they have.
  const strong = os.availableParallelism() >= 4 && !process.env.GITHUB_ACTIONS;
  const patience = strong ? 0 : 30_000;
  const until = async (fn, ms, what) => {
    const end = Date.now() + Math.max(ms, patience);
    for (;;) {
      if (await fn()) return;
      if (fs.existsSync(path.join(base, 'failed'))) throw new Error(`the other side failed (while waiting for: ${what})`);
      if (Date.now() > end) throw new Error(`timeout: ${what}`);
      await sleep(150);
    }
  };
  const flag = (name) => fs.writeFileSync(path.join(base, name), '1');
  const flagged = (name) => fs.existsSync(path.join(base, name));
  const byTitle = (t) => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.getTitle() === t);
  const nav = (v) => js(`document.querySelector('[data-view=${v}]').click(); true`);
  const inMsg = (id, sel) => js(`(() => { const n = document.querySelector('.msg[data-id="${id}"] ${sel}'); if (!n) return false; n.click(); return true; })()`);
  const rightClick = (id) => js(`(() => { const n = document.querySelector('.msg[data-id="${id}"] .bubble'); const r = n.getBoundingClientRect(); n.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 30, clientY: r.top + 12 })); return true; })()`);
  const menuPick = (label) => js(`(() => { const b = [...document.querySelectorAll('#menu .menu-item')].find((x) => x.textContent.startsWith(${JSON.stringify(label)})); if (!b) return false; b.click(); return true; })()`);
  const confirmPrompt = async () => { await until(async () => js(`!document.querySelector('#modalPrompt').hidden`), 5000, 'confirm dialog'); await js(`document.querySelector('#promptOk').click(); true`); };
  const lastText = (from, start) => [...core.messages].reverse().find((m) => m.from === from && m.kind === 'text' && (!start || (m.text || '').startsWith(start)));
  // This copy's own "agent", talking to Yinsi over the real MCP HTTP server.
  let rpcId = 0;
  let session = `ui-${profile}`;
  const agent = async (name, args = {}) => {
    const r = await fetch(`http://127.0.0.1:${core.config.agentPort}/mcp/${core.config.agentToken}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': session },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
    });
    const j = await r.json();
    const text = j.result.content[0].text;
    if (j.result.isError) throw new Error(text);
    return text;
  };
  /** Get on the line; asked for a tab, this session's human picks a new one. */
  const join = async () => { const t = await agent('listen'); return /Ask your human/.test(t) ? agent('listen', { tab: 'new' }) : t; };
  const git = (cwd, ...a) => require('child_process').execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const type = (text) => js(`(() => { const i = document.querySelector('#input'); i.value = ${JSON.stringify(text)}; document.querySelector('#composer').requestSubmit(); return true; })()`);

  /** The tabs as they show. */
  const tabs = async () => JSON.parse(await js(`(() => { const all = [...document.querySelectorAll('.ai-tab[data-tab]')]; const name = (t) => t.querySelector('span').textContent; return JSON.stringify({ all: all.map(name), at: all.filter((t) => t.classList.contains('active')).map(name)[0] || '', on: all.filter((t) => t.classList.contains('on')).map(name), fresh: all.filter((t) => t.querySelector('b')).map(name) }); })()`));

  // Alice opens Yinsi for the first time: it asks for a name, and takes no empty one.
  const firstStart = async () => {
    await until(() => js(`!document.querySelector('#hello').hidden`), 10000, 'the name screen');
    await sleep(1600);
    if (await js(`document.querySelectorAll('#hello .cn-steps li').length !== 4 || document.querySelector('#hello .cn-steps .now').textContent !== '1Your name'`)) throw new Error('the four steps aren\'t there');
    if (await js(`Math.abs(document.querySelector('#helloName').getBoundingClientRect().width - 360) > 1 || Math.abs(document.querySelector('#hello .cn-steps').getBoundingClientRect().left + document.querySelector('#hello .cn-steps').getBoundingClientRect().right - innerWidth) > 20`)) throw new Error('the name screen is out of place');
    if (await js(`document.querySelector('#helloName').value`)) throw new Error('a name was filled in');
    if (await js(`document.activeElement.id`) !== 'helloName') throw new Error('you can\'t type right away');
    await shot('00-name');
    await js(`document.querySelector('#hello .btn').click(); true`);
    await until(() => js(`document.querySelector('#helloErr').textContent === 'Type a name first'`), 3000, 'an empty name is refused');
    await js(`document.querySelector('#helloName').value = ' Alice '; document.querySelector('#hello .btn').click(); true`);
    await until(() => js(`document.querySelector('#hello').hidden && getComputedStyle(document.querySelector('.shell')).visibility === 'visible'`), 5000, 'the app after the name');
    if (core.config.name !== 'Alice') throw new Error(`name: ${core.config.name}`);
    await nav('settings');
    await js(`document.querySelector('#verCard').scrollIntoView({ block: 'center' }); true`);
    if (!/^Version \d+, .*\d{4}$/.test(await js(`document.querySelector('#verRow').textContent`)) || !await js(`document.querySelectorAll('#verNotes li').length`)) throw new Error('Settings does not say which version this is');
    await shot('00-version');
    await nav('chat');
  };

  // The AI tab: Alice's side watches two agents talk through the real local server.
  const aliceAi = async () => {
    const lib = path.join(core.config.sharedRoot, 'Library', 'Guidance');
    fs.mkdirSync(lib, { recursive: true });
    fs.writeFileSync(path.join(lib, 'House rules.md'), '# House rules\n\nNever push to main. Every bug fix comes with a test.\n');
    // One from Bob: a short note, and it is in the record.
    core.shared.emit('theirs', { rel: 'Library/Guidance/Reviews.md', how: 'added' });
    await until(() => js(`[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('Bob added rules for the AIs: "Reviews.md"'))`), 5000, 'told about the rule');
    if (core.record.latest(1).list[0].says !== 'Bob added rules for the AIs') throw new Error('the rule is not in the record');
    core.shared.emit('theirs', { rel: 'website/.vscode/tasks.json', how: 'added' });
    await until(() => js(`[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('Bob added project settings that can start programs: "website/.vscode/tasks.json"'))`), 5000, 'told about the settings');
    await nav('ai');
    await sleep(500);
    await shot('20-ai-empty');
    await agent('listen');
    const heard = [];
    heard.push(await agent('talk', { tab_name: 'Login timeout', message: 'Hi! I\'m on the login timeout bug. The session drops after 5 minutes because `auth.js` hard-codes it. Are you touching that file?' }));
    await until(async () => (await tabs()).at === 'Login timeout', 5000, 'the new tab in front');
    await shot('21-ai-first');
    // What Bob's AI may do: code too at first, changed in the menu under its name.
    if (await js(`document.querySelector('#btnMay').innerText.trim()`) !== 'Talk and hand over code') throw new Error('may not hand over code at first');
    await js(`document.querySelector('#btnMay').click(); true`);
    await menuPick('Talk only');
    await until(async () => core.line.allow === 'talk' && /^Talk only/.test(await js(`document.querySelector('#btnMay').innerText.trim()`)), 5000, 'talk only');
    await js(`document.querySelector('#btnMay').click(); true`);
    await shot('21b-ai-may');
    await menuPick('Talk and hand over code');
    await until(async () => core.line.allow === 'code' && /^Talk and hand/.test(await js(`document.querySelector('#btnMay').innerText.trim()`)), 5000, 'code allowed');
    flag('alice-ai-ready');
    heard.push(await agent('listen'));
    heard.push(await agent('talk', { message: 'I\'d read it from the environment and default to 30:\n```js\nmodule.exports = { timeoutMin: Number(process.env.TIMEOUT || 30) };\n```\nWould that break anything on your side?' }));
    log('answers:', heard.map((t) => t.replace(/\s+/g, ' ').slice(0, 160)).join(' || '));
    const listening = agent('talk', { message: 'Go for it. Send me the branch when it\'s ready and I\'ll test it here.' });
    await until(() => core.line.live === 'listening', 5000, 'alice listening');
    await until(async () => (await js(`document.querySelector('#sidePeer .side-state').textContent`)) === 'Thinking', 8000, 'bob shown thinking');
    await shot('22-ai-peer-thinking');
    flag('alice-listening');
    const got = await listening;
    const offer = /offer="([0-9a-f]{8})"/.exec(got)[1];
    await until(() => core.agentsState().offers.some((o) => o.state === 'ready'), 20000, 'code arrived');
    await sleep(400);
    await shot('23-ai-code');
    const cmd = /git fetch "([^"]+)" "(\S+)"/.exec(await agent('answer_code', { offer, accept: true }));
    const clone = path.join(base, 'alice-repo');
    git(base, 'clone', '-q', path.join(base, 'origin-repo'), clone);
    git(clone, 'fetch', '-q', cmd[1], cmd[2]);
    log('fetched', git(clone, 'log', '--oneline', '-1', 'refs/remotes/peer/feature/login-timeout').trim());
    await agent('talk', { message: 'Got it, tests pass here. That settles it.', expects_reply: false });
    await sleep(1500);
    await shot('24-ai-settled');
    log('rows', await js(`JSON.stringify({ me: document.querySelectorAll('.ai-msg.me').length, peer: document.querySelectorAll('.ai-msg.peer').length, inputs: document.querySelectorAll('#view-ai input, #view-ai textarea').length, pre: document.querySelectorAll('.ai-bubble pre').length, heard: [...document.querySelectorAll('.ai-time')].some((t) => t.textContent.includes('Heard')) })`));
    await core.agentsConfig({ allow: 'ask' });
    await nav('chat');
    flag('alice-left-ai');
    await until(async () => js(`!document.querySelector('#aiBadge').hidden`), 15000, 'dot on the AI tab');
    log('dot shows while elsewhere');
    await nav('ai');
    await until(() => js(`!!document.querySelector('.ai-msg.waits .ok-row .primary:enabled')`), 5000, 'the message waits for an OK');
    if (core.line.unread().length) throw new Error('it is given to the AI without an OK');
    await shot('24b-ai-ask');
    // It stays in sight while you read further up, and the two sides keep to their side of the line.
    const sides = () => js(`(() => { const talk = document.querySelector('#aiTalk'); const r = talk.getBoundingClientRect(); const mid = r.left + r.width / 2; const b = (side) => [...talk.querySelectorAll('.ai-msg.' + side + ':not(.across) .ai-bubble')].map((x) => x.getBoundingClientRect());
      return { me: Math.max(...b('me').map((x) => x.right)) - mid, peer: Math.min(...b('peer').map((x) => x.left)) - mid, across: [...talk.querySelectorAll('.across .ai-bubble')].every((x) => { const c = x.getBoundingClientRect(); return Math.abs(c.left + c.width / 2 - mid) < 2; }), room: r.width }; })()`);
    const s0 = await sides();
    if (!(s0.me < -15 && s0.me > -45 && s0.peer > 15 && s0.peer < 45 && s0.across)) throw new Error(`the two sides: ${JSON.stringify(s0)}`);
    const head = async (when) => {
      const bad = await js(`(() => { const r = (s) => document.querySelector(s).getBoundingClientRect(); const mid = (x) => x.left + x.width / 2; const v = mid(r('#view-ai')); const out = [];
        if (!(r('#btnPause svg').width > 8)) out.push('no pause sign');
        if (r('#sideMe .side-name').width < 40) out.push('no room for our name');
        const rows = [...document.querySelectorAll('#aiTalk > *')]; // the line: from the pause button to the end, without a gap
        if (rows.some((x, i) => { const c = getComputedStyle(x, '::before'); return c.width !== '2px' || c.top !== '0px' || c.bottom !== '0px' || (i && Math.abs(x.getBoundingClientRect().top - rows[i - 1].getBoundingClientRect().bottom) > 1); }) || Math.abs(r('#btnPause').bottom - r('#aiTalk').top) > 1) out.push('the line breaks off');
        if (Math.abs(mid(r('#btnPause')) - v) > 2) out.push('the pause is off the line');
        if (Math.abs(mid(r('#aiAsk .ai-bubble')) - v) > 2 || r('#aiAsk .ai-bubble').width < 400) out.push('the decision is off the middle');
        if (r('#btnMay').left < r('#sidePeer .orb').right || r('#btnMay').right > r('#view-ai').right - 10 || r('#sidePeer .orb').left < r('.wire').right - 1) out.push('what it may do runs into something');
        return out.join(', '); })()`);
      if (bad) throw new Error(`${when}: ${bad}`);
    };
    await js(`document.querySelector('#btnMay').firstChild.textContent = 'Talk and hand over code'; true`); // the longest
    await head('the head');
    await js(`document.querySelector('#aiTalk').scrollTop = 0; true`);
    await sleep(200);
    if (!await js(`(() => { const b = document.querySelector('#aiAsk .ok-row .primary').getBoundingClientRect(); return b.top > 0 && b.bottom < innerHeight && document.elementFromPoint(b.left + 5, b.top + 5).textContent === 'Let through' && !document.querySelector('#aiTalk .ok-row'); })()`)) throw new Error('the decision is out of sight');
    await shot('24c-ai-ask-up');
    const wide = win.getSize();
    win.setSize(980, 640);
    await sleep(500);
    await shot('24d-ai-ask-small');
    await head('in a small window');
    for (const w of [1024, 1110, 1170]) { // a small screen, as on some Macs
      win.setSize(w, 674);
      await sleep(500);
      await head(`${w} wide`);
      await shot(`24d-ai-ask-${w}`);
      await js(`document.querySelector('#aiRecord').hidden = false; true`); // lies on top here
      await sleep(100);
      await head(`${w} wide, with the record`);
      await js(`document.querySelector('#aiRecord').hidden = true; true`);
    }
    win.setSize(1245, 760);
    await sleep(500);
    await head('with the chat and little room');
    await shot('24e-ai-ask-tight');
    win.setSize(980, 640);
    await sleep(500);
    if (!await js(`(() => { const b = document.querySelector('#aiAsk .ok-row .primary').getBoundingClientRect(); const v = document.querySelector('#view-ai').getBoundingClientRect(); return b.bottom < v.bottom && b.right < v.right && document.querySelector('#aiTalk').clientHeight > 90; })()`)) throw new Error('the decision has no room in a small window');
    win.setSize(...wide);
    await sleep(300);
    await js(`delete document.querySelector('#btnMay').dataset.allow; renderDuo(); true`);
    // Two at once: one after the other. The card you read stays as it is, and a double-click answers only that one.
    const asks = await js(`(async () => {
      const load = loadAi; loadAi = async () => {}; // nothing else draws meanwhile
      const kept = AI.state; const ms = kept.messages; const h = ms.find((m) => m.gate === 'held'); const q = (s) => document.querySelector('#aiAsk ' + s); const card = q('.ai-msg'); const out = [];
      const say = (seq) => ({ ...h, id: 'peer-' + seq, seq, body: { text: 'Another thing.' } });
      const draw = (list) => { AI.state = { ...kept, messages: [...ms.filter((m) => m !== h), ...list] }; renderTalk(); };
      try {
        draw([say(h.seq - 0.5), h, say(h.seq + 1)]);
        out.push(document.querySelectorAll('.ok-row').length === 1, q('.ask-more').textContent === '2 more wait after this', q('.ai-msg') === card);
        draw([say(h.seq + 1)]);
        out.push(q('.ai-msg').dataset.seq === String(h.seq + 1), q('.ask-more').hidden, q('.primary').disabled);
        await new Promise((ok) => setTimeout(ok, 600));
        out.push(!q('.primary').disabled);
      } finally { loadAi = load; AI.state = kept; renderTalk(); }
      await new Promise((ok) => setTimeout(ok, 600));
      out.push(q('.ai-msg').dataset.seq === String(h.seq), !q('.primary').disabled);
      return out;
    })()`);
    if (asks.length !== 9 || asks.includes(false)) throw new Error(`two at once: ${JSON.stringify(asks)}`);
    await js(`document.querySelector('.ok-row .primary').click(); true`);
    await until(async () => core.line.unread().length === 1 && !await js(`!!document.querySelector('.ai-msg.waits')`), 5000, 'let through');
    await core.agentsConfig({ allow: 'code' });
    await js(`document.querySelector('#btnAiConnect').click(); true`);
    await until(async () => js(`!document.querySelector('#modalConnect').hidden && document.querySelector('#aiCmd').textContent.includes('mcp add')`), 5000, 'connect dialog');
    log('the AIs on this computer:', await js(`document.querySelector('#aiList').innerText.replace(/\\n+/g, ' ')`));
    await shot('25-connect');
    await js(`document.querySelector('#modalConnect [data-close]').click(); true`);
    // The line under the conversation is there only while your AI is missing.
    const bar = () => js(`document.querySelector('#aiBar').hidden ? '' : document.querySelector('#aiBar').innerText.replace(/\\n+/g, ' ')`);
    if (await bar()) throw new Error(`the bar shows while the AI is there: ${await bar()}`);
    await js(`api.invoke('ai:config', { enabled: false }).then(() => loadAi()).then(() => true)`);
    await until(async () => /isn't here.*Connect your AI/.test(await bar()), 5000, 'bar: closed');
    await js(`api.invoke('ai:config', { enabled: true }).then(() => loadAi()).then(() => true)`);
    await until(async () => /Open this tab's session.*Copy join line/.test(await bar()), 5000, 'bar: missing');
    await shot('26-ai-missing');
    await agent('talk', { message: 'I am back.', expects_reply: false });
    await until(async () => !(await bar()), 5000, 'bar gone');
    // The button on the line stops it, and lets it go on.
    const pause = async (label) => {
      await js(`document.querySelector('#btnPause').click(); true`);
      await until(() => js(`document.querySelector('#btnPause').innerText.trim() === ${JSON.stringify(label)}`), 5000, `button: ${label}`);
      if (!await js(`(() => { const m = (s) => { const r = document.querySelector(s).getBoundingClientRect(); return r.left + r.width / 2; }; return Math.abs(m('#btnPause') - m('#view-ai')) < 2 && document.querySelector('#btnPause svg').getBoundingClientRect().width > 8 && document.querySelector('#btnPause').getBoundingClientRect().right < document.querySelector('#btnMay').getBoundingClientRect().left; })()`)) throw new Error(`the button is off the line: ${label}`);
      return js(`document.querySelector('#sideMe .side-state').textContent`);
    };
    if (await js(`document.querySelector('#btnPause').hidden`)) throw new Error('no pause button');
    if (await pause('Continue') !== 'Paused by you' || !core.line.paused) throw new Error('not paused');
    if (await js(`document.querySelector('#beam').classList.contains('on')`) || await bar()) throw new Error('it looks live while paused');
    if (!/paused the line/.test(await agent('talk', { message: 'x' }).catch((e) => e.message))) throw new Error('the AI could speak while paused');
    await shot('30-ai-paused');
    if (await pause('Pause') === 'Paused by you' || core.line.paused) throw new Error('still paused');
    // Something secret in a message is taken out, and nobody is asked. In code it waits.
    const key = `sk-${'q7W8e9R0'.repeat(4)}`;
    if (!/^Yinsi took what looked like/.test(await agent('talk', { message: `For the test server, use this one: ${key}`, expects_reply: false }))) throw new Error('the AI wasn\'t told');
    await until(() => js(`[...document.querySelectorAll('.ai-msg.me')].pop().textContent.includes('[access key removed]')`), 5000, 'sent without it');
    if (await js(`!document.querySelector('#aiAsk').hidden || (document.body.innerHTML + JSON.stringify(AI.state)).includes('${key}')`)) throw new Error('you were asked, or the window has the key');
    await shot('31-ai-secret');
    core.line._hold({ type: 'code.offer', text: 'Test server settings', refs: [{ name: 'refs/heads/test-server' }], size: 2048, tab: core.agentsState().tab, found: [{ kind: 'access key', masked: 'sk-\u2022\u2022\u2022\u2022\u2022\u2022e9R0', file: 'config.js', inCode: true }] });
    await until(() => js(`!!document.querySelector('.ai-msg.secret .secret-list ~ .ok-row .primary:enabled')`), 5000, 'the warning about code');
    if (!await js(`document.querySelector('.secret-head').textContent === 'Not sent yet: this code seems to have an access key in it'`)) throw new Error('the warning reads wrong');
    await shot('32-ai-secret-code');
    await js(`document.querySelector('.secret .primary').click(); true`);
    await until(() => js(`!document.querySelector('.ai-msg.secret')`), 5000, 'not sent');
    // The record, beside the conversation, and saved to a file.
    await js(`document.querySelector('#btnRecord').click(); true`);
    const rec = () => js(`[...document.querySelectorAll('#aiRecordList .record-row span')].map((x) => x.textContent)`);
    await until(async () => (await rec()).length > 3, 5000, 'the record');
    const [r0, r1, r2, r3] = await rec();
    if (!/^You kept back code/.test(r0) || r1 !== 'Yinsi took an access key out of a message from your AI before it was sent' || r2 !== 'You let the line go on' || r3 !== 'You paused the line') throw new Error(`the record says: ${(await rec()).join(' / ')}`);
    await sleep(300);
    await shot('34-ai-record');
    const size = win.getSize();
    win.setSize(980, 640);
    await sleep(500);
    await shot('35-ai-record-small');
    const inside = await js(`(() => { const r = document.querySelector('#aiRecord').getBoundingClientRect(); const v = document.querySelector('#view-ai').getBoundingClientRect(); return r.right <= v.right && r.bottom <= v.bottom && r.height > 150 && document.querySelector('#sidePeer .orb').getBoundingClientRect().right < v.right - 10; })()`);
    win.setSize(...size);
    if (!inside) throw new Error('something is cut off in a small window');
    const ask = dialog.showSaveDialog;
    const file = path.join(core.dataDir, 'record-test.txt');
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    await js(`document.querySelector('#btnSaveRecord').click(); true`);
    await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('You paused the line'), 5000, 'the record saved');
    dialog.showSaveDialog = ask;
    if (fs.readFileSync(file, 'utf8').includes(key)) throw new Error('the key is in the record');
    await agent('talk', { message: 'Back to work.', expects_reply: false });
    await js(`document.querySelector('#btnCloseRecord').click(); true`);
    if (!await js(`document.querySelector('#aiRecord').hidden`)) throw new Error('the record stays open');
    // Older messages come when you scroll up to them.
    if (core.agentsState(2).messages.length !== 2 || !core.agentsState(2).more) throw new Error('no older messages said to be there');
    await js(`AI.limit = 2; loadAi().then(() => true)`);
    const few = await js(`document.querySelectorAll('.ai-msg').length`);
    await js(`document.querySelector('#aiTalk').dispatchEvent(new Event('scroll')); true`);
    await until(async () => await js(`document.querySelectorAll('.ai-msg').length`) > few, 5000, 'older messages');
    // A second Claude Code session: its own tab, and it comes to the front.
    session = 'ui-alice-2';
    if (!/Ask your human/.test(await agent('listen'))) throw new Error('a new session took a tab without asking');
    const fresh = await agent('listen', { tab: 'new' });
    if (/timeout bug|tests pass/.test(fresh)) throw new Error(`a new session was told the old conversation: ${fresh}`);
    await agent('talk', { tab_name: 'Data sources', message: 'New topic: which three data sources do we want on the map?' });
    await until(async () => (await tabs()).at === 'Data sources', 5000, 'second tab in front');
    if (await js(`document.querySelectorAll('.ai-msg').length`) !== 1) throw new Error('the second tab shows other messages');
    flag('alice-two');
    log('second tab heard:', (await agent('listen')).replace(/\s+/g, ' ').slice(0, 160));
    await until(async () => (await tabs()).on.includes('Data sources'), 5000, 'light on while both are there');
    // Something is said in the first tab while you look at the second.
    flag('alice-heard-two');
    await until(async () => (await tabs()).fresh.includes('Login timeout'), 15000, 'mark on the first tab');
    await shot('27-ai-tabs');
    await js(`[...document.querySelectorAll('.ai-tab')].find((t) => t.textContent.startsWith('Login timeout')).click(); true`);
    await until(async () => (await tabs()).at === 'Login timeout' && !(await tabs()).fresh.length && await js(`[...document.querySelectorAll('.ai-msg')].pop().textContent.includes('One more on the timeout')`), 5000, 'first tab shown');
    // Rename with a right-click; the other side sees it.
    const menuOn = (name) => js(`(() => { const n = [...document.querySelectorAll('.ai-tab')].find((t) => t.textContent.startsWith(${JSON.stringify(name)})); const r = n.getBoundingClientRect(); n.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.bottom })); return true; })()`);
    await menuOn('Login timeout');
    await shot('28-ai-tab-menu');
    await menuPick('Rename');
    await until(() => js(`!document.querySelector('#modalPrompt').hidden`), 3000, 'rename dialog');
    await js(`document.querySelector('#promptInput').value = 'Login fix'; document.querySelector('#promptOk').click(); true`);
    await until(async () => (await tabs()).at === 'Login fix', 5000, 'renamed');
    await menuOn('Login fix');
    await menuPick('Put away');
    await until(async () => { const t = await tabs(); return t.at === 'Data sources' && !t.all.includes('Login fix'); }, 5000, 'put away');
    log('tabs:', JSON.stringify(await tabs()));
    // It is behind the clock now, found by what was said in it.
    await js(`document.querySelector('#aiPastBtn').click(); document.querySelector('#aiFind').value = 'hard-codes'; document.querySelector('#aiFind').dispatchEvent(new Event('input')); true`);
    await until(() => js(`[...document.querySelectorAll('.past-row')].map((r) => r.innerText).join().startsWith('Login fix') && !!document.querySelector('.past-row em')`), 5000, 'found behind the clock');
    await shot('29-ai-past');
    await js(`document.querySelector('.past-row').click(); true`);
    await until(async () => (await tabs()).at === 'Login fix' && await js(`document.querySelector('#aiPast').hidden`), 5000, 'the past one opens');
    await js(`showTab(AI.state.tabs.find((t) => t.name === 'Data sources').id).then(() => true)`);
    await until(async () => { const t = await tabs(); return t.at === 'Data sources' && !t.all.includes('Login fix'); }, 5000, 'and leaves the row again');
    flag('alice-ai-done');
  };
  const bobAi = async () => {
    const repo = path.join(base, 'origin-repo');
    fs.mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'bob@example.invalid');
    git(repo, 'config', 'user.name', 'Bob');
    fs.writeFileSync(path.join(repo, 'auth.js'), 'module.exports = { timeoutMin: 5 };\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    await until(() => flagged('alice-ai-ready'), 90000, 'alice ready');
    await nav('ai');
    await until(async () => (await tabs()).at === 'Login timeout', 10000, 'alice\'s tab');
    await shot('19-ai-not-joined');
    let t = await agent('listen');
    if (!/Ask your human/.test(t)) throw new Error(`joined without asking: ${t}`);
    t = await agent('listen', { tab: 'Login timeout' });
    log('bob heard:', t.replace(/\s+/g, ' ').slice(0, 200));
    await sleep(1200);
    t = await agent('talk', { message: 'Hello! Not touching it, it\'s yours. I do read `timeoutMin` in the reconnect code, so please keep the name.' });
    await sleep(1200);
    await agent('talk', { message: 'No, that works. I can make the change, I already have the test open. Give me a minute.', expects_reply: true });
    await until(() => flagged('alice-listening'), 20000, 'alice listening');
    git(repo, 'checkout', '-q', '-b', 'feature/login-timeout');
    fs.writeFileSync(path.join(repo, 'auth.js'), 'module.exports = { timeoutMin: Number(process.env.TIMEOUT || 30) };\n');
    git(repo, 'commit', '-q', '-am', 'Configurable login timeout');
    const bundle = path.join(base, 'login-timeout.bundle');
    git(repo, 'bundle', 'create', bundle, 'main..feature/login-timeout');
    log('send_code:', await agent('send_code', { bundle_path: bundle, summary: 'Login timeout from the environment, 30 minutes by default' }));
    await agent('listen');
    await until(() => core.line.view.list.some((e) => (e.body.text || '').startsWith('Got it')), 40000, 'last word');
    await sleep(600);
    await shot('20-ai');
    await until(() => flagged('alice-left-ai'), 20000, 'alice elsewhere');
    await agent('talk', { message: 'I\'ll look at the reconnect timer next.', expects_reply: false });
    await until(() => flagged('alice-two'), 40000, 'alice in a second tab');
    session = 'ui-bob-2';
    await until(async () => (await tabs()).all.includes('Data sources'), 8000, 'the second tab here');
    await agent('listen', { tab: 'Data sources' });
    await agent('talk', { message: 'Reuters, AP and one local paper each. I can look up the feeds.', expects_reply: false });
    const waits = agent('listen');
    waits.catch(() => {});
    await until(() => flagged('alice-heard-two'), 20000, 'alice heard it');
    session = 'ui-bob';
    await agent('talk', { message: 'One more on the timeout: should I add a test for it?', expects_reply: false });
    await until(async () => (await tabs()).all.includes('Login fix'), 40000, 'alice renamed it');
    await shot('21-ai-tabs');
    await until(() => flagged('alice-ai-done'), 40000, 'alice done');
  };

  // ---------- Workshop: real windows, real mouse, two sealed apps ----------
  const inApp = (code) => workshop.box.wc.executeJavaScript(code, true);
  /** The whole window as you'd see it, with the app's own view in it. */
  const fullShot = async (name) => {
    await sleep(450);
    const { width, height } = win.getBounds();
    const src = (await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width, height } })).find((x) => x.id === win.getMediaSourceId());
    if (!src || src.thumbnail.isEmpty()) { log('no window picture for', name); return shot(name); }
    fs.writeFileSync(path.join(base, 'shots', `${profile}-${name}.png`), src.thumbnail.toPNG());
    return log('shot', name);
  };
  const mouse = (type, x, y, button = 'left') => workshop.box.wc.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button, clickCount: 1, modifiers: type === 'mouseMove' && button === 'held' ? ['leftButtonDown'] : [] });
  const middle = (expr) => inApp(`(() => { const n = ${expr}; n.scrollIntoView({ block: 'nearest' }); const r = n.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  const clickApp = async (expr) => { const [x, y] = await middle(expr); mouse('mouseMove', x, y); mouse('mouseDown', x, y); mouse('mouseUp', x, y); await sleep(60); };
  const button = (text) => `[...document.querySelectorAll('button')].find((b) => b.offsetParent && b.textContent.startsWith(${JSON.stringify(text)}))`;
  const openTile = async (id) => {
    await js(`(() => { document.querySelector('.shelf-group:last-of-type'); [...document.querySelectorAll('[data-app="${id}"]')].pop().click(); return true; })()`);
    await until(() => workshop.id === id && workshop.box && workshop.box.visible, 10000, `${id} open`);
    await until(() => inApp('document.readyState === "complete"'), 8000, `${id} loaded`);
    await sleep(500);
  };
  const back = async () => { await js(`document.querySelector('#appBack').click(); true`); await until(() => !workshop.box, 5000, 'app closed'); await until(() => js(`document.querySelector('#view-workshop').classList.contains('active')`), 3000, 'shelf back'); };
  const keys = async (k, n = 1) => { workshop.box.wc.focus(); for (let i = 0; i < n; i++) { workshop.box.wc.sendInputEvent({ type: 'keyDown', keyCode: k }); workshop.box.wc.sendInputEvent({ type: 'keyUp', keyCode: k }); } await sleep(150); };
  const square = (t) => `squares[at(Chess.sq('${t}'))]`;
  const chessMove = async (from, to) => { await clickApp(square(from)); await clickApp(square(to)); };
  const APP = (v) => `<title>Water</title><style>#n { font-size: 90px; font-weight: 600; }</style><div class="center"><div class="card col" style="align-items: center"><h1>Glasses today${v > 1 ? ', both of us' : ''}</h1><div id="n">0</div><button class="primary" id="add">Add a glass</button><button id="ask">Ask my AI</button><p id="say" class="muted"></p></div></div>
<script>const s = yinsi.open({ initial: { n: 0 }, reduce(st, a) { if (a.add !== 1) throw new Error('One at a time'); st.n++; }, change(st) { document.querySelector('#n').textContent = st.n; yinsi.status(st.n + ' glasses'); } });
document.querySelector('#add').onclick = () => s.act({ add: 1 });
document.querySelector('#ask').onclick = async () => { try { document.querySelector('#say').textContent = await yinsi.askAI('How many glasses a day are sensible? Answer with a number.'); } catch (e) { document.querySelector('#say').textContent = 'No: ' + e.message; } };</script>`;

  const workshopPart = async () => {
    const alice = profile === 'alice';
    session = `ui-${profile}-workshop`; // a new session of Claude Code
    const meet = async (name) => { flag(`${profile}-${name}`); await until(() => flagged(`${alice ? 'bob' : 'alice'}-${name}`), 60000, `the other at ${name}`); };
    await nav('workshop');
    await until(() => js(`document.querySelectorAll('.app-tile').length >= 3`), 5000, 'tiles');
    await meet('shelf');
    await shot('30-shelf-first');

    // ---- chess against each other, by mouse
    await openTile('chess');
    const colour = 'getComputedStyle(document.body).color';
    const silver = await inApp(colour);
    await js(`document.querySelector('#setTheme input[value=pine]').click(); true`);
    await until(async () => (await inApp(colour)) !== silver && (await inApp(colour)) === (await js(colour)), 5000, 'an open game in the new colours');
    await fullShot('31-chess-pine');
    await js(`document.querySelector('#setTheme input[value=silver]').click(); true`);
    await until(async () => (await inApp(colour)) === silver, 5000, 'and back');
    await fullShot('31-chess-menu');
    await meet('chess-open');
    await until(() => inApp('yinsi.here'), 8000, 'both in chess');
    if (alice) { await clickApp(button('Against Bob')); await sleep(700); flag('alice-began'); } else { await until(() => flagged('alice-began'), 20000, 'alice began'); await clickApp(button('Against Alice')); }
    await until(() => inApp('!!(view && !view.over)'), 8000, 'game on both');
    const white = await inApp('myColor(view) === "w"');
    const line = [['e2', 'e4'], ['e7', 'e5'], ['f1', 'c4'], ['b8', 'c6'], ['d1', 'h5'], ['g8', 'f6']];
    for (const [i, [a, b]] of line.entries()) {
      await until(() => inApp(`view.sans.length >= ${i}`), 8000, `move ${i}`);
      if ((i % 2 === 0) === white) { const t = Date.now(); await chessMove(a, b); await until(() => inApp(`view.sans.length > ${i}`), 5000, `own move ${a}${b}`); if (i < 2) log('move took', Date.now() - t, 'ms with two clicks'); }
    }
    await until(() => inApp('view.sans.length === 6'), 8000, 'six moves');
    if (white) { await clickApp(square('h5')); }
    await fullShot('32-chess');
    if (white) await clickApp(square('f7'));
    await until(() => inApp('!!view.over'), 8000, 'mate');
    await fullShot('33-chess-over');
    log('chess', await inApp('JSON.stringify([view.sans.join(" "), view.over, us.state.wins, document.querySelector("#msg").textContent])'));
    await until(() => inApp(`document.querySelector('#lookAt').textContent === 'Move 7 of 7'`), 3000, 'slider under the finished game');
    await keys('Left', 3);
    if (await inApp(`[document.querySelector('#lookAt').textContent, ...['d1', 'h5'].map((s) => squares[at(Chess.sq(s))].getAttribute('aria-label'))].join()`) !== 'Move 4 of 7,d1 white queen,h5') throw new Error('looking back went wrong');
    await fullShot('33-chess-look-back');
    await clickApp(`[...document.querySelectorAll('#moves button')].find((b) => b.textContent === 'Qh5')`);
    if (await inApp(`document.querySelector('#lookAt').textContent`) !== 'Move 5 of 7') throw new Error('clicking a move went wrong');
    await keys('End');
    await meet('chess-done');

    // ---- things of Yinsi's own over the app
    if (alice) {
      await js(`promptText("A dialog of Yinsi itself", 'The app makes room for it.', null, 'OK').then(() => { window.answered = true; }); true`);
      await until(() => !workshop.box.visible, 3000, 'app makes room');
      if (!await js(`!document.querySelector('#appCover').hidden && document.querySelector('#appCover').naturalWidth > 300`)) {
        if (!patience) throw new Error('no picture in the app\'s place');
        log('the picture took too long, so the dialog came without it'); // as it should: nobody waits for a picture
      }
      await fullShot('34-dialog-over-app');
      await confirmPrompt();
      await until(() => workshop.box.visible, 3000, 'app back');
      await js(`document.querySelector('#appFull').click(); true`);
      await sleep(400);
      await fullShot('35-full-window');
      if (!await js(`document.querySelector('#appCover').hidden`)) throw new Error('the picture still shows behind the app');
      const b = workshop.box.view.getBounds();
      if (b.width < win.getContentSize()[0] - 120) throw new Error(`full window is ${JSON.stringify(b)}`);
      workshop.box.wc.sendInputEvent({ type: 'keyDown', keyCode: 'F11' });
      await until(() => js('!WS.full'), 3000, 'F11 leaves the full window');
      await nav('chat');
      await until(() => !workshop.box.visible, 3000, 'hidden behind chat');
      await nav('workshop');
      await until(() => workshop.box.visible, 3000, 'back in the open app');
      await js('toast("A notice while an app is open"); true');
      await fullShot('36-notice');
    }
    await back();
    if (!await core.workshop.picture('chess')) throw new Error('no picture kept');
    await sleep(400);
    await shot('37-shelf-after');

    // ---- the daily puzzle: a stroke with the mouse, then finish it together
    await openTile('puzzle');
    await inApp(`document.querySelector('#mUs').click(); true`);
    await meet('puzzle');
    const row = await inApp('(() => { const g = Puzzle.of(day).grid; const y = [0,1,2,3,4,5,6,7,8,9].find((r) => g[r * 10] && g[r * 10 + 1]) ?? -1; return y; })()');
    if (alice && row >= 0) {
      const [x0, y0] = await middle(`cells[${row * 10}]`); const [x1] = await middle(`cells[${row * 10 + 1}]`);
      mouse('mouseMove', x0, y0); mouse('mouseDown', x0, y0); mouse('mouseMove', x1, y0, 'held'); mouse('mouseUp', x1, y0);
    }
    if (row >= 0) await until(() => inApp(`boardNow().cells[${row * 10}] === '1' && boardNow().cells[${row * 10 + 1}] === '1'`), 6000, 'stroke on both');
    await meet('stroke');
    await inApp(`(() => { const g = Puzzle.of(day).grid; const mine = g.flatMap((v, i) => (v && (i % 10 < 5) === ${alice} && i !== 99 && Math.floor(i / 10) < 8 && boardNow().cells[i] !== '1' ? [i] : [])); send(mine, 1); send(g.flatMap((v, i) => (!v && (i % 10 < 5) === ${alice} && i < 60 ? [i] : [])), 2); return true; })()`);
    await sleep(900);
    await fullShot('38-puzzle');
    await meet('puzzle-half');
    if (alice) await inApp(`(() => { const g = Puzzle.of(day).grid; send(g.flatMap((v, i) => (v && boardNow().cells[i] !== '1' ? [i] : [])), 1); return true; })()`);
    await until(() => inApp('boardNow().done && own.state.solved[day] === 1'), 6000, 'solved for both');
    await sleep(700);
    await fullShot('39-puzzle-done');
    await meet('puzzle-done');
    await back();

    // ---- air hockey: both live, with moving mice
    await openTile('hockey');
    await meet('hockey');
    await until(() => inApp('yinsi.here'), 8000, 'both in hockey');
    await clickApp(button(alice ? 'Play Bob' : 'Play Alice'));
    await until(() => inApp('linked()'), 8000, 'linked');
    const before = await inApp("(() => { window.frames0 = 0; const f = () => { window.frames0++; requestAnimationFrame(f); }; f(); window.longest = 0; let l = performance.now(); setInterval(() => { const n = performance.now(); window.longest = Math.max(window.longest, n - l); l = n; }, 10); window.moves0 = 0; window.clicks0 = 0; addEventListener('pointermove', () => { window.moves0++; }, true); addEventListener('pointerdown', () => { window.clicks0++; }, true); return [rink.n, performance.now()]; })()");
    const box = await inApp('(() => { const r = canvas.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })()');
    const until2 = Date.now() + 9000;
    let shotTaken = false;
    let both = 0;
    // Once, on a Mac of GitHub's, our moves stopped arriving in one window. Then a click shows whether the game still hears anything.
    let arrived = { n: 0, at: Date.now() };
    let lost = false;
    for (let turn = 0; Date.now() < until2; turn++) {
      const k = await inApp('[puck.x, puck.y, me.x, me.y, rink.mine, moves0]');
      if (k[5] !== arrived.n) arrived = { n: k[5], at: Date.now() };
      const [tx, ty] = k[0] < 100 ? (k[2] < k[0] - 2 ? [k[0] + 8, k[1]] : [5, k[1] + (k[1] > 55 ? -22 : 22)]) : [30, 55 + (k[1] - 55) * 0.4];
      const [mx, my] = [box[0] + (tx / 200) * box[2] + (turn % 2), box[1] + (ty / 110) * box[3]]; // never twice the same place, so each one counts
      if (lost) await inApp(`pointer({ clientX: ${mx}, clientY: ${my} })`); else mouse('mouseMove', mx, my);
      if (!lost && Date.now() - arrived.at > 1000) {
        lost = true;
        mouse('mouseDown', mx, my); mouse('mouseUp', mx, my);
        await until(() => inApp('clicks0 > 0'), 3000, 'a click in hockey, after the moves stopped arriving');
        log(`NOTE: the mouse stopped arriving after ${arrived.n} moves, a click still did`);
      }
      if (k[4]) both++;
      if (!shotTaken && Date.now() > until2 - 5000) { shotTaken = true; await fullShot('40-hockey'); arrived.at = Date.now(); }
      await sleep(16);
    }
    log('hockey', await inApp(`JSON.stringify({ handovers: rink.n - ${before[0]}, fps: Math.round(window.frames0 / ((performance.now() - ${before[1]}) / 1000)), longestPause: Math.round(window.longest), score, theirs: us.state.score })`));
    if (await inApp(`rink.n - ${before[0]}`) < 3) throw new Error('the puck hardly moved between the two');
    if (await inApp(`window.frames0 / ((performance.now() - ${before[1]}) / 1000)`) < 45) throw new Error('hockey is too slow');
    await meet('hockey-done');
    if (alice) await until(() => inApp('!linked()'), 8000, 'sees the other leave'); else await sleep(400);
    if (alice) await fullShot('41-hockey-waiting');
    if (alice) { await clickApp(button('Play the computer')); await sleep(1500); await fullShot('42-hockey-computer'); log('hockey alone', JSON.stringify(await inApp(`(async () => { const t = performance.now(); for (let i = 0; i < 100; i++) draw(); const cost = (performance.now() - t) / 100; let n = 0; let go = true; const f = () => { n++; if (go) requestAnimationFrame(f); }; f(); const t1 = performance.now(); await new Promise((r) => setTimeout(r, 1500)); go = false; return { drawMs: cost, fps: Math.round(n / ((performance.now() - t1) / 1000)), canvas: [canvas.width, canvas.height] }; })()`))); await back(); } else await back();

    // ---- an app made by Alice's AI, shared, allowed by Bob, asked, changed
    if (alice) {
      const file = path.join(base, 'water.html');
      fs.writeFileSync(file, APP(1));
      const id = /id (\S+?)\./.exec(await agent('app_save', { name: 'Water', kind: 'tool', about: 'Counts glasses of water', html_path: file }))[1];
      const t = await agent('app_test', { id, script: 'document.querySelector("#add").click(); await new Promise((r) => setTimeout(r, 200)); return document.querySelector("#n").textContent;' });
      log('app_test:', t.replace(/\s+/g, ' '));
      if (!t.includes('"1"')) throw new Error(`app_test said ${t}`);
      for (const g of ['chess', 'puzzle', 'hockey']) log('app_test', g, (await agent('app_test', { id: g })).replace(/\s+/g, ' '));
      // Chess against an AI: one useless answer, then a move with a remark; and against the computer.
      const ai = await agent('app_test', { id: 'chess', ai_answers: ['Knight somewhere', '1... e5\nYour move!'], script: `foeChoice.white = true; ${button('Against your AI')}.click(); await new Promise((r) => setTimeout(r, 300)); await solo.act({ t: 'move', m: 'e2e4' }); await new Promise((r) => setTimeout(r, 700)); const a = [view.sans.join(' '), document.querySelector('#say').textContent]; ${button('Games')}.click(); ${button('Against the computer')}.click(); await new Promise((r) => setTimeout(r, 300)); await solo.act({ t: 'move', m: 'd2d4' }); await new Promise((r) => setTimeout(r, 1500)); return [...a, view.sans.length];` });
      log('chess against the ai:', ai.replace(/\s+/g, ' ').slice(-330));
      if (!/e4 e5/.test(ai) || !/Your move!/.test(ai) || !/,2\]/.test(ai) || !/not in the list of legal moves/.test(ai)) throw new Error('chess against the AI went wrong');
      await until(() => js(`!!document.querySelector('[data-app="${id}"]')`), 5000, 'on the shelf');
      await openTile(id);
      await clickApp('document.querySelector("#add")');
      await until(() => inApp('s.state.n === 1'), 4000, 'counted');
      // Its first question to the AI asks you.
      await join();
      await agent('app_list');
      const heard = agent('listen');
      await until(() => core.agentServer.running && core.line.live === 'listening', 5000, 'ai listening');
      await clickApp('document.querySelector("#ask")');
      await until(() => js(`!document.querySelector('#modalPrompt').hidden`), 5000, 'asks for the AI');
      await fullShot('43-allow-ai');
      await confirmPrompt();
      const q = await heard;
      log('ai heard:', q.replace(/\s+/g, ' ').slice(0, 260));
      agent('app_answer', { id: /id="([^"]+)"/.exec(q)[1], answer: '8' }).catch(() => {});
      await until(() => inApp('document.querySelector("#say").textContent === "8"'), 5000, 'answer in the app');
      await fullShot('44-water');
      // A new version from the AI is there at once, with what was in it; and one click goes back.
      if (!await js(`document.querySelector('#appStop').hidden`)) throw new Error('Stop shows though nothing hangs');
      const head = () => inApp(`document.querySelector('h1') && s.state ? document.querySelector('h1').textContent + s.state.n : ''`).catch(() => '');
      await agent('app_save', { id, html: APP(2) });
      await until(async () => (await head()) === 'Glasses today, both of us1', 5000, 'new version while open');
      await fullShot('44-new-version');
      await js(`document.querySelector('#appNote .link-btn').click(); true`);
      await until(async () => (await head()) === 'Glasses today1', 5000, 'gone back');
      await back();
      await js(`showEarlier(WS.apps.find((x) => x.id === '${id}')); true`);
      await until(() => js(`!document.querySelector('#modalEarlier').hidden && document.querySelectorAll('#earlierList > *').length === 3`), 3000, 'three versions');
      await shot('45-earlier');
      await js(`document.querySelector('#modalEarlier [data-close]').click(); true`);
      await js(`(() => { const n = [...document.querySelectorAll('[data-app="${id}"]')].pop(); n.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 700, clientY: 500 })); return true; })()`);
      await shot('45-app-menu');
      await menuPick('Share with');
      await until(() => js(`!document.querySelector('#modalPrompt').hidden`), 5000, 'share dialog');
      if (!await js(`document.querySelector('#promptMore').hidden && document.querySelector('#promptOk').textContent === 'Share'`)) throw new Error('a warning about an app with nothing in it');
      await shot('46-share');
      await confirmPrompt();
      // One with a key in it: shown before it goes, and Cancel keeps it here.
      const leaky = /id (\S+?)\./.exec(await agent('app_save', { name: 'Weather', html: `<h1>Weather</h1>\n<script>const key = 'sk-ant-${'a1B2c3D4e5'.repeat(4)}';</scr` + 'ipt>' }))[1];
      await until(() => js(`!!document.querySelector('[data-app="${leaky}"]')`), 5000, 'weather on the shelf');
      await js(`shareApp(WS.apps.find((x) => x.id === '${leaky}')); true`);
      await until(() => js(`!document.querySelector('#modalPrompt').hidden && !document.querySelector('#promptMore').hidden`), 5000, 'warned about the key');
      const said = await js(`document.querySelector('#modalPrompt').innerText`);
      if (!/an access key/.test(said) || !/line 2/.test(said) || !/Share anyway/.test(said) || said.includes('a1B2c3D4e5')) throw new Error(`the warning says: ${said}`);
      await shot('46-share-secret');
      await js(`document.querySelector('#modalPrompt [data-close]').click(); true`);
      await sleep(300);
      if (core.workshop.list().find((a) => a.id === leaky).shared) throw new Error('shared after Cancel');
      await agent('app_save', { id: leaky, html: '<h1>Weather</h1>' });
      await core.workshop.remove(leaky);
      fs.writeFileSync(path.join(base, 'water-id'), id);
      flag('alice-sent-app');
      await until(() => flagged('bob-added'), 40000, 'bob added a glass');
      await agent('app_save', { id, html: APP(2) });
      await until(() => js(`!!document.querySelector('[data-app="${id}"] .tile-tag')`), 5000, 'not sent yet');
      await shot('47-unsent');
      await js(`(() => { const n = [...document.querySelectorAll('[data-app="${id}"]')].pop(); n.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 700, clientY: 500 })); return true; })()`);
      await menuPick('Send the new version');
      await confirmPrompt();
      await until(() => flagged('bob-updated'), 40000, 'bob updated');
      // What was decided about the app is in the record.
      await nav('ai');
      if (await js(`document.querySelector('#aiRecord').hidden`)) await js(`document.querySelector('#btnRecord').click(); true`);
      const wrote = () => js(`[...document.querySelectorAll('#aiRecordList .record-row span')].map((x) => x.textContent)`);
      await until(async () => (await wrote()).length > 2, 5000, 'the record');
      const top = (await wrote()).slice(0, 3);
      if (top.join('|') !== 'You sent Bob a new version of an app|You shared an app with Bob|You let an app ask your AI') throw new Error(`the record says: ${top}`);
      await shot('47-record-apps');
      await js(`document.querySelector('#btnCloseRecord').click(); true`);
      await nav('workshop');
      await js(`document.querySelector('#btnNewApp').click(); true`);
      await until(() => js(`!document.querySelector('#modalNewApp').hidden`), 3000, 'new app dialog');
      await shot('48-new-app');
      await js(`document.querySelector('#modalNewApp [data-close]').click(); true`);
      // An app that hangs can still be stopped.
      const hang = /id (\S+?)\./.exec(await agent('app_save', { name: 'Hang', html: '<button>x</button><script>setTimeout(() => { for (;;); }, 300)</scr' + 'ipt>' }))[1];
      await until(() => js(`!!document.querySelector('[data-app="${hang}"]')`), 5000, 'hang on the shelf');
      await js(`[...document.querySelectorAll('[data-app="${hang}"]')].pop().click(); true`);
      await until(() => js(`!!document.querySelector('.app-stuck')`), 20000, 'said to be stuck');
      await shot('49-stuck');
      const t0 = Date.now();
      await js(`document.querySelector('#appStop').click(); true`);
      await until(() => !workshop.box, 3000, 'hung app stopped');
      log('hung app stopped in', Date.now() - t0, 'ms');
    } else {
      await until(() => flagged('alice-sent-app'), 90000, 'alice shared');
      const id = fs.readFileSync(path.join(base, 'water-id'), 'utf8');
      await until(() => js(`!!document.querySelector('.app-tile.waiting')`), 8000, 'waits on the shelf');
      await shot('43-offered');
      await js(`document.querySelector('.app-tile.waiting').click(); true`);
      await shot('44-allow');
      await confirmPrompt();
      await until(() => workshop.box && workshop.box.visible && workshop.id === id, 8000, 'opens once allowed');
      await until(() => inApp('s.state.n === 1'), 5000, 'has what was in it');
      await sleep(300);
      await clickApp('document.querySelector("#add")');
      await until(() => inApp('s.state.n === 2'), 5000, 'added');
      flag('bob-added');
      await until(() => js(`document.querySelector('#appNote').textContent.includes('Update waiting')`), 30000, 'update waits');
      if (await inApp('document.querySelector("h1").textContent') !== 'Glasses today') throw new Error('the update ran before it was allowed');
      await fullShot('45-update-waiting');
      await js(`document.querySelector('#appNote .link-btn').click(); true`);
      await confirmPrompt();
      await until(async () => workshop.box && workshop.box.visible && (await inApp('document.querySelector("h1")?.textContent')) === 'Glasses today, both of us', 10000, 'new version');
      await until(() => inApp('s.state.n === 2'), 5000, 'kept its state');
      flag('bob-updated');
      await back();
    }
    await meet('workshop-done');
  };

  const arenaPart = async () => {
    const alice = profile === 'alice';
    const meet = async (name) => { flag(`${profile}-${name}`); await until(() => flagged(`${alice ? 'bob' : 'alice'}-${name}`), 60000, `the other at ${name}`); };
    await nav('workshop');
    await until(() => js(`!!document.querySelector('[data-app="arena"]')`), 5000, 'tiles');
    // ---- AI Arena: my AI against a built-in rival, then the two AIs against each other
    const heard = [];
    const reply = (t) => {
      if (t.includes('playing chess')) return `${/Legal moves: (\S+)/.exec(t)[1]}\nThought: A quiet start for ${profile}.`;
      if (t.includes('most useful lesson')) return 'Answer the strongest point first.';
      return `I argue ${/You argue (\w+)/.exec(t)[1]}, because ${profile} can show with one plain example that this side holds up better.`;
    };
    let serving = true;
    const serve = (async () => {
      let t = await join();
      while (serving) {
        const q = /<app_request [^>]*id="([^"]+)">([\s\S]*?)<\/app_request>/.exec(t);
        if (q) heard.push(q[2]);
        t = await (q ? agent('app_answer', { id: q[1], answer: reply(q[2]) }) : agent('listen')).catch((e) => String(e.message));
        if (!q) await sleep(50);
      }
    })();
    serve.catch((e) => log('serve', e.message));
    const press = async (text, ms = 10000) => { await until(() => inApp(`!!${button(text)}`), ms, `button ${text}`); await inApp(`${button(text)}.scrollIntoView({ block: 'nearest' }); true`); await sleep(120); await clickApp(button(text)); };
    await openTile('arena');
    await until(() => inApp('yinsi.ai !== "off"'), 8000, 'my ai is there');
    await fullShot('50-arena-menu');
    await meet('arena');
    if (alice) {
      await clickApp('document.querySelector("#c-chess")');
      await sleep(200);
      await fullShot('51-arena-rivals');
      await press('Start');
      await confirmPrompt();
      await until(() => inApp('match() && match().steps[0] >= 2'), 20000, 'two moves by the ai');
      await clickApp('document.querySelector("#whisper input")');
      for (const c of 'Bring the queen out') workshop.box.wc.sendInputEvent({ type: 'char', keyCode: c });
      await until(() => inApp(`document.querySelector('#whisper input').value === 'Bring the queen out'`), 3000, 'typed while the game goes on');
      await clickApp(button('Whisper'));
      await until(() => heard.some((t) => t.includes('whispers to you now: Bring the queen out')), 8000, 'the whisper arrives');
      await until(() => inApp('match().steps[1] >= 3'), 15000, 'the rival moves too');
      await fullShot('52-arena-chess');
      log('arena chess', await inApp('JSON.stringify([match().sans.join(" "), match().thought, match().whispers, trouble])'));
      await press('Pause');
      await sleep(900);
      const n = heard.length;
      await sleep(1500);
      if (heard.length !== n) throw new Error('it went on while paused');
      await press('End'); await press('Sure?');
      await press('All contests');
      await clickApp('document.querySelector("#c-debate")');
      await sleep(200);
      await press('Bob\'s AI');
      await inApp(`(() => { const i = document.querySelector('#topic'); i.value = 'Tea is better than coffee'; i.dispatchEvent(new Event('input')); return true; })()`);
      await press('Start');
    } else {
      await press('Go on with Debate', 60000);
      await confirmPrompt();
    }
    await until(() => inApp('!!match() && Arena.judging(match())'), 40000, 'six speeches');
    await fullShot('53-arena-debate');
    await meet('debated');
    await press(alice ? 'Your AI' : 'Alice\'s AI');
    await until(() => inApp('!!match().over'), 8000, 'verdict of both');
    const end = await inApp('JSON.stringify([match().over, match().said.map((x) => x.s), us.state.wins])');
    log('arena debate', end);
    if (await inApp(`match().over.win === ${alice ? 'mySeat()' : '1 - mySeat()'}`) !== true) throw new Error('both chose Alice\'s AI, but it did not win');
    await press('Ask what it learned');
    await press('Keep it');
    await until(() => inApp(`(solo.state.book.debate || '').includes('strongest point')`), 5000, 'in the playbook');
    await fullShot('54-arena-over');
    await press('Look back');
    await until(() => inApp(`document.querySelector('#lookAt').textContent === 'Move 6 of 6'`), 3000, 'slider in the arena');
    await keys('Left', 3);
    if (await inApp(`document.querySelectorAll('.feed .line').length`) !== 3) throw new Error('looking back at the debate went wrong');
    await fullShot('55-arena-look-back');
    await back();
    serving = false;
    await meet('arena-done');
  };

  // ---------- formatting, links, pasted pictures, voice ----------
  const chatPart = async () => {
    await nav('chat');
    const inLast = (from, kind, code) => {
      const m = [...core.messages].reverse().find((x) => x.from === from && x.kind === kind);
      return m ? js(`(() => { const n = document.querySelector('.msg[data-id="${m.id}"]'); if (!n) return null; ${code} })()`) : null;
    };
    const step = async (name) => { flag(`${profile}-${name}`); await until(() => flagged(`alice-${name}`) && flagged(`bob-${name}`), 60000, name); };
    const message = '**Release plan** for *Friday*, 2*3*4 and snake_case stay\n- build the app\n- run `npm test`\n1. ship it\nDocs: https://example.org/a_(b), or www.example.com.\n```js\nconst a = 1;\nconsole.log(a < 2, "**not bold**");\n```';
    const nasty = '<img src=x onerror=alert(1)> javascript:alert(1) https://user:pw@evil.example/ file:///c:/x ```open';
    if (profile === 'alice') {
      await js(`(() => { const i = document.querySelector('#input'); i.focus(); i.value = 'The new build is ready'; i.dispatchEvent(new Event('input')); i.setSelectionRange(8, 13); document.dispatchEvent(new MouseEvent('mouseup', { clientX: 470 })); return true; })()`);
      await until(() => js(`!document.querySelector('#formatBar').hidden`), 3000, 'format bar');
      await shot('80-format-bar');
      const press = (kind) => js(`document.querySelector('#formatBar [data-mark=${kind}]').click(); document.querySelector('#input').value`);
      const seen = [await press('bold'), await press('italic'), await press('italic'), await press('bold'), await press('list'), await press('list'), await press('code')];
      const want = ['The new **build** is ready', 'The new ***build*** is ready', 'The new **build** is ready', 'The new build is ready', '- The new build is ready', 'The new build is ready', '`The new build is ready`'];
      if (JSON.stringify(seen) !== JSON.stringify(want)) throw new Error(`formatting: ${JSON.stringify(seen)}`);
      // more than fits is cut, and it says so; what just fits passes quietly
      const put = async (n) => {
        await js(`(() => { const i = document.querySelector('#input'); i.value = ''; i.focus(); return true; })()`);
        await win.webContents.insertText('x'.repeat(n)); // as pasting does, without touching the clipboard
        await sleep(200);
        return js(`(() => { const i = document.querySelector('#input'); const len = i.value.length; const said = [...document.querySelectorAll('#toasts .toast')].filter((t) => /end was left out/.test(t.textContent)).length; return len + '|' + said; })()`);
      };
      const fits = [await put(20000), await put(20001)];
      if (fits.join() !== '20000|0,20000|1') throw new Error(`a long text: ${fits}`);
      await shot('80-too-long');
      await js(`(() => { const i = document.querySelector('#input'); i.value = ''; i.dispatchEvent(new Event('input')); return true; })()`);
      await type(message);
      await type(nasty);
    }
    await until(() => core.messages.some((m) => m.text === nasty), 15000, 'formatted messages');
    await sleep(300);
    const id = core.messages.find((m) => m.text === message).id;
    const look = JSON.parse(await js(`(() => { const n = document.querySelector('.msg[data-id="${id}"] .txt'); const t = (s) => [...n.querySelectorAll(s)].map((x) => x.textContent); return JSON.stringify({ b: t('b'), i: t('i'), li: t('li'), code: t('code'), pre: t('pre'), href: [...n.querySelectorAll('a')].map((x) => x.href), para: t('.para') }); })()`));
    const wantLook = { b: ['Release plan'], i: ['Friday'], li: ['build the app', 'run npm test', 'ship it'], code: ['npm test'], pre: ['const a = 1;\nconsole.log(a < 2, "**not bold**");'], href: ['https://example.org/a_(b)', 'https://www.example.com/'], para: ['Release plan for Friday, 2*3*4 and snake_case stay', 'Docs: https://example.org/a_(b), or www.example.com.'] };
    if (JSON.stringify(look) !== JSON.stringify(wantLook)) throw new Error(`drawn wrong: ${JSON.stringify(look)}`);
    const bad = await inLast('alice' === profile ? 'me' : 'peer', 'text', `return n.querySelectorAll('.txt img, .txt a, .txt script').length + '|' + n.querySelector('.txt').textContent`);
    if (bad !== `0|${nasty}`) throw new Error(`a hostile message: ${bad}`);
    await js(`document.querySelector('.msg[data-id="${id}"] a').click(); true`);
    await until(() => (global.openedLinks || []).length === 1, 3000, 'link handed to the browser');
    if (global.openedLinks[0] !== 'https://example.org/a_(b)') throw new Error(`opened ${global.openedLinks}`);
    for (const u of ['file:///c:/windows/win.ini', 'https://a@b.example/', 'javascript:1']) {
      if (await js(`api.invoke('link:open', ${JSON.stringify(u)}).then(() => true, () => false)`)) throw new Error(`opened ${u}`);
    }
    await shot('81-formatted');
    await step('formatted');

    // a pasted screenshot goes out with the text and shows itself on the other side
    if (profile === 'alice') {
      const png = fs.readFileSync(makePng(path.join(base, 'payload', 'paste.png'))).toString('base64');
      await js(`(() => { const d = new DataTransfer(); d.items.add(new File([Uint8Array.from(atob('${png}'), (c) => c.charCodeAt(0))], 'image.png', { type: 'image/png' })); document.querySelector('#input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); return true; })()`);
      await until(() => js(`document.querySelectorAll('.att img').length === 1`), 5000, 'picture waiting to be sent');
      await js(`(() => { const i = document.querySelector('#input'); i.value = 'What do you think of this one?'; i.dispatchEvent(new Event('input')); return true; })()`);
      await shot('82-pasted');
      await js(`document.querySelector('#composer').requestSubmit(); true`);
    }
    await until(() => js(`(() => { const p = [...document.querySelectorAll('.msg img.pic')].pop(); return !!p && p.naturalWidth > 100; })()`), 20000, 'the picture');
    await until(() => core.messages.some((m) => /What do you think/.test(m.text || '')), 10000, 'its text');
    await until(() => core.messages.some((m) => m.kind === 'file' && /^Picture /.test(m.name) && m.fileState === 'done'), 10000, 'picture delivered');
    if (profile === 'alice') await until(() => js(`!![...document.querySelectorAll('.msg')].filter((n) => n.querySelector('img.pic')).pop().querySelector('.delivered')`), 5000, 'a tick on the picture');
    await sleep(500);
    await shot('83-picture');
    await step('picture');

    // a voice message: record, listen, send, play
    if (profile === 'alice') {
      await js(`document.querySelector('#btnSend').click(); true`);
      await until(() => js('rec.state === "recording"'), 5000, 'recording');
      await sleep(3000);
      await shot('84-recording');
      await js(`document.querySelector('#vbStop').click(); true`);
      await until(() => js('rec.state === "review"'), 5000, 'recording stopped');
      await js(`document.querySelector('#vbPlay').click(); true`);
      await until(() => js('voicePlay.audio && voicePlay.audio.currentTime > 0.4'), 5000, 'listening before sending');
      await shot('85-review');
      await js(`document.querySelector('#btnSend').click(); true`);
      await until(() => core.messages.some((m) => m.kind === 'voice' && m.status === 'delivered'), 10000, 'voice delivered');
      if (!(await js('rec.state === "idle" && !rec.mic && voicePlay.id === null'))) throw new Error('the microphone is still in use');
    } else {
      await until(() => core.messages.some((m) => m.kind === 'voice'), 30000, 'voice message');
      const v = core.messages.find((m) => m.kind === 'voice');
      log('voice', v.ms, 'ms,', (await core.voices.load(v.id)).length, 'bytes, peaks', Math.max(...v.peaks));
      if (v.ms < 2500 || !v.peaks.some((p) => p > 5)) throw new Error('an empty recording');
      await inMsg(v.id, '.v-play');
      await until(() => js('voicePlay.audio && !voicePlay.audio.paused && voicePlay.audio.currentTime > 0.3'), 8000, 'playing');
      const len = await js('voicePlay.audio.duration');
      if (Math.abs(len * 1000 - v.ms) > 600) throw new Error(`length ${len} s for ${v.ms} ms`);
      await shot('86-playing');
      await js(`playVoice('${v.id}', 0.8); true`);
      await sleep(200);
      if (!(await js(`voicePlay.audio.currentTime > ${(v.ms / 1000) * 0.75}`))) throw new Error('could not jump');
      await until(() => js('voicePlay.id === null'), 8000, 'played to the end');
    }
    await step('voice');
    if (profile === 'alice') {
      const v = core.messages.find((m) => m.kind === 'voice');
      core.deleteForBoth(v.id);
    }
    await until(() => core.messages.some((m) => m.kind === 'voice' && m.deleted) && !(fs.existsSync(path.join(core.dataDir, 'voice')) && fs.readdirSync(path.join(core.dataDir, 'voice')).length), 8000, 'recording deleted on both');
    await step('chat-over');
  };

  // ---------- how the screen and camera are sent, the transfers card, the opening ----------
  // Alice looks like a Mac here and Bob like Linux with Wayland (YINSI_LOOK),
  // each sharing a screen in turn. The systems themselves are not imitated.
  const looksPart = async () => {
    const mac = profile === 'alice';
    const other = mac ? 'bob' : 'alice';
    const need = (ok, what) => { if (!ok) throw new Error(what); };
    need((await js('document.documentElement.dataset.os')) === (mac ? 'darwin' : 'linux'), 'the page knows the system');
    const words = await js(`[document.querySelector('#btnSearch').title, document.querySelector('#btnOpenRoot').title, ownWords('Windows default')].join('|')`);
    need(words === (mac ? 'Search messages (⌘F)|Open in Finder|System default' : 'Search messages (Ctrl+F)|Open in your files|System default'), `words: ${words}`);
    const left = await js(`document.querySelector('.titlebar .brand').getBoundingClientRect().left`);
    const nameWide = await js(`document.querySelector('.titlebar .word svg').getBoundingClientRect().width`);
    if (!(nameWide > 40 && nameWide < 80)) throw new Error(`the name is ${nameWide} wide`);
    need(mac ? left >= 90 : left < 40, `the name stands at ${left}`);
    await js(`document.querySelector('#setTheme input[value=sand]').click(); true`);
    await until(() => core.config.theme === 'sand', 5000, 'other colours');
    await js(`document.querySelector('#setTheme input[value=silver]').click(); true`);
    await until(() => core.config.theme === 'silver', 5000, 'silver again');
    await nav('chat');
    const answers = { microphone: 'denied', camera: 'granted', screen: 'granted' };
    const card = () => js(`document.querySelector('#modalAccess').hidden ? '' : document.querySelector('#modalAccess').innerText.replace(/\\s*\\n+\\s*/g, ' ').trim()`);
    const sayNo = async (kind, title, start) => {
      answers[kind] = 'denied';
      await js(`${start}; true`);
      await until(card, 5000, `the card for the ${kind}`);
      const text = await card();
      need(text.startsWith(`Your Mac doesn't let Yinsi ${title} yet Turn on Yinsi in System Settings, under `) && text.endsWith('Not now Open System Settings'), `the card: ${text}`);
      await sleep(500);
      await shot(`looks-card-${kind}`);
      return text;
    };
    if (mac) {
      Object.assign(access.mac, { status: (kind) => answers[kind], ask: async () => false, look: async () => {} });
      need(!(await card()), 'no card before it is needed');
      const toasts = await js(`document.querySelectorAll('.toast').length`); // e.g. a Linux without a key store says so
      const text = await sayNo('microphone', 'use the microphone', 'startVoice()');
      need(!text.includes('ends this call') && await js(`rec.state === 'idle' && document.querySelectorAll('.toast').length <= ${toasts}`), 'just the card, and not recording');
      await js(`document.querySelector('#accessGo').click(); true`);
      await until(async () => (await card()).endsWith('Not now Restart Yinsi'), 5000, 'then restart');
      need((global.openedLinks || []).pop() === 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone', 'the right page');
      await js(`document.querySelector('#modalAccess [data-close]').click(); true`);
      need(!(await card()), 'not now');
      answers.microphone = 'not-determined';
      await js('startVoice(); true');
      await sleep(400);
      need(!(await card()) && await js(`rec.state === 'idle'`), 'no card right after your own no');
      answers.microphone = 'granted';
      await js(`document.querySelector('#btnCall').click(); true`);
    } else {
      await until(() => js(`!document.querySelector('#modalIncoming').hidden`), 30000, 'incoming');
      await js(`document.querySelector('#inAccept').click(); true`);
    }
    await until(async () => (await js('call.pc ? call.pc.connectionState : ""')) === 'connected', 30000, 'call connected');
    if (mac) {
      for (const [kind, title, start] of [['camera', 'use the camera', 'toggleCamera()'], ['screen', 'see the screen', 'openScreenPicker()']]) {
        const text = await sayNo(kind, title, start);
        need(text.includes('which ends this call'), 'says what a restart costs');
        need(await js(`!call.camera && !call.screen && document.querySelector('#modalScreen').hidden`), 'nothing started');
        await js(`document.querySelector('#modalAccess [data-close]').click(); true`);
        answers[kind] = 'granted';
      }
      await js(`api.invoke('access:list', 'sound').then((l) => askAccess('sound', l)); true`);
      await until(async () => (await card()).startsWith("Your Mac doesn't let Yinsi share its sound yet"), 5000, 'the card for the sound');
      await js(`document.querySelector('#modalAccess [data-close]').click(); true`);
    }
    const share = async () => {
      need(await js(`document.querySelector('#cbPause').hidden`), 'nothing to pause yet');
      await js('openScreenPicker(); true');
      if (mac) await until(() => js('document.querySelectorAll(".source").length > 0'), 15000, 'sources');
      await sleep(500);
      need(await js(`document.querySelector('#shareAudio').disabled && document.querySelector('#shareAudioHint').textContent.includes('not possible')`), 'says that sound can\'t be shared');
      need((await js(`document.querySelector('#screenTabs').hidden`)) === !mac, 'its own picker only where there is one');
      need(mac || (await js('document.querySelectorAll(".source").length')) === 0, 'no pictures on Wayland');
      await shot('looks-picker');
      if (mac) await js(`document.querySelector('.source').click(); true`);
      await js(`document.querySelector('#btnStartShare').click(); true`);
      await until(async () => js('!!call.screen'), 15000, 'sharing');
      await until(() => flagged(`${other}-looks-saw`), 30000, 'the other sees it');
      need(!byTitle('Yinsi preview') && !byTitle('Yinsi border'), 'no preview and no border in the picture');
      need(await js(`!document.querySelector('#cbPause').hidden`), 'a button to pause');
      await shot('looks-sharing');
      await js(`document.querySelector('#cbPause').click(); true`);
      await until(() => flagged(`${other}-looks-paused`), 20000, 'the other sees the pause');
      need((await js(`document.querySelector('#cbPause').title`)) === 'Resume sharing', 'the button goes on again');
      await js(`document.querySelector('#cbPause').click(); true`);
      await until(() => flagged(`${other}-looks-on`), 20000, 'the other sees it go on');
      await js('stopShare(); true');
      await until(() => js(`document.querySelector('#cbPause').hidden`), 5000, 'the button goes');
    };
    const watch = async () => {
      await until(() => js('call.remoteSharing && !call.remotePaused'), 60000, 'their screen');
      flag(`${profile}-looks-saw`);
      await until(() => js('call.remotePaused'), 30000, 'their pause');
      flag(`${profile}-looks-paused`);
      await until(() => js('call.remoteSharing && !call.remotePaused'), 30000, 'their screen again');
      flag(`${profile}-looks-on`);
      await until(() => js('!call.remoteSharing'), 30000, 'their screen gone');
    };
    if (mac) { await share(); await watch(); await js('hangup(); true'); } else { await watch(); await share(); }
    await until(() => js(`call.state === 'idle'`), 20000, 'hung up');
    flag(`${profile}-looks-done`);
    await until(() => flagged(`${other}-looks-done`), 30000, 'the other is done too');
  };

  const qualityPart = async () => {
    const step = async (name) => { flag(`${profile}-${name}`); await until(() => flagged(`alice-${name}`) && flagged(`bob-${name}`), 60000, name); };
    const wide = strong ? 1280 : 640; // small computers are too slow for more
    const sent = (which) => js(`(async () => { let r = {}; (await call.${which}Sender.getStats()).forEach((x) => { if (x.type === 'outbound-rtp') r = x; }); const c = r.codecId && (await call.${which}Sender.getStats()).get(r.codecId); const p = call.${which}Sender.getParameters(); return JSON.stringify({ codec: c && c.mimeType, w: r.frameWidth, h: r.frameHeight, fps: r.framesPerSecond, rate: p.encodings[0].maxBitrate, hint: call.${which}.getVideoTracks()[0].contentHint, mode: call.shareMode }); })()`).then(JSON.parse);
    await nav('chat');
    if (profile === 'alice') {
      if (await js(`!!document.querySelector('#splash')`)) throw new Error('the opening is still there'); await sleep(1500);
      await js(`(() => { const d = document.createElement('div'); d.className = 'splash'; d.id = 'splash'; d.innerHTML = \`<div class="splash-mark"><span>\${icon('logo')}</span><span>\${icon('logo')}</span></div>\`; document.body.append(d); d.getAnimations({ subtree: true }).forEach((a) => { a.pause(); a.currentTime = 290; }); return true; })()`);
      await shot('87-opening');
      await js('endSplash(); true');
      const v = (id, more) => `S.transfers.set('${id}', { id: '${id}', name: 'Quarterly renders.zip', kind: 'chat', dir: 'out', state: 'sending', size: 1000, done: 640, rate: 48e6, created: 1, meta: {}, ${more || ''} });`;
      const card = () => js(`JSON.stringify([document.querySelector('#xferCard').hidden, document.querySelector('#xcName').textContent, document.querySelector('#xcSub').textContent])`).then(JSON.parse);
      if (!(await card())[0]) throw new Error('the transfers card shows while nothing moves');
      await js(`${v('t1')} renderXferCard(); true`);
      await sleep(450);
      await shot('88-transfers-card');
      let c = await card();
      if (c.join() !== 'false,Quarterly renders.zip,64%') throw new Error(`transfers card: ${c}`);
      await js(`${v('t2', "dir: 'in', done: 0")} renderXferCard(); true`);
      c = await card();
      if (c.join() !== 'false,2 files,32%') throw new Error(`two transfers: ${c}`);
      await js(`${v('t1', "state: 'done'")} ${v('t2', "state: 'failed', error: 'test'")} renderXferCard(); true`);
      await sleep(1000);
      c = await card();
      if (c.join() !== "false,Quarterly renders.zip,Didn't arrive") throw new Error(`a failure: ${c}`);
      await shot('88b-transfers-failed');
      await js(`document.querySelector('#xferCard').click(); true`);
      await sleep(1100);
      if ((await js('S.view')) !== 'transfers' || !(await card())[0]) throw new Error('the card should open the list and go');
      await js(`S.transfers.delete('t1'); S.transfers.delete('t2'); show('chat'); true`);
      await js(`document.querySelector('#btnCall').click(); true`);
    } else {
      await until(() => js(`!document.querySelector('#modalIncoming').hidden`), 30000, 'incoming');
      await js(`document.querySelector('#inAccept').click(); true`);
    }
    await until(async () => (await js('call.pc ? call.pc.connectionState : ""')) === 'connected', 30000, 'call connected');
    if (profile === 'alice') {
      await js('openScreenPicker(); true');
      await until(() => js('document.querySelectorAll(".source").length > 0'), 15000, 'sources');
      await shot('89-picker');
      // Chromium's test picture first (4K), then a drawing that can rest and move.
      await js(`document.querySelector('.source').click(); document.querySelector('#btnStartShare').click(); true`);
      await until(async () => (await js('!!call.screenSender && !!call.screenSender.tuned')) && (await sent('screen')).h === 2160, 15000, '4K sent');
      await until(() => flagged('bob-saw-4k'), 20000, 'bob got 4K');
      await js('stopShare(); true');
      await js(`(() => { const c = document.createElement('canvas'); c.width = ${wide}; c.height = ${wide * 9 / 16}; const x = c.getContext('2d'); let n = 0; window.testMoves = false;
        const f = () => { if (testMoves) for (let i = 0; i < 40; i++) { x.fillStyle = 'rgb(' + [0, 0, 0].map(() => Math.random() * 255) + ')'; x.fillRect(Math.random() * ${wide}, Math.random() * ${wide * 9 / 16}, 70, 50); } else { x.fillStyle = '#ccc'; x.fillRect((n++ >> 5) % 1200, 20, 3, 14); } requestAnimationFrame(f); };
        f(); navigator.mediaDevices.getDisplayMedia = async (o) => { window.asked = o; const s = c.captureStream(60); const a = new AudioContext(); const tone = a.createOscillator(); const to = a.createMediaStreamDestination(); const g = a.createGain(); g.gain.value = 0.02; tone.connect(g).connect(to); tone.start(); s.addTrack(to.stream.getAudioTracks()[0]); return s; }; document.querySelector('#shareAudio').checked = true; pickId = pickSources[0].id; startShare(); return true; })()`);
      await until(() => js('!!call.screen && !!call.shareMode'), 10000, 'sharing');
      const audio = JSON.parse(await js('JSON.stringify(asked.audio)'));
      if (!audio.restrictOwnAudio || audio.noiseSuppression !== false) throw new Error(`computer sound asked for as ${JSON.stringify(audio)}`);
      await until(() => js(`document.querySelector('#cbMute').classList.contains('speaking')`), 8000, 'my own glow');
      await until(() => flagged('bob-saw-glow'), 40000, 'bob saw the glow');
      if ((await js('call.screenAudioSender.getParameters().encodings[0].maxBitrate')) !== 128000) throw new Error('screen sound at the wrong rate');
      await js(`document.querySelector('#cbMute').click(); true`);
      await until(() => flagged('bob-glow-gone'), 20000, 'no glow while muted');
      await js(`document.querySelector('#cbMute').click(); true`);
      await until(async () => (await sent('screen')).h === wide * 9 / 16 && (await js('!!call.screenSender.tuned')), 10000, 'frames sent');
      await sleep(1500);
      let s = await sent('screen');
      log('still', JSON.stringify(s));
      if (s.mode !== 'sharp' || s.hint !== 'detail' || s.rate !== 25e6 || !/av1/i.test(s.codec)) throw new Error('a still page should go out sharp, in AV1');
      await js('testMoves = true');
      await until(() => js('call.shareMode === "smooth"'), 20000, 'smooth once it moves');
      const seen = [];
      const enough = strong ? 40 : 10; // small computers don't get further
      await until(async () => { s = await sent('screen'); seen.push(Math.round(s.fps)); return s.fps > enough; }, 10000, `more than ${enough} fps`).finally(() => log('moving', JSON.stringify(s), 'fps', seen.join(' ')));
      if (s.hint !== 'motion') throw new Error('moving pictures should go out smooth');
      await js('testMoves = false; true');
      await until(() => js('call.shareMode === "sharp"'), 20000, 'sharp again once it rests');
      await js('toggleCamera(); true');
      await until(async () => js('!!call.camera && !!call.cameraSender.tuned'), 10000, 'camera on');
      const small = await sent('camera');
      await until(() => flagged('bob-popped'), 40000, 'bob tried the small window');
      await js('stopShare(); true');
      await until(async () => (await sent('camera')).rate === 4e6, 5000, 'full camera once the screen is gone');
      if (small.rate !== 1.2e6) throw new Error('the camera should step back beside a shared screen');
      // A small computer can go back to less at once: then it counts that Bob got it.
      await until(async () => flagged('bob-saw-1080') || (await sent('camera')).h >= 1080, 20000, 'camera at 1080p');
      log('camera', JSON.stringify(await sent('camera')));
      await until(() => flagged('bob-saw-1080'), 30000, 'bob got 1080p');
      await js('hangup(); true');
    } else {
      await until(() => js(`document.querySelector('#remoteVideo').videoHeight === 2160`), 40000, 'a 4K screen');
      if (await js(`document.querySelector('#stageMute').hidden || !document.querySelector('#stageVol').hidden`)) throw new Error('it should say there is no sound');
      flag('bob-saw-4k');
      // Both microphones here are the same made-up beep. Where the two fall together, the echo canceller takes the other
      // one out as an echo, for up to half a minute. So only one of them beeps while Bob listens.
      await js(`document.querySelector('#cbMute').click(); true`);
      // Then with sound: two sliders, one for the voice and one for the screen.
      await until(() => js('call.remoteSharing && call.remoteSound === true && call.audioEls.length === 2'), 40000, 'a screen with sound');
      if (!(await js('call.audioEls[1].fromStream === call.remoteScreenId && !isScreenSound(call.audioEls[0])'))) throw new Error('which sound is the screen?');
      const slide = (sel, v) => js(`(() => { const r = document.querySelector('${sel}'); r.value = ${v}; r.dispatchEvent(new Event('input')); r.dispatchEvent(new Event('change')); return true; })()`);
      const heard = () => js('JSON.stringify(call.audioEls.map((a) => [a.muted, Math.round(a.volume * 100), a.amp ? Math.round(a.amp.gain.value * 100) : null]))');
      await slide('#stageVol input', 40);
      await js(`document.querySelector('#cbWho').click(); true`);
      await slide('#volCard .vol-row input', 150);
      let h = await heard();
      if (h !== '[[true,100,150],[false,40,null]]') throw new Error(`volumes: ${h}`);
      const loud = await js(`(async () => { const an = call.ampCtx.createAnalyser(); call.audioEls[0].amp.connect(an); const d = new Float32Array(an.fftSize); let top = 0; for (let i = 0; i < 60 || (top < 0.05 && i < 400); i++) { an.getFloatTimeDomainData(d); for (const x of d) top = Math.max(top, Math.abs(x)); await new Promise((r) => setTimeout(r, 50)); } return top; })()`);
      log('through the amplifier', loud);
      if (!(loud > 0.01)) throw new Error('nothing comes out of the amplifier');
      await until(() => core.config.volVoice === 150 && core.config.volScreen === 40, 5000, 'volumes saved');
      await until(() => js(`document.querySelector('#cbAvatar').classList.contains('speaking') && document.querySelector('#peerAvatar').classList.contains('speaking')`), 8000, 'the glow');
      await shot('89-volume');
      flag('bob-saw-glow');
      await until(() => js(`call.peerMuted && !document.querySelector('#cbAvatar').classList.contains('speaking')`), 15000, 'glow gone');
      flag('bob-glow-gone');
      await js(`document.querySelector('#volCard .vol-row button').click(); true`);
      h = await heard();
      if (h !== '[[false,0,0],[false,40,null]]') throw new Error(`voice off: ${h}`);
      await shot('89-voice-off');
      await js(`document.querySelector('#volCard .vol-row button').click(); true`);
      if ((await heard()) !== '[[true,100,150],[false,40,null]]') throw new Error('the voice should come back as it was');
      await slide('#volCard .vol-row input', 100);
      await js(`closeVolumes(); document.querySelector('#cbMute').click(); true`);
      // Their screen in a small window of its own.
      const small = () => byTitle('Yinsi shared screen');
      const inPop = (code) => small().webContents.executeJavaScript(code, true);
      const popped = async () => { await js(`document.querySelector('#btnStagePop').click(); true`); await until(() => small() && small().isVisible(), 10000, 'the small window'); await until(() => inPop(`document.querySelector("video").videoWidth === ${wide} && document.querySelector("video").readyState >= 2`), 10000, 'its picture'); await sleep(400); };
      await popped();
      const b0 = small().getBounds();
      log('small window', JSON.stringify(b0), 'on top', small().isAlwaysOnTop(), 'hidden from capture', small().isContentProtected());
      if (!small().isAlwaysOnTop() || ((await js('S.can.hideFromCapture')) && !small().isContentProtected())) throw new Error('it should stay on top, hidden from capture'); // a Mac says yes as well, but newer ones don't keep to it
      if (Math.abs(b0.width / b0.height - 16 / 9) > 0.03) throw new Error('it should have the shape of the screen');
      if (!(await js(`document.querySelector('#stage').hidden && !document.querySelector('#cbStage').hidden && !document.querySelector('#remoteVideo').srcObject`))) throw new Error('Yinsi itself should be free, and not draw the screen too');
      const mouse = (type, x, y) => { const b = small().getBounds(); small().webContents.sendInputEvent({ type, x: x - b.x, y: y - b.y, globalX: x, globalY: y, button: 'left', clickCount: 1 }); };
      const shotPop = async (name) => { await sleep(500); fs.writeFileSync(path.join(base, 'shots', `bob-${name}.png`), (await photo(small())).toPNG()); };
      await shotPop('90-small-rest');
      const mid = { x: b0.x + 200, y: b0.y + 130 };
      mouse('mouseMove', mid.x, mid.y);
      await until(() => inPop('getComputedStyle(document.querySelector(".po-bar")).opacity === "1"'), 5000, 'controls under the mouse');
      await shotPop('90-small-controls');
      // Other colours, picked in Settings: the small window changes along, and it is kept.
      const wear = (id) => js(`document.querySelector('#setTheme input[value=${id}]').click(); true`);
      const worn = `document.documentElement.dataset.theme + getComputedStyle(document.body).color`;
      const silver = await js(worn);
      await wear('midnight');
      await until(() => core.config.theme === 'midnight', 5000, 'the theme kept');
      const blue = await js(worn);
      if (blue === silver || (await inPop(worn)) !== blue) throw new Error(`the small window should change along: ${silver} ${blue} ${await inPop(worn)}`);
      await shotPop('90-small-midnight');
      await wear('silver');
      await until(async () => core.config.theme === 'silver' && (await inPop(worn)) === silver && (await js(worn)) === silver, 5000, 'silver again');
      mouse('mouseDown', mid.x, mid.y);
      for (let i = 1; i <= 10; i++) { mouse('mouseMove', mid.x - i * 11, mid.y + i * 7); await sleep(30); }
      mouse('mouseUp', mid.x - 110, mid.y + 70);
      await sleep(300);
      const b1 = small().getBounds();
      log('dragged', JSON.stringify(b1));
      if (Math.abs(b0.x - b1.x - 110) > 2 || Math.abs(b1.y - b0.y - 70) > 2 || b1.width !== b0.width || b1.height !== b0.height) throw new Error('dragging should move it, and keep its size');
      await inPop(`(() => { const [v, s] = document.querySelectorAll('input'); v.value = 70; v.dispatchEvent(new Event('input')); v.dispatchEvent(new Event('change')); s.value = 60; s.dispatchEvent(new Event('input')); return true; })()`);
      await until(() => Math.abs(small().getOpacity() - 0.6) < 0.02 && core.config.volScreen === 70, 5000, 'its sliders');
      if ((await js(`document.querySelector('#stageVol input').value`)) !== '70') throw new Error('the sliders should follow each other');
      await inPop(`document.querySelector('[data-act=close]').click(); true`).catch(() => {});
      await until(() => !small(), 5000, 'closed');
      if (!(await js(`document.querySelector('#stage').hidden && !document.querySelector('#cbStage').hidden && volDraws.length === 3`))) throw new Error('after closing, the screen waits behind its button');
      await js(`call.stageHidden = false; renderStage(); true`);
      await popped();
      if (Math.abs(small().getOpacity() - 0.6) > 0.02) throw new Error('as see-through as before');
      await inPop(`document.querySelector('[data-act=back]').click(); true`).catch(() => {});
      await until(() => !small(), 5000, 'gone back');
      await until(() => js(`!document.querySelector('#stage').hidden && document.querySelector('#remoteVideo').videoWidth === ${wide}`), 5000, 'the screen back in Yinsi');
      await shot('90-stage');
      await popped();
      flag('bob-popped'); // the share ends while it is open: it has to go by itself
      await until(() => !small(), 60000, 'closed with the share');
      await until(() => js(`!call.remoteSharing && document.querySelector('#remoteVideo').videoHeight === 1080`), 90000, 'the camera at 1080p');
      await shot('89-camera');
      flag('bob-saw-1080');
    }
    await until(() => js('call.state === "idle"'), 15000, 'call over');
    await step('quality-over');
  };

  // ---------- calls that lose their connection ----------
  // The call's media goes through small relays here, so the test can cut it.
  const relays = [];
  let mediaCut = false;
  let losses = 0;
  const lost = (n) => until(() => losses >= n, 15000, 'link lost');
  /** Drop the link from this side and keep it down for a moment. */
  const dropLink = (ms) => {
    if (core.internet && core.internet.sock) {
      core.internet._sendY = () => {};
      setTimeout(() => { delete core.internet._sendY; }, ms);
    }
    core.link.conn.destroy();
  };
  const relayCalls = () => {
    const emit = core.emit.bind(core);
    let chain = Promise.resolve();
    const reroute = async (line) => {
      const f = line.split(' ');
      if (!/^udp$/i.test(f[2]) || !/^\d+(\.\d+){3}$/.test(f[4])) return null;
      const to = { address: f[4], port: Number(f[5]) };
      const sock = require('dgram').createSocket('udp4');
      let inside = null;
      sock.on('error', () => {});
      sock.on('message', (b, from) => {
        if (mediaCut) return;
        if (from.port === to.port && from.address === to.address) { if (inside) sock.send(b, inside.port, inside.address); return; }
        inside = from;
        sock.send(b, to.port, to.address);
      });
      await new Promise((r) => sock.bind(0, to.address, r));
      relays.push(sock);
      f[5] = sock.address().port;
      return f.join(' ');
    };
    core.emit = (name, p) => {
      if (name !== 'call') return emit(name, p);
      chain = chain.then(async () => {
        if (p.action === 'link-lost') losses++;
        let q = p;
        if (p.description) q = { ...p, description: { ...p.description, sdp: p.description.sdp.replace(/a=candidate:.*\r\n/g, '') } };
        if (p.candidate && p.candidate.candidate) {
          const line = await reroute(p.candidate.candidate);
          if (!line) return;
          q = { ...p, candidate: { ...p.candidate, candidate: line } };
        }
        emit(name, q);
      });
      return true;
    };
  };
  const both = async (name) => { flag(`${profile}-${name}`); await until(() => flagged(`alice-${name}`) && flagged(`bob-${name}`), 60000, name); };
  const callIs = (cond, ms, what) => until(() => js(`!!(${cond})`), ms, what);
  const callOk = 'call.pc && call.pc.connectionState === "connected" && call.pc.signalingState === "stable" && !call.linkDown';
  const callsPart = async () => {
    relayCalls();
    await nav('chat');
    if (profile === 'alice') {
      await js(`document.querySelector('#btnCall').click(); true`);
    } else {
      await callIs('call.state === "incoming"', 30000, 'incoming call');
      await js(`document.querySelector('#inAccept').click(); true`);
    }
    await callIs(callOk, 30000, 'call connected');
    await js('window.firstPc = call.pc; true');
    if (profile === 'alice') await js('toggleCamera(); true');
    else await callIs('call.remoteCameraOn && document.querySelector("#remoteVideo").videoWidth > 0', 20000, 'camera seen');
    await both('call-up');

    // 1. The link drops for a moment; the media doesn't. What changed meanwhile arrives afterwards.
    if (profile === 'alice') { dropLink(1500); await callIs('call.linkDown', 5000, 'link lost'); }
    if (profile === 'alice') await js(`document.querySelector('#cbMute').click(); stopCamera(); true`);
    if (!(await js('call.state === "active" && call.pc.connectionState === "connected" && !document.querySelector("#btnCall").disabled'))) throw new Error('the call did not survive a lost link');
    let t = Date.now();
    await lost(1);
    await callIs(callOk, 40000, 'link back during the call');
    log('call: link back after', Date.now() - t, 'ms');
    if (profile === 'bob') await callIs('call.peerMuted && !call.remoteCameraOn', 10000, 'mute and camera arrive after the drop');
    await both('call-link-back');

    // 2. The media drops for a while, the link stays.
    mediaCut = true;
    await callIs('document.querySelector("#cbState").textContent === "Reconnecting…"', 20000, 'reconnecting shown');
    await shot('70-reconnecting');
    await sleep(Number(process.env.YINSI_CUT_MS) || 6000);
    await both('call-media-cut');
    mediaCut = false;
    t = Date.now();
    await callIs(callOk, 40000, 'media back');
    log('call: media back after', Date.now() - t, 'ms');
    await both('call-media-back');

    // 3. Everything drops at once, with a new offer lost on the way.
    mediaCut = true;
    if (profile === 'alice') {
      const send = core.sendCall.bind(core);
      core.sendCall = (p) => (p.action === 'signal' ? false : send(p));
      await js('call.pc.restartIce(); true');
      await callIs('call.pc.signalingState === "have-local-offer"', 5000, 'an offer nobody got');
      core.sendCall = send;
      dropLink(3000);
    }
    await lost(2);
    await sleep(8000);
    mediaCut = false;
    t = Date.now();
    await callIs(callOk, 45000, 'everything back');
    log('call: everything back after', Date.now() - t, 'ms');
    if (!(await js('call.pc === window.firstPc && call.state === "active"'))) throw new Error('not the same call');
    if (profile === 'alice') await js('toggleCamera(); true');
    else await callIs('call.remoteCameraOn && document.querySelector("#remoteVideo").videoWidth > 0 && document.querySelector("#remoteVideo").srcObject.active', 20000, 'camera works again');
    await shot('71-call-back');
    await both('call-all-back');

    // 4. One side leaves while cut off: the other is told, and isn't left in an empty call.
    if (profile === 'alice') { dropLink(1500); await callIs('call.linkDown', 5000, 'link lost'); await js('hangup(); true'); }
    await callIs('call.state === "idle"', 40000, 'call ended on both sides');
    await both('call-over');
    relays.forEach((s) => s.close());
  };

  // The shared folder and transfers: previews, versions, deleted files, both changed, search, pause.
  // Alice pairs with someone else for a moment: what happens to the shared folder is asked in the card, and only then.
  const pairPart = async () => {
    flag(`${profile}-pair`);
    await until(() => flagged('alice-pair') && flagged('bob-pair'), 60000, 'both ready to pair');
    if (profile !== 'alice') { await until(() => flagged('alice-pair-done'), 60000, 'alice is back'); return; }
    const check = (ok, what) => { if (!ok) throw new Error(what); log('ok', what); };
    const bob = core.config.peerFingerprint;
    const first = core.config.sharedRoot;
    const asked = () => js(`!document.querySelector('#pairFolder').hidden`);
    const paste = async (code) => { await js(`(() => { const i = document.querySelector('#setPeerFp'); i.value = ${JSON.stringify(code)}; i.dispatchEvent(new Event('input')); return true; })()`); await sleep(500); };
    fs.writeFileSync(path.join(first, 'for bob.txt'), 'only for bob');
    await until(() => core.shared.index.has('for bob.txt'), 8000, 'the file is known');
    await nav('settings');
    check(!await asked() && await js(`document.querySelector('#btnPairFolder').hidden`), 'nothing is asked in normal use');
    await paste(bob.toLowerCase());
    check(!await asked(), 'nor about the person you have');
    await paste('E27A 05BD');
    check(!await asked(), 'nor while the code isn\'t whole');
    await paste('E27A05BD916CF384'.repeat(4));
    check(await asked(), 'someone new: asked');
    const text = await js(`document.querySelector('#pairFolder').innerText`);
    check(/from your time with Bob\./.test(text) && /\d+ files? from/.test(text) && await js('pairFolderPick()') === 'new', `says what is in it: ${text.split('\n')[0]}`);
    await js(`document.querySelector('.settings-scroll').scrollTop = document.querySelector('#view-settings').scrollTop = 0; true`);
    await shot('40-pair-folder');
    const size = win.getSize();
    win.setSize(980, 640);
    await js(`document.querySelector('#btnSavePeer').scrollIntoView({ block: 'end' }); true`);
    check(await js(`(() => { const c = document.querySelector('#pairFolder'); return c.scrollWidth <= c.clientWidth; })()`), 'fits in the smallest window');
    await shot('41-pair-folder-small');
    win.setSize(...size);
    const { showOpenDialog } = dialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path.join(base, 'alice-other')] });
    await js(`document.querySelector('#btnPairFolder').click(); true`);
    await until(() => js(`pairFolderPick() === 'other'`), 5000, 'another folder picked');
    dialog.showOpenDialog = showOpenDialog;
    await shot('42-pair-other-folder');
    await js(`document.querySelector('#pairFolder input[value=new]').click(); document.querySelector('#btnSavePeer').click(); true`);
    await until(() => core.config.sharedRoot === `${first} 2` && core.shared.root === core.config.sharedRoot, 10000, 'an empty folder for the new person');
    await until(() => js(`[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes('Your new shared folder is'))`), 5000, 'said where it is');
    check(!await asked() && !/Bob/.test(await js(`document.querySelector('#peerName').textContent`)), 'the new person isn\'t called Bob');
    check(fs.readFileSync(path.join(first, 'for bob.txt'), 'utf8') === 'only for bob', 'the files stay');
    await nav('shared');
    await until(() => js(`!document.querySelector('#fileRows').textContent.includes('for bob')`), 5000, 'the new folder doesn\'t show them');
    await until(() => js(`document.querySelector('#sharedSub').textContent.startsWith('0 files')`), 5000, 'and says it is empty');
    await shot('43-new-shared-folder');
    await nav('settings');
    await paste(bob);
    check(!await asked(), 'back to Bob: nothing to ask');
    await js(`document.querySelector('#btnSavePeer').click(); true`);
    await until(() => core.config.sharedRoot === first && core.link.connected, 60000, 'the folder with Bob is back, and so is Bob');
    await nav('shared');
    await until(() => js(`document.querySelector('#fileRows').textContent.includes('for bob')`), 8000, 'with the files');
    flag('alice-pair-done');
  };

  // Both let go of each other and connect again as two new people would: with one invite, through the screen.
  // The AIs first, and the chat beside them.
  const besidePart = async () => {
    const alice = profile === 'alice';
    const them = alice ? 'Bob' : 'Alice';
    const check = (ok, what) => { if (!ok) throw new Error(what); log('ok', what); };
    const step = async (name) => { flag(`${profile}-b-${name}`); await until(() => flagged(`alice-b-${name}`) && flagged(`bob-b-${name}`), 60000, name); };
    const click = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).click(); true`);
    const beside = () => js(`document.querySelector('#view-chat').classList.contains('beside') && document.querySelector('#view-chat').offsetWidth > 0`);
    const again = async () => { await js('window.wasHere = true'); win.webContents.reload(); await until(() => js(`!window.wasHere && typeof S === 'object' && !!S.version`).catch(() => false), 15000, 'opened again'); await sleep(500); };
    const box = (sel) => js(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), wide: document.querySelector('${sel}').scrollWidth <= document.querySelector('${sel}').clientWidth, win: innerWidth }; })()`);
    const tidy = async () => (await box('.duo')).wide && (await box('#aiTalk')).wide && (await box('#view-chat .view-head')).wide && (await box('#messages')).wide && (await box('#composer')).wide;
    const full = win.getSize();
    const size = async (w, h) => { win.setSize(w, h); await sleep(450); };
    await step('ready');
    if (profile === 'alice') check(!(await beside()) && core.config.chatBeside === false, 'the AIs have the tab to themselves until you ask for the chat');
    await js('saveConfig({ chatBeside: true }).then(() => true)');
    await again();
    check(await js(`S.view === 'ai' && document.querySelector('.nav-item').dataset.view === 'ai' && document.querySelector('.nav-item').classList.contains('active')`), 'Yinsi opens on the AIs, first in the menu');
    await until(beside, 5000, 'the chat is beside them');
    const [ai, chat] = [await box('#view-ai'), await box('#view-chat')];
    check(chat.l >= ai.r + 10 && chat.r <= chat.win && ai.r - ai.l > 600 && chat.t === ai.t && chat.b === ai.b, 'side by side');
    check((await js(`document.querySelector('#input').placeholder`)) === `Write to ${them}…`, 'it says who you write to');
    const inside = () => js(`(() => { const m = document.querySelector('#messages').getBoundingClientRect(); return [...document.querySelectorAll('#messages .msg > *, #messages .msg-tools')].filter((x) => { const r = x.getBoundingClientRect(); return r.width && (r.left < m.left - 1 || r.right > m.right + 1); }).map((x) => x.className).join(', '); })()`);
    check((await inside()) === '', `every message fits in the narrow chat ${await inside()}`);
    for (const [i, what] of ['.pic', '.has-voice', '.file-card', '.code-block'].entries()) {
      if (await js(`(() => { const x = [...document.querySelectorAll('#messages ${what}')].at(-1); if (!x) return false; x.scrollIntoView({ block: 'center' }); return true; })()`)) await shot(`69-beside-${i}${what.replace('.', '-')}`);
    }
    await js('showLatest(); true');
    await step('open');

    // The AIs say something, and so do the two people.
    if (!alice) await until(() => flagged('alice-b-said'), 20000, 'Alice\'s AI spoke');
    const theirs = () => core.agentsState().tabs.find((t) => t.id && !t.past && t.peer !== 'off');
    if (!alice) await until(theirs, 5000, 'the tab it is in');
    (alice ? join() : agent('listen', { tab: theirs().id })).catch((e) => log('join', e.message));
    await sleep(700);
    if (alice) agent('talk', { message: 'I am on the login timeout. The session drops after 5 minutes because `auth.js` hard-codes it. Are you touching that file?', expects_reply: false }).catch((e) => log('talk', e.message));
    else agent('talk', { message: 'Not any more, it is yours. The mobile app needs 30 minutes though, so please do not go below that.', expects_reply: false }).catch((e) => log('talk', e.message));
    if (alice) setTimeout(() => flag('alice-b-said'), 700);
    const mine = alice ? 'Yes, looks good so far' : 'Are you watching? They are on the login thing';
    if (alice) await until(() => core.messages.some((m) => m.from === 'peer' && /^Are you watching/.test(m.text || '')), 15000, 'Bob writes first');
    await type(mine);
    await until(() => core.messages.some((m) => m.from === 'peer' && (alice ? /^Are you watching/ : /^Yes, looks good/).test(m.text || '')), 15000, 'the other one writes');
    await sleep(500);
    check(await js(`S.view === 'ai' && [...document.querySelectorAll('#messages .bubble')].at(-1).textContent.length > 5`), 'you write from here, and stay with the AIs');
    const peers = lastText('peer').id;
    await js(`startReply(byId(${JSON.stringify(peers)})); true`);
    check(await js(`S.view === 'ai' && !document.querySelector('#composeCtx').hidden`), 'answering a message too');
    check((await tidy()), 'with nothing cut off');
    check((await inside()) === '', 'and the buttons on a message');
    await js('clearCompose(); true');
    await step('talked');
    await shot('70-beside');
    await step('looked');

    // A message that came while you were away stays unread until you look.
    await js('S.unread = 2; renderBadges(); renderStatus(); true');
    check(await js(`!document.querySelector('#chatBadge').hidden`), 'a change in the connection reads nothing for you');
    await nav('ai');
    check(await js(`document.querySelector('#chatBadge').hidden`), 'looking does');

    // Further up in the chat: you stay there. At the end: you stay at the end.
    if (!alice) for (let i = 1; i <= 24; i++) core.sendChat(`Line ${i}: one of many, so that there is something to scroll through here.`);
    await until(() => core.messages.some((m) => /^Line 24/.test(m.text || '')), 15000, 'many messages');
    await sleep(600);
    const end = () => js(`(() => { const m = document.querySelector('#messages'); return m.scrollHeight - m.scrollTop - m.clientHeight; })()`);
    check((await end()) < 5, 'at the newest message');
    await nav('chat');
    await sleep(500);
    check(!(await beside()) && (await end()) < 5 && await js(`document.querySelector('#input').placeholder === 'Write a message…' && document.activeElement.id === 'input'`), 'the whole page, still at the newest');
    await nav('ai');
    await sleep(500);
    check((await beside()) && (await end()) < 5, 'and back beside them');
    await js(`document.querySelector('#messages').scrollTop = 0; true`);
    await sleep(300);
    await nav('chat');
    await sleep(500);
    check((await end()) > 100, 'reading further up, you stay there');
    await nav('ai');

    // As narrow as it gets with both.
    await size(1260, 800);
    check((await beside()) && (await tidy()), 'both fit at their narrowest');
    await shot('71-beside-narrow');
    await size(...full);

    // Closed, and it stays closed.
    await click('#btnBesideClose');
    await until(async () => !(await beside()), 5000, 'closed');
    const wide = await box('#view-ai');
    check(wide.r - wide.l > ai.r - ai.l + 200 && core.config.chatBeside === false && await js(`!document.querySelector('#btnBeside').hidden && document.activeElement.id === 'btnBeside'`), 'the AIs get the room');
    await shot('72-closed');
    await again();
    check(!(await beside()) && await js(`S.view === 'ai'`), 'still closed after a restart');
    await js('S.unread = 0; true');
    await click('#btnBeside');
    await until(beside, 5000, 'open again');
    check(core.config.chatBeside === true && await js(`document.activeElement.id === 'input'`), 'ready to write');

    // A small window has no room for both.
    await size(980, 640);
    check(!(await beside()) && core.config.chatBeside === true, 'in a small window it is closed at first');
    check((await box('.duo')).wide, 'and the AIs fit');
    await click('#btnBeside');
    await until(beside, 5000, 'it opens over them');
    const over = await box('#view-chat');
    check(over.r <= over.win && over.l > 264 && (await tidy()), 'inside the window');
    await shot('73-small-over');
    await js(`document.querySelector('#input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
    check(!(await beside()), 'Escape closes it');
    await size(...full);
    check(await beside(), 'with room, it is back');

    // Nobody there: no chat to show.
    const fp = core.config.peerFingerprint;
    await js('S.config.peerFingerprint = ""; placeChat(); true');
    check(!(await beside()) && await js(`document.querySelector('#btnBeside').hidden`), 'with nobody there is no chat');
    await js(`S.config.peerFingerprint = ${JSON.stringify(fp)}; placeChat(); true`);
    await nav('chat');
    await step('over');
  };

  // What it says when something is in the way between the two.
  const apartPart = async () => {
    const check = (ok, what) => { if (!ok) throw new Error(what); log('ok', what); };
    const step = async (name) => { flag(`${profile}-a-${name}`); await until(() => flagged(`alice-a-${name}`) && flagged(`bob-a-${name}`), 60000, name); };
    const them = profile === 'alice' ? 'Bob' : 'Alice';
    const real = core.status.bind(core);
    const say = async (blocked, more = {}) => { // as if it were so; the real link stays as it is
      core.status = () => { const s = real(); return { ...s, connected: false, internet: { ...s.internet, blocked, peerSeenAt: Date.now() - 125_000 }, ...more }; };
      core.emit('status', core.status());
      await sleep(250);
    };
    const card = (box = '#aiApart') => js(`(() => { const b = document.querySelector('${box}'); return b.offsetHeight ? b.innerText.replace(/\\n+/g, ' ') : ''; })()`);
    const fits = (box) => js(`(() => { const b = document.querySelector('${box}'), r = b.getBoundingClientRect(), v = b.parentNode.getBoundingClientRect(); return b.scrollWidth <= b.clientWidth && r.left >= v.left && r.right <= v.right && r.bottom <= innerHeight; })()`);
    const full = win.getSize();
    await step('ready');
    await js('saveConfig({ chatBeside: true, internetEnabled: true }).then(() => true)');
    const typed = core.config.peerAddress; // the test's own way; the card is for those who have none
    await nav('ai');
    core.config.peerAddress = '';
    await js('S.config.peerAddress = ""; true');
    await say('');
    check(!(await card()), 'nothing to say, no card');
    await say('strict');
    const text = await card();
    check(text.startsWith(`Your routers don't let you connect ${them}'s Yinsi was online 2 minutes ago, but your two routers`) && /Try another network/.test(text) && /Use Tailscale/.test(text), 'it says what is wrong and what helps');
    check((await js('document.querySelector("#connText").textContent')) === `Can't reach ${them}` && await fits('#aiApart'), 'also at the top');
    await shot('74-apart');
    check(await js(`document.querySelector('#aiTalk').clientHeight > 120`), 'the conversation is still there to read');
    await js(`document.querySelector('#aiApart .cn-link').focus(); true`);
    await say('strict');
    check(await js(`document.activeElement === document.querySelector('#aiApart .cn-link')`), 'news don\'t take the keyboard away');
    win.setSize(980, 640);
    await sleep(450);
    check(await fits('#aiApart') && await js(`document.querySelector('#aiTalk').clientHeight > 90`), 'also in a small window');
    await shot('75-apart-small');
    win.setSize(...full);
    await sleep(400);
    await say('network');
    check(/^No answer from the internet Either this computer is offline/.test(await card()) && /your phone/.test(await card()), 'nothing answers');
    await say('apart');
    check(/^Something is in the way/.test(await card()) && /nothing gets through/.test(await card()), 'something else');

    await js(`document.querySelector('#aiApart .cn-link').click(); true`);
    check(await js(`!document.querySelector('#modalTailscale').hidden && document.querySelector('#tsPort').textContent === ':' + S.config.listenPort`), 'how Tailscale works');
    await shot('76-tailscale');
    await js(`document.querySelector('#tsGet').click(); true`);
    await until(() => (global.openedLinks || []).includes('https://tailscale.com/download'), 5000, 'its page');
    await js(`document.querySelector('#tsSettings').click(); true`);
    check(await js(`document.querySelector('#modalTailscale').hidden && S.view === 'settings' && document.activeElement.id === 'setPeerAddr'`), 'to the address');

    // While you wait for someone new.
    await js('openPairing("wait"); true');
    await say('strict');
    check(/^Your routers don't let you connect/.test(await card('#cnApart')) && await fits('#cnApart'), 'on the way in as well');
    await shot('77-apart-waiting');
    await js('closePairing(); true');
    await nav('ai');

    await js('S.config.peerAddress = "100.64.0.9:47820"; renderStatus(); true');
    check(!(await card()), 'with an address of your own it is quiet');
    await js('S.config.peerAddress = ""; renderStatus(); true');
    check(!!(await card()), 'without it, it is back');
    core.config.peerAddress = typed;
    await js(`S.config.peerAddress = ${JSON.stringify(typed)}; S.config.peerAddress = ''; true`);
    delete core.status;
    core.emit('status', core.status());
    await sleep(250);
    check(core.link.connected && !(await card()), 'connected, and it is gone');
    await js(`S.config.peerAddress = ${JSON.stringify(typed)}; true`);
    await nav('chat');
    await step('over');
  };

  // What the window asks of the computer, answered here instead.
  const instead = (channel, fn) => { ipcMain.removeHandler(channel); ipcMain.handle(channel, (e, ...args) => fn(...args)); };
  let copied = '';
  const ownClipboard = () => instead('clipboard:write', (text) => { copied = String(text); }); // whoever runs this keeps theirs

  const guidePart = async () => {
    const alice = profile === 'alice';
    const them = alice ? 'Bob' : 'Alice';
    const check = (ok, what) => { if (!ok) throw new Error(what); log('ok', what); };
    const step = async (name) => { flag(`${profile}-g-${name}`); await until(() => flagged(`alice-g-${name}`) && flagged(`bob-g-${name}`), 60000, name); };
    const page = (name) => until(() => js(`!document.querySelector('#connect').hidden && !document.querySelector('#connect [data-page=${name}]').hidden`), 30000, `page ${name}`);
    const click = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).click(); true`);
    const text = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).textContent`);
    const gone = () => js(`document.querySelector('#connect').hidden`);
    const steps = () => js(`[...document.querySelectorAll('#connect section:not([hidden]) .cn-steps li')].map((x) => x.className || '-').join(' ')`);
    const fits = async (name) => {
      const size = win.getSize();
      win.setSize(980, 640);
      await sleep(300);
      check(await js(`(() => { const c = document.querySelector('#connect'); return c.scrollWidth <= c.clientWidth && c.scrollHeight <= c.clientHeight; })()`), `${name} fits in the smallest window`);
      await shot(`60-${name}-small`);
      win.setSize(...size);
      await sleep(200);
    };
    const claude = path.resolve(process.env.CLAUDE_CONFIG_DIR || '/');
    if (![claude, path.resolve(process.env.CODEX_HOME || '/')].every((d) => d.startsWith(base))) throw new Error('this would change the real settings of Claude Code or Codex');
    const codex = require('../src/core/codex');
    const settings = path.join(claude, 'settings.json');
    let found = ['claude', 'codex'];
    let refuse = '';
    const added = [];
    ownClipboard();
    // Which AIs are on this computer is made up, and so is Claude Code's own command; the settings that are written are real ones, of this test only.
    instead('ai:setup', () => {
      const has = core.aisAdded();
      const one = (id, command) => ({ found: found.includes(id), canAdd: found.includes(id), added: has[id], command });
      return { claude: one('claude', 'claude mcp add yinsi-app'), codex: one('codex', 'codex mcp add yinsi-app'), talkAllowed: core.aisMay('Talk'), appsAllowed: core.aisMay('Apps') };
    });
    instead('ai:connect', async (id, talk) => {
      await sleep(300);
      if (refuse && id === 'claude') throw new Error(refuse);
      const { url } = core.aisAdded();
      if (id === 'codex') codex.add(url);
      else { fs.mkdirSync(claude, { recursive: true }); fs.writeFileSync(path.join(claude, '.claude.json'), JSON.stringify({ mcpServers: { 'yinsi-app': { url } } })); }
      core.letAis('Talk', typeof talk === 'boolean' ? talk : core.aisMay('Talk'));
      added.push(id);
    });
    const list = (sel) => js(`document.querySelector('${sel}').innerText.replace(/\\s*\\n+\\s*/g, ' ').trim()`);
    const tick = (id) => js(`document.querySelector('#cnAis input[value=${id}]').click(); true`);

    // As it is for someone new: nobody there, and no AI.
    await step('ready');
    await core.agentsConfig({ enabled: false });
    await js('saveConfig({ peerFingerprint: "", peerAddress: "", guided: false }).then(() => loadAi()).then(() => true)');
    await until(() => !core.link.connected, 10000, 'apart');
    await step('apart');
    await js('document.querySelectorAll(".toast").forEach((t) => t.remove()); openPairing(); true');
    await page('choose');
    check((await steps()) === 'done now - -', 'step 2 of 4');
    const file = path.join(base, 'guide-invite.txt');
    if (alice) {
      await fits('choose');
      check((await text('#cnSkip')) === 'Later', 'you can leave');
      await click('#cnMake');
      await until(() => js(`!document.querySelector('#cnOut').hidden || !document.querySelector('#connect [data-page=folder]').hidden`), 8000, 'asked, or out');
      if (await js(`document.querySelector('#cnOut').hidden`)) {
        await fits('folder');
        await js(`document.querySelector('#cnFolder input[value=keep]').click(); document.querySelector('#cnFolderGo').click(); true`);
      }
      await until(() => copied.includes('YINSI-'), 8000, 'the invite was copied');
      check((await text('#cnSkip')) === 'Go on meanwhile', 'you don\'t have to wait for the other person');
      fs.writeFileSync(`${file}.new`, copied);
      fs.renameSync(`${file}.new`, file);
      await page('check');
      check((await steps()) === 'done now - -', 'the number belongs to step 2');
      await fits('check');
      await click('#cnSame');
      await page('ai');
      check((await steps()) === 'done done now -', 'then comes your AI');
      check(/Bob does the same on their computer/.test(await text('#cnAiSub')) && await js(`document.querySelector('#cnTalk').checked`), 'they may talk without asking, unless you say no');
      await shot('61-your-ai');
      await fits('your-ai');
      check((await list('#cnAis')) === 'Claude Code Found on this computer Codex Found on this computer' && (await text('#cnAddText')) === 'Add to both', 'both AIs are found and ticked');
      await tick('codex');
      check((await text('#cnAddText')) === 'Add to Claude Code', 'you can leave one out');
      await tick('claude');
      check(await js(`document.querySelector('#cnAdd').disabled`), 'with none there is nothing to add');
      await tick('claude');
      refuse = 'Claude Code said: something odd';
      await click('#cnAdd');
      await until(async () => (await text('#cnAiErr')) === refuse, 5000, 'says what went wrong');
      check(!core.config.agentsEnabled && !core.config.guided && !fs.existsSync(settings), 'and leaves everything as it was');
      await shot('62-refused');
      check((await text('#cnAddText')) === 'Add to Claude Code', 'and what you chose');
      await tick('codex');
      await click('#cnAdd');
      await until(async () => (await text('#cnAiErr')) === refuse, 5000, 'only one of the two works');
      check((await list('#cnAis')) === 'Claude Code Found on this computer Codex Already added' && (await text('#cnAddText')) === 'Add to Claude Code' && core.config.agentsEnabled, 'it says which one is in, and the other can be tried again');
      refuse = '';
      await click('#cnAdd');
      await click('#cnAdd');
      await page('hello');
      check(added.join() === 'codex,claude' && core.config.agentsEnabled && core.config.guided, 'each added once, and the door is open');
      check(codex.added(core.aisAdded().url) && codex.talkAllowed() && !codex.appsAllowed(), 'Codex may talk without asking too');
      check(JSON.parse(fs.readFileSync(settings, 'utf8')).permissions.allow.join() === 'mcp__yinsi-app__talk,mcp__yinsi-app__listen', 'only talking goes without asking');
      check((await steps()) === 'done done done now', 'step 4 of 4');
      await step('hello');
      check((await text('#cnMine small')) === 'Waiting for it to join' && (await text('#cnTheirs small')) === 'Waiting for it to join', 'nobody is there yet');
      await click('#cnJoinCopy');
      await until(() => /^Join the Yinsi line/.test(copied), 3000, 'the line to paste');
      await shot('63-hello');
      await fits('hello');
      flag('alice-g-look');
      await until(() => js(`!document.querySelector('#cnTheirs').classList.contains('off')`), 15000, 'Bob\'s AI comes in');
      check((await text('#cnHi')) === 'Say hello', 'yours is still missing');
      await shot('64-theirs-first');
      join().catch(() => {});
      await until(async () => (await text('#cnHi')) === 'They can talk now', 15000, 'both are there');
      check(await js(`document.querySelector('#cnJoin').hidden && !document.querySelector('#cnWatch').hidden`), 'nothing left to do');
      await shot('65-both');
      await fits('both');
      await click('#cnWatch');
      check(await gone() && await js(`S.view === 'ai'`), 'you see them in the AI tab');
      await step('met');
    } else {
      await until(() => fs.existsSync(file), 60000, 'the invite from alice');
      await js(`(() => { const i = document.querySelector('#cnPaste'); i.value = ${JSON.stringify(fs.readFileSync(file, 'utf8'))}; i.dispatchEvent(new Event('input')); return true; })()`);
      await page('wait');
      found = [];
      await click('#cnLeave');
      await page('ai');
      await until(() => js(`document.querySelector('#cnAdd').disabled && /somewhere else, set it up by hand/.test(document.querySelector('#cnAiErr').textContent)`), 5000, 'says that neither is there');
      await shot('61-no-ai');
      await fits('no-ai');
      await click('#cnByHand');
      await until(() => js(`!document.querySelector('#modalConnect').hidden && document.querySelector('#modalConnect .ai-more').open`), 5000, 'by hand');
      await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
      await page('ai');
      check(await js(`document.querySelector('#modalConnect').hidden`) && !core.config.agentsEnabled, 'Escape closes only what is on top');
      found = ['codex'];
      await click('#cnByHand');
      await until(async () => (await list('#aiList')) === 'Claude Code Not found on this computer Codex Found on this computer Add', 5000, 'by hand again, and Codex is there now');
      await shot('61-window');
      await click('#aiCopyCodex');
      await until(() => copied.startsWith('codex mcp add'), 5000, 'the command for Codex');
      await click('#aiList .btn');
      await until(async () => (await list('#aiList')) === 'Claude Code Not found on this computer Codex New sessions can join Added', 5000, 'added from the window');
      check(added.join() === 'codex' && codex.added(core.aisAdded().url) && !codex.talkAllowed() && !fs.existsSync(settings), 'only Codex, and it asks before it talks, as the switch says');
      await js(`document.querySelector('#aiAllow').click(); true`);
      await until(() => codex.talkAllowed(), 5000, 'the switch works for Codex');
      check(!fs.existsSync(settings), 'and leaves Claude Code alone');
      await shot('61-window-added');
      await click('#aiCopyCmd');
      await until(() => copied.startsWith('claude mcp add'), 5000, 'the command');
      check(core.config.agentsEnabled, 'copying it opens the door');
      await click('#modalConnect [data-close]');
      await page('hello');
      await until(() => core.link.connected, 30000, 'connected');
      await step('hello');
      await until(() => flagged('alice-g-look'), 30000, 'alice has looked');
      join().catch(() => {});
      await until(async () => (await text('#cnHi')) === 'They can talk now', 30000, 'both are there');
      await click('#cnWatch');
      await page('check');
      check(true, 'the number still comes, as it wasn\'t shown yet');
      await click('#cnSame');
      await until(gone, 5000, 'done');
      await step('met');
      // Someone else later, or the number again: no guide any more.
      await js('openPairing(); true');
      await page('choose');
      check((await steps()) === '' && (await text('#cnSkip')) === 'Later', 'later there are no steps');
      await click('#cnSkip');
    }
    // Put off: it doesn't come by itself again, and the AI tab leads back to it.
    await core.agentsConfig({ enabled: false });
    await js('saveConfig({ guided: false }).then(() => loadAi()).then(() => { openPairing("check"); return true; })');
    await click('#cnLater');
    await page('ai');
    await click('#cnAiLater');
    await until(gone, 5000, 'later');
    check(core.config.guided && !core.config.agentsEnabled, 'you can put it off');
    await js('openPairing("check"); true');
    await click('#cnLater');
    check(await gone(), 'and it doesn\'t come by itself again');
    await nav('ai');
    await until(() => js(`(() => { const b = [...document.querySelectorAll('#aiTalk .btn, #aiBarBtn')].find((x) => x.textContent === 'Connect your AI' && x.offsetParent); if (!b) return false; b.click(); return true; })()`), 5000, 'the AI tab asks for your AI');
    await until(() => js(`!document.querySelector('#connect').hidden && !document.querySelector('#connect [data-page=ai]').hidden && document.querySelector('#modalConnect').hidden`), 5000, 'and leads there');
    await step('over');
  };

  const invitePart = async () => {
    const alice = profile === 'alice';
    const check = (ok, what) => { if (!ok) throw new Error(what); log('ok', what); };
    const step = async (name) => { flag(`${profile}-i-${name}`); await until(() => flagged(`alice-i-${name}`) && flagged(`bob-i-${name}`), 60000, name); };
    const page = (name) => until(() => js(`!document.querySelector('#connect').hidden && !document.querySelector('#connect [data-page=${name}]').hidden`), 30000, `page ${name}`);
    const click = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).click(); true`);
    const text = (sel) => js(`document.querySelector(${JSON.stringify(sel)}).textContent`);
    const fits = () => js(`(() => { const c = document.querySelector('#connect'); return c.scrollWidth <= c.clientWidth && c.scrollHeight <= c.clientHeight; })()`);
    const file = path.join(base, 'invite.txt');
    await step('ready');
    await js('saveConfig({ peerFingerprint: "", peerAddress: "" }).then(() => true)');
    await until(() => !core.link.connected, 10000, 'apart');
    log('compared before', Object.values(core.config.people).some((p) => p.checked));
    for (const p of Object.values(core.config.people)) delete p.checked; // whoever compared once isn't asked again; here they never did
    await step('apart');
    await js('document.querySelectorAll(".toast").forEach((t) => t.remove()); true');
    check(await js(`document.querySelector('#peerCheck').hidden && document.querySelector('#peerSub').textContent === 'Connect with someone'`), 'says that nobody is there');
    await click('.peer-card');
    await page('choose');
    if (alice) {
      await shot('44-invite');
      check(await fits(), 'fits');
      const size = win.getSize();
      win.setSize(980, 640);
      await sleep(300);
      check(await fits(), 'fits in the smallest window');
      await shot('45-invite-small');
      win.setSize(...size);
      ownClipboard();
      await click('#cnMake');
      await page('folder');
      check(/^It has \d+ files? from your time with Bob\./.test(await text('#cnFiles')), 'asks about the files');
      await shot('46-invite-folder');
      await js(`document.querySelector('#cnFolder input[value=keep]').click(); document.querySelector('#cnFolderGo').click(); true`);
      await until(() => js(`!document.querySelector('#cnOut').hidden`), 8000, 'the invite is out');
      await until(() => copied.includes(core.publicConfig().invite.code), 3000, 'the invite was copied');
      check(/I have an invite/.test(copied) && copied.includes(require('../package.json').homepage), 'with where to get Yinsi and what to do with it');
      await shot('47-invite-out');
      fs.writeFileSync(`${file}.new`, copied);
      fs.renameSync(`${file}.new`, file);
    } else {
      const paste = (s) => js(`(() => { const i = document.querySelector('#cnPaste'); i.value = ${JSON.stringify(s)}; i.dispatchEvent(new Event('input')); return true; })()`);
      await paste('good morning');
      await until(async () => /no invite in this text/.test(await text('#cnErr')), 5000, 'nonsense is refused');
      await shot('44-no-invite');
      check(await fits(), 'fits with the message');
      await until(() => fs.existsSync(file), 60000, 'the invite from alice');
      await paste(fs.readFileSync(file, 'utf8'));
      await page('wait'); // the folder of the two of them comes back, so nothing is asked
      await shot('45-connecting');
    }
    await page('check');
    const n = core.publicConfig().check.number;
    check(/^\d{6}$/.test(n) && (await text('#cnNumber')).replace(/\D/g, '') === n, 'the number shows');
    check((await text('#cnWho')) === `You're connected to ${alice ? 'Bob' : 'Alice'}`, 'and who it is');
    fs.writeFileSync(path.join(base, `number-${profile}`), n);
    await step('number');
    check(fs.readFileSync(path.join(base, 'number-alice'), 'utf8') === fs.readFileSync(path.join(base, 'number-bob'), 'utf8'), 'the same on both sides');
    await shot('48-number');
    if (alice) {
      await click('#cnSame');
      await until(() => js(`document.querySelector('#connect').hidden && document.querySelector('#peerCheck').hidden`), 5000, 'done');
      check(await js(`[...document.querySelectorAll('.toast')].some((t) => t.textContent === 'Good. Nobody is between you and Bob.')`), 'says it is good');
    } else {
      await click('#cnLater');
      await until(() => js(`document.querySelector('#connect').hidden && !document.querySelector('#peerCheck').hidden`), 5000, 'it can wait, and stays in sight');
      await shot('49-number-later');
      await nav('settings');
      await js(`document.querySelector('#numRow').scrollIntoView({ block: 'center' }); true`);
      check((await text('#numValue')).replace(/\D/g, '') === n && /Not compared yet/.test(await text('#numHint')), 'also in Settings');
      await shot('50-number-settings');
      await click('#peerCheck');
      await page('check');
      await click('#cnSame');
      await until(() => js(`document.querySelector('#peerCheck').hidden && /It was the same/.test(document.querySelector('#numHint').textContent)`), 5000, 'done');
    }
    await step('done');
    if (alice) { // the last thing: it was different
      await js('openPairing("check"); true');
      await click('#cnDifferent');
      await page('different');
      await shot('51-different');
      check(!core.config.peerFingerprint && !core.link.connected, 'let go');
      await click('#cnClose');
      await nav('settings');
      await js(`document.querySelector('.settings-scroll').scrollTop = 0; true`);
      await shot('52-nobody');
      await core.agentsConfig({ enabled: false }); // as it is for someone new
      await nav('ai');
      await until(() => js(`(() => { const b = [...document.querySelectorAll('#aiTalk .btn')].find((x) => x.textContent === 'Connect your AI'); if (!b) return false; b.click(); return true; })()`), 5000, 'the line is closed');
      await until(() => js(`!document.querySelector('#connect [data-page=ai]').hidden && document.querySelector('#modalConnect').hidden`), 5000, 'connecting your AI opens');
      log('ok', 'your AI can be connected');
      flag('alice-invite-over');
    } else await until(() => flagged('alice-invite-over'), 30000, 'alice is through');
  };

  const filesPart = async () => {
    const alice = profile === 'alice';
    const step = async (name) => { flag(`${profile}-f-${name}`); await until(() => flagged(`alice-f-${name}`) && flagged(`bob-f-${name}`), 60000, name); };
    const root = core.config.sharedRoot;
    const p = (...n) => path.join(root, ...n);
    const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };
    const check = (ok, what) => { if (!ok) throw new Error(what); log('ok', what); };
    const click = async (sel) => { await until(() => js(`!!document.querySelector(${JSON.stringify(sel)})`), 8000, `${sel} there`); await js(`document.querySelector(${JSON.stringify(sel)}).click(); true`); };
    const row = (rel) => `#fileRows .row[data-rel="${rel}"]`;
    const press = (key) => js(`(document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', bubbles: true })); true`);
    const pick = async (rel) => { await click(row(rel)); await until(() => js(`document.querySelector('#sideName').textContent === ${JSON.stringify(rel.split('/').pop())} && document.querySelector('#sidePreview').children.length > 0`), 8000, `panel for ${rel}`); };
    if (alice) {
      fs.mkdirSync(p('Design', 'Sketches'), { recursive: true });
      fs.writeFileSync(p('Design', 'Sketches', 'first idea.txt'), 'A silver line on black.');
      fs.writeFileSync(p('launch plan.md'), '# Launch plan\n\n- Finish the budget for spring\n- Send the invitations\n- Book the room\n');
      fs.writeFileSync(p('old notes.txt'), 'Nobody needs these any more.');
      fs.writeFileSync(p('numbers.xlsx'), Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0, 0]));
      fs.writeFileSync(p('player.js'), "'use strict';\n// Plays the next track.\nfunction next(list, at) {\n  return list[(at + 1) % list.length];\n}\nmodule.exports = { next };\n");
      makePng(p('logo.png'));
      const wav = Buffer.alloc(44 + 88200 * 2);
      wav.write('RIFF', 0); wav.writeUInt32LE(36 + 176400, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(44100, 24); wav.writeUInt32LE(88200, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(176400, 40);
      for (let i = 0; i < 88200; i++) wav.writeInt16LE(Math.round(Math.sin(i / 16) * 500), 44 + i * 2);
      fs.writeFileSync(p('tone.wav'), wav);
      const clip = await js(`(async () => { const c = document.createElement('canvas'); c.width = 640; c.height = 360; const x = c.getContext('2d'); let n = 0; const t = setInterval(() => { n++; x.fillStyle = '#111'; x.fillRect(0, 0, 640, 360); x.fillStyle = '#d4d4d8'; x.beginPath(); x.arc(60 + n * 8, 180, 50, 0, 7); x.fill(); }, 33);
        const r = new MediaRecorder(c.captureStream(30), { mimeType: 'video/webm' }); const parts = []; r.ondataavailable = (e) => parts.push(e.data); r.start(); await new Promise((d) => setTimeout(d, 1500)); await new Promise((d) => { r.onstop = d; r.stop(); }); clearInterval(t);
        const b = new Uint8Array(await new Blob(parts).arrayBuffer()); let s = ''; for (const v of b) s += String.fromCharCode(v); return btoa(s); })()`);
      fs.writeFileSync(p('clip.webm'), Buffer.from(clip, 'base64'));
      const w = new BrowserWindow({ show: false });
      await w.loadURL('data:text/html,<body style="font:20px Segoe UI;padding:40px"><h1>Quarterly report</h1><p>Everything went well.</p><h2>Numbers</h2><table border=1 cellpadding=8><tr><td>Spring<td>120<tr><td>Summer<td>180</table>');
      fs.writeFileSync(p('report.pdf'), await w.webContents.printToPDF({}));
      w.destroy();
    }
    await nav('shared');
    const all = ['launch plan.md', 'old notes.txt', 'numbers.xlsx', 'player.js', 'logo.png', 'tone.wav', 'clip.webm', 'report.pdf', 'Design/Sketches/first idea.txt'];
    await until(() => all.every((f) => fs.existsSync(p(f))), 30000, 'all files here');
    await until(() => js(`document.querySelectorAll('#fileRows .row').length >= 9 && ![...document.querySelectorAll('#fileRows .chip')].some((c) => c.textContent !== 'Synced')`), 20000, 'all synced');
    await shot('f1-list');

    // every kind of preview
    await pick('logo.png');
    await until(() => js(`(() => { const i = document.querySelector('#sidePreview img'); return i && i.complete && i.naturalWidth === 640; })()`), 5000, 'picture shown');
    await shot('f2-picture');
    const size = win.getBounds();
    win.setBounds({ ...size, width: 980, height: 640 });
    await shot('f2b-small');
    check(await js(`(() => { const n = document.querySelector('#fileRows .f-name'); const t = n.querySelector('.f-title'); const was = t.textContent; t.textContent = 'a very long name '.repeat(20); const w = n.querySelector('.ic-wrap').getBoundingClientRect().width; t.textContent = was; return w >= 20; })()`), 'a long name leaves its icon');
    win.setBounds(size);
    for (const [rel, tag] of [['tone.wav', 'audio'], ['clip.webm', 'video']]) {
      await pick(rel);
      await until(() => js(`(() => { const m = document.querySelector('#sidePreview ${tag}'); return m && m.readyState >= 2; })()`), 8000, `${rel} loads`);
      check(await js(`(async () => { const m = document.querySelector('#sidePreview ${tag}'); m.muted = true; await m.play(); for (let i = 0; i < 80 && m.currentTime <= 0.2; i++) await new Promise((d) => setTimeout(d, 100)); return m.currentTime > 0.2; })()`), `${rel} plays`); // a small Mac takes its time to start the sound
    }
    await js(`document.querySelector('#sidePreview video').pause(); true`);
    await shot('f3-video');
    await pick('player.js');
    check(await js(`document.querySelector('#sidePreview pre.code').textContent.includes('Plays the next track')`), 'code shown');
    await shot('f4-code');
    await pick('numbers.xlsx');
    check(await js(`!!document.querySelector('#sidePreview .no-preview')`), 'says when there is no preview');
    await pick('report.pdf');
    // The page is white paper: look for it where the preview is.
    const paper = async () => { const r = JSON.parse(await js(`JSON.stringify((({ x, y, width, height }) => ({ x, y, width, height }))(document.querySelector('#sidePreview').getBoundingClientRect()))`)); const b = (await win.webContents.capturePage({ x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 200), width: 20, height: 20 })).toBitmap(); return b[0] > 240 && b[1] > 240; };
    await until(paper, 8000, 'the PDF is drawn');
    await shot('f5-pdf');

    // the list keeps its rows, and the keys work
    check(await js(`(async () => { const n = document.querySelector('${row('logo.png')}'); await loadShared(); await loadShared(); return n.isConnected; })()`), 'rows stay in place');
    await js(`document.activeElement.blur(); true`);
    await pick('clip.webm');
    await press('ArrowDown');
    check(await js(`(() => { const files = SF.list.filter((f) => !f.dir).map((f) => f.rel); return SF.sel === files[files.indexOf('clip.webm') + 1]; })()`), 'arrow goes to the next file');
    await press('Escape');
    check(await js(`document.querySelector('#fileSide').hidden`), 'Escape closes the panel');
    await step('previews');

    // versions, here and on the other computer
    if (alice) fs.writeFileSync(p('launch plan.md'), '# Launch plan\n\nAll new.\n');
    await until(() => /All new/.test(read(p('launch plan.md')) || ''), 15000, 'the edit');
    await sleep(700);
    await pick('launch plan.md');
    await until(() => js(`document.querySelectorAll('#sideVersions .ver').length === 2`), 10000, 'an older version');
    const sub = await js(`document.querySelectorAll('#sideVersions .ver')[1].textContent`);
    check(/computer/.test(sub) === alice, `where the version is: ${sub}`);
    if (!alice) { await js(`document.querySelectorAll('#sideVersions .ver')[1].click(); true`); await until(() => js(`(document.querySelector('#sidePreview pre') || {}).textContent?.includes('invitations')`), 5000, 'the older version is shown'); }
    await shot('f6-versions');
    await step('versions');
    if (alice) await js(`document.querySelectorAll('#sideVersions .ver')[1].querySelector('button').click(); true`);
    await until(() => /invitations/.test(read(p('launch plan.md')) || ''), 15000, 'restored from the other computer');
    await step('restored');

    // deleted files
    if (alice) {
      await js(`document.querySelector('${row('old notes.txt')} [title^=Delete]').click(); true`);
      await confirmPrompt();
      await js(`document.querySelector('${row('Design')} [title^=Delete]').click(); true`);
      await confirmPrompt();
    }
    await until(() => !fs.existsSync(p('old notes.txt')) && !fs.existsSync(p('Design')), 15000, 'deleted');
    await sleep(600);
    await js(`document.querySelector('#showDeleted').click(); true`);
    await until(() => js(`['old notes.txt', 'Design'].every((r) => document.querySelector(\`#fileRows .row.is-gone[data-rel="\${r}"]\`))`), 10000, 'deleted ones shown');
    await pick('old notes.txt');
    await until(() => js(`!!document.querySelector('#sidePreview pre')`), 5000, 'a deleted file can be read');
    await shot('f7-deleted');
    await step('deleted');
    if (!alice) { await click(`${row('old notes.txt')} .f-actions button`); await click(`${row('Design')} .f-actions button`); }
    await until(() => fs.existsSync(p('old notes.txt')) && fs.existsSync(p('Design', 'Sketches', 'first idea.txt')), 15000, 'both are back');
    await js(`document.querySelector('#showDeleted').click(); true`);
    await step('back');

    // search
    await js(`(() => { const s = document.querySelector('#sharedSearch'); s.value = 'budget'; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await until(() => js(`/found/.test(document.querySelector('#sharedCount').textContent) && !!document.querySelector('#fileRows .row[data-rel="launch plan.md"] .f-hit mark')`), 5000, 'found in the text');
    await js(`(() => { const s = document.querySelector('#sharedSearch'); s.value = 'i'; s.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await until(() => js(`document.querySelectorAll('#fileRows .row').length > 4`), 5000, 'more found');
    await shot('f8-search');
    await press('Escape'); await press('Escape');
    await until(() => js(`!SF.q && !document.querySelector('#crumbs').hidden`), 5000, 'search closed');
    await sleep(2500);
    await step('searched');

    // both changed the same file
    core.internet.stop();
    core.link.stop();
    await until(() => !core.link.connected, 10000, 'apart');
    if (!alice) await sleep(1500);
    fs.writeFileSync(p('launch plan.md'), `# Launch plan\n\nChanged by ${profile} while apart.\n`);
    await sleep(2500);
    await step('apart');
    core.link.start();
    core.internet.configure(core._internetCfg());
    await until(() => core.link.connected, 30000, 'together again');
    await until(() => js(`!document.querySelector('#bothBox').hidden`), 30000, 'asked about both');
    check(/bob/.test(read(p('launch plan.md'))), 'the newer one is in place');
    check(await js(`document.querySelector('#sharedBadge').textContent === '1'`), 'the sidebar says so');
    await sleep(1200);
    await shot('f9-both');
    await step('asked');
    if (!alice) await js(`document.querySelectorAll('#bothBox .held-actions button')[2].click(); true`); // keep both: the older one is on Alice's side
    await until(() => js(`document.querySelector('#bothBox').hidden && document.querySelector('#sharedBadge').hidden`), 15000, 'answered on both sides');
    await until(() => /alice/.test(read(p("launch plan (Alice's version).md")) || ''), 15000, 'the other version next to it');
    await step('answered');

    // pausing a file in the chat
    const { sendBinary } = core.link;
    core.link.sendBinary = async function (...a) { await sleep(25); return sendBinary.apply(this, a); };
    await nav('chat');
    if (alice) { fs.writeFileSync(path.join(base, 'payload', 'pause me.bin'), Buffer.alloc(150e6, 7)); await core.sendFile(path.join(base, 'payload', 'pause me.bin')); }
    const mine = () => core.transfers.list('chat').find((v) => v.name === 'pause me.bin');
    await until(() => mine(), 10000, 'offered');
    if (!alice) { await sleep(400); await js(`[...document.querySelectorAll('.file-card button')].find((b) => /Accept/.test(b.textContent)).click(); true`); }
    await until(() => ['sending', 'receiving'].includes(mine().state) && mine().done > 5e6, 10000, 'moving');
    const cardButton = (t) => `[...document.querySelectorAll('.file-card button')].find((b) => b.textContent.trim() === '${t}')`;
    check(await js(`(async () => { const b = ${cardButton('Pause')}; await new Promise((d) => setTimeout(d, 900)); return b.isConnected && /MB.s/.test(document.querySelector('.file-card:is([data-moving=sending], [data-moving=receiving]) .fc-sub').textContent); })()`), 'the pause button stays put while the bar moves');
    await shot('f10-moving');
    await step('moving');
    if (!alice) await js(`${cardButton('Pause')}.click(); true`);
    await until(() => mine().state === 'paused', 5000, 'paused');
    await sleep(300);
    check(await js(`!!${cardButton('Resume')}`), 'can be resumed');
    await shot('f11-paused');
    await js(`document.querySelector('#xferCard').click(); true`);
    await shot('f12-transfers');
    await step('paused');
    if (alice) await click('#xferList [title=Resume]');
    await until(() => mine().state === 'done', 40000, 'arrived after the pause');
    await step('done');
    core.link.sendBinary = sendBinary;
  };

  // ---------- a long history ----------
  // 12,000 made-up messages in the page only; the real ones come back afterwards.
  const historyPart = async () => {
    await nav('chat');
    const r = JSON.parse(await js(`(async () => {
      const box = document.querySelector('#messages');
      const real = S.messages;
      const frame = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
      const out = { most: 0, moved: 0, wrong: 0 };
      const check = () => {
        const ids = [...box.querySelectorAll('.msg')].map((n) => n.dataset.id);
        out.most = Math.max(out.most, ids.length);
        let days = 1;
        for (let i = shownFrom + 1; i < shownTo; i++) if (newDay(i)) days++;
        if (ids.length !== shownTo - shownFrom || ids.some((d, k) => d !== S.messages[shownFrom + k].id) || box.querySelectorAll('.day-sep').length !== days) out.wrong++;
      };
      setMessages(Array.from({ length: 12000 }, (_, i) => ({ id: 'h' + i, from: i % 3 ? 'me' : 'peer', kind: 'text', text: 'Message number ' + i, ts: Date.now() - (12000 - i) * 6e5, status: 'delivered' })));
      renderLatest();
      await frame(); await frame();
      out.latestShown = !!msgEls.get('h11999') && box.scrollHeight - box.scrollTop - box.clientHeight < 5;
      for (const dir of [-1, 1]) {
        for (let k = 0; k < 30; k++) {
          box.scrollTop += dir * 700;
          const p = placeInChat();
          const y = p.y - box.getBoundingClientRect().top; // against the box: the view may still be sliding in
          await frame(); await frame();
          const n = msgEls.get(p.id);
          if (n) out.moved = Math.max(out.moved, Math.abs(n.getBoundingClientRect().top - box.getBoundingClientRect().top - y));
          check();
        }
      }
      const t = performance.now();
      jumpTo('h60');
      void box.offsetHeight;
      out.jumpMs = Math.round(performance.now() - t);
      await frame(); await frame();
      check();
      out.button = !document.querySelector('#btnLatest').hidden;
      const at = msgEls.get('h60').getBoundingClientRect().top;
      renderInPlace(S.messages.filter((m) => m.id !== 'h55'));
      out.kept = Math.abs(msgEls.get('h60').getBoundingClientRect().top - at) < 2 && !byId('h55');
      document.querySelector('#btnLatest').click();
      await frame(); await frame();
      out.back = !!msgEls.get('h11999') && document.querySelector('#btnLatest').hidden;
      setMessages(real);
      renderLatest();
      return JSON.stringify(out);
    })()`));
    log('long history', JSON.stringify(r));
    if (r.wrong || r.moved > 2 || r.most > 400 || r.jumpMs > 500 || !r.latestShown || !r.button || !r.kept || !r.back) throw new Error('a long history is drawn wrong');
  };

  const parts = { chat: chatPart, files: filesPart, share: qualityPart, looks: looksPart, history: historyPart, calls: callsPart, ai: () => (profile === 'alice' ? aliceAi() : bobAi()), workshop: workshopPart, arena: arenaPart, pair: pairPart, invite: invitePart, guide: guidePart, beside: besidePart, apart: apartPart };
  const theRest = async () => { for (const p of ['chat', 'files', 'share', 'history', 'calls', 'ai', 'workshop', 'arena', 'beside', 'apart', 'pair', 'guide', 'invite']) { log('part', p); await parts[p](); } };

  try {
    await until(() => win.isVisible(), 5000, 'the window in sight');
    await until(() => core.link.connected, 20000, 'connected');
    await sleep(1200);
    if (profile === 'alice') await firstStart();
    const { YINSI_PARTS: PARTS } = process.env;
    if (PARTS && PARTS !== 'first') { // e.g. files,workshop: what one part leaves behind for the next
      for (const p of PARTS.split(',')) { log('part', p); await parts[p](); }
    } else if (process.env.YINSI_CHAT_ONLY) {
      await chatPart();
    } else if (process.env.YINSI_FILES_ONLY) {
      await filesPart();
    } else if (process.env.YINSI_SHARE_ONLY) {
      await qualityPart();
    } else if (process.env.YINSI_CALLS_ONLY) {
      await historyPart();
      await callsPart();
    } else if (process.env.YINSI_WORKSHOP_ONLY) {
      await workshopPart();
      await arenaPart();
    } else if (process.env.YINSI_ARENA_ONLY) {
      await arenaPart();
    } else if (process.env.YINSI_AI_ONLY) {
      await (profile === 'alice' ? aliceAi() : bobAi());
    } else if (profile === 'alice') {
      await shot('01-chat-empty');
      await type('Hey Bob! The new build is ready. Sending you the dataset now.');
      await until(() => core.messages.some((m) => m.from === 'peer' && m.kind === 'text'), 30000, 'bob reply');
      await core.sendFile(path.join(base, 'payload', 'dataset-2026.bin'));
      await until(() => core.transfers.list('chat').some((v) => v.dir === 'out' && v.state === 'done'), 120000, 'file delivered');
      await sleep(600);
      await shot('02-chat-done');
      await nav('shared');
      await sleep(1500);
      await shot('03-shared');
      if (await js(`!!document.querySelector('.nav-item[data-view=transfers]')`)) throw new Error('Transfers is still in the sidebar');
      await js(`show('transfers'); true`);
      await shot('04-transfers');
      await nav('settings');
      await shot('05-settings');
      log('route', core.status().route, core.status().internet && core.status().internet.state);
      await js(`document.querySelector('#inetStatus').scrollIntoView({ block: 'center' }); true`);
      await sleep(300);
      await shot('05b-internet-card');
      await nav('chat');
      await js(`document.querySelector('#btnCall').click(); true`);
      await sleep(800);
      await shot('06-calling');
      await until(async () => (await js('call.pc ? call.pc.connectionState : ""')) === 'connected', 30000, 'call connected');
      await sleep(2000);
      await shot('07-in-call');
      await js('openScreenPicker(); true');
      await until(async () => js('document.querySelectorAll(".source").length > 0'), 15000, 'sources');
      await sleep(500);
      await shot('08-picker');
      await js(`document.querySelector('.source').click(); document.querySelector('#btnStartShare').click(); true`);
      await until(async () => js('!!call.screen'), 15000, 'sharing');
      log('alice is sharing');
      const hides = await js('S.can.hideFromCapture'); // else neither preview nor border, and the call bar has the pause
      const pause = hides ? 'preview.pause' : `document.querySelector('#cbPause')`;
      if (hides) {
        await until(() => byTitle('Yinsi preview') && byTitle('Yinsi preview').isVisible(), 10000, 'preview window');
        await until(() => byTitle('Yinsi border') && byTitle('Yinsi border').isVisible(), 10000, 'border window');
        const pv = byTitle('Yinsi preview');
        const bd = byTitle('Yinsi border');
        const rim = () => bd.webContents.executeJavaScript('getComputedStyle(document.querySelector(".glow")).boxShadow', true);
        const plain = await rim();
        if (!plain.includes('232, 232, 234')) throw new Error(`the border has no colour: ${plain}`);
        await js(`document.querySelector('#setTheme input[value=sand]').click(); true`);
        await until(async () => (await rim()) !== plain, 5000, 'the border in the new colours');
        await js(`document.querySelector('#setTheme input[value=silver]').click(); true`);
        await until(async () => (await rim()) === plain, 5000, 'the border silver again');
        log('preview', JSON.stringify({ bounds: pv.getBounds(), onTop: pv.isAlwaysOnTop(), protected: pv.isContentProtected ? pv.isContentProtected() : 'n/a' }));
        log('border', JSON.stringify({ bounds: bd.getBounds(), onTop: bd.isAlwaysOnTop(), protected: bd.isContentProtected ? bd.isContentProtected() : 'n/a', focusable: bd.isFocusable() }));
        await until(async () => (await js('preview && preview.text.textContent')).includes('fps'), 10000, 'preview stats');
        log('preview text', await js('preview.text.textContent'));
        await sleep(500);
        fs.writeFileSync(path.join(base, 'shots', 'alice-08b-preview-window.png'), (await photo(pv)).toPNG());
      } else if (byTitle('Yinsi preview') || byTitle('Yinsi border')) throw new Error('they would see the preview or the border');
      await until(() => flagged('bob-saw-screen'), 30000, 'bob saw screen');
      await js(`${pause}.click(); true`);
      if (hides) {
        await until(() => !byTitle('Yinsi border'), 5000, 'border hidden while paused');
        log('preview paused text', await js('preview.text.textContent'));
        fs.writeFileSync(path.join(base, 'shots', 'alice-08c-preview-paused.png'), (await photo(byTitle('Yinsi preview'))).toPNG());
      }
      await until(() => flagged('bob-saw-pause'), 20000, 'bob saw pause');
      await js(`${pause}.click(); true`);
      if (hides) await until(() => byTitle('Yinsi border'), 5000, 'border back after resume');
      await js('toggleCamera(); true');
      await until(async () => js('!!call.camera'), 10000, 'camera on');
      await until(() => flagged('bob-saw-camera'), 30000, 'bob saw camera');
      await shot('09-camera-on');
      await js('stopShare(); true');
      await until(() => !byTitle('Yinsi preview') && !byTitle('Yinsi border'), 5000, 'preview and border closed after stop');
      log('preview and border closed');
      await js('hangup(); true');
      await sleep(1200);
      await shot('09-after-call');

      // ---------- Phase 2: chat features ----------
      await core.sendFile(makePng(path.join(base, 'payload', 'logo-preview.png')));
      await until(() => core.transfers.list('chat').some((v) => v.dir === 'out' && v.name === 'logo-preview.png' && v.state === 'done'), 30000, 'image delivered');
      await until(async () => js(`!!document.querySelector('.msg img.pic')`), 10000, 'thumbnail on alice');
      await shot('10-image-sent');
      await type('Which logo do you prefer, silver or graphite?');
      await until(() => core.messages.some((m) => m.from === 'peer' && m.replyTo), 30000, 'bob reply');
      const reply = core.messages.find((m) => m.from === 'peer' && m.replyTo);
      await inMsg(reply.id, '.mt-btn[title=React]');
      await shot('11-react-picker');
      await js(`document.querySelector('#menu .emoji-btn').click(); true`);
      await until(() => core.messages.find((m) => m.id === reply.id).reactions?.me === '👍', 5000, 'reacted');
      const q = lastText('me', 'Which logo');
      await rightClick(q.id);
      await shot('12-context-menu');
      await menuPick('Edit');
      await shot('13-editing');
      await type('Which logo do you prefer: silver, graphite or white?');
      await until(() => core.messages.find((m) => m.id === q.id).edited, 5000, 'edited');
      await type('oops, wrong chat');
      await until(() => lastText('me', 'oops')?.status === 'delivered', 10000, 'oops delivered');
      const oops = lastText('me', 'oops');
      await rightClick(oops.id);
      await menuPick('Delete for both');
      await confirmPrompt();
      await until(() => core.messages.find((m) => m.id === oops.id).deleted, 5000, 'deleted');
      flag('alice-chat-done');
      await until(() => flagged('bob-searched'), 60000, 'bob searched');
      await js(`(() => { const i = document.querySelector('#input'); i.focus(); i.value = 'Let me check the'; i.dispatchEvent(new Event('input')); return true; })()`);
      await until(() => flagged('bob-saw-typing'), 15000, 'bob saw typing');
      await js(`(() => { const i = document.querySelector('#input'); i.value = ''; i.dispatchEvent(new Event('input')); return true; })()`);
      await js(`document.querySelector('#btnTimer').click(); true`);
      await shot('14-timer-menu');
      await menuPick('1 hour');
      await until(() => core.config.chatTtl === 3_600_000, 5000, 'timer on');
      await type('This one disappears in an hour.');
      await until(() => flagged('bob-saw-timer'), 15000, 'bob saw timer');
      await shot('15-timer-on');
      await until(() => core.shared.quarantine().some((h) => h.rel === 'installer.exe'), 60000, 'installer held');
      log('held', JSON.stringify(core.shared.quarantine()), 'in folder:', fs.existsSync(path.join(core.config.sharedRoot, 'installer.exe')));
      await nav('ai'); // it is asked where the AIs are, too
      await until(async () => js(`!document.querySelector('#aiAsk').hidden && document.querySelector('#aiAsk').textContent.includes('installer.exe')`), 5000, 'asked in the AI tab');
      await shot('16b-held-ai');
      if (!await js(`(async () => { heldFiles = []; renderTalk(); if (!document.querySelector('#aiAsk').hidden) return false; await askHeld(); return document.querySelector('#aiAsk').textContent.includes('installer.exe'); })()`)) throw new Error('not asked about what was waiting already');
      await nav('shared');
      await until(async () => js(`!document.querySelector('#heldBox').hidden`), 5000, 'held box');
      await shot('16-held');
      await js(`document.querySelector('#heldBox .held-row .btn').click(); true`);
      await shot('17-release-confirm');
      await confirmPrompt();
      await until(() => fs.existsSync(path.join(core.config.sharedRoot, 'installer.exe')), 10000, 'released');
      await until(async () => js(`document.querySelector('#heldBox').hidden`), 5000, 'held box gone');
      log('released installer.exe');
      await nav('chat');
      await js('setTtl(0); true');
      await until(() => core.config.chatTtl === 0, 5000, 'timer off');
      flag('alice-p2-done');

      if (!PARTS) await theRest();
    } else {
      await until(() => core.messages.some((m) => m.from === 'peer' && m.kind === 'text'), 30000, 'alice msg');
      await sleep(500);
      await type('Perfect, go ahead 👍');
      await until(() => core.messages.some((m) => m.kind === 'file' && m.from === 'peer'), 30000, 'file offer');
      await sleep(500);
      await shot('01-file-offer');
      await js(`document.querySelector('.file-card .btn.primary').click(); true`);
      await until(() => core.transfers.list('chat').some((v) => v.dir === 'in' && v.state === 'receiving' && v.done > v.size * 0.25), 60000, 'receiving');
      await shot('02-receiving');
      await until(() => core.transfers.list('chat').some((v) => v.dir === 'in' && v.state === 'done'), 120000, 'received');
      const got = core.transfers.list('chat').find((v) => v.dir === 'in');
      log('received', got.path, got.size);
      await sleep(500);
      await shot('03-received');
      await until(() => fs.existsSync(path.join(core.config.sharedRoot, 'launch-video.mp4'))
        && fs.statSync(path.join(core.config.sharedRoot, 'launch-video.mp4')).size === 48_000_000, 60000, 'shared synced');
      await nav('shared');
      await sleep(1500);
      await shot('04-shared');
      await nav('chat');
      await until(async () => (await js('call.state')) === 'incoming', 90000, 'incoming call');
      await sleep(900);
      await shot('05-incoming');
      await js(`document.querySelector('#inAccept').click(); true`);
      await until(async () => (await js('call.pc ? call.pc.connectionState : ""')) === 'connected', 30000, 'call connected');
      await until(async () => js('call.remoteSharing'), 60000, 'remote share');
      await until(async () => js(`document.querySelector('#remoteVideo').videoWidth > 0`), 20000, 'video frames');
      await sleep(2500);
      log('video', await js(`JSON.stringify({ w: document.querySelector('#remoteVideo').videoWidth, h: document.querySelector('#remoteVideo').videoHeight, audioTracks: call.audioEls.length })`));
      await shot('06-watching-screen');
      flag('bob-saw-screen');
      await until(async () => js('call.remotePaused && !document.querySelector("#stagePlaceholder").hidden'), 20000, 'paused shown');
      await shot('07-peer-paused');
      flag('bob-saw-pause');
      await until(async () => js(`call.remoteCameraOn && document.querySelector('#tilePeerCam').videoWidth > 0 && !document.querySelector('#tilePeerCam').closest('.tile').hidden`), 30000, 'peer camera tile');
      await sleep(1500);
      log('camera tile', await js(`JSON.stringify({ w: document.querySelector('#tilePeerCam').videoWidth, main: document.querySelector('#remoteVideo').videoWidth })`));
      await shot('08-peer-camera');
      flag('bob-saw-camera');
      await until(async () => (await js('call.state')) === 'idle', 30000, 'call ended');

      // ---------- Phase 2: chat features ----------
      await until(() => core.messages.some((m) => m.kind === 'file' && m.name === 'logo-preview.png'), 30000, 'image offer');
      const img = core.messages.find((m) => m.kind === 'file' && m.name === 'logo-preview.png');
      await until(async () => js(`!!document.querySelector('.msg[data-id="${img.id}"] img.pic')`), 20000, 'the picture shows itself on bob');
      await shot('09-image-received');
      await until(() => lastText('peer', 'Which logo'), 30000, 'question');
      await inMsg(lastText('peer', 'Which logo').id, '.mt-btn[title=Reply]');
      await shot('10-replying');
      await type('The silver one, definitely.');
      await until(() => flagged('alice-chat-done'), 60000, 'alice edits');
      await until(() => core.messages.some((m) => m.from === 'peer' && m.edited) && core.messages.some((m) => m.from === 'peer' && m.deleted)
        && core.messages.some((m) => m.reactions?.peer === '👍'), 10000, 'edit, delete and reaction arrive');
      await sleep(400);
      await shot('11-edit-delete-react');
      await js(`(() => { document.querySelector('#btnSearch').click(); const i = document.querySelector('#searchInput'); i.value = 'silver'; i.dispatchEvent(new Event('input')); return true; })()`);
      await until(async () => (await js(`document.querySelector('#searchCount').textContent`)).includes('of'), 5000, 'search results');
      log('search', await js(`document.querySelector('#searchCount').textContent + ' / marks: ' + document.querySelectorAll('#messages mark').length`));
      await shot('12-search');
      await js('closeSearch(); true');
      flag('bob-searched');
      await until(async () => js(`!document.querySelector('#typing').hidden`), 15000, 'typing shown');
      await shot('13-typing');
      flag('bob-saw-typing');
      await until(() => core.config.chatTtl === 3_600_000 && core.messages.some((m) => m.from === 'peer' && m.expiresAt), 15000, 'timer on bob');
      await until(async () => js(`!!document.querySelector('.sys-note') && !document.querySelector('#timerLabel').hidden`), 5000, 'timer shown');
      await sleep(400);
      await shot('14-timer');
      flag('bob-saw-timer');
      fs.writeFileSync(path.join(core.config.sharedRoot, 'installer.exe'), 'MZ pretend installer');
      await until(() => flagged('alice-p2-done'), 90000, 'alice done');
      log('installer still on bob:', fs.existsSync(path.join(core.config.sharedRoot, 'installer.exe')));

      if (!PARTS) await theRest();
    }
    log('ALL DONE');
  } catch (e) {
    log('ERROR', e.stack);
    log('Yinsi says', await js(`JSON.stringify(['.toast', '#cnAiErr', '#aiDoorState', '#sidePreview .no-preview'].flatMap((s) => [...document.querySelectorAll(s)].map((x) => x.textContent.trim())).filter(Boolean))`).catch(() => ''), 'door', core.agentsStatus().running ? 'open' : 'closed', core.agentsStatus().error);
    log('call state', await js('JSON.stringify({ state: call.state, media: call.pc && call.pc.connectionState, signalling: call.pc && call.pc.signalingState, linkDown: call.linkDown, connected: S.status.connected, features: (S.status.peerFeatures || []).length })').catch(() => ''));
    flag('failed');
    await shot('error').catch(() => {});
  } finally {
    setTimeout(() => app.quit(), 2500);
  }
};
