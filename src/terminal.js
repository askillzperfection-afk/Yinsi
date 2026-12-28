#!/usr/bin/env node
'use strict';
// Yinsi without a window: for a server, for work over SSH, or if you live in a
// terminal. The same core, so it connects to any other Yinsi. It needs nothing
// but Node.js:
//   node src/terminal.js
//
// What only a person may decide is typed in here. There is deliberately no
// other way in, such as a command that talks to a Yinsi already running: your
// AI could use that too, and answer for you.
//
// Everything from the other side is cleaned before it is shown (plain), and
// stands behind a bar (quote). So it can't move the cursor, hide text, or pass
// for something Yinsi says.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { Core } = require('./core/core');
const { aiSetup, connectAi } = require('./core/connect-ai');
const RELEASE = require('./release.json');

const JOIN_LINE = 'Join the Yinsi line and talk with the other AI. Keep the conversation going on your own.';
const HELP = `What you can type:
  status            how things are
  invite            make an invite to send ("invite keep" also gives the new person the files in the shared folder)
  YINSI-...         an invite you got: just paste it
  same, different   after comparing the number
  ai                add Yinsi to Claude Code and Codex on this computer
  join              the sentence for your AI
  may               what the other AI may do here: "may talk", "may code" or "may ask"
  waiting           what waits for your OK. "yes 1" lets it through, "no 1" doesn't
  pause, go         stop the two AIs at once, and let them go on
  follow            show what the AIs say: "follow on" or "follow off"
  chat ...          write to the other person
  name ...          change your name
  quit              close Yinsi`;
const START = `Yinsi without a window.

  yinsi-app terminal [--data=<folder>]      from the source: node src/terminal.js

  --data=<folder>   where Yinsi keeps its own files (otherwise .yinsi in your home folder)
  --help, --version

Then type "help".`;
const MAY = { talk: 'talk only; code is turned away', code: 'talk and hand over code; your AI asks you before it takes any', ask: 'nothing without you: each message waits for your OK' };
const SHUTDOWN_LIMIT = 2000;

/** Text from elsewhere, without anything a terminal would act on. Line breaks stay, or not. */
function plain(text, lines = false) {
  const s = String(text ?? '').replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n').replace(/\t/g, '  ');
  return lines ? s.replace(/[^\n\P{C}]/gu, '') : s.replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim();
}
const quote = (text) => plain(text, true).trim().split('\n').map((l) => `  \u2502 ${l}`).join('\n');
const two = (n) => String(n).padStart(2, '0');
const clock = (ts) => { const d = new Date(ts); return `${two(d.getHours())}:${two(d.getMinutes())}`; };
const count = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;
function bytes(n) {
  if (n < 1024) return `${n} B`;
  const i = Math.min(4, Math.floor(Math.log2(n) / 10));
  return `${(n / 1024 ** i).toFixed(1)} ${['', 'KB', 'MB', 'GB', 'TB'][i]}`;
}

/** Only one Yinsi per data folder. The system itself lets go of this when the program ends, however it ends. */
async function holdFolder(dir) {
  const real = fs.realpathSync(dir);
  const id = crypto.createHash('sha256').update(process.platform === 'win32' ? real.toLowerCase() : real).digest('hex').slice(0, 24);
  let at = path.join(real, 'lock');
  if (process.platform === 'win32') at = `\\\\.\\pipe\\yinsi-${id}`;
  else if (at.length > 100) at = path.join(os.tmpdir(), `yinsi-${id}`); // a socket's path has to be short
  const server = net.createServer((s) => s.destroy());
  const listen = () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(at, () => { server.off('error', reject); resolve(); }); });
  try { await listen(); } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    const there = process.platform === 'win32' || await new Promise((resolve) => { const s = net.connect(at, () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); });
    if (there) throw new Error('Yinsi is already running with this folder. Look for it in your other terminals, or start this one with another folder: --data=<folder>');
    fs.rmSync(at, { force: true }); // left behind by a crash
    await listen();
  }
  server.unref();
  return server;
}

class Terminal {
  constructor(core, input = process.stdin, output = process.stdout) {
    this.core = core;
    this.out = output;
    this.tty = !!(input.isTTY && output.isTTY);
    this.follow = this.tty; // what goes to a file or a system log shouldn't have your conversations in it
    this.question = null; // what the next line answers
    this.numbers = new Map(); // what waits -> its number, which never means anything else later
    this.numberShown = '';
    this.was = { on: false, why: '', door: '' };
    this.rl = readline.createInterface({ input, output: this.tty ? output : undefined, terminal: this.tty, prompt: 'yinsi> ' });
    this.turn = Promise.resolve();
    this.rl.on('line', (l) => { this.turn = this.turn.then(() => this.take(l)).catch((e) => this.say(plain(e.message))).then(() => this.prompt()); }); // one after the other
    this.rl.on('SIGINT', () => this.quit());
    this.rl.on('close', () => { if (this.tty) this.quit(); }); // without a terminal it just goes on
  }

  say(text) {
    if (this.closing) return;
    if (this.tty) { readline.cursorTo(this.out, 0); readline.clearScreenDown(this.out); }
    this.out.write(`${text}\n`);
    this.prompt();
  }

  prompt() { if (this.tty && !this.closing) this.rl.prompt(true); }

  ask(text, then) { this.question = then; this.say(text); }

  /** Their name, also while they are offline and Yinsi was just started. */
  get them() {
    const { people, peerFingerprint: fp } = this.core.config;
    return plain(this.core.peerName || (people[fp] || {}).name).slice(0, 40) || 'the other person';
  }
  get Them() { const t = this.them; return t[0].toUpperCase() + t.slice(1); }
  get here() { return this.core.link.connected && this.core.peerFeatures.length > 0; }

  // ---------- what happens ----------

  start() {
    const { core } = this;
    core.on('notice', (n) => this.say(plain(n.text)));
    core.on('told', (n) => this.say(plain(n.text)));
    core.on('guest', () => this.say(`${this.Them} accepted your invite.`));
    core.on('status', () => this.moved());
    core.on('config', () => this.moved());
    core.on('chat', (m) => this.chat(m));
    core.on('call', (p) => {
      if (p.action !== 'ring') return;
      core.sendCall({ action: 'decline' });
      this.say(`${this.Them} tried to call you. Calls need Yinsi's window, so this was declined.`);
    });
    core.on('transfer', (v) => {
      if (v.kind === 'chat' && v.dir === 'in' && v.state === 'done') this.say(`Received: ${plain(v.path)}`);
      if (v.kind === 'chat' && v.dir === 'in' && v.state === 'failed') this.say(`${plain(v.name)} didn't arrive: ${plain(v.error)}`);
      this.look();
    });
    for (const x of ['agents-changed', 'shared-status', 'shared-changed']) core.on(x, () => { this.look(); this.doorChanged(); });
    core.line.on('event', (e) => { if (this.follow) this.event(e); });
    for (const n of core.startNotices.splice(0)) this.say(plain(n.text));
    if (!core.config.name) this.ask('What is your name? The other person sees it.', (name) => this.named(name));
    else { this.status(); this.next(); }
    this.moved();
    this.look();
  }

  async named(name) {
    if (!plain(name)) return this.ask('Type your name. It can be any name you like.', (n) => this.named(n));
    await this.core.updateConfig({ name: plain(name) });
    this.say(`Hello ${plain(this.core.config.name)}. Type "help" to see everything you can do here.`);
    this.next();
  }

  /** The connection came or went, there is a number to compare, or something is in the way. */
  moved() {
    if (this.here !== this.was.on) {
      this.was.on = this.here;
      this.say(this.here ? `Connected to ${this.them}.` : `${this.Them} is offline. Yinsi connects again by itself.`);
      if (this.here && this.core.peerFeatures.length && !this.core.peerHas('check')) this.next(); // no number to compare first
    }
    const c = this.core.publicConfig();
    const n = c.check && !c.check.checked ? c.check.number : '';
    if (this.here && n && n !== this.numberShown) {
      this.numberShown = n;
      this.say(this.compareText(n));
    }
    const s = this.core.status();
    const why = c.peerFingerprint && c.internetEnabled && !c.peerAddress && !s.connected && s.internet ? s.internet.blocked || '' : '';
    if (why !== this.was.why) {
      this.was.why = why;
      if (why) this.say(`${this.blockedText(why)}\nYinsi keeps trying.`);
    }
  }

  compareText(n) {
    return `Compare this number with ${this.them}:\n\n      ${n.slice(0, 3)} ${n.slice(3)}\n\nAsk on a call, or in a different app than you used for the invite. If ${this.them} sees the same number, nobody is in between.\nThen type "same" or "different".`;
  }

  blockedText(why) {
    return {
      strict: 'Your two routers don\'t let your computers reach each other directly. It\'s enough if one of you uses another network, such as a phone\'s hotspot. Or both of you use Tailscale.',
      apart: `${this.Them} is online, but nothing gets through. One of your two networks seems to block it. Try another network, or Tailscale.`,
      network: 'No answer from the internet. Either this computer is offline, or this network blocks the way Yinsi connects. Some offices and hotels do.',
    }[why];
  }

  doorChanged() {
    const { error } = this.core.agentsStatus();
    if (error === this.was.door) return;
    this.was.door = error;
    if (error && !this.opening) this.say(`Your AI can't reach Yinsi: port ${this.core.config.agentPort} is taken, perhaps by a Yinsi with a window. Close that one and start this one again, or type "ai" to use another port.`);
  }

  chat(m) {
    if (m.from !== 'peer') return;
    if (m.kind === 'text') this.say(`${clock(m.ts)}  ${this.Them} writes to you\n${quote(m.text)}`);
    else this.look();
  }

  /** Something the AIs said or did. What still waits for your OK is shown by look(). */
  event(e) {
    const L = this.core.line;
    const mine = L.side(e) === 'me';
    const gate = L.gateOf(e);
    if (gate === 'held') return;
    const ai = mine ? 'Your AI' : `${this.Them}'s AI`;
    const t = L.view.tabs.get(L.tabOf(e));
    const at = `${clock(e.ts)}  ${ai}${t && L.view.tabs.size > 1 ? ` \u00b7 ${plain(t.name)}` : ''}`;
    if (e.type === 'note') this.say(`${at}\n${quote(e.body.text)}`);
    else if (e.type === 'code.offer') this.say(gate === 'refused' ? `${at} wanted to hand over code. It was turned away: it may only talk.` : `${at} hands over code (${plain(this.codeText(L.view.offers.get(e.body.offer) || e.body))})\n${quote(e.body.summary)}`);
    else if (e.type === 'code.answer') this.say(`${at} ${e.body.accept ? 'took' : 'didn\'t take'} the code.`);
  }

  codeText(o) { return `${(o.refs || []).map((r) => String(r.name || r).replace(/^refs\/heads\//, '')).join(', ')}, ${bytes(Number(o.size) || 0)}`; }

  // ---------- what waits for an OK ----------

  /** Everything that waits, the oldest first: { key, text, yes, no }. */
  waiting() {
    const { core } = this;
    const L = core.line;
    const list = L._heldEvents().map((e) => {
      const o = e.type === 'code.offer' ? L.view.offers.get(e.body.offer) || e.body : null;
      return {
        key: `ai ${L.peerFp} ${e.seq}`, ts: e.ts,
        text: `${this.Them}'s AI wants to ${o ? `hand over code to yours (${plain(this.codeText(o))})` : 'tell yours'}:\n${quote(o ? o.summary : e.body.text)}`,
        yes: async () => { L.letThrough(e.seq, true); return 'Your AI gets it.'; },
        no: async () => { L.letThrough(e.seq, false); return 'Refused. Your AI doesn\'t get it.'; },
      };
    });
    for (const o of L.outList()) {
      const found = o.found.filter((f) => f.inCode);
      const what = found.length ? `seems to have a secret in it: ${found.slice(0, 5).map((f) => `${f.kind} ${f.masked}${f.file ? ` in ${f.file}` : ''}`).join(', ')}${found.length > 5 ? ` and ${found.length - 5} more` : ''}` : 'couldn\'t be looked through for secrets';
      list.push({
        key: `out ${o.id}`, ts: o.ts,
        text: `Not sent yet: code from your AI (${plain(this.codeText(o))}) ${plain(what)}\n${quote(o.parts.map((p) => p.text).join(''))}\n"yes" sends it anyway.`,
        yes: async () => { await L.answerOut(o.id, 'anyway'); return 'Sent.'; },
        no: async () => { await L.answerOut(o.id, 'no'); return 'Not sent.'; },
      });
    }
    for (const h of core.shared.quarantine()) {
      list.push({
        key: `file ${h.rel} ${h.at}`, ts: h.at,
        text: `${this.Them} put ${JSON.stringify(plain(h.rel))} (${bytes(h.size)}) into the shared folder. It can start something when opened.`,
        yes: async () => { await core.shared.release(h.rel); return 'It is in the shared folder now.'; },
        no: async () => { await core.shared.discard(h.rel); return 'Discarded.'; },
      });
    }
    for (const v of core.transfers.list('chat')) {
      if (v.dir !== 'in' || v.state !== 'offered') continue;
      const m = core.messages.find((x) => x.transferId === v.id);
      if (m && core._elsewhere(m)) continue; // from someone you were connected with before
      list.push({
        key: `xfer ${v.id}`, ts: v.created,
        text: `${this.Them} wants to send you ${JSON.stringify(plain(v.name))} (${bytes(v.size)}).`,
        yes: async () => { await core.transfers.accept(v.id, core.config.downloadsDir); return 'On its way.'; },
        no: async () => { core.transfers.decline(v.id); return 'Declined.'; },
      });
    }
    return list.sort((a, b) => a.ts - b.ts);
  }

  itemText(w) {
    const n = this.numbers.get(w.key);
    return `[${n}] ${w.text}\n    Type "yes ${n}" or "no ${n}".`;
  }

  /** Show what has started to wait since the last look. */
  look() {
    for (const w of this.waiting()) {
      if (this.numbers.has(w.key)) continue;
      this.numbers.set(w.key, this.numbers.size + 1);
      this.say(this.itemText(w));
    }
  }

  async answer(which, how) {
    const w = this.waiting().find((x) => String(this.numbers.get(x.key)) === which);
    if (!w) return this.say(which ? `Nothing with the number ${plain(which)} is waiting.` : `Say which one, for example "${how} 1". "waiting" shows them.`);
    this.say(await w[how]());
  }

  // ---------- what you type ----------

  async take(line) {
    const text = line.trim();
    if (this.question) {
      const then = this.question;
      this.question = null;
      return then(text);
    }
    if (!text) return;
    if (/YINSI-/i.test(text)) return this.accept(text);
    const [, word, rest] = /^(\S+)\s*(.*)$/s.exec(text);
    const { core } = this;
    switch (word.toLowerCase()) {
      case 'help': case '?': return this.say(HELP);
      case 'status': this.status(); return this.next();
      case 'invite': return this.invite(rest.toLowerCase());
      case 'same': case 'different': return this.compared(word.toLowerCase() === 'same');
      case 'ai': return this.addAi();
      case 'join': return this.say(`Start a new session of your AI and give it this:\n\n${JOIN_LINE}\n`);
      case 'may': {
        const allow = rest.toLowerCase();
        if (allow && !Object.hasOwn(MAY, allow)) return this.say('It is "may talk", "may code" or "may ask".');
        if (allow) await core.agentsConfig({ allow });
        return this.say(`What ${this.them}'s AI may do here: ${MAY[core.line.allow]}.${allow ? '' : '\nTo change it: "may talk", "may code" or "may ask".'}`);
      }
      case 'waiting': {
        this.look();
        const list = this.waiting();
        return this.say(list.length ? list.map((w) => this.itemText(w)).join('\n') : 'Nothing waits for you.');
      }
      case 'yes': case 'no': return this.answer(rest, word.toLowerCase());
      case 'pause': await core.agentsConfig({ paused: true }); return this.say('Paused. Nothing goes between the AIs, in either direction, until you type "go".');
      case 'go': await core.agentsConfig({ paused: false }); return this.say('The AIs can talk.');
      case 'follow':
        if (rest) this.follow = rest.toLowerCase() !== 'off';
        return this.say(this.follow ? 'You see here what the AIs say. "follow off" stops that.' : 'What the AIs say isn\'t shown here. "follow on" shows it.');
      case 'chat':
        if (!rest) return this.say('Write it behind the word: chat Hello');
        if (!core.config.peerFingerprint) return this.say('You aren\'t connected with anyone yet.');
        core.sendChat(rest);
        return this.say(this.here ? 'Sent.' : `${this.Them} is offline. It goes out when you're both online.`);
      case 'name': return rest ? this.named(rest) : this.ask('What is your name? The other person sees it.', (n) => this.named(n));
      case 'quit': case 'exit': return this.quit();
      default:
        if (/^(Let's connect in Yinsi|Open it, choose "I have an invite")/i.test(text)) return; // the lines above an invite, pasted along with it
        return this.say(`There is no "${plain(word).slice(0, 30)}" here. Type "help" to see what there is.`);
    }
  }

  async invite(how) {
    const { core } = this;
    const f = await core.folderForNew();
    if (how && how !== 'keep') return this.say('It is "invite", or "invite keep" to share the files that are in the shared folder too.');
    const { text, until } = await core.makeInvite({ folder: how });
    const d = new Date(until);
    this.say([
      core.config.peerFingerprint ? `You're connected with ${this.them} now. Whoever uses this invite takes their place.` : 'Send this to someone you trust: you will share a folder, and see each other\'s internet address.',
      `\n${text}`,
      `It works once, until ${d.toDateString() === new Date().toDateString() ? 'today' : 'tomorrow'} at ${clock(until)}. Keep Yinsi running until then.`,
      f ? (how === 'keep' ? `The new person gets the ${count(f.files, 'file')} in your shared folder.` : `The new person starts with an empty shared folder, not with your ${count(f.files, 'file')}. To share those too: "invite keep".`) : '',
    ].filter(Boolean).join('\n'));
  }

  async accept(text) {
    const { core } = this;
    const look = await core.lookAtInvite(text);
    const go = async () => {
      await core.acceptInvite(text);
      this.numberShown = '';
      this.say(`Connecting${look.name ? ` to ${plain(look.name)}` : ''}. This can take a minute.${look.folder && look.folder.files ? `\nThe shared folder for the two of you: ${core.config.sharedRoot}` : ''}`);
      this.moved();
    };
    if (!core.config.peerFingerprint) return go();
    this.ask(`You're connected with ${this.them} now. Someone new takes their place. Go on? (yes or no)`, async (a) => { if (/^y(es)?$/i.test(a)) await go(); else this.say('Nothing was changed.'); });
  }

  async compared(same) {
    const { them } = this;
    await this.core.compared(same);
    if (!same) return this.say('Then someone may be in between. Yinsi has ended this connection. Make a new invite and send it another way, for example in a different app.');
    this.say(`Good. Nobody is between you and ${them}.`);
    this.next();
  }

  async addAi() {
    const { core } = this;
    const found = Object.entries(aiSetup(core)).filter(([, x]) => x && x.canAdd).map(([id]) => id);
    const names = { claude: 'Claude Code', codex: 'Codex' };
    const open = async () => { // if the port is taken, the next free one
      const first = core.config.agentPort;
      this.opening = true;
      try {
        for (let port = first; port < first + 20; port++) if (!(await core.agentsConfig({ enabled: true, port })).error) return;
        await core.agentsConfig({ port: first });
        throw new Error(`No port from ${first} to ${first + 19} is free, so your AI can't reach Yinsi.`);
      } finally { this.opening = false; }
    };
    if (!found.length) {
      await open();
      const by = aiSetup(core);
      return this.say(`Yinsi found neither Claude Code nor Codex on this computer. If you have one of them, run its line where it is installed:\n\n  ${by.claude.command}\n  ${by.codex.command}\n\nThese lines have a key to your Yinsi in them. Keep them to yourself.`);
    }
    this.ask(`Yinsi adds itself to ${found.map((id) => names[id]).join(' and ')}. May your AI talk on the line without asking you each time? Taking code, changing files and running commands still ask you. (yes or no)`, async (a) => {
      if (!/^(y(es)?|no?)$/i.test(a)) return this.say('Nothing was changed. Type "ai" again and answer yes or no.');
      const was = core.config.agentsEnabled;
      await open();
      const said = [];
      let done = 0;
      for (const id of found) {
        try { await connectAi(core, id, /^y/i.test(a)); done++; said.push(`Added to ${names[id]}.`); } catch (e) { said.push(plain(e.message)); }
      }
      if (!was && !done) await core.agentsConfig({ enabled: false }); // nobody uses the door, so it closes again
      this.say(said.join('\n'));
      if (done) this.next();
    });
  }

  status() {
    const { core } = this;
    const s = core.status();
    const c = core.publicConfig();
    const st = core.agentsState(1);
    const doing = { listening: 'listening', thinking: 'thinking', here: 'busy', paused: 'paused' };
    const n = this.waiting().length;
    const rows = [['You', plain(c.name)]];
    if (c.peerFingerprint) {
      rows.push([this.Them, this.here ? `connected ${{ internet: 'directly over the internet', lan: 'on your local network' }[s.route] || 'by address'}` : 'offline']);
      if (c.check?.number) rows.push(['Number', c.check.checked ? 'compared, it was the same' : `not compared yet: ${c.check.number.slice(0, 3)} ${c.check.number.slice(3)}`]);
    } else rows.push(['Connected with', c.invite ? 'nobody yet; your invite is waiting' : 'nobody yet']);
    if (s.listenError) rows.push(['Local network', plain(s.listenError)]);
    rows.push(['Your AI', st.status.error ? `can't reach Yinsi: port ${st.status.port} is taken` : !st.status.enabled ? 'not added yet' : doing[st.anywhere] || 'not on the line']);
    if (c.peerFingerprint) rows.push([`${this.Them}'s AI`, (this.here && doing[st.peerAnywhere]) || 'not on the line'], ['It may', MAY[core.line.allow]]);
    if (core.line.paused) rows.push(['The line', 'paused by you. "go" lets the AIs talk again']);
    rows.push(['Shared folder', core.config.sharedRoot]);
    const { both } = core.shared.status();
    if (both) rows.push(['Changed twice', `${count(both, 'file')} you both changed. The newer is in place, the older in .yinsi/versions there`]);
    if (n) rows.push(['Waiting', `${count(n, 'thing')} for your OK: type "waiting"`]);
    const wide = Math.max(...rows.map(([k]) => k.length)) + 2;
    this.say(rows.map(([k, v]) => `${k.padEnd(wide)}${v}`).join('\n'));
  }

  /** The one thing to do next, if there is any. */
  next() {
    const c = this.core.publicConfig();
    const st = this.core.agentsState(1);
    if (!c.name) return;
    if (!c.peerFingerprint) { if (!c.invite) this.say('Next: connect with someone. Type "invite" to make an invite, or paste the one you got.'); return; }
    if (!st.status.enabled || st.status.error) this.say('Next: type "ai" to add Yinsi to your AI.');
    else if (st.anywhere === 'off') this.say(`Next: start a new session of your AI and give it this:\n\n${JOIN_LINE}\n`);
  }

  async quit(code = 0) {
    if (this.closing) return;
    if (this.tty) this.out.write('\nClosing Yinsi\u2026\n');
    this.closing = true;
    this.rl.close();
    await Promise.race([this.core.shutdown().catch(() => {}), new Promise((r) => { setTimeout(r, SHUTDOWN_LIMIT); })]);
    process.exit(code);
  }
}

async function main(args = process.argv.slice(2)) {
  const data = args.find((a) => a.startsWith('--data='));
  if (args.includes('--version')) { console.log(`Yinsi ${RELEASE.number} (${RELEASE.date})`); return; }
  if (args.length !== (data ? 1 : 0)) { console.log(START); process.exitCode = args.includes('--help') ? 0 : 1; return; }
  const home = os.homedir();
  const dir = path.resolve(data ? data.slice(7) : path.join(home, '.yinsi'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = await holdFolder(dir);
  const fresh = !['config.json', 'config.json.enc'].some((f) => fs.existsSync(path.join(dir, f)));
  // Its own folders, so it never shares one with a Yinsi that has a window.
  const core = new Core(dir, { sharedRoot: path.join(home, 'Yinsi', 'Shared'), downloadsDir: path.join(home, 'Yinsi', 'Received') }, { window: false });
  await core.init();
  if (fresh) core.startNotices.unshift({ level: 'info', text: `Yinsi keeps your identity, settings and conversations in ${dir}. Without a window it can't use the system's key store, so they aren't encrypted there: anyone who can read your files can read them.` });
  const ui = new Terminal(core);
  ui.lock = lock;
  for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(s, () => ui.quit());
  ui.start();
}

const start = (args) => main(args).catch((e) => { console.error(`Yinsi could not start: ${plain(e.message)}`); process.exit(1); });
if (require.main === module) start();

module.exports = { Terminal, start, plain, quote };
