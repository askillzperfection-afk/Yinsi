'use strict';
// The sealed box a Workshop app runs in. Apps are written by an AI, yours or
// the other person's, so this treats every one of them as hostile:
//
// - its own process and its own throw-away session, shared with nothing else;
// - one page, served from memory. Every other request is cancelled, and a dead
//   proxy stands behind that for anything that doesn't ask first (WebRTC, DNS);
// - no permissions, popups, dialogs, downloads, navigation or storage;
// - one narrow bridge (app-preload.js), whose calls are counted here and
//   checked again by core/workshop.js.

const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const {
  app, BrowserWindow, WebContentsView, session, protocol, ipcMain,
} = require('electron');
const { CallMeter } = require('./core/callmeter');

const SCHEME = 'yinsi-app';
const HOME = `${SCHEME}://app/`;
const FILE_SCHEME = 'yinsi-file'; // previews of shared files, see preview.js: this can only be called once
protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true } },
  { scheme: FILE_SCHEME, privileges: { standard: true, secure: true, stream: true } },
]);

const POLICY = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  'img-src data: blob:', 'font-src data:', 'media-src data: blob:',
  "connect-src 'none'", "frame-src 'none'", "worker-src 'none'", "object-src 'none'",
  "base-uri 'none'", "form-action 'none'", 'sandbox allow-scripts',
].join('; ');

const MAX_MEMORY_KB = 1024 * 1024;
const CHECK_EVERY = 5000;

const open = new Map(); // webContents id -> Sealed

// Refusals are returned, not thrown: Electron logs every throw, and an app could flood that.
ipcMain.handle('app:call', async (e, name, ...args) => {
  const box = open.get(e.sender.id);
  if (!box || e.senderFrame !== e.sender.mainFrame) return { error: 'forbidden' };
  try { return { value: await box._call(name, args) }; } catch (err) { return { error: String((err && err.message) || err).slice(0, 500) }; }
});

class Sealed extends EventEmitter {
  /**
   * page: the whole HTML; host: { name: (…args) => result }, everything the app may ask for.
   * hidden: { width, height } runs it in a window nobody sees (for an AI testing its own app).
   * clock: the time in ms, to count its calls by.
   */
  constructor({ page, host, hidden = null, clock = () => performance.now() }) {
    super();
    this.page = page;
    this.host = host;
    this.hidden = hidden;
    this.closed = false;
    this.clock = clock;
    this.meter = new CallMeter(clock());
  }

  async open() {
    const ses = session.fromPartition(`yinsi-app-${crypto.randomUUID()}`, { cache: false }); // in memory only
    this.ses = ses;
    ses.setSpellCheckerEnabled(false);
    ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.setDisplayMediaRequestHandler((_r, cb) => { try { cb({}); } catch {} });
    ses.on('will-download', (e) => e.preventDefault());
    ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: d.url !== HOME && !/^(data|blob):/.test(d.url) }));
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: 'socks5://127.0.0.1:9', proxyBypassRules: '<-loopback>' });
    ses.protocol.handle(SCHEME, (req) => (req.url === HOME && !this.served
      ? new Response(this.page, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': POLICY, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' } })
      : new Response('', { status: 404 })));

    const webPreferences = {
      session: ses,
      preload: path.join(__dirname, 'app-preload.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
      webviewTag: false, webgl: false, plugins: false, devTools: false, spellcheck: false,
      disableDialogs: true, navigateOnDragDrop: false, enableWebSQL: false,
    };
    if (this.closed) return this;
    if (this.hidden) {
      this.window = new BrowserWindow({ ...this.hidden, useContentSize: true, show: false, frame: false, backgroundColor: '#0b0b0d', webPreferences: { ...webPreferences, offscreen: true } });
      this.wc = this.window.webContents;
    } else {
      this.view = new WebContentsView({ webPreferences });
      this.view.setBackgroundColor('#00000000');
      this.wc = this.view.webContents;
    }
    const wc = this.wc;
    this.id = wc.id;
    open.set(this.id, this);
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    for (const ev of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) wc.on(ev, (e) => e.preventDefault());
    wc.on('will-prevent-unload', (e) => e.preventDefault()); // it can't refuse to close
    wc.on('render-process-gone', () => this.kill('crashed'));
    wc.on('destroyed', () => this.kill('closed'));
    wc.on('console-message', (e) => this.emit('console', e.level, String(e.message).slice(0, 2000), e.lineNumber));
    this.timer = setInterval(() => this._check(), CHECK_EVERY);
    // A page that never finishes loading (an endless loop) must not hold up the caller.
    await Promise.race([wc.loadURL(HOME).catch((e) => { if (!this.closed) throw e; }), new Promise((r) => { setTimeout(r, 4000); })]);
    this.served = true;
    return this;
  }

  _call(name, args) {
    const said = this.meter.count(this.clock());
    if (said === 'flood') this.kill('flood');
    if (said !== 'ok') throw new Error('Too many calls');
    if (this.closed || typeof name !== 'string' || !Object.hasOwn(this.host, name)) throw new Error('Unknown call');
    return this.host[name](...args.slice(0, 5));
  }

  send(name, data) {
    if (!this.closed && this.wc && !this.wc.isDestroyed()) this.wc.send('app:event', name, data);
  }

  /** Is it still answering, and is it using a sane amount of memory? */
  async _check() {
    if (this.closed) return;
    const pid = this.wc.getOSProcessId();
    const m = app.getAppMetrics().find((x) => x.pid === pid);
    if (m && m.memory.workingSetSize > MAX_MEMORY_KB) { this.kill('memory'); return; }
    const stuck = await this._answers(3000) === false;
    if (this.closed || stuck === !!this.stuck) return;
    this.stuck = stuck;
    this.emit('stuck', stuck);
  }

  _answers(ms) {
    return Promise.race([
      this.wc.executeJavaScript('1').then(() => true, () => true),
      new Promise((r) => { setTimeout(() => r(false), ms); }),
    ]);
  }

  /** A picture of the app as PNG, or null if it doesn't answer in time. */
  async picture(ms = 1500) {
    if (this.closed) return null;
    const shot = this.wc.capturePage().catch(() => null);
    const img = await Promise.race([shot, new Promise((r) => { setTimeout(() => r(null), ms); })]);
    return img && !img.isEmpty() ? img : null;
  }

  /** End its process, whatever it is doing. */
  kill(reason = 'stopped') {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    open.delete(this.id);
    const wc = this.wc;
    if (wc && !wc.isDestroyed()) {
      try { wc.forcefullyCrashRenderer(); } catch {}
      if (this.window && !this.window.isDestroyed()) this.window.destroy();
      else try { wc.close({ waitForBeforeUnload: false }); } catch {}
    }
    if (this.ses) { try { this.ses.protocol.unhandle(SCHEME); } catch {} }
    this.emit('gone', reason);
  }
}

module.exports = { FILE_SCHEME, Sealed, HOME };
