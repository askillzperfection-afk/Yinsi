'use strict';
// Core: ties together identity, the peer link, transfers, the shared folder,
// chat and call signalling. It has no Electron dependency, so tests can run it
// headless.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { loadOrCreateIdentity, normalizeFingerprint, fingerprintOf } = require('./identity');
const { PeerLink, parseAddress } = require('./link');
const { Transfers } = require('./transfers');
const { SharedFolder } = require('./sync');
const vaultIo = require('./vault');
const { Voices, checkVoice } = require('./voices');
const { showsItself, startsPrograms } = require('./filetypes');
const { Internet } = require('./internet');
const invites = require('./invite');
const { AgentLine } = require('./agents');
const { Record } = require('./record');
const claudeSettings = require('./claude-settings');
const codex = require('./codex');
const { Library, isRule } = require('./library');
const { AgentServer } = require('./mcp');
const { Workshop } = require('./workshop');
const { BUILTINS } = require('./appkit');
const THEMES = require('./themes.json');
const { why } = require('./trouble');

const MAX_TEXT = 20000;
// What this copy of Yinsi can do. Sent in 'hello' so two copies that differ
// (each of you can change your own) only use features both sides have.
const PROTO = 1;
const FEATURES = ['chat', 'files', 'shared-folder', 'voice', 'screen', 'camera', 'screen-pause', 'chat-update', 'disappearing', 'typing', 'agents', 'agents-live', 'internet', 'workshop', 'call-resume', 'voice-notes', 'xfer-keep', 'sync-2', 'agent-tabs', 'check'];
// The reactions you can add to a message (one per person per message).
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '✅'];
// Disappearing-message timers: off, 1 hour, 1 day, 1 week.
const TTL_CHOICES = [0, 3_600_000, 86_400_000, 604_800_000];
const MAX_TIMER = 2 ** 31 - 1;
const samePath = (a, b) => !!a && !!b && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const LOG_FILE = 'chat-history.log';
const SHARED_RETRY = 30_000;
const SAVE_AFTER = 50; // chat history: what comes within this time is saved together
const SAVE_AGAIN = 10_000; // after it couldn't be
const OLD_HISTORY_FILE = 'chat-history.json';
const NEEDS_WINDOW = new Set(['voice', 'screen', 'camera', 'screen-pause', 'call-resume', 'voice-notes', 'workshop']);

function defaultConfig(dataDir) {
  const home = os.homedir();
  return {
    name: '', // asked at the first start; never the computer account's name, which can be a real one
    listenHost: '0.0.0.0',
    listenPort: 47820,
    peerAddress: '',
    peerFingerprint: '',
    sharedRoot: path.join(home, 'Documents', 'Yinsi App Shared'),
    downloadsDir: path.join(home, 'Downloads', 'Yinsi App'),
    keepHistory: true,
    theme: 'silver', // the colours, on this computer only: a name from themes.json
    shareQuality: 'auto', // screen sharing: auto | sharp (up to 4K) | smooth (up to 60 fps)
    typingIndicator: false, // off: you neither send nor see "typing…"
    chatTtl: 0, // disappearing messages for the whole chat (ms, 0 = off), shared by both sides
    chatTtlAt: 0, // when it was last changed, so the newer change wins
    micId: '', // audio/video devices chosen in Settings ('' = the system's default)
    speakerId: '',
    camId: '',
    micLabel: '', // their names, to show without listing devices
    speakerLabel: '',
    camLabel: '',
    volVoice: 100, // how loud the other person is on this computer: 0 to 200
    volScreen: 100, // the sound of the screen they share
    internetEnabled: true, // find each other through the public DHT and hole punching
    udpPort: 47820, // the UDP socket for that (any free port if taken)
    peerCert: '', // the peer's certificate, kept after the first connection (stronger meeting secret)
    dhtBootstrap: [], // tests only: a private DHT ([] = the public one)
    stunServers: null, // null = the defaults; [] = never ask STUN
    agentsEnabled: false, // the local door for Claude Code and Codex (127.0.0.1 only) is closed until you open it
    agentPort: 47870,
    agentToken: '',
    agentsAllow: 'code', // what this person's AI may do here: talk | code | ask (see AgentLine.setAllow)
    sharedWith: '', // whose shared folder it is: the last person you were paired with while using it
    people: {}, // identity code -> { name, folder, checked }: who you were paired with, to give each their own folder back
    invite: null, // { secret, until, folder, root }: the invite that is out (invite.js)
    joining: null, // { secret, until }: the invite we answered, until the first connection
    check: null, // our side of the number the two of you compare
    chatBeside: false, // the chat with the other person, opened beside your two AIs. No AI reads it, so it only shows there when asked for
    guided: false, // the first-start guide has been through the page about your AI: it doesn't come by itself again
    agentsPaused: false, // your human stopped the line between the AIs; stays so when Yinsi is opened again
    _dataDir: dataDir,
  };
}

class Core extends EventEmitter {
  /**
   * @param dataDir  where Yinsi keeps its own files
   * @param overrides  config values that win over defaults (tests)
   * @param opts.vault  encryption at rest ({encrypt, decrypt}); see vault.js
   * @param opts.window  false: run from a terminal (terminal.js), so without calls and the Workshop
   */
  constructor(dataDir, overrides = {}, opts = {}) {
    super();
    this.dataDir = dataDir;
    this.overrides = overrides;
    this.vault = opts.vault || null;
    this.messages = [];
    this.peerName = '';
    this.peerFeatures = [];
    this.hasWindow = opts.window !== false;
    this.features = this.hasWindow ? FEATURES : FEATURES.filter((f) => !NEEDS_WINDOW.has(f));
    this.pendingLog = [];
    this.logTimer = null;
    this.logWriting = Promise.resolve();
    this.logFails = false;
    this.toAck = []; // messages of theirs that we haven't said we have, because they aren't saved yet
    this.sweepTimer = null;
    this.startNotices = []; // said before there was a window to show them
    this.troubles = new Map(); // text -> when it was last said
  }

  /** Something went wrong. The same thing isn't said again within a minute: on a full disk it goes wrong all the time. */
  _trouble(what, e, then = '') {
    const text = `${what}${why(e)}${then}`;
    const now = Date.now();
    for (const [t, at] of this.troubles) if (now - at > 60_000) this.troubles.delete(t);
    if (this.troubles.has(text)) return;
    this.troubles.set(text, now);
    this.emit('notice', { level: 'warn', text });
  }

  async init() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    if (process.platform !== 'win32') await fsp.chmod(this.dataDir, 0o700).catch(() => {}); // other accounts on this computer can't look in
    this.identity = await loadOrCreateIdentity(this.dataDir, this.vault);
    this.config = { ...defaultConfig(this.dataDir), ...this.overrides };
    // The key was readable, so if this isn't, it is damaged and not another account's.
    const savedCfg = await vaultIo.readText(this.vault, this._cfgPath()).catch((e) => { if (e.code === 'VAULT_LOCKED') return ''; throw e; });
    if (savedCfg !== null) {
      try { Object.assign(this.config, JSON.parse(savedCfg)); } catch { // damaged: kept beside the new ones
        const file = `${this._cfgPath()}${this.vault ? '.enc' : ''}`;
        await fsp.rename(file, `${file}.${Date.now()}.unreadable`).catch(() => {});
        this.startNotices.push({ level: 'warn', text: 'Yinsi\'s settings were damaged, so they are back to how they were at the start. Your chats and files are still there. Pair again with the other person.' });
      }
    }
    delete this.config._dataDir;
    if (!this.config.sharedWith && this.config.peerFingerprint) this.config = this._withFolder({ ...this.config, sharedWith: this.config.peerFingerprint }); // from before this was kept

    this.link = new PeerLink(this.identity);
    this.transfers = new Transfers(this.link);
    this.shared = new SharedFolder({
      stateDir: this.dataDir, link: this.link, transfers: this.transfers,
      myFingerprint: this.identity.fingerprint,
    });

    this.internet = new Internet({ identity: this.identity, link: this.link });
    this.internet.on('status', () => this._statusSoon());
    this.internet.on('joined', (j) => this._joined(j).catch((e) => this.emit('notice', { level: 'warn', text: `Invite: ${e.message}` })));
    this.internet.on('meet-over', () => this._saveConfig({ invite: null, joining: null }).catch(() => {}));
    this.link.on('peer-cert', (der) => this._rememberPeerCert(der));
    this.link.on('status', () => this.emit('status', this.status()));
    this.link.on('rejected', (r) => this.emit('notice', {
      level: 'warn',
      text: `Refused a connection from ${r.remote}: its identity code isn't the one you saved.`,
    }));
    this.link.on('connected', () => {
      this.internet.linkChanged(true);
      if (this.config.joining) this._saveConfig({ joining: null }).catch(() => {}); // it did its work
      this._startCheck();
      this._sendHello();
      for (const m of this.messages) {
        if (m.from !== 'me' || m.kind !== 'text' || m.status === 'delivered' || this._elsewhere(m)) continue;
        if (m.deleted) { m.ackedRev = m.myRev; continue; } // deleted before it ever arrived: nothing to send
        this._sendChatWire(m);
      }
    });
    this.link.on('disconnected', () => {
      setImmediate(() => this.internet.linkChanged(this.link.connected));
      this.peerFeatures = [];
      this.emit('call', { action: 'link-lost' });
      this.emit('status', this.status());
    });
    this.link.on('message', (m) => this._onMessage(m));

    this.transfers.on('update', (v) => {
      this.emit('transfer', v);
      if (v.kind !== 'chat') return;
      this._keepTransfers(v.state);
      const msg = this.messages.find((x) => x.transferId === v.id);
      if (msg && ['done', 'failed', 'canceled', 'declined'].includes(v.state)) {
        msg.fileState = v.state;
        msg.filePath = v.path;
        this._logSoon(msg);
      }
    });
    this.transfers.on('error', (e) => this._trouble('File transfer: ', e));
    this.transfers.on('offer', (v) => {
      if (v.kind !== 'chat') return;
      const known = this.messages.find((x) => x.id === `f-${v.id}`);
      if (known) { delete known.fileState; this._updateMessage(known); return; } // offered again after a restart
      this._addMessage(this._withTtl({
        id: `f-${v.id}`, from: 'peer', kind: 'file', transferId: v.id,
        name: v.name, size: v.size, ts: Date.now(),
      }, this.config.chatTtl));
      if (showsItself(v.name, v.size) && this._pictureQuota()) {
        this.transfers.accept(v.id, this.config.downloadsDir).catch((e) => this._trouble(`Could not save ${v.name}: `, e));
      }
    });
    this.shared.on('changed', () => { if (this.library) this.library.invalidate(); this.emit('shared-changed'); });
    this.shared.on('status', (s) => this.emit('shared-status', s));
    this.shared.on('progress', (v) => this.emit('shared-progress', v));
    this.shared.on('error', (e) => this._trouble('Shared folder: ', e));
    this.shared.on('clash', ({ rel }) => { // several at once make one notice
      this.clashed = [...(this.clashed || []), rel.split('/').pop()];
      clearTimeout(this.clashTimer);
      this.clashTimer = setTimeout(() => {
        const n = this.clashed;
        this.clashed = [];
        this.emit('notice', { level: 'info', text: `You both changed ${n.length === 1 ? `"${n[0]}"` : `${n.length} files`}. Choose what to keep in the Shared folder.` });
      }, 900);
    });
    this.came = {}; // what the other person did that we have yet to say: see _tell
    this.shared.on('theirs', ({ rel, how }) => {
      if (isRule(rel)) this._tell('rules', rel.split('/').slice(2).join('/'), how);
      else if (how !== 'removed' && startsPrograms(rel)) this._tell('settings', rel, how);
    });
    this.shared.on('held', (h) => this.emit('notice', {
      level: 'warn', held: true,
      text: `Held "${h.rel.split('/').pop()}" for review: it's a program or shortcut. Say what happens to it in the AI tab or the shared folder.`,
    }));

    this.voices = new Voices(path.join(this.dataDir, 'voice'), this.vault);
    this.savingVoices = new Set();
    this.transfers.setPeer(this.config.peerFingerprint);
    await this._loadTransfers();
    await this._loadHistory();
    await this._pruneVoices();
    await this._initAgents(); // before connecting, so the AI line is there when the peer says hello
    this.link.configure(this.config);
    this.link.start();
    this.internet.configure(this._internetCfg());
    await fsp.mkdir(this.config.downloadsDir, { recursive: true }).catch(() => {});
    await this._startShared();
  }

  /** Note whose folder it is. A folder is shared with one person, so nobody else gets it back later. */
  _withFolder(c) {
    if (!c.sharedWith) return c;
    const people = {};
    for (const [fp, p] of Object.entries(c.people || {})) people[fp] = samePath(p.folder, c.sharedRoot) ? { ...p, folder: '' } : p;
    people[c.sharedWith] = { ...people[c.sharedWith], folder: c.sharedRoot };
    return { ...c, people };
  }

  /**
   * What the shared folder means for pairing with this code. null: nothing to
   * ask. { back }: the folder you had with them comes back. { files, size,
   * name }: it holds files from your time with someone else.
   */
  async folderFor(code) {
    const fp = normalizeFingerprint(code);
    const { sharedWith, people } = this.config;
    if (!fp || fp === this.identity.fingerprint || !sharedWith || fp === sharedWith) return null;
    if (people[fp] && people[fp].folder) return { back: people[fp].folder };
    return this.folderForNew();
  }

  /** The same for someone whose code we don't have yet: an invite can be for anyone. */
  async folderForNew() {
    const { sharedWith, people } = this.config;
    if (!sharedWith) return null;
    const { files, size } = await this.shared.holds();
    return files ? { files, size, name: (people[sharedWith] && people[sharedWith].name) || '' } : null;
  }

  /** The folder to use with someone else: theirs from before, the same one, or an empty one beside it. */
  async _folderWith(fp, how) {
    const { sharedRoot, people } = this.config;
    if (people[fp] && people[fp].folder) return people[fp].folder;
    if (how === 'keep') return sharedRoot;
    const { files, older } = await this.shared.holds();
    if (!files && !older) return sharedRoot;
    const usual = defaultConfig(this.dataDir).sharedRoot;
    const base = fs.existsSync(path.dirname(sharedRoot)) ? sharedRoot : usual;
    const name = path.basename(base).replace(/ \d+$/, '') || path.basename(usual); // a whole drive has no name
    const dir = path.dirname(base);
    const taken = (p) => fs.existsSync(p) || Object.values(people).some((x) => samePath(x.folder, p));
    for (let n = 2; ; n++) if (!taken(path.join(dir, `${name} ${n}`))) return path.join(dir, `${name} ${n}`);
  }

  /** Start the shared folder. If its drive isn't there, the rest of Yinsi works and this tries again. */
  async _startShared() {
    clearTimeout(this.sharedTimer);
    if (this.shuttingDown || this.stopped) return;
    try {
      this.shared.myName = this.config.name;
      await this.shared.start(this.config.sharedRoot, this.config.peerFingerprint);
      this.sharedDown = false;
    } catch (e) {
      if (!this.sharedDown) {
        const n = { level: 'warn', text: `Can't open the shared folder ${this.config.sharedRoot}. Yinsi keeps trying; you can pick another one in Settings.` };
        this.startNotices.push(n);
        this.emit('notice', n);
      }
      this.sharedDown = true;
      this.sharedTimer = setTimeout(() => this._startShared(), SHARED_RETRY);
    }
  }

  // ---------- internet: DHT + hole punching ----------

  _internetCfg() {
    const c = this.config;
    return {
      enabled: !!c.internetEnabled, peerFingerprint: c.peerFingerprint, peerCert: c.peerCert || '',
      udpPort: c.udpPort, bootstrap: c.dhtBootstrap || [], stun: Array.isArray(c.stunServers) ? c.stunServers : undefined,
      meet: c.joining ? { role: 'join', ...c.joining } : c.invite ? { role: 'invite', secret: c.invite.secret, until: c.invite.until } : null,
    };
  }

  // ---------- an invite, and the number you compare ----------

  /** Change what Yinsi itself keeps in the settings, and tell the window. */
  async _saveConfig(patch) {
    Object.assign(this.config, patch);
    this.internet.configure(this._internetCfg());
    this.emit('config', this.publicConfig());
    await this._writeConfig();
  }

  _needInternet() {
    if (!this.config.internetEnabled) throw new Error('An invite needs "Find each other over the internet". Turn it on in Settings first.');
  }

  /**
   * Make an invite; an earlier one stops working. folder: what someone new
   * gets, as in updateConfig ('keep', or root for another folder).
   */
  async makeInvite({ folder = '', root = '' } = {}) {
    this._needInternet();
    const secret = crypto.randomBytes(16).toString('hex');
    await this._saveConfig({ joining: null, invite: { secret, until: Math.floor((Date.now() + invites.LASTS) / 1000) * 1000, folder: String(folder), root: String(root) } });
    return this.publicConfig().invite;
  }

  async withdrawInvite() { await this._saveConfig({ invite: null }); }

  /** Is this an invite we can use? Also what folderFor says about who made it. */
  async lookAtInvite(text) {
    const { fp, until } = invites.readCode(text);
    if (fp === this.identity.fingerprint) throw new Error('This is your own invite. Send it to the person you want to connect with.');
    if (until <= Date.now()) throw new Error('This invite is over. Ask for a new one.');
    return { folder: await this.folderFor(fp), name: (this.config.people[fp] || {}).name || '' };
  }

  async acceptInvite(text, { sharedFolder = '', sharedRoot = '' } = {}) {
    this._needInternet();
    await this.lookAtInvite(text);
    const { fp, secret, until } = invites.readCode(text);
    return this._pairWith(fp, { sharedFolder, sharedRoot }, { secret, until });
  }

  /** Someone answered our invite: the first one counts. */
  async _joined({ fp, secret }) {
    const { invite } = this.config;
    if (!invite || invite.secret !== secret) return;
    this.config.invite = null;
    this.guest = fp;
    await this._pairWith(fp, { sharedFolder: invite.folder, sharedRoot: invite.root }, null);
    this.emit('config', this.publicConfig());
  }

  _pairWith(fp, folder, joining) {
    const same = fp === this.config.peerFingerprint;
    // The folder was picked for someone new. Whoever we shared one with before gets theirs back.
    const known = same || fp === this.config.sharedWith || !!(this.config.people[fp] && this.config.people[fp].folder);
    return this.updateConfig({
      peerFingerprint: fp, ...(same ? {} : { peerAddress: '' }), // that was someone else's
      ...(known ? {} : { sharedFolder: folder.sharedFolder, ...(folder.sharedRoot ? { sharedRoot: folder.sharedRoot } : {}) }),
    }, { invite: null, joining, ...(same && this.config.check && this.config.check.number ? {} : { check: null }) });
  }

  /** The number for this connection's person: made once, and kept until you pair again. */
  _startCheck() {
    const fp = this.config.peerFingerprint;
    this.check = new invites.Check({
      mine: this.identity.fingerprint, theirs: fp,
      state: this.config.check && this.config.check.fp === fp ? this.config.check : null,
      send: (m) => this.link.send({ t: 'check', ...m }),
      save: (st) => { if (this.config.peerFingerprint === fp) this._saveConfig({ check: { ...st, fp } }).catch(() => {}); },
    });
  }

  /** You compared the number: it was the same, or it wasn't and Yinsi lets go of whoever this is. */
  async compared(same) {
    const { peerFingerprint: fp, check, people } = this.config;
    if (!fp || !check || check.fp !== fp || !check.number) throw new Error('There is no number to compare yet.');
    if (!same) return this.updateConfig({ peerFingerprint: '', peerAddress: '' });
    await this._saveConfig({ people: { ...people, [fp]: { ...people[fp], checked: Date.now() } } });
    return this.publicConfig();
  }

  async _rememberPeerCert(der) {
    const b64 = Buffer.from(der).toString('base64');
    if (b64 === this.config.peerCert) return;
    try {
      if (fingerprintOf(new crypto.X509Certificate(der).toString()) !== this.config.peerFingerprint) return;
    } catch { return; }
    this.config.peerCert = b64;
    await this._writeConfig().catch(() => {});
    this.internet.configure(this._internetCfg());
  }

  _rememberName() {
    const fp = this.config.peerFingerprint;
    const known = this.config.people[fp];
    if (!fp || !this.peerName || (known && known.name === this.peerName)) return;
    this.config.people = { ...this.config.people, [fp]: { ...known, name: this.peerName } };
    this._writeConfig().catch(() => {});
  }

  _statusSoon() {
    if (this.statusTimer) return;
    this.statusTimer = setTimeout(() => { this.statusTimer = null; this.emit('status', this.status()); }, 200);
  }

  // ---------- AI tab: the line between the two AIs, library, local MCP server ----------

  async _initAgents() {
    this.line = new AgentLine({
      dataDir: this.dataDir, vault: this.vault, link: this.link, transfers: this.transfers,
      myFingerprint: this.identity.fingerprint,
    });
    await this.line.init();
    this.record = new Record({ dataDir: this.dataDir, vault: this.vault, peer: () => ({ fp: this.config.peerFingerprint, name: this.peerName }) });
    await this.record.init();
    this.record.on('changed', () => this.emit('agents-changed'));
    this.record.on('error', (e) => this._trouble('The record couldn\'t be saved: ', e));
    this.line.on('decided', (what, more) => this.record.add(what, more));
    this.line.setPeer(this.config.peerFingerprint);
    this.line.setAllow(this.config.agentsAllow);
    this.line.setPaused(!!this.config.agentsPaused);
    this.line.on('held', () => { if (this.line.held.size === 1) this.emit('agents-ask', 'peer'); }); // once, until you have answered
    this.line.on('out', () => { if (this.line.outbox.size === 1) this.emit('agents-ask', 'me'); });
    this.library = this.library || new Library();
    this.library.setRoot(this.config.sharedRoot);
    await this.library.ensureFolders().catch(() => {});
    if (this.hasWindow) await this._initWorkshop();
    this.agentServer = new AgentServer({
      line: this.line, library: this.library, workshop: this.workshop,
      info: () => ({
        peerName: this.peerName, myName: this.config.name, connected: this.link.connected,
        peerLine: this.peerHas('agents'), peerLive: this.peerHas('agents-live'),
        codeDir: path.join(this.config.downloadsDir, 'Yinsi code'),
      }),
    });
    let changedTimer = null;
    this.line.on('changed', () => {
      if (changedTimer) return;
      changedTimer = setTimeout(() => { changedTimer = null; this.emit('agents-changed'); }, 120);
    });
    this.line.on('error', (e) => this._trouble('AI line: ', e));
    if (!this.config.agentToken) {
      this.config.agentToken = crypto.randomBytes(24).toString('hex');
      await this._writeConfig();
    }
    await this._applyAgentServer();
  }

  /** The apps both people use. They need a window to be in. */
  async _initWorkshop() {
    this.workshop = new Workshop({
      dataDir: this.dataDir, vault: this.vault, link: this.link, myFingerprint: this.identity.fingerprint, builtins: BUILTINS,
    });
    await this.workshop.init();
    this.workshop.setPeer(this.config.peerFingerprint);
    this.workshop.on('changed', () => this.emit('workshop-changed'));
    this.workshop.on('decided', (what, { from, ...more }) => {
      const other = from && from !== this.config.peerFingerprint; // an app from someone we were paired with before
      this.record.add(what, { ...more, ...(other ? { who: { fp: from, name: (this.config.people[from] || {}).name } } : {}) });
    });
    this.workshop.on('error', (e) => this._trouble('Workshop: ', e));
  }

  async _applyAgentServer() {
    this.agentError = '';
    try {
      if (this.config.agentsEnabled) await this.agentServer.start(this.config.agentPort, this.config.agentToken);
      else await this.agentServer.stop();
    } catch (e) {
      this.agentError = e.message;
    }
    this.emit('agents-changed');
  }

  agentsStatus() {
    const s = this.agentServer;
    return {
      enabled: !!this.config.agentsEnabled, running: s.running, port: this.config.agentPort, error: this.agentError || '',
      url: s.running ? s.url() : '', lastCall: s.lastCall, client: s.clientName,
      peerHasAgents: this.peerHas('agents'), connected: this.link.connected,
    };
  }

  /** Everything the AI view shows: the tabs, and the last `limit` messages of one of them (the latest, if it isn't said which). */
  agentsState(limit = 150, tab = null) {
    const L = this.line;
    const v = L.view;
    if (tab) tab = L.real(tab); // the one you look at may have gone into another
    const n = Math.max(1, Math.min(100_000, Number(limit) || 150));
    const tabs = L.tabs ? L.tabList() : [];
    const at = tabs.find((t) => t.id === tab) || tabs.find((t) => !t.past) || tabs.find((t) => t.id && !t.hidden) || tabs[0];
    const list = v.list.filter((e) => e.type !== 'refused' && (!at || L.tabOf(e) === at.id)); // that shows on the message itself
    const last = v.list[v.list.length - 1];
    // Held back from a tab nothing was said in yet: that one doesn't show, so it is here, wherever you look.
    const all = L.outList();
    const out = all.filter((o) => !at || o.tab === at.id || !tabs.some((t) => t.id === o.tab));
    for (const t of tabs) t.out = all.filter((o) => o.tab === t.id).length;
    return {
      tabs, tab: at ? at.id : '', tabbed: L.tabs, latest: last ? `${L.side(last)}${last.seq}` : '',
      waiting: at ? at.unread : L.unread().length, more: list.length > n,
      status: this.agentsStatus(), paused: L.paused, allow: L.allow, held: at ? at.held : L.heldIn(), heldAnywhere: L.held.size > 0 || all.length > 0, out, peerPaused: L.peerLive.state === 'paused',
      me: at ? at.me : L.live, anywhere: L.live, peerAnywhere: L.peerLive.state,
      peer: { ...L.peerLive, ...(at ? { state: at.peer, read: at.id ? (L.peerLive.tabs[at.id] || {}).read || 0 : L.peerLive.read } : {}), tabs: undefined, live: this.peerHas('agents-live') },
      offers: [...v.offers.values()].map((o) => { const { transfer: x, state } = this.line.offerStatus(o); return { ...o, state, pct: x && x.size ? Math.floor((x.done / x.size) * 100) : 0 }; }),
      messages: list.slice(-n).map((e) => ({ id: `${this.line.side(e)}${e.seq}`, seq: e.seq, side: this.line.side(e), by: e.by, type: e.type, ts: e.ts, body: e.body, gate: L.gateOf(e) })),
    };
  }

  /**
   * The other person added, changed or removed rules for the AIs, or settings of
   * a project that can start programs. Those are there right away, without a
   * question; we say so, several at once in one note.
   */
  _tell(kind, name, how) {
    this.record.add(kind, { how, text: name });
    if (!this.came[kind]) {
      const came = new Map();
      const timer = setTimeout(() => {
        delete this.came[kind];
        const hows = new Set(came.values());
        const did = hows.size === 1 ? [...hows][0] : 'changed';
        const names = [...came.keys()];
        const one = names[0].replace(/\p{C}/gu, '');
        const rules = kind === 'rules';
        const short = `${this.peerName || 'The other person'} ${did} ${rules ? 'rules for the AIs' : 'project settings that can start programs'}`;
        const cut = one.length <= 60 ? one : rules ? `${one.slice(0, 60)}\u2026` : `\u2026${one.slice(-60)}`; // of a path the end says most
        const then = rules ? `${did === 'removed' ? 'They were' : 'They are'} in Library${path.sep}Guidance in the shared folder.` : 'Have a look before you open that project.';
        this.emit('told', { kind, short, text: `${short}: ${names.length === 1 ? `"${cut}"` : `${names.length} files`}. ${then}` });
      }, 900);
      this.came[kind] = { came, timer };
    }
    const { came } = this.came[kind];
    const was = came.get(name);
    came.set(name, was && was !== how ? (was === 'added' && how === 'changed' ? 'added' : 'changed') : how);
  }

  /**
   * Which AIs of this computer have Yinsi in their settings. If neither has, the
   * switches below are for Claude Code, which may have been set up by hand.
   */
  aisAdded({ claudeList, codexFile } = {}) {
    const url = `http://127.0.0.1:${this.config.agentPort}/mcp/${this.config.agentToken}`;
    return { claude: claudeSettings.added(url, claudeList), codex: codex.added(url, codexFile), url };
  }

  _switches(which, { claudeFile, codexFile, ...more } = {}) {
    const has = this.aisAdded({ codexFile, ...more });
    return [
      ...(has.claude || !has.codex ? [{ on: () => claudeSettings[`${which.toLowerCase()}Allowed`](claudeFile), set: (v) => claudeSettings[`allow${which}`](v, claudeFile) }] : []),
      ...(has.codex ? [{ on: () => codex[`${which.toLowerCase()}Allowed`](codexFile), set: (v) => codex[`allow${which}`](v, codexFile) }] : []),
    ];
  }

  /** Do your AIs go ahead without asking? which: 'Talk' or 'Apps'. */
  aisMay(which, files) { return this._switches(which, files).every((s) => s.on()); }

  /** The switches that let them. */
  letAis(which, on, files) {
    if (!['Talk', 'Apps'].includes(which)) throw new Error('Unknown choice');
    const was = this.aisMay(which, files);
    for (const s of this._switches(which, files)) s.set(!!on);
    const is = this.aisMay(which, files);
    if (is !== was) this.record.add(`${was ? 'ask' : 'free'}${which}`);
  }

  async agentsConfig(patch) {
    if ('allow' in patch) {
      if (!['talk', 'code', 'ask'].includes(patch.allow)) throw new Error('Unknown choice');
      if (patch.allow !== this.line.allow) this.record.add(patch.allow);
      this.line.setAllow(this.config.agentsAllow = patch.allow);
    }
    if ('paused' in patch) {
      if (!!patch.paused !== this.line.paused) this.record.add(patch.paused ? 'pause' : 'continue');
      this.line.setPaused(this.config.agentsPaused = !!patch.paused); // at once; the rest can take a moment
    }
    if ('enabled' in patch) this.config.agentsEnabled = !!patch.enabled;
    if ('port' in patch) {
      const p = Number(patch.port);
      if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error('Port must be a number from 1024 to 65535');
      this.config.agentPort = p;
    }
    if (patch.newToken) this.config.agentToken = crypto.randomBytes(24).toString('hex');
    await this._writeConfig();
    await this._applyAgentServer();
    return this.agentsStatus();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.sweepTimer);
    clearTimeout(this.sharedTimer);
    clearTimeout(this.statusTimer);
    if (this.internet) this.internet.stop();
    if (this.agentServer) this.agentServer.stop();
    this.link.stop();
    this.shared.stop();
  }

  /**
   * The app is closing. Save what is pending (chat history, the shared
   * folder's index, partial downloads so they resume), then close the link.
   */
  async shutdown() {
    if (this.shuttingDown) return this.shuttingDown;
    clearTimeout(this.sweepTimer);
    clearTimeout(this.sharedTimer);
    clearTimeout(this.clashTimer);
    for (const c of Object.values(this.came || {})) clearTimeout(c.timer);
    this.shuttingDown = (async () => {
      await this._flushLog().catch(() => {});
      if (this.agentServer) await this.agentServer.stop().catch(() => {});
      if (this.line) await this.line.shutdown().catch(() => {});
      if (this.record) await this.record.flush().catch(() => {});
      if (this.workshop) await this.workshop.shutdown().catch(() => {});
      await this.shared.shutdown().catch(() => {});
      await this.transfers.shutdown().catch(() => {});
      clearTimeout(this.keepTimer);
      await this._saveTransfers().catch(() => {});
      clearTimeout(this.statusTimer);
      this.internet.stop();
      this.link.stop();
    })();
    return this.shuttingDown;
  }

  _writeConfig() { return vaultIo.writeText(this.vault, this._cfgPath(), JSON.stringify(this.config, null, 2), { flush: true }); }
  _cfgPath() { return path.join(this.dataDir, 'config.json'); }
  _logPath() { return path.join(this.dataDir, LOG_FILE); }

  _sendHello() {
    this.link.send({ t: 'hello', name: this.config.name, proto: PROTO, features: this.features });
  }

  /** True when both copies of Yinsi support a feature. */
  peerHas(feature) {
    return this.peerFeatures.includes(feature);
  }

  status() {
    const s = this.link.status();
    return {
      ...s,
      peerName: this.peerName,
      peerFeatures: this.peerFeatures,
      myFingerprint: this.identity.fingerprint,
      myName: this.config.name,
      internet: this.internet ? this.internet.status() : null,
    };
  }

  publicConfig() {
    const { invite, joining, check, people, peerFingerprint: fp } = this.config;
    const code = invite && invite.until > Date.now() ? invites.writeCode({ ...invite, fp: this.identity.fingerprint }) : '';
    return {
      ...this.config, myFingerprint: this.identity.fingerprint,
      invite: code ? { code, text: invites.message(code), until: invite.until } : null,
      joining: joining ? { until: joining.until } : null,
      check: fp ? { number: check && check.fp === fp ? check.number : '', checked: (people[fp] || {}).checked || 0 } : null,
    };
  }

  /**
   * patch.sharedFolder: what someone new gets, 'keep' for the folder as it is.
   * Without it they start with an empty one, so nothing goes along by accident.
   * own: what only Yinsi itself may set, not the window.
   */
  async updateConfig(patch, own = {}) {
    const to = 'peerFingerprint' in patch ? normalizeFingerprint(patch.peerFingerprint) : '';
    const folder = to && to !== this.identity.fingerprint && this.config.sharedWith && to !== this.config.sharedWith && !patch.sharedRoot
      ? await this._folderWith(to, patch.sharedFolder) : '';
    let next = { ...this.config };
    if ('name' in patch) next.name = String(patch.name).trim().slice(0, 40) || 'Me';
    if ('peerFingerprint' in patch) {
      const fp = normalizeFingerprint(patch.peerFingerprint);
      if (patch.peerFingerprint && !fp) throw new Error('That identity code is not valid: it should be 64 letters and digits (0-9, A-F).');
      if (fp && fp === this.identity.fingerprint) throw new Error('That is your own identity code. Paste the other person\'s code instead.');
      if (fp !== next.peerFingerprint) Object.assign(next, { invite: null, joining: null, check: null, peerCert: '', volVoice: 100, volScreen: 100, agentsAllow: 'code' }); // a different peer
      next.peerFingerprint = fp;
    }
    Object.assign(next, own);
    if ('internetEnabled' in patch) next.internetEnabled = !!patch.internetEnabled;
    if ('peerAddress' in patch) {
      const a = String(patch.peerAddress).trim();
      if (a && !parseAddress(a)) throw new Error('Peer address should look like 10.66.66.2:47820');
      next.peerAddress = a;
    }
    if ('listenPort' in patch) {
      const p = Number(patch.listenPort);
      if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new Error('Port must be a number from 1024 to 65535');
      next.listenPort = p;
    }
    if ('listenHost' in patch) next.listenHost = String(patch.listenHost).trim() || '0.0.0.0';
    if ('sharedRoot' in patch && patch.sharedRoot) next.sharedRoot = path.resolve(String(patch.sharedRoot));
    if (folder) next.sharedRoot = folder;
    if (to) next.sharedWith = to;
    else if (!next.peerFingerprint && next.sharedRoot !== this.config.sharedRoot) next.sharedWith = ''; // picked for whoever comes next
    next = this._withFolder(next);
    if ('downloadsDir' in patch && patch.downloadsDir) next.downloadsDir = path.resolve(String(patch.downloadsDir));
    for (const k of ['volVoice', 'volScreen']) if (Number.isFinite(patch[k])) next[k] = Math.max(0, Math.min(200, Math.round(patch[k])));
    if (Object.hasOwn(THEMES, patch.theme || '')) next.theme = patch.theme;
    if ('chatBeside' in patch) next.chatBeside = !!patch.chatBeside;
    if ('guided' in patch) next.guided = !!patch.guided;
    if ('keepHistory' in patch) next.keepHistory = !!patch.keepHistory;
    if ('typingIndicator' in patch) next.typingIndicator = !!patch.typingIndicator;
    if ('shareQuality' in patch) next.shareQuality = ['sharp', 'smooth'].includes(patch.shareQuality) ? patch.shareQuality : 'auto';
    for (const k of ['micId', 'speakerId', 'camId', 'micLabel', 'speakerLabel', 'camLabel']) {
      if (k in patch) next[k] = typeof patch[k] === 'string' ? patch[k].slice(0, 300) : '';
    }

    const leaving = next.peerFingerprint !== this.config.peerFingerprint ? this.config.peerFingerprint : '';
    if (leaving) { // saved before the new pairing is
      this._keepWith(leaving);
      await Promise.all([this._flushLog(), this._saveTransfers(), this.line && this.line.flush()].map((p) => Promise.resolve(p).catch(() => {}))); // if that fails, it is still right until Yinsi closes
    }
    const restartShared = next.sharedRoot !== this.config.sharedRoot || next.peerFingerprint !== this.config.peerFingerprint;
    const recoloured = next.theme !== this.config.theme;
    this.config = next;
    if (recoloured) this.emit('theme', next.theme);
    await this._writeConfig();
    if (leaving) this._keepWith(leaving); // said while that was being saved
    if (leaving || !this.config.peerFingerprint) this.peerName = (next.people[next.peerFingerprint] || {}).name || ''; // not the last one's
    this.transfers.setPeer(this.config.peerFingerprint);
    if (this.workshop) this.workshop.setPeer(this.config.peerFingerprint);
    if (this.line) { this.line.setPeer(this.config.peerFingerprint); this.line.setAllow(this.config.agentsAllow); } // before connecting, or it would forget the peer is there
    this.link.configure(this.config);
    this.internet.configure(this._internetCfg());
    if (restartShared) { this.sharedDown = false; await this._startShared(); } // says so if it can't, and keeps trying
    if (this.library) { this.library.setRoot(this.config.sharedRoot); await this.library.ensureFolders().catch(() => {}); }
    await fsp.mkdir(this.config.downloadsDir, { recursive: true }).catch(() => {});
    if (!this.config.keepHistory) await this._deleteLog();
    else if ('keepHistory' in patch) await this._compactLog();
    if ('keepHistory' in patch) await this._saveTransfers().catch(() => {});
    if ('keepHistory' in patch) await this.voices.keep(this._voiceIds(), this.config.keepHistory);
    this.shared.myName = this.config.name;
    if (this.link.connected && 'name' in patch) this._sendHello();
    this.emit('status', this.status());
    return this.publicConfig();
  }

  // ---------- chat ----------

  // Chat history is an append-only log: one line per message snapshot (the
  // latest line for an id wins). With a vault, each line is encrypted on its
  // own, so adding a message never rewrites the whole history. The log is
  // compacted on start when it has grown well past the number of messages.

  async _loadHistory() {
    // A history file from an older version: move it into the log.
    const old = path.join(this.dataDir, OLD_HISTORY_FILE);
    let legacy = null;
    try { legacy = JSON.parse(await fsp.readFile(old, 'utf8')); } catch {}
    if (!this.config.keepHistory) {
      await fsp.rm(old, { force: true });
      return;
    }
    const byId = new Map();
    let lines = 0;
    if (Array.isArray(legacy)) for (const m of legacy) if (m && m.id) byId.set(m.id, m);
    for (const line of await vaultIo.readLines(this._logPath())) {
      lines++;
      const json = vaultIo.openLine(this.vault, line);
      if (!json) continue;
      try {
        const m = JSON.parse(json);
        if (m && typeof m.id === 'string') { byId.delete(m.id); byId.set(m.id, m); }
      } catch {}
    }
    const now = Date.now();
    this.messages = [...byId.values()]
      .filter((m) => !(m.expiresAt && m.expiresAt <= now)) // disappeared while Yinsi was closed
      .sort((a, b) => (a.ts || 0) - (b.ts || 0));
    for (const m of this.messages) {
      if (m.kind === 'file' && !m.fileState && !this.transfers.get(m.transferId)) m.fileState = 'interrupted';
    }
    const expired = byId.size !== this.messages.length;
    if (legacy || expired || lines > this.messages.length * 2 + 200) await this._compactLog();
    if (legacy) await fsp.rm(old, { force: true });
    this._scheduleSweep();
  }

  // Unfinished file transfers in the chat go on after a restart. Like the
  // history itself, they are only kept on disk if you keep history.
  async _loadTransfers() {
    if (!this.config.keepHistory) return;
    try { this.transfers.restore(JSON.parse(await vaultIo.readText(this.vault, path.join(this.dataDir, 'transfers.json')) || '[]')); } catch {}
  }

  async _saveTransfers() {
    const list = this.config.keepHistory ? this.transfers.snapshot() : [];
    const file = path.join(this.dataDir, 'transfers.json');
    const text = JSON.stringify(list);
    if (text === this.keptTransfers) return;
    this.keptTransfers = text;
    if (list.length) await vaultIo.writeText(this.vault, file, text);
    else await vaultIo.removeText(file);
  }

  /** Saved when a transfer starts, stops or changes state, not for every bit of progress. */
  _keepTransfers(state) {
    if (['sending', 'receiving'].includes(state) && this.keepTimer) return;
    clearTimeout(this.keepTimer);
    this.keepTimer = setTimeout(() => { this.keepTimer = null; this._saveTransfers().catch(() => {}); }, ['sending', 'receiving'].includes(state) ? 3000 : 200);
  }

  /** Rewrite the log with one line per message, in turn with what is being added to it. */
  async _compactLog() {
    if (!this.config.keepHistory) return;
    this.logWriting = this.logWriting.catch(() => {}).then(async () => {
      const waiting = this.pendingLog; // all of that is in the new one too
      this.pendingLog = [];
      const body = this.messages.map((m) => `${vaultIo.sealLine(this.vault, JSON.stringify(m))}\n`).join('');
      try { await vaultIo.writeAtomic(this._logPath(), body); } catch (e) { this.pendingLog = [...waiting, ...this.pendingLog]; throw e; }
    });
    await this.logWriting;
  }

  async _deleteLog() {
    clearTimeout(this.logTimer);
    this.logTimer = null;
    await this.logWriting.catch(() => {}); // a failed save must not stop the deletion
    this.pendingLog = [];
    this._ackSaved();
    this.logWriting = fsp.rm(this._logPath(), { force: true });
    await this.logWriting;
  }

  _logSoon(m) {
    if (!this.config.keepHistory) return;
    this.pendingLog.push(vaultIo.sealLine(this.vault, JSON.stringify(m)));
    if (!this.logTimer) this._saveIn(SAVE_AFTER); // counted from the first: with one after the other it would never be
  }

  _saveIn(ms) {
    clearTimeout(this.logTimer);
    this.logTimer = setTimeout(() => this._flushLog().then(() => { this.logFails = false; }, (e) => {
      if (!this.logFails) this._trouble('Could not save chat history: ', e, '. Yinsi keeps trying.');
      this.logFails = true;
      if (!this.stopped && !this.shuttingDown) this._saveIn(SAVE_AGAIN);
    }), ms);
  }

  _flushLog() {
    clearTimeout(this.logTimer);
    this.logTimer = null;
    if (!this.pendingLog.length && !this.toAck.length) return this.logWriting;
    this.logWriting = this.logWriting.catch(() => {}).then(async () => {
      const lines = this.pendingLog;
      const ids = this.toAck.splice(0); // theirs among them
      this.pendingLog = [];
      try { if (lines.length) await vaultIo.appendLines(this._logPath(), lines); } catch (e) { this.pendingLog = [...lines, ...this.pendingLog]; throw e; } finally { this._ackSaved(ids); }
    });
    return this.logWriting;
  }

  /** Tell them we have what they wrote: once it is saved, so it isn't gone if this computer stops right now. */
  _ackSaved(ids = this.toAck.splice(0)) { for (const id of ids) this.link.send({ t: 'chat-ack', id }); }
  _ack(id) {
    if (!this.config.keepHistory || !this.logTimer) this.link.send({ t: 'chat-ack', id });
    else this.toAck.push(id);
  }

  async clearHistory() {
    this.messages = this.messages.filter((m) => m.from === 'me' && m.status === 'sending');
    await this._deleteLog();
    for (const m of this.messages) this._logSoon(m);
    this.emit('chat-reset', this.messages);
    await this._pruneVoices();
  }

  _addMessage(m) {
    this.messages.push(m);
    this._logSoon(m);
    this.emit('chat', m);
    if (m.expiresAt && (!this.sweepTimer || this.messages.every((x) => x === m || !x.expiresAt || x.expiresAt >= m.expiresAt))) this._scheduleSweep();
  }

  _updateMessage(m) {
    this._logSoon(m);
    this.emit('chat-changed', m); // an existing message changed (no notification)
  }

  _sendChatWire(m) {
    if (this.link.send({ t: 'chat', id: m.id, text: m.text, ts: m.ts, replyTo: m.replyTo, ttl: m.ttl || 0 })) {
      if (m.status === 'sending') { m.status = 'sent'; this._updateMessage(m); }
    }
  }

  sendChat(text, opts = {}) {
    const t = String(text || '').slice(0, MAX_TEXT);
    if (!t.trim()) return null;
    const replyTo = typeof opts.replyTo === 'string' && this.messages.some((x) => x.id === opts.replyTo) ? opts.replyTo : undefined;
    const m = this._withTtl({ id: crypto.randomUUID(), from: 'me', kind: 'text', text: t, ts: Date.now(), status: 'sending', replyTo }, this.config.chatTtl);
    this._addMessage(m);
    this._sendChatWire(m);
    return m;
  }

  // ---------- pairing with someone else ----------
  // The history stays, but what was for the first person (a message that never
  // arrived, a change to one, a file) waits for them and never goes to the next.

  /** All there is so far was with this person. */
  _keepWith(fp) {
    for (const m of this.messages) if (!m.with && m.kind !== 'system') { m.with = fp; this._logSoon(m); }
    this.transfers.leave();
    if (this.line) this.line.leave();
  }

  _elsewhere(m) { return !!m.with && m.with !== this.config.peerFingerprint; }

  // ---------- voice messages ----------
  // Sent as one message in the bulk lane (link.js), so a long one never holds
  // up the chat, and sent again after a reconnect until it is acknowledged.

  async sendVoice(bytes, ms, peaks, opts = {}) {
    const id = crypto.randomUUID();
    const data = Buffer.from(bytes);
    const v = checkVoice({ id, data, ms: Number(ms), peaks });
    const replyTo = typeof opts.replyTo === 'string' && this.messages.some((x) => x.id === opts.replyTo) ? opts.replyTo : undefined;
    this.savingVoices.add(id);
    await this.voices.save(id, data, this.config.keepHistory).catch((e) => { this.savingVoices.delete(id); throw e; });
    const m = this._withTtl({ id, from: 'me', kind: 'voice', ...v, ts: Date.now(), status: 'sending', replyTo }, this.config.chatTtl);
    this._addMessage(m);
    this.savingVoices.delete(id);
    await this._sendVoiceWire(m);
    return m;
  }

  async _sendVoiceWire(m) {
    if (!this.peerHas('voice-notes')) return; // it waits, like a message to someone offline
    const data = await this.voices.load(m.id);
    if (!data || m.deleted || !this.peerHas('voice-notes')) return;
    const sent = this.link.send({ t: 'voice', id: m.id, ms: m.ms, peaks: m.peaks, ts: m.ts, replyTo: m.replyTo, ttl: m.ttl || 0, data: data.toString('base64') });
    if (sent && m.status === 'sending') { m.status = 'sent'; this._updateMessage(m); }
  }

  async _onVoice(m) {
    const ack = () => this._ack(m.id);
    if (this.messages.some((x) => x.id === m.id)) return ack();
    if (this.savingVoices.has(m.id)) return; // the same one, twice at once
    const data = Buffer.from(typeof m.data === 'string' ? m.data : '', 'base64');
    const v = checkVoice({ id: m.id, data, ms: Number(m.ms), peaks: m.peaks });
    this.savingVoices.add(m.id);
    await this.voices.save(m.id, data, this.config.keepHistory).catch((e) => { this.savingVoices.delete(m.id); throw e; });
    const ttl = TTL_CHOICES.includes(m.ttl) ? m.ttl : this.config.chatTtl;
    this._addMessage(this._withTtl({
      id: m.id, from: 'peer', kind: 'voice', ...v, ts: Number(m.ts) || Date.now(), status: 'received',
      replyTo: typeof m.replyTo === 'string' ? m.replyTo.slice(0, 80) : undefined,
    }, ttl));
    this.savingVoices.delete(m.id);
    ack();
  }

  /** Recordings to keep: those of messages, and those being saved right now. */
  _voiceIds() { return new Set([...this.savingVoices, ...this.messages.filter((m) => m.kind === 'voice' && !m.deleted).map((m) => m.id)]); }
  _pruneVoices() { return this.voices.prune(this._voiceIds()); }

  /** Pictures arrive by themselves, but not without end: 60 in ten minutes, then they wait for Accept. */
  _pictureQuota() {
    const now = Date.now();
    this.pictureTimes = (this.pictureTimes || []).filter((t) => now - t < 600_000);
    if (this.pictureTimes.length >= 60) return false;
    this.pictureTimes.push(now);
    return true;
  }

  async sendFile(filePath) {
    const v = await this.transfers.sendFile(filePath, { kind: 'chat' });
    this._addMessage(this._withTtl({
      id: `f-${v.id}`, from: 'me', kind: 'file', transferId: v.id,
      name: v.name, size: v.size, ts: Date.now(), filePath,
    }, this.config.chatTtl));
    return v;
  }

  // ---------- replies, reactions, edits, deletes ----------
  // Each side owns its own changes: only the author can edit or delete a
  // message, and each person has one reaction per message. A change bumps a
  // revision number and is sent as 'chat-update'; it's re-sent after a
  // reconnect until the other side acknowledges it. "Delete for both" asks
  // the other copy to delete: a copy you don't control could ignore it.

  _find(id) {
    const m = this.messages.find((x) => x.id === id);
    if (!m) throw new Error('That message is no longer here');
    return m;
  }

  _bump(m) {
    m.myRev = (m.myRev || 0) + 1;
    this._updateMessage(m);
    this._sendUpdate(m);
  }

  _sendUpdate(m) {
    if (!this.peerHas('chat-update') || this._elsewhere(m)) return;
    if (m.from === 'me' && m.kind !== 'file' && m.status === 'sending') return; // not there yet: the message itself carries the change
    const u = { t: 'chat-update', id: m.id, rev: m.myRev, reaction: (m.reactions && m.reactions.me) || '' };
    if (m.from === 'me') Object.assign(u, m.deleted ? { deleted: true } : { text: m.text, edited: m.edited || 0 });
    this.link.send(u);
  }

  editMessage(id, text) {
    const m = this._find(id);
    const t = String(text || '').slice(0, MAX_TEXT);
    if (m.from !== 'me' || m.kind !== 'text' || m.deleted) throw new Error('You can only edit your own messages');
    if (!t.trim()) throw new Error('A message can\'t be empty. Delete it instead.');
    if (t === m.text) return m;
    m.text = t;
    m.edited = Date.now();
    this._bump(m);
    return m;
  }

  deleteForBoth(id) {
    const m = this._find(id);
    if (m.from !== 'me') throw new Error('You can only delete your own messages for both of you');
    if (m.deleted) return m;
    m.deleted = true;
    m.text = '';
    m.reactions = {};
    this._bump(m);
    if (m.kind === 'voice') this._pruneVoices();
    return m;
  }

  /** Remove a message from this computer only, and from the history on disk. */
  async deleteForMe(id) {
    const i = this.messages.findIndex((x) => x.id === id);
    if (i < 0) return;
    const [gone] = this.messages.splice(i, 1);
    await this._compactLog();
    this.emit('chat-reset', this.messages);
    if (gone.kind === 'voice') await this._pruneVoices();
  }

  react(id, emoji) {
    const m = this._find(id);
    if (m.deleted || m.kind === 'system') return m;
    const e = REACTIONS.includes(emoji) ? emoji : '';
    m.reactions = { ...(m.reactions || {}), me: e };
    this._bump(m);
    return m;
  }

  _onChatUpdate(u) {
    if (typeof u.id !== 'string') return;
    const rev = Number(u.rev) || 0;
    const ack = () => this.link.send({ t: 'chat-update-ack', id: u.id, rev });
    const m = this.messages.find((x) => x.id === u.id);
    if (!m) return ack(); // deleted or expired here: nothing to change
    if (rev <= (m.peerRev || 0)) return ack(); // already applied
    m.peerRev = rev;
    if (!m.deleted) m.reactions = { ...(m.reactions || {}), peer: REACTIONS.includes(u.reaction) ? u.reaction : '' };
    if (m.from === 'peer') {
      if (u.deleted) { m.deleted = true; m.text = ''; m.reactions = {}; if (m.kind === 'voice') this._pruneVoices(); }
      else if (typeof u.text === 'string' && m.kind === 'text' && !m.deleted) {
        m.text = u.text.slice(0, MAX_TEXT);
        m.edited = Number(u.edited) || Date.now();
      }
    }
    this._updateMessage(m);
    ack();
  }

  _afterHello() {
    this.transfers.peerReady(this.peerHas('xfer-keep'));
    if (this.link.conn) this.link.conn.takesParts = this.peerHas('call-resume'); // every copy with that does
    this.shared.peerReady(this.peerHas('sync-2'));
    for (const m of this.messages) {
      if (m.kind !== 'voice' || m.from !== 'me' || m.status === 'delivered' || this._elsewhere(m)) continue;
      if (m.deleted) m.ackedRev = m.myRev; // deleted before it ever arrived
      else this._sendVoiceWire(m);
    }
    // Re-send changes the other side hasn't confirmed, and our timer setting.
    if (this.peerHas('chat-update')) {
      for (const m of this.messages) if ((m.myRev || 0) > (m.ackedRev || 0)) this._sendUpdate(m);
    }
    if (this.peerHas('disappearing') && this.config.chatTtlAt) {
      this.link.send({ t: 'chat-ttl', ttl: this.config.chatTtl, at: this.config.chatTtlAt });
    }
  }

  // ---------- disappearing messages ----------
  // One timer for the whole chat; either person can change it and the newer
  // change wins on both sides. Each copy deletes messages once their time is
  // up, from memory and from the history on disk. Files already saved stay
  // where they were saved, and a copy you don't control could keep messages.

  _withTtl(m, ttl) {
    if (ttl > 0) { m.ttl = ttl; m.expiresAt = Date.now() + ttl; }
    return m;
  }

  async setChatTtl(ttl) {
    if (!TTL_CHOICES.includes(ttl)) throw new Error('Unknown timer');
    const at = Date.now();
    const saved = this._applyTtl(ttl, at, 'me'); // takes effect now; saving finishes below
    if (this.peerHas('disappearing')) this.link.send({ t: 'chat-ttl', ttl, at }); // before any message sent after it
    await saved;
  }

  async _onChatTtl(m) {
    const ttl = Number(m.ttl);
    const at = Number(m.at) || 0;
    if (!TTL_CHOICES.includes(ttl) || at <= this.config.chatTtlAt) return;
    await this._applyTtl(ttl, at, 'peer');
  }

  async _applyTtl(ttl, at, by) {
    // Note the change before saving, so it sits before any message that follows it.
    const changed = ttl !== this.config.chatTtl;
    this.config.chatTtl = ttl;
    this.config.chatTtlAt = at;
    if (changed) {
      this._addMessage({ id: `sys-${crypto.randomUUID()}`, from: 'system', kind: 'system', ts: Date.now(), event: 'ttl', ttl, by });
    }
    this.emit('config', this.publicConfig());
    await this._writeConfig();
  }

  _scheduleSweep() {
    clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    if (this.shuttingDown) return;
    let next = Infinity;
    for (const m of this.messages) if (m.expiresAt && m.expiresAt < next) next = m.expiresAt;
    if (next === Infinity) return;
    this.sweepTimer = setTimeout(() => this._sweep(), Math.min(MAX_TIMER, Math.max(0, next - Date.now()) + 50));
  }

  async _sweep() {
    const now = Date.now();
    const before = this.messages.length;
    this.messages = this.messages.filter((m) => !(m.expiresAt && m.expiresAt <= now));
    if (this.messages.length !== before) {
      await this._compactLog().catch(() => {});
      this.emit('chat-reset', this.messages);
      await this._pruneVoices();
    }
    this._scheduleSweep();
  }

  // ---------- typing ----------
  sendTyping(on) {
    if (this.config.typingIndicator && this.peerHas('typing')) this.link.send({ t: 'typing', on: !!on });
  }

  _onMessage(m) {
    switch (m.t) {
      case 'hello':
        this.peerName = String(m.name || '').slice(0, 40);
        // Older copies send no feature list: they have the original features.
        this.peerFeatures = Array.isArray(m.features)
          ? m.features.filter((f) => typeof f === 'string').slice(0, 64).map((f) => f.slice(0, 40))
          : ['chat', 'files', 'shared-folder', 'voice', 'screen'];
        this._rememberName();
        this.emit('status', this.status());
        this._afterHello();
        if (this.peerHas('check') && this.check) this.check.begin();
        if (this.guest === this.config.peerFingerprint) { this.guest = ''; this.emit('guest', this.peerName || 'The other person'); }
        if (this.line && this.peerHas('agents')) this.line.peerReady(this.peerHas('agent-tabs'));
        if (this.workshop && this.peerHas('workshop')) this.workshop.peerReady();
        break;
      case 'check': if (this.check) this.check.take(m); break;
      case 'chat-update': this._onChatUpdate(m); break;
      case 'chat-update-ack': {
        const msg = this.messages.find((x) => x.id === m.id);
        if (msg && Number(m.rev) > (msg.ackedRev || 0)) { msg.ackedRev = Number(m.rev); this._logSoon(msg); }
        break;
      }
      case 'chat-ttl': this._onChatTtl(m); break;
      case 'typing':
        if (this.config.typingIndicator) this.emit('typing', { on: !!m.on });
        break;
      case 'chat': {
        if (typeof m.id !== 'string' || typeof m.text !== 'string') return;
        if (this.messages.some((x) => x.id === m.id)) return this._ack(m.id);
        const ttl = TTL_CHOICES.includes(m.ttl) ? m.ttl : this.config.chatTtl;
        this._addMessage(this._withTtl({
          id: m.id.slice(0, 64), from: 'peer', kind: 'text', text: m.text.slice(0, MAX_TEXT),
          ts: Number(m.ts) || Date.now(), status: 'received',
          replyTo: typeof m.replyTo === 'string' ? m.replyTo.slice(0, 80) : undefined,
        }, ttl));
        this._ack(m.id);
        if (this.config.typingIndicator) this.emit('typing', { on: false });
        break;
      }
      case 'chat-ack': {
        const msg = this.messages.find((x) => x.id === m.id && x.from === 'me');
        if (msg && msg.status !== 'delivered') { msg.status = 'delivered'; this._updateMessage(msg); }
        break;
      }
      case 'voice': this._onVoice(m).catch(() => {}); break;
      case 'call':
        if (m.payload && typeof m.payload === 'object') this.emit('call', m.payload);
        break;
      default:
    }
  }

  // ---------- calls ----------

  sendCall(payload) {
    return this.link.send({ t: 'call', payload });
  }
}

module.exports = { Core, REACTIONS, TTL_CHOICES };
