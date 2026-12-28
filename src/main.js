'use strict';
// Electron main process: runs the Core and the window, and bridges them over IPC.
const path = require('path');
const fs = require('fs');
const {
  app, BrowserWindow, Menu, ipcMain, dialog, shell, session, desktopCapturer, clipboard, Notification, safeStorage, screen, systemPreferences,
} = require('electron');
const { Core } = require('./core/core');
const { runsWhenOpened, isPicture } = require('./core/filetypes');
const { uniquePath } = require('./core/transfers');
const THEMES = require('./core/themes.json');
const RELEASE = require('./release.json');
const { WorkshopHost } = require('./workshop-host'); // also registers our own schemes, before the app is ready
const { preview, serve, FILE_SCHEME } = require('./preview');
const { abilities, lockedWords } = require('./system');
const { Access } = require('./access');

// ---- profile (lets two copies run on one PC for testing: --profile=bob) ----
const profileArg = process.argv.find((a) => a.startsWith('--profile='));
const profile = (profileArg ? profileArg.split('=')[1] : process.env.YINSI_PROFILE || '').replace(/[^\w-]/g, '');
const testing = (name) => (app.isPackaged ? '' : process.env[name] || ''); // the tests' switches do nothing in the app people install
const SYSTEM = testing('YINSI_LOOK') || process.platform; // a test can look at what is different on another system
const MAC = SYSTEM === 'darwin';
const can = abilities({ platform: SYSTEM });
app.setPath('userData', path.join(app.getPath('appData'), profile ? `Yinsi App-${profile}` : 'Yinsi App'));
if (process.env.YINSI_USERDATA) app.setPath('userData', path.resolve(process.env.YINSI_USERDATA));

// Calls run only over your direct/VPN path. Chromium normally hides local IPs
// behind mDNS names, which don't resolve across a VPN, so we turn that off. ICE
// candidates only travel over the encrypted, pinned peer link anyway.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
// A shared screen arrives in the sender's own monitor colours, but labelled as
// standard ones. Adjusting those to a monitor once more turned blue into purple,
// so Yinsi shows and captures colours as they are.
app.commandLine.appendSwitch('force-color-profile', 'srgb');
if (testing('YINSI_FAKE_MEDIA') === '1') {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
}

// Graphics card or not. Off by default: Yinsi then uses about half the memory
// (Chromium's GPU process is most of it), at the cost of more CPU while you
// watch or send a screen share. It must be decided before the app starts, so
// it lives in its own small plain file (it isn't private).
const gfxFile = path.join(app.getPath('userData'), 'graphics.json');
function readGpuSetting() {
  if (process.env.YINSI_GPU === '1' || process.env.YINSI_GPU === '0') return process.env.YINSI_GPU === '1';
  try { return JSON.parse(fs.readFileSync(gfxFile, 'utf8')).gpu === true; } catch { return false; }
}
const gpuAtStart = readGpuSetting();
if (!gpuAtStart) app.disableHardwareAcceleration();

// The setup file for Windows starts it with --close: that only asks an open Yinsi to close.
if (!app.requestSingleInstanceLock() || process.argv.includes('--close')) {
  app.quit();
  process.exit(0);
}

let win = null;
let core = null;
let workshop = null;
const access = new Access({
  status: (kind) => (testing('YINSI_FAKE_MEDIA') === '1' && kind !== 'screen' ? 'granted' : systemPreferences.getMediaAccessStatus(kind)), // a pretend camera asks nobody
  ask: (kind) => systemPreferences.askForMediaAccess(kind),
  look: () => desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }),
});
const screenSources = new Map();
let pendingScreen = null;

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

// The bytes of a picture in the chat (sent or received files only). The page
// decodes it, inside its sandbox: a picture shows itself without a click, so
// nothing from the other side is parsed in this process.
async function pictureData(p) {
  if (typeof p !== 'string' || !isPicture(p)) return null;
  if (!core.messages.some((m) => m.kind === 'file' && m.filePath === p)) return null;
  try {
    const st = await fs.promises.stat(p);
    if (!st.isFile() || st.size > 40 * 1024 * 1024) return null;
    return await fs.promises.readFile(p);
  } catch { return null; }
}

// A pasted picture becomes a file of your own, next to the ones you receive.
async function sendPicture(bytes, ext) {
  const data = Buffer.from(bytes);
  if (!data.length || data.length > 100 * 1024 * 1024) throw new Error('That picture is too big to paste. Send it as a file instead.');
  const dir = path.join(core.config.downloadsDir, 'Sent');
  await fs.promises.mkdir(dir, { recursive: true });
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const name = `Picture ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())}.${two(d.getSeconds())}`;
  const file = await uniquePath(dir, `${name}.${['png', 'jpg', 'gif', 'webp', 'bmp'].includes(ext) ? ext : 'png'}`);
  await fs.promises.writeFile(file, data, { flag: 'wx' });
  return core.sendFile(file);
}

/** Only ordinary web pages, in your own browser. */
async function openLink(text) {
  let u;
  try { u = new URL(String(text).slice(0, 4000)); } catch { throw new Error('That link doesn\'t work.'); }
  // "https://known.example@other.example" opens other.example: no such tricks
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('Yinsi only opens ordinary web links.');
  await openInBrowser(u.href);
}
// Under test nothing is opened: the address is only noted.
const openInBrowser = testing('YINSI_AUTOTEST') ? (async (u) => { (global.openedLinks ||= []).push(u); }) : (u) => shell.openExternal(u);

const { aiSetup, connectAi } = require('./core/connect-ai');

function openSafely(p) {
  if (!p) return;
  if (runsWhenOpened(p)) shell.showItemInFolder(p); // never auto-run programs or scripts
  else shell.openPath(p);
}

// The colours the main program sets itself. The page gets its own from themes.css.
const theme = () => THEMES[core.config.theme] || THEMES.silver;
const windowButtons = () => ({ color: '#00000000', symbolColor: theme().buttons, height: 44 });
function wearTheme() {
  if (!win) return;
  win.setBackgroundColor(theme().back);
  if (!MAC) win.setTitleBarOverlay(windowButtons()); // a Mac draws its own three buttons, top left
  colourBorder();
}

// A Mac takes the icon from the app itself, and so does Windows once Yinsi is built.
if (!MAC && !(SYSTEM === 'win32' && app.isPackaged)) app.on('browser-window-created', (e, w) => w.setIcon(path.join(__dirname, 'icon.png')));

function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    enableLargerThanScreen: !!testing('YINSI_AUTOTEST'), // a Mac makes it as small as its screen otherwise
    backgroundColor: theme().back,
    title: profile ? `Yinsi (${profile})` : 'Yinsi',
    titleBarStyle: 'hidden',
    ...(MAC ? { trafficLightPosition: { x: 20, y: 15 } } : { titleBarOverlay: windowButtons() }),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      plugins: true, // Chromium's own PDF viewer, for previews: nothing else counts as a plugin
      spellcheck: true,
      autoplayPolicy: 'no-user-gesture-required', // ringtone + call audio
    },
  });
  const show = () => { if (win && !win.isVisible()) win.show(); };
  win.once('ready-to-show', show);
  // On Linux with Wayland a page that moves is never "ready" while it is hidden,
  // and Yinsi would stay out of sight for good.
  win.webContents.once('did-finish-load', () => setTimeout(show, 300));
  // The main window is the app: closing it closes every other Yinsi window too.
  win.on('closed', () => { win = null; shutdown(); });
  win.loadFile(path.join(__dirname, 'ui', 'index.html'), { query: { theme: core.config.theme, os: SYSTEM } });
  win.on('focus', () => win.flashFrame(false));

  // The window may only show our own page. The two windows it may open are the
  // screen-share preview and the other person's screen: blank pages the main window
  // fills in itself, with the video stream it already has.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler((d) => {
    if (d.url !== 'about:blank' || ![PREVIEW_NAME, POPOUT_NAME].includes(d.frameName)) return { action: 'deny' };
    return { action: 'allow', overrideBrowserWindowOptions: d.frameName === POPOUT_NAME ? popoutWindowOptions() : previewWindowOptions() };
  });
  win.webContents.on('did-create-window', (child, d) => {
    if (d.frameName === POPOUT_NAME) setupPopout(child);
    else if (d.frameName !== PREVIEW_NAME) return child.destroy();
    setupPreview(child);
  });

  if (testing('YINSI_AUTOTEST')) {
    win.webContents.once('did-finish-load', () => {
      require(path.resolve(testing('YINSI_AUTOTEST')))({ app, win, core, profile, workshop, access });
    });
  }
}

// ---- screen-share preview and "you're live" border ----
// Both are hidden from screen capture (Windows' exclude-from-capture flag), so
// the other person never sees them, even when you share the whole screen.
const PREVIEW_NAME = 'yinsi-preview';
const PREVIEW_SIZE = { width: 340, height: 252 };
let border = null;

function previewWindowOptions() {
  const area = screen.getDisplayMatching(win.getBounds()).workArea;
  return {
    ...PREVIEW_SIZE,
    x: area.x + area.width - PREVIEW_SIZE.width - 24,
    y: area.y + area.height - PREVIEW_SIZE.height - 24,
    minWidth: 240, minHeight: 180,
    title: 'Yinsi preview',
    frame: false,
    resizable: true, minimizable: false, maximizable: false, fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    backgroundMaterial: 'acrylic', // frosted glass on Windows 11
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: undefined },
  };
}

function setupPreview(child) {
  child.setContentProtection(true);
  // Not 'floating': that is just behind the taskbar, and with something full screen
  // Windows takes the taskbar off the top, and the window with it.
  child.setAlwaysOnTop(true, 'pop-up-menu');
  child.webContents.on('will-navigate', (e) => e.preventDefault());
  child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  child.once('ready-to-show', () => child.showInactive());
  setTimeout(() => { if (!child.isDestroyed() && !child.isVisible()) child.showInactive(); }, 400);
}

// ---- the other person's screen in a small window ----
// Hidden from capture as well, or they would see their own screen in yours.
const POPOUT_NAME = 'yinsi-popout';
const POPOUT_LONG = 480; // its longest side when it opens
let popout = null;
let popoutFrom = null; // where it was when you started dragging

function popoutWindowOptions() {
  const area = screen.getDisplayMatching(win.getBounds()).workArea;
  const width = POPOUT_LONG;
  return {
    ...previewWindowOptions(),
    width, height: Math.round((width * 9) / 16),
    x: area.x + area.width - width - 24, y: area.y + 24, // the preview of your own screen is at the bottom
    minWidth: 320, minHeight: 180,
    title: 'Yinsi shared screen',
    backgroundColor: '#000000', backgroundMaterial: 'none',
  };
}

function setupPopout(child) {
  popout = child;
  child.on('closed', () => { if (popout === child) popout = null; });
}

/** You drag it by the picture. by: how far since the start of the drag; null starts one. */
function movePopout(by) {
  if (!popout || popout.isDestroyed()) return;
  if (!by) popoutFrom = popout.getBounds();
  else if (popoutFrom && Number.isFinite(by.x) && Number.isFinite(by.y)) popout.setBounds({ ...popoutFrom, x: Math.round(popoutFrom.x + by.x), y: Math.round(popoutFrom.y + by.y) }); // with its size, which would creep on a scaled display
}

/** shape: width divided by height of what it shows. see: 1 is solid. */
function lookPopout({ shape, see } = {}) {
  if (!popout || popout.isDestroyed()) return;
  if (see >= 0.4 && see <= 1) popout.setOpacity(see);
  if (!(shape > 0.2 && shape < 6)) return;
  const b = popout.getBounds();
  const area = screen.getDisplayMatching(b).workArea;
  let width = Math.max(b.width, b.height);
  if (shape < 1) width *= shape;
  width = Math.min(Math.max(width, 320), area.width, area.height * shape); // room for the controls
  const height = width / shape;
  popout.setAspectRatio(0);
  popout.setMinimumSize(320, Math.max(120, Math.round(320 / shape)));
  popout.setBounds({
    x: Math.round(Math.max(area.x, Math.min(b.x + b.width - width, area.x + area.width - width))), // the right edge stays
    y: Math.round(Math.max(area.y, Math.min(b.y, area.y + area.height - height))),
    width: Math.round(width), height: Math.round(height),
  });
  popout.setAspectRatio(shape);
}

function showBorder(sourceId) {
  hideBorder();
  if (!can.hideFromCapture) return; // they would see it in your screen
  const source = screenSources.get(sourceId);
  if (!source || !sourceId.startsWith('screen:')) return; // windows move; only whole screens get a border
  const display = screen.getAllDisplays().find((d) => String(d.id) === String(source.display_id))
    || (screen.getAllDisplays().length === 1 ? screen.getPrimaryDisplay() : null);
  if (!display) return;
  border = new BrowserWindow({
    ...display.bounds,
    title: 'Yinsi border',
    frame: false, transparent: true, hasShadow: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false, focusable: false, skipTaskbar: true,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  border.setContentProtection(true);
  border.setIgnoreMouseEvents(true);
  border.setAlwaysOnTop(true, 'screen-saver');
  border.setBounds(display.bounds);
  border.loadFile(path.join(__dirname, 'ui', 'border.html'));
  border.webContents.once('dom-ready', colourBorder);
  border.once('ready-to-show', () => border && !border.isDestroyed() && border.showInactive());
  border.on('closed', () => { border = null; });
}

function colourBorder() {
  if (border && !border.isDestroyed()) border.webContents.executeJavaScript(`document.documentElement.dataset.theme = ${JSON.stringify(core.config.theme)}; 0`).catch(() => {});
}

function hideBorder() {
  if (border && !border.isDestroyed()) border.destroy();
  border = null;
}

function setupSession() {
  const ses = session.defaultSession;
  const allowed = new Set(['media', 'display-capture', 'fullscreen', 'notifications', 'clipboard-sanitized-write']);
  const isOurs = (wc) => wc && win && wc.id === win.webContents.id;
  ses.setPermissionRequestHandler((wc, permission, cb) => cb(isOurs(wc) && allowed.has(permission)));
  ses.setPermissionCheckHandler((wc, permission) => isOurs(wc) && allowed.has(permission));
  ses.setDisplayMediaRequestHandler((request, callback) => {
    const pick = pendingScreen;
    pendingScreen = null;
    const sound = pick && pick.audio && request.audioRequested && can.computerSound ? { audio: 'loopback' } : {};
    if (pick && pick.id === 'system') { // the system asks what to share; nothing chosen there is a no
      return desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } })
        .then((s) => callback(s.length ? { video: s[0], ...sound } : null), () => callback(null));
    }
    const source = pick && screenSources.get(pick.id);
    if (!source) {
      if (testing('YINSI_FAKE_MEDIA') === '1') {
        return desktopCapturer.getSources({ types: ['screen'] }).then((s) => callback({ video: s[0] }));
      }
      return callback(null);
    }
    callback({ video: source, ...sound });
  });
  ses.protocol.handle(FILE_SCHEME, serve);
  // Nothing in this app ever loads remote content.
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (d, cb) => cb({ cancel: true }));
}

function wireCore() {
  core.on('status', (s) => send('status', s));
  core.on('chat', (m) => {
    send('chat', m);
    if (m.from === 'peer' && win && !win.isFocused()) {
      win.flashFrame(true);
      if (Notification.isSupported()) {
        // Never put message text in OS notifications: Windows keeps them in its history.
        new Notification({ title: 'Yinsi', body: `New ${{ file: isPicture(m.name || '') ? 'picture' : 'file', voice: 'voice message' }[m.kind] || 'message'} from ${core.peerName || 'the other person'}`, silent: false }).show();
      }
    }
  });
  core.on('chat-changed', (m) => send('chat', m));
  core.on('chat-reset', (list) => send('chat-reset', list));
  core.on('config', (c) => send('config', c));
  core.on('guest', (name) => {
    send('guest', name);
    if (!win || win.isFocused()) return;
    win.flashFrame(true);
    if (Notification.isSupported()) new Notification({ title: 'Yinsi', body: `${name} accepted your invite`, silent: true }).show();
  });
  core.on('theme', wearTheme);
  core.on('typing', (t) => send('typing', t));
  core.on('agents-changed', () => send('agents'));
  core.on('agents-ask', (who) => {
    if (!win || win.isFocused()) return;
    win.flashFrame(true);
    if (Notification.isSupported()) new Notification({ title: 'Yinsi', body: `${who === 'me' ? 'Your' : `${core.peerName || 'The other person'}'s`} AI waits for your OK`, silent: false }).show();
  });
  core.on('workshop-changed', () => send('workshop'));
  core.on('transfer', (v) => send('transfer', v));
  core.on('shared-changed', () => send('shared-changed'));
  core.on('shared-status', (s) => send('shared-status', s));
  core.on('shared-progress', (v) => send('shared-progress', v));
  core.on('notice', (n) => send('notice', n));
  core.on('told', (n) => {
    send('notice', { level: 'info', text: n.text });
    if (win && !win.isFocused() && Notification.isSupported()) new Notification({ title: 'Yinsi', body: n.short, silent: true }).show();
  });
  core.on('call', (p) => {
    send('call', p);
    if (p.action === 'ring' && win && !win.isFocused()) win.flashFrame(true);
  });
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (e, ...args) => {
    if (!win || e.sender.id !== win.webContents.id) throw new Error('forbidden');
    return fn(...args);
  });
}

function setupIpc() {
  handle('state', () => ({
    status: core.status(),
    config: core.publicConfig(),
    messages: core.messages,
    transfers: core.transfers.list(),
    shared: core.shared.status(),
    profile,
    version: RELEASE,
    platform: SYSTEM,
    can,
    notices: core.startNotices.splice(0),
  }));
  handle('config:update', (patch) => core.updateConfig(patch || {}));
  handle('pair:folder', (code) => core.folderFor(String(code || '')));
  handle('pair:holds', () => core.folderForNew());
  handle('pair:invite', (o) => core.makeInvite(o || {}).then(() => core.publicConfig()));
  handle('pair:withdraw', () => core.withdrawInvite().then(() => core.publicConfig()));
  handle('pair:look', (text) => core.lookAtInvite(String(text || '')));
  handle('pair:accept', (text, o) => core.acceptInvite(String(text || ''), { sharedFolder: String((o && o.folder) || ''), sharedRoot: String((o && o.root) || '') }));
  handle('pair:compared', (same) => core.compared(same === true));
  handle('chat:send', (text, opts) => core.sendChat(text, opts || {}));
  handle('chat:edit', (id, text) => core.editMessage(id, text));
  handle('chat:deleteBoth', (id) => core.deleteForBoth(id));
  handle('chat:deleteMine', (id) => core.deleteForMe(id));
  handle('chat:react', (id, emoji) => core.react(id, emoji));
  handle('chat:ttl', (ttl) => core.setChatTtl(Number(ttl)));
  handle('chat:typing', (on) => core.sendTyping(!!on));
  handle('picture:data', (p) => pictureData(p));
  handle('chat:sendPicture', (bytes, ext) => sendPicture(bytes, String(ext)));
  handle('chat:sendVoice', (bytes, ms, peaks, opts) => core.sendVoice(bytes, ms, peaks, opts || {}));
  handle('voice:data', (id) => core.voices.load(String(id)));
  handle('link:open', (url) => openLink(url));
  handle('chat:clear', () => core.clearHistory());
  handle('chat:sendFiles', async (paths) => {
    let list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string') : [];
    if (!list.length) {
      const r = await dialog.showOpenDialog(win, { title: 'Send files', properties: ['openFile', 'multiSelections'] });
      if (r.canceled) return [];
      list = r.filePaths;
    }
    const out = [];
    for (const p of list) {
      try {
        if (fs.statSync(p).isFile()) out.push(await core.sendFile(p));
      } catch (e) { send('notice', { level: 'warn', text: `Could not send ${path.basename(p)}: ${e.message}` }); }
    }
    return out;
  });
  handle('xfer:accept', (id) => core.transfers.accept(id, core.config.downloadsDir));
  handle('xfer:decline', (id) => core.transfers.decline(id));
  handle('xfer:pause', (id, on) => core.transfers.pause(id, !!on));
  handle('xfer:cancel', (id) => core.transfers.cancel(id));
  handle('xfer:open', (id) => { const v = core.transfers.get(id); if (v && v.path) openSafely(v.path); });
  handle('xfer:reveal', (id) => { const v = core.transfers.get(id); if (v && v.path) shell.showItemInFolder(v.path); });
  handle('path:open', (p) => { if (typeof p === 'string' && fs.existsSync(p)) openSafely(p); });
  handle('path:reveal', (p) => { if (typeof p === 'string' && fs.existsSync(p)) shell.showItemInFolder(p); });

  handle('shared:list', (rel, deleted) => core.shared.list(rel || '', { deleted: !!deleted }));
  handle('shared:search', (q) => core.shared.search(q));
  handle('shared:preview', async (rel, version) => { const file = core.shared.previewPath(rel, version); return preview(await file, rel); });
  handle('shared:undelete', (rel, there) => core.shared.undelete(rel, !!there));
  handle('shared:both', () => core.shared.bothChanged());
  handle('shared:settle', (id, how) => core.shared.settle(String(id), String(how)));
  handle('shared:upload', async (rel, paths, folders) => {
    let list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string') : [];
    if (!list.length) {
      const r = await dialog.showOpenDialog(win, {
        title: folders ? 'Add a folder to the shared folder' : 'Add files to the shared folder',
        properties: folders ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
      });
      if (r.canceled) return false;
      list = r.filePaths;
    }
    await core.shared.upload(list, rel || '');
    return true;
  });
  handle('shared:mkdir', (rel, name) => core.shared.mkdir(rel || '', name));
  handle('shared:remove', (rel) => core.shared.remove(rel));
  handle('shared:open', (rel) => openSafely(core.shared.absPath(rel)));
  handle('shared:reveal', (rel) => (rel ? shell.showItemInFolder(core.shared.absPath(rel)) : shell.openPath(core.shared.absPath(''))));
  handle('shared:versions', (rel) => core.shared.allVersions(rel));
  handle('shared:restore', (rel, v, there) => core.shared.restore(rel, String(v), !!there));
  handle('shared:quarantine', () => core.shared.quarantine());

  // ---------- AI tab ----------
  handle('ai:state', (limit, tab) => core.agentsState(limit, tab));
  handle('ai:name', (tab, name) => { core.line.nameTab('human', tab, name); });
  handle('ai:hide', (tab) => core.line.hideTab(tab));
  handle('ai:back', (tab) => core.line.bringBack(String(tab)));
  handle('ai:find', (words) => core.line.findTabs(words));
  handle('ai:let', (seq, ok) => { core.line.letThrough(Number(seq), ok === true); });
  handle('ai:out', (id, how) => core.line.answerOut(String(id), String(how)));
  handle('ai:record', () => core.record.latest());
  handle('ai:saveRecord', async () => {
    const d = new Date();
    const name = `Yinsi record ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.txt`;
    const r = await dialog.showSaveDialog(win, { title: 'Save the record', defaultPath: path.join(app.getPath('documents'), name), filters: [{ name: 'Text', extensions: ['txt'] }] });
    if (r.canceled || !r.filePath) return false;
    await fs.promises.writeFile(r.filePath, core.record.asText());
    return true;
  });
  handle('ai:config', (patch) => core.agentsConfig(patch || {}));
  handle('ai:setup', () => aiSetup(core));
  handle('ai:connect', (which, talk) => connectAi(core, which, talk));
  handle('ai:allow', (on) => core.letAis('Talk', on));
  handle('shared:release', (rel) => core.shared.release(rel));
  handle('shared:discard', (rel) => core.shared.discard(rel));

  // ---------- Workshop ----------
  handle('ws:list', () => core.workshop.list());
  handle('ws:picture', (id) => core.workshop.picture(String(id)));
  handle('ws:open', (id) => workshop.open(String(id)));
  handle('ws:close', () => workshop.close());
  handle('ws:stop', () => workshop.stop());
  handle('ws:place', (area) => workshop.place(area || {}));
  handle('ws:cover', () => workshop.cover());
  handle('ws:permit', (id, yes) => workshop.permit(String(id), !!yes));
  handle('ws:ai', (id, on) => core.workshop.allowAi(String(id), !!on));
  handle('ws:letPlay', (id) => core.agentServer.letPlay(String(id)));
  handle('ws:allow', (id) => core.workshop.allow(String(id)));
  handle('ws:check', (id) => core.workshop.check(String(id)));
  handle('ws:share', (id, seal) => core.workshop.share(String(id), String(seal || '')));
  handle('ws:versions', (id) => core.workshop.versions(String(id)));
  handle('ws:goBack', (id, rev) => core.workshop.goBack(String(id), Number(rev)).then(() => true));
  handle('ws:remove', (id) => core.workshop.remove(String(id)));
  handle('ai:allowApps', (on) => core.letAis('Apps', on));

  handle('dialog:pickFolder', async (title) => {
    const r = await dialog.showOpenDialog(win, { title: title || 'Choose a folder', properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('clipboard:write', (text) => clipboard.writeText(String(text)));
  handle('call:send', (payload) => core.sendCall(payload));
  handle('access:check', async (kind) => ({ answer: await access.check(kind), list: access.list(kind) }));
  handle('access:list', (kind) => access.list(kind));
  handle('access:open', (kind) => openInBrowser(access.address(kind))); // only ever one of the pages in access.js
  handle('screen:sources', async () => {
    const sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 400, height: 225 }, fetchWindowIcons: false });
    screenSources.clear();
    return sources
      .filter((s) => !/^Yinsi/.test(s.name))
      .map((s) => {
        screenSources.set(s.id, s);
        return { id: s.id, name: s.name, screen: s.id.startsWith('screen:'), thumb: s.thumbnail.toDataURL() };
      });
  });
  handle('screen:select', (id, audio) => { pendingScreen = { id, audio: !!audio }; });
  handle('gfx:get', () => ({ gpu: readGpuSetting(), gpuAtStart }));
  handle('gfx:set', (on) => {
    fs.mkdirSync(path.dirname(gfxFile), { recursive: true });
    fs.writeFileSync(gfxFile, JSON.stringify({ gpu: !!on }));
    return { gpu: !!on, gpuAtStart };
  });
  handle('app:restart', () => {
    app.relaunch(); // same program and arguments
    shutdown();
  });
  handle('pop:look', (look) => lookPopout(look || {}));
  handle('pop:move', movePopout);
  handle('pop:back', () => {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  handle('share:state', (st) => {
    if (st && st.on && !st.paused && typeof st.sourceId === 'string') showBorder(st.sourceId);
    else hideBorder();
  });
}

// Yinsi's own files (identity key, settings, chat history) are encrypted by the
// system, for this account on this computer: Windows DPAPI, the Mac's Keychain,
// or the key store of a Linux desktop. Without such a store Electron would
// "encrypt" with a password everyone knows. That protects nothing, so then
// they are saved plainly, and you are told.
function makeVault() {
  if (testing('YINSI_PLAIN_FILES') === '1' || !safeStorage.isEncryptionAvailable()) return null;
  if (process.platform === 'linux' && ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())) return null;
  return {
    encrypt: (text) => safeStorage.encryptString(text),
    decrypt: (buf) => safeStorage.decryptString(buf),
  };
}

async function startCore(dataDir) {
  for (;;) {
    const vault = makeVault();
    core = new Core(dataDir, {}, { vault });
    if (!vault && testing('YINSI_PLAIN_FILES') !== '1') core.startNotices.push({ level: 'warn', text: `${process.platform === 'linux' ? 'Yinsi found no key store on this computer (such as GNOME Keyring or KWallet)' : `${process.platform === 'darwin' ? 'Your Mac' : 'Windows'} can't encrypt files for Yinsi right now`}, so your identity, settings and chats are saved here unencrypted.` });
    try {
      await core.init();
      return true;
    } catch (e) {
      if (e.code !== 'VAULT_LOCKED') throw e;
      const r = await dialog.showMessageBox({
        type: 'warning',
        title: 'Yinsi',
        ...lockedWords(process.platform, !!vault),
        buttons: ['Quit', 'Start fresh'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (r.response !== 1) return false;
      for (const f of fs.readdirSync(dataDir)) {
        if (f.endsWith('.enc') || f === 'chat-history.log') fs.renameSync(path.join(dataDir, f), path.join(dataDir, `${f}.${Date.now()}.unreadable`));
      }
    }
  }
}

app.whenReady().then(async () => {
  const dataDir = path.join(app.getPath('userData'), 'yinsi');
  if (!(await startCore(dataDir))) { app.exit(0); return; }
  setupSession();
  workshop = new WorkshopHost({ core, win: () => (win && !win.isDestroyed() ? win : null), send });
  wireCore();
  setupIpc();
  // On a Mac, copy and paste only work through a menu.
  if (MAC) Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, ...(app.isPackaged ? [] : [{ role: 'viewMenu' }]), { role: 'windowMenu' }]));
  createWindow();
}).catch((e) => {
  dialog.showErrorBox('Yinsi could not start', String(e && e.stack ? e.stack : e));
  app.exit(1);
});

app.on('second-instance', (_e, argv) => {
  if (argv.includes('--close')) { shutdown(); return; }
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

// ---- closing: Yinsi shuts down completely, every process ----
// Save what's pending, close the connection, then exit. If anything takes
// longer than SHUTDOWN_LIMIT, exit anyway: closing the window always ends the app.
const SHUTDOWN_LIMIT = 2000;
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (workshop) workshop.stop();
  for (const w of BrowserWindow.getAllWindows()) w.destroy();
  const work = core ? core.shutdown() : Promise.resolve();
  const limit = new Promise((r) => setTimeout(r, SHUTDOWN_LIMIT));
  Promise.race([work.catch(() => {}), limit]).finally(() => app.exit(0));
}

app.on('window-all-closed', shutdown);
app.on('before-quit', (e) => {
  if (!shuttingDown) { e.preventDefault(); shutdown(); }
});
