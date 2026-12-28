'use strict';
// Opens Workshop apps in Yinsi's window: puts the sealed box in place, connects
// it to the app's state, and runs hidden tests for your AI. One app at a time.
const { Sealed } = require('./sealed');
const { runCode } = require('./code-runner');
const crypto = require('crypto');
const { buildPage, linesBefore } = require('./core/appkit');

const SPACES = new Set(['shared', 'private']);
const space = (s) => { if (!SPACES.has(s)) throw new Error('No such space'); return s; };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

class WorkshopHost {
  /** send(event, data) reaches the main page; win() gives the window. */
  constructor({ core, win, send }) {
    this.core = core;
    this.W = core.workshop;
    this.win = win;
    this.send = send;
    this.box = null;
    this.id = '';
    this.area = null;
    this.permits = new Map();
    this.testing = Promise.resolve();
    this.running = Promise.resolve();
    this.swapping = Promise.resolve();
    this.runners = new Set();
    this.W.on('events', (id, sp, msg) => this._to(id, 'events', { space: sp, ...msg }));
    this.W.on('people', (id, about) => this._to(id, 'people', { ...about, names: this._names(about) }));
    this.W.on('live', (id, d) => this._to(id, 'live', d));
    this.W.on('close', (id) => { if (id === this.id) this.stop(); });
    this.W.on('updated', (id, was) => { this.swapping = this.swapping.then(() => (id === this.id ? this._swap(was) : null)).catch(() => {}); });
    this.W.on('offered', (a) => this.send('ws:offered', a));
    core.on('theme', (id) => { if (this.box) this.box.send('theme', id); });
    core.on('agents-changed', () => {
      const ai = this._ai();
      if (ai !== this.lastAi) { this.lastAi = ai; if (this.box) this.box.send('ai', ai); }
    });
    core.agentServer.appRunner = (job) => {
      const run = this.testing.catch(() => {}).then(() => this._test(job));
      this.testing = run;
      return run;
    };
  }

  _to(id, name, data) { if (this.box && id === this.id) this.box.send(name, data); }

  _ai() { return this.core.agentServer.running ? this.core.line.live : 'off'; }

  _names(about) { return { [about.me]: this.core.config.name || 'You', [about.other]: this.core.peerName || 'The other person' }; }

  async open(id) {
    if (this.id === id && this.box) return true;
    await this.close();
    return this._show(id);
  }

  /** A new version of the open app was saved: put it in the old one's place as soon as it is up. */
  async _swap(was) {
    const { box: old, id } = this;
    if (!old) return;
    this.W.dropAsks(id);
    for (const done of this.permits.values()) done(false);
    const ok = await this._show(id, old);
    this._unview(old);
    old.kill('stopped');
    if (ok) this.send('ws:swapped', { id, back: !!was });
  }

  async _show(id, old = null) {
    const code = await this.W.page(id);
    const about = this.W.about(id);
    const page = buildPage(code, { ...about, names: this._names(about), ai: this._ai(), theme: this.core.config.theme });
    if (this.box !== old) return false; // closed, or swapped again, meanwhile
    const W = this.W;
    let refused = false; // said no to the AI since it was opened
    const box = new Sealed({
      page,
      host: {
        read: (s) => W.read(id, space(s)),
        act: (s, a) => W.act(id, space(s), a),
        actForAi: (s, a) => {
          if (!W.list().find((x) => x.id === id).ai) throw new Error('Not allowed to use the AI');
          return W.act(id, space(s), a, { ai: true });
        },
        reset: (s) => W.reset(id, space(s)),
        keep: (s, n, last, json) => (this.box === box ? W.keepState(id, space(s), n, last, json) : undefined),
        live: (d) => W.live(id, d),
        status: (t) => W.setStatus(id, t),
        run: (code, inputs) => this._run(code, inputs, () => this.box === box),
        askAI: async (text) => {
          if (this._ai() === 'off') throw new Error('Your AI isn\'t on the line');
          if (!W.list().find((x) => x.id === id).ai) {
            if (refused || !(await this._permit(id))) { refused = true; throw new Error('Not allowed to use the AI'); }
          }
          return W.ask(id, text);
        },
      },
    });
    this.box = box;
    this.id = id;
    this.lastAi = this._ai();
    box.on('stuck', (stuck) => this.send('ws:stuck', { id, stuck }));
    box.on('gone', (reason) => {
      if (this.box !== box) return;
      this._forget();
      this._unview(box);
      if (reason !== 'stopped') this.send('ws:gone', { id, reason });
    });
    box.on('console', (level, text, at) => { if (level === 'error') W.noteError(id, text, Math.max(0, at - linesBefore())); });
    if (!old) W.opened(id);
    await W.readyStates(id, crypto.createHash('sha256').update(buildPage(code, {})).digest('hex'));
    await box.open();
    if (this.box !== box || box.closed) return false;
    // What changed while the page was loading didn't reach it: tell it again.
    const now = W.about(id);
    box.send('people', { ...now, names: this._names(now) });
    box.send('ai', this._ai());
    box.send('theme', this.core.config.theme);
    const win = this.win();
    if (!win) { box.kill(); return false; }
    box.view.setBorderRadius(18);
    box.view.setVisible(false);
    win.contentView.addChildView(box.view);
    box.wc.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && input.key === 'F11') { e.preventDefault(); this.send('ws:full'); }
    });
    if (this.area) this.place(this.area);
    return true;
  }

  /** Where the page wants the app: { x, y, width, height, visible }. */
  place(area) {
    this.area = area;
    const win = this.win();
    if (!this.box || !this.box.view || this.box.closed || !win) return;
    const z = win.webContents.getZoomFactor();
    const n = (v) => Math.max(0, Math.round((Number(v) || 0) * z));
    this.box.view.setBounds({ x: n(area.x), y: n(area.y), width: n(area.width), height: n(area.height) });
    const was = this.box.visible;
    this.box.visible = !!area.visible;
    this.box.view.setVisible(this.box.visible);
    if (this.box.visible && !was) this.box.wc.focus();
  }

  /** A picture to show in its place while something of Yinsi's lies on top. */
  async cover() {
    const img = this.box && this.box.visible ? await this.box.picture(400) : null;
    return img ? img.toDataURL() : null;
  }

  async _keepPicture() {
    const { box, id } = this;
    if (!box || !box.visible) return;
    const img = await box.picture(800);
    if (img) await this.W.setPicture(id, img.resize({ width: Math.min(640, img.getSize().width), quality: 'good' }).toDataURL()).catch(() => {});
  }

  /** Back to the shelf: take its picture, then end it. */
  async close() {
    if (!this.box) return;
    await this._keepPicture();
    this.stop();
  }

  stop() {
    const { box } = this;
    if (!box) return;
    this._forget();
    this._unview(box);
    box.kill('stopped');
  }

  _unview(box) {
    const win = this.win();
    if (win && box.view) try { win.contentView.removeChildView(box.view); } catch {}
  }

  _forget() {
    const { id } = this;
    this.box = null;
    this.id = '';
    for (const done of this.permits.values()) done(false);
    for (const r of this.runners) r.kill('stopped');
    this.W.closed(id);
  }

  /** yinsi.run: one piece of code at a time, each in a sealed process of its own. */
  _run(code, inputs, wanted) {
    const run = this.running.catch(() => {}).then(async () => {
      if (!wanted()) throw new Error('Stopped');
      let runner;
      try { return await runCode(code, inputs, (b) => { runner = b; this.runners.add(b); }); } finally { this.runners.delete(runner); }
    });
    this.running = run;
    return run;
  }

  _permit(id) {
    return new Promise((resolve) => {
      const earlier = this.permits.get(id);
      const done = (yes) => { this.permits.delete(id); if (earlier) earlier(yes); resolve(yes); };
      this.permits.set(id, done);
      if (!earlier) this.send('ws:permit', { id, name: this.W.list().find((x) => x.id === id).name });
    });
  }

  permit(id, yes) {
    if (yes) this.W.allowAi(id, true);
    const done = this.permits.get(id);
    if (done && !yes) this.W.decided('appNoAsks', this.W.list().find((x) => x.id === id));
    if (done) done(!!yes);
  }

  /** app_test: run a page hidden with empty state, and report. */
  async _test({ page, script, answers, width, height }) {
    const logs = [];
    const spaces = { shared: [], private: [] };
    let n = 0;
    let round = '';
    const add = (s, by, a, ai) => {
      if (JSON.stringify(a).length > 64 * 1024) throw new Error('That action is too large (64 KB at most)');
      const e = { id: `test-${++n}`, by, ai: !!ai, at: Date.now(), a };
      spaces[space(s)].push(e);
      box.send('events', { space: s, add: [e] });
      return e.id;
    };
    const info = { me: 'p1', other: 'p2', names: { p1: 'You', p2: 'The other person' }, together: true, here: true, connected: true, ai: 'listening' };
    const box = new Sealed({
      page: buildPage(page, info), hidden: { width, height },
      host: {
        read: (s) => ({ round, events: spaces[space(s)] }),
        act: (s, a) => add(s, 'p1', a), actForAi: (s, a) => add(s, 'p1', a, true),
        actAs: (who, s, a) => add(s, who === 'p2' ? 'p2' : 'p1', a),
        reset: (s) => { spaces[space(s)] = []; round = `test-${++n}`; box.send('events', { space: s, round, events: [] }); },
        live: () => false, status: () => {}, keep: () => {},
        run: (code, inputs) => this._run(code, inputs, () => !box.closed),
        askAI: (t) => { logs.push(`asked the AI: ${String(t).slice(0, 1500)}`); if (!answers.length) throw new Error('No more ai_answers in this test'); return answers.shift(); },
      },
    });
    box.on('console', (level, text, where) => { if (logs.length < 100) logs.push(`${level}${where > linesBefore() ? ` (line ${where - linesBefore()})` : ''}: ${text}`); });
    try {
      await box.open();
      await sleep(500);
      let result;
      let stuck = !(await box._answers(1500));
      if (script && !stuck) {
        const run = box.wc.executeJavaScript(`(async () => { ${script}\n})()`, true).then((v) => { try { return JSON.stringify(v); } catch { return String(v); } }, (e) => { logs.push(`error in your script: ${e.message || e}`); });
        const late = Symbol('late');
        const r = await Promise.race([run, sleep(15_000).then(() => late)]);
        if (r === late) { logs.push('your script did not finish within 15 seconds'); stuck = !(await box._answers(1500)); } else result = r;
        await sleep(300);
      }
      const img = stuck ? null : await box.picture(2500);
      return { logs, result: result === undefined ? undefined : result.slice(0, 20_000), stuck, png: img ? img.resize({ width: Math.min(1000, img.getSize().width) }).toPNG().toString('base64') : '' };
    } finally { box.kill(); }
  }
}

module.exports = { WorkshopHost };
