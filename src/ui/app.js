'use strict';
/* global icon */
const api = window.yinsi;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const S = {
  status: {}, config: {}, messages: [], transfers: new Map(), shared: {},
  view: 'ai', cwd: '', unread: 0, lastMsg: null, peek: false,
};

// ---------- helpers ----------
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'html') e.innerHTML = v; // constant icon markup only
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
}
const ic = (name) => el('span', { html: icon(name), class: 'ic-wrap' });

function fmtBytes(n) {
  if (!Number.isFinite(n)) return '';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`;
}
const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
function fmtDay(ts) {
  const d = new Date(ts);
  const today = new Date();
  const y = new Date(Date.now() - 864e5);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
}
function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return d.toDateString() === new Date().toDateString()
    ? `Today, ${fmtTime(ts)}`
    : d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) + `, ${fmtTime(ts)}`;
}
function fmtEta(v) {
  if (!v.rate || v.rate < 1) return '';
  const s = (v.size - v.done) / v.rate;
  if (s < 60) return `${Math.ceil(s)}s left`;
  if (s < 3600) return `${Math.ceil(s / 60)} min left`;
  return `${(s / 3600).toFixed(1)} h left`;
}
function fileIcon(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  if (/^(png|jpe?g|gif|webp|bmp|svg|heic|tiff?|psd|raw)$/.test(ext)) return 'image';
  if (/^(mp4|mov|mkv|avi|webm|wmv|m4v)$/.test(ext)) return 'film';
  if (/^(mp3|wav|flac|aac|ogg|m4a)$/.test(ext)) return 'music';
  if (/^(zip|rar|7z|tar|gz|bz2|xz|iso)$/.test(ext)) return 'archive';
  if (/^(js|ts|py|java|c|cpp|h|cs|go|rs|rb|php|html|css|json|xml|yml|yaml|sh|ps1|sql|md)$/.test(ext)) return 'code';
  if (/^(pdf|docx?|xlsx?|pptx?|txt|rtf|odt|csv)$/.test(ext)) return 'doc';
  return 'file';
}
function initials(name) {
  const n = String(name || '').trim();
  return n ? n.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase() : '?';
}
const fmtAgo = (ts) => {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return fmtDate(ts);
};
const peerLabel = () => S.status.peerName || 'The other person';

function toast(text, level = 'info', ms = 5200) {
  const t = el('div', { class: `toast ${level}` }, ic(level === 'warn' ? 'alert' : 'check'), el('div', { text }));
  $('#toasts').append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 350); }, ms);
}
async function run(p, okText) {
  try { const r = await p; if (okText) toast(okText); return r; } catch (e) {
    toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'warn');
    return undefined;
  }
}

// ---------- opening ----------
// The app is ready before the sweep of light ends; it only covers, never delays.
function endSplash() { const s = $('#splash'); if (s) s.remove(); }
$('#splash').addEventListener('animationend', (e) => { if (e.target.id === 'splash') endSplash(); });
setTimeout(endSplash, 1500);

// ---------- navigation ----------
function show(view) {
  const from = S.view;
  S.view = view;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === (view === 'app' ? 'workshop' : view)));
  $$('.view:not(#view-chat)').forEach((v) => v.classList.toggle('active', v.id === `view-${view}`));
  if (view !== 'ai') S.peek = false;
  placeChat(true);
  if (view === 'chat') $('#input').focus();
  if (view === 'shared') loadShared(); else if (from === 'shared') { $$('#sidePreview video, #sidePreview audio').forEach((m) => m.pause()); }
  if (view === 'transfers') { S.transfers.forEach((v) => v.state === 'failed' && xferSeen.add(v.id)); renderTransfers(); }
  renderXferCard();
  if (view === 'settings') { renderDevices(); renderGfx(); renderVersion(); }
  if (view === 'ai') { AI.fresh = true; loadAi(); } else closePast();
  if (window.workshopShown) window.workshopShown(view);
}

/**
 * The chat has a page of its own, and a place beside your two AIs. It is the
 * same chat in both. Where the window has no room for both, it opens over the
 * AIs, only when you ask for it.
 */
const roomy = matchMedia('(min-width: 1241px)');
const chatSeen = () => $('#view-chat').classList.contains('active');
function placeChat(looking = false) {
  const chat = $('#view-chat');
  const beside = S.view === 'ai' && !!S.config.peerFingerprint && !!(roomy.matches ? S.config.chatBeside : S.peek);
  const seen = beside || S.view === 'chat';
  const was = chatSeen();
  if (seen !== was || beside !== chat.classList.contains('beside')) {
    const latest = !was || chatNearEnd(); // who reads further up stays there
    chat.classList.toggle('beside', beside);
    chat.classList.toggle('active', seen);
    $('.main').classList.toggle('both', beside);
    if (seen && latest) showLatest();
  }
  $('#btnBeside').hidden = beside || !S.config.peerFingerprint;
  $('#input').placeholder = beside ? `Write to ${peerLabel()}…` : 'Write a message…'; // not to the AIs
  if (seen && looking && S.unread) { S.unread = 0; renderBadges(); }
}
async function openBeside(on) {
  if (roomy.matches) await saveConfig({ chatBeside: on });
  else S.peek = on;
  placeChat(on);
  if (on) $('#input').focus(); else $('#btnBeside').focus();
}
$('#btnBeside').addEventListener('click', () => openBeside(true));
$('#btnBesideClose').addEventListener('click', () => openBeside(false));
roomy.addEventListener('change', () => { S.peek = false; placeChat(); });

function renderVersion() {
  const day = new Date(`${S.version.date}T12:00:00`).toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' });
  $('#verRow').textContent = `Version ${S.version.number}, ${day}`;
  $('#verNotes').replaceChildren(...S.version.notes.map((text) => el('li', { text })));
}

async function renderGfx(g) {
  const st = g || (await run(api.invoke('gfx:get')));
  if (!st) return;
  $('#setGpu').checked = st.gpu;
  $('#gpuRestart').hidden = st.gpu === st.gpuAtStart;
}
$$('.nav-item').forEach((b) => b.addEventListener('click', () => show(b.dataset.view)));

// ---------- status ----------
function renderStatus() {
  const s = S.status;
  const pill = $('#connPill');
  pill.classList.remove('on', 'wait', 'err');
  let text;
  if (!S.config.peerFingerprint) { text = 'Not paired'; }
  else if (s.connected) { text = `Connected to ${peerLabel()}`; pill.classList.add('on'); }
  else if (s.listenError) { text = 'Cannot listen: see Settings'; pill.classList.add('err'); }
  else if (whyApart()) text = whyApart() === 'network' ? 'No answer from the internet' : `Can't reach ${S.status.peerName || 'the other person'}`;
  else { text = `Waiting for ${S.status.peerName || 'the other person'}…`; pill.classList.add('wait'); }
  $('#connText').textContent = text;
  pill.title = s.connected ? routeText(s) : '';

  const av = $('#peerAvatar');
  av.textContent = initials(s.peerName);
  av.classList.toggle('off', !s.connected);
  $('#peerName').textContent = S.config.peerFingerprint ? peerLabel() : 'Not paired';
  $('#peerSub').textContent = !S.config.peerFingerprint ? 'Connect with someone'
    : s.connected ? 'Online' : 'Offline';
  $('#chatTitle').textContent = S.config.peerFingerprint ? peerLabel() : 'Chat';
  $('#btnCall').disabled = !s.connected && call.state === 'idle';
  $('#btnShare').disabled = !s.connected;

  const ns = $('#netStatus');
  ns.replaceChildren();
  if (s.listenError) ns.append(el('span', { class: 'state-err', text: `Cannot listen on port ${S.config.listenPort}: ${s.listenError}` }));
  else ns.append('Listening on ', el('b', { text: `${S.config.listenHost}:${S.config.listenPort}` }), s.connected ? ' · connected from ' : '', s.connected ? el('b', { text: s.remote }) : '');
  renderInternet();
  renderCall();
  renderCheckPrompt();
  renderApart();
  placeChat();
}

/** Something is in the way between you: 'strict', 'apart' or 'network' (see internet.js). Not if you typed an address: that is your own way. */
function whyApart() {
  const { status: s, config: c } = S;
  return c.peerFingerprint && c.internetEnabled && !c.peerAddress && !s.connected && s.internet ? s.internet.blocked || '' : '';
}
function renderApart() {
  const why = whyApart();
  const min = Math.round((Date.now() - (S.status.internet || {}).peerSeenAt) / 60_000);
  const ago = min < 1 ? 'a moment ago' : min === 1 ? 'a minute ago' : min < 60 ? `${min} minutes ago` : min < 90 ? 'an hour ago' : `${Math.round(min / 60)} hours ago`;
  const there = `${peerLabel()}'s Yinsi was online ${ago}, but `;
  const [title, text] = {
    strict: ['Your routers don\'t let you connect', `${there}your two routers don't let your computers reach each other directly.`],
    apart: ['Something is in the way', `${there}nothing gets through. One of your two networks seems to block it.`],
    network: ['No answer from the internet', 'Either this computer is offline, or this network blocks the way Yinsi connects. Some offices and hotels do.'],
  }[why] || [];
  for (const box of [$('#aiApart'), $('#cnApart')]) {
    box.hidden = !why;
    if (!why) { box.replaceChildren(); continue; }
    if (!box.firstChild) {
      box.append(el('h3'), el('p'), el('div', { class: 'apart-ways' },
        el('div', {}, el('b', { text: 'Try another network' }), el('span')),
        el('div', {}, el('b', { text: 'Use Tailscale' }), 'A separate program that joins your two computers. ', el('button', { class: 'cn-link', text: 'How it works', onclick: () => { $('#tsPort').textContent = `:${S.config.listenPort}`; openModal('#modalTailscale'); } }))),
      el('small', { text: 'Yinsi keeps trying. This goes away once you\'re connected.' }));
    }
    const put = (sel, x) => { const n = $(sel, box); if (n.textContent !== x) n.textContent = x; };
    put('h3', title);
    put('p', text);
    put('.apart-ways span', why === 'network' ? 'Another Wi-Fi, or your phone\'s hotspot.' : 'It\'s enough if one of you does: another Wi-Fi, or a phone\'s hotspot.');
  }
}
$('#tsGet').addEventListener('click', () => run(api.invoke('link:open', 'https://tailscale.com/download')));
$('#tsSettings').addEventListener('click', () => { closeModal('#modalTailscale'); closePairing(); show('settings'); $('#setPeerAddr').scrollIntoView({ block: 'center' }); $('#setPeerAddr').focus({ preventScroll: true }); });

function routeText(s) {
  if (s.route === 'internet') return `Direct over the internet (hole-punched, ${s.remote})`;
  if (s.route === 'lan') return `On your local network (${s.remote})`;
  return `By address (${s.remote})`;
}

function renderInternet() {
  const s = S.status;
  const i = s.internet;
  const box = $('#inetStatus');
  if (!box) return;
  $('#setInternet').checked = !!S.config.internetEnabled;
  const lines = [];
  const line = (label, value, cls) => el('div', { class: `inet-line${cls ? ` ${cls}` : ''}` }, el('span', { class: 'k', text: label }), el('span', { class: 'v', text: value }));
  if (!S.config.internetEnabled) lines.push(line('Status', 'Off. Yinsi connects only on the same network or to a typed-in address.'));
  else if (!S.config.peerFingerprint) lines.push(line('Status', S.config.invite ? 'Waiting for someone to use your invite' : 'Connect with someone first.'));
  else if (!i || i.state === 'off' || i.state === 'starting') lines.push(line('Status', 'Starting…'));
  else {
    const st = s.connected ? (s.route === 'internet' ? 'Connected directly over the internet' : s.route === 'lan' ? 'Connected on your local network' : 'Connected by address')
      : `Looking for ${peerLabel()}…`;
    lines.push(line('Status', st, s.connected ? 'ok' : ''));
    if (i.error && !s.connected) lines.push(line('Problem', i.error, 'err'));
    if (i.publicAddress) lines.push(line('Your address', i.publicAddress));
    if (i.router !== 'unknown') {
      lines.push(line('Your router', i.router === 'easy' ? 'Easy for direct links' : 'Strict: it can take a little longer, and doesn\'t work if theirs is strict too, unless you both have IPv6'));
    }
    if (!s.connected) lines.push(line(`${peerLabel()}'s note`, i.peerSeenAt ? `Found, left ${fmtAgo(i.peerSeenAt)}` : 'Not found yet: they may be offline'));
  }
  box.replaceChildren(...lines);
}

function renderBadges() {
  const cb = $('#chatBadge');
  cb.hidden = !S.unread;
  cb.textContent = S.unread;
}

// The slim card above the other person's name: there only while something moves,
// or when a file didn't arrive and you haven't looked yet.
const xferSeen = new Set(); // failures you've seen in the full list
let xferCardOn = false;
let xferCardTimer = null;
function renderXferCard() {
  const all = [...S.transfers.values()];
  const moving = all.filter((v) => ['sending', 'receiving', 'verifying', 'waiting', 'paused'].includes(v.state));
  const failed = all.filter((v) => v.state === 'failed' && !xferSeen.has(v.id));
  const on = !!(moving.length || failed.length);
  const card = $('#xferCard');
  if (on !== xferCardOn) { // small files come and go without a flicker
    xferCardOn = on;
    clearTimeout(xferCardTimer);
    xferCardTimer = setTimeout(() => { card.hidden = !xferCardOn; }, on ? 350 : 900);
  }
  card.classList.toggle('active', S.view === 'transfers');
  card.classList.toggle('bad', !moving.length && failed.length > 0);
  const list = moving.length ? moving : failed;
  if (!list.length) { $('#xcSub').textContent = 'Done'; $('#xcBar').style.width = '100%'; return; }
  const dirs = new Set(list.map((v) => v.dir));
  const pic = dirs.size > 1 ? 'transfers' : dirs.has('in') ? 'download' : 'upload';
  if (card.dataset.pic !== pic) { card.dataset.pic = pic; $('#xcIcon').innerHTML = icon(pic); }
  $('#xcName').textContent = list.length === 1 ? list[0].name : `${list.length} files`;
  if (!moving.length) { $('#xcSub').textContent = failed.length === 1 ? 'Didn\'t arrive' : 'Didn\'t arrive: see why'; $('#xcBar').style.width = '0%'; return; }
  const size = moving.reduce((n, v) => n + v.size, 0);
  const done = moving.reduce((n, v) => n + v.done, 0);
  const pct = size ? Math.min(100, (done / size) * 100) : 100;
  const rate = moving.reduce((n, v) => n + (['sending', 'receiving'].includes(v.state) ? v.rate || 0 : 0), 0);
  $('#xcSub').textContent = moving.every((v) => ['waiting', 'paused'].includes(v.state)) ? (moving.some((v) => v.state === 'paused') ? 'Paused' : 'Waiting') : `${Math.floor(pct)}%`;
  card.title = rate ? `${fmtBytes(rate)}/s · show all transfers` : 'Show all transfers';
  $('#xcBar').style.width = `${pct}%`;
}
$('#xferCard').addEventListener('click', () => show('transfers'));

// ---------- chat ----------
const msgEls = new Map();

function statusIcon(m) {
  if (m.from !== 'me') return null;
  if (m.kind === 'file') return isPic(m) && ((S.transfers.get(m.transferId) || {}).state || m.fileState) === 'done' ? el('span', { class: 'delivered', html: icon('checks'), title: 'Delivered' }) : null; // other files say so on their card
  if (m.status === 'delivered') return el('span', { class: 'delivered', html: icon('checks'), title: 'Delivered' });
  if (m.status === 'sent') return el('span', { html: icon('check'), title: 'Sent' });
  return el('span', { html: icon('clock'), title: 'Waiting for the other person to come online' });
}

/** A file on its way: move the bar on, and leave the buttons where they are. */
function moveCard(m, v) {
  const node = msgEls.get(m.id);
  const card = node && $(`[data-moving="${v.state}"]`, node);
  if (!card || !['sending', 'receiving'].includes(v.state)) return false;
  $('.fc-sub, .pic-state > span', card).textContent = xferStats(v);
  $('.bar > i', card).style.width = `${xferPct(v)}%`;
  return true;
}

function fileCard(m) {
  const v = S.transfers.get(m.transferId);
  const state = v ? v.state : (m.fileState || 'interrupted');
  const size = v ? v.size : m.size;
  const done = v ? v.done : (state === 'done' ? size : 0);
  const pct = size ? Math.min(100, (done / size) * 100) : (state === 'done' ? 100 : 0);
  const incoming = m.from === 'peer';
  let sub = fmtBytes(size);
  let barCls = 'bar';
  const actions = [];
  const id = m.transferId;
  switch (state) {
    case 'offered':
      if (incoming) {
        sub += ' · wants to send you this file';
        actions.push(el('button', { class: 'btn primary', onclick: () => run(api.invoke('xfer:accept', id)) }, ic('download'), 'Accept'));
        actions.push(el('button', { class: 'btn ghost', onclick: () => run(api.invoke('xfer:decline', id)) }, 'Decline'));
      } else {
        sub += S.status.connected ? ' · waiting for them to accept' : ' · will offer when they come online';
        actions.push(el('button', { class: 'btn ghost', onclick: () => run(api.invoke('xfer:cancel', id)) }, 'Cancel'));
      }
      break;
    case 'sending': case 'receiving':
      sub = xferStats(v);
      actions.push(...xferButtons(v, true));
      actions.push(el('button', { class: 'btn ghost', onclick: () => run(api.invoke('xfer:cancel', id)) }, 'Cancel'));
      break;
    case 'verifying': sub = 'Checking file integrity…'; barCls += ' indet'; break;
    case 'waiting': case 'paused':
      sub = xferStats(v);
      actions.push(...xferButtons(v, true));
      actions.push(el('button', { class: 'btn ghost', onclick: () => run(api.invoke('xfer:cancel', id)) }, 'Cancel'));
      break;
    case 'done':
      sub = `${fmtBytes(size)} · ${incoming ? 'received' : 'delivered'} · verified`;
      if (incoming) {
        actions.push(el('button', { class: 'btn ghost', onclick: () => (v ? run(api.invoke('xfer:open', id)) : run(api.invoke('path:open', m.filePath))) }, ic('external'), 'Open'));
        actions.push(el('button', { class: 'btn ghost', onclick: () => (v ? run(api.invoke('xfer:reveal', id)) : run(api.invoke('path:reveal', m.filePath))) }, ic('folder'), 'Show in folder'));
      }
      break;
    case 'declined': sub = `${fmtBytes(size)} · declined`; break;
    case 'canceled': sub = `${fmtBytes(size)} · canceled`; if (v) actions.push(...xferButtons(v, true)); break;
    case 'failed': sub = v && v.error ? `Failed: ${v.error}` : 'Failed'; if (v) actions.push(...xferButtons(v, true)); break;
    default: sub = `${fmtBytes(size)} · interrupted (app was closed)`;
  }
  const showBar = ['sending', 'receiving', 'verifying', 'waiting', 'paused'].includes(state);
  // A picture is shown as itself; the words under it only while it's on its way.
  const file = (v && v.path) || m.filePath;
  const pic = state === 'done' || !incoming ? chatPicture(m, file) : null;
  if (pic) {
    return el('div', { class: 'pic-card' }, pictureView(m, file, pic),
      state === 'done' ? null : el('div', { class: 'pic-state', 'data-moving': state }, el('span', { text: sub }), showBar ? el('div', { class: barCls }, el('i', { style: `width:${pct}%` })) : null, actions));
  }
  return el('div', { class: 'file-card', 'data-moving': state },
    el('div', { class: 'fc-top' },
      el('div', { class: 'fc-icon', html: icon(fileIcon(m.name)) }),
      el('div', { class: 'fc-text' },
        el('div', { class: 'fc-name', text: m.name, title: m.name }),
        el('div', { class: `fc-sub${state === 'failed' ? ' state-err' : ''}`, text: sub }))),
    showBar ? el('div', { class: barCls }, el('i', { style: `width:${pct}%` })) : null,
    actions.length ? el('div', { class: 'fc-actions' }, actions) : null);
}

const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '✅'];
const TTL_LABEL = { 0: 'Off', 3600000: '1 hour', 86400000: '1 day', 604800000: '1 week' };
let msgAt = new Map(); // message id -> its place in S.messages
function setMessages(list) { S.messages = list; msgAt = new Map(list.map((m, i) => [m.id, i])); }
const byId = (id) => S.messages[msgAt.get(id)];
const whoSaid = (m) => (m.from === 'me' ? 'You' : peerLabel());

function snippet(m) {
  if (!m) return 'This message is no longer here';
  if (m.deleted) return 'Message deleted';
  if (m.kind === 'file') return `${IMAGE.test(m.name) ? 'Picture' : 'File'}: ${m.name}`;
  if (m.kind === 'voice') return `Voice message, ${fmtClock(m.ms)}`;
  const t = plainText(m.text).replace(/\s+/g, ' ').trim();
  return t.length > 140 ? `${t.slice(0, 140)}…` : t;
}

/** Text with search matches wrapped in <mark>. */
function marked(text, q) {
  if (!q) return [text];
  const out = [];
  const lower = text.toLowerCase();
  let i = 0;
  for (;;) {
    const j = lower.indexOf(q, i);
    if (j < 0) { out.push(text.slice(i)); break; }
    out.push(text.slice(i, j), el('mark', { text: text.slice(j, j + q.length) }));
    i = j + q.length;
  }
  return out;
}

function systemText(m) {
  if (m.event === 'ttl') {
    const who = m.by === 'me' ? 'You' : peerLabel();
    return m.ttl ? `${who} turned on disappearing messages: new messages are deleted ${TTL_LABEL[m.ttl]} after they're sent`
      : `${who} turned off disappearing messages`;
  }
  return '';
}

function reactionsRow(m) {
  const rx = m.reactions || {};
  const groups = new Map();
  for (const who of ['me', 'peer']) {
    const e = rx[who];
    if (!e) continue;
    const g = groups.get(e) || { n: 0, mine: false, names: [] };
    g.n++;
    if (who === 'me') g.mine = true;
    g.names.push(who === 'me' ? 'You' : peerLabel());
    groups.set(e, g);
  }
  if (!groups.size) return null;
  return el('div', { class: 'reactions' }, [...groups].map(([e, g]) => el('button', {
    class: `rx${g.mine ? ' mine' : ''}`,
    title: `${g.names.join(' and ')}${g.mine ? ' (click to remove yours)' : ''}`,
    onclick: () => react(m, g.mine ? '' : e),
  }, el('span', { class: 'emoji', text: e }), g.n > 1 ? el('span', { class: 'rx-n', text: String(g.n) }) : null)));
}

function msgTools(m) {
  const b = (name, title, fn) => el('button', { class: 'mt-btn', title, html: icon(name), onclick: (e) => { e.stopPropagation(); fn(e.currentTarget); } });
  const pill = m.deleted
    ? [b('trash', 'Delete for me', () => deleteMine(m))]
    : [
      b('smile', 'React', (a) => openReactPicker(m, a)),
      b('reply', 'Reply', () => startReply(m)),
      m.from === 'me' && m.kind === 'text' ? b('edit', 'Edit', () => startEdit(m)) : null,
      b('more', 'More', (a) => { const r = a.getBoundingClientRect(); openMsgMenu(m, r.left, r.bottom + 6); }),
    ];
  return el('div', { class: 'msg-tools' }, el('div', { class: 'mt-pill' }, pill));
}

function renderMsg(m) {
  if (m.kind === 'system') return el('div', { class: 'sys-note', 'data-id': m.id }, ic('timer'), el('span', { text: systemText(m) }));
  const prev = S.messages[msgAt.get(m.id) - 1];
  const cont = prev && prev.kind !== 'system' && prev.from === m.from && m.ts - prev.ts < 5 * 60e3 && new Date(prev.ts).toDateString() === new Date(m.ts).toDateString();
  const q = S.search;
  let body;
  if (m.deleted) {
    body = el('div', { class: 'bubble deleted' }, m.from === 'me' ? 'You deleted this message' : 'Message deleted');
  } else if (m.kind === 'file') {
    body = fileCard(m);
  } else {
    const orig = m.replyTo ? byId(m.replyTo) : null;
    body = el('div', { class: `bubble${m.kind === 'voice' ? ' has-voice' : ''}` },
      m.replyTo ? el('button', { class: 'quote', title: 'Show the original', onclick: () => jumpTo(m.replyTo) },
        el('b', { text: orig ? whoSaid(orig) : 'Reply' }), el('span', { text: snippet(orig) })) : null,
      m.kind === 'voice' ? voiceCard(m) : el('div', { class: 'txt' }, richText(m.text, q)));
  }
  const meta = el('div', { class: 'meta' },
    m.expiresAt ? el('span', { class: 'exp', title: `Disappears ${fmtDate(m.expiresAt)}`, html: icon('timer') }) : null,
    fmtTime(m.ts),
    m.edited && !m.deleted ? el('span', { class: 'edited', title: `Edited ${fmtDate(m.edited)}`, text: 'edited' }) : null,
    statusIcon(m));
  const hit = q && S.hits[S.hitIdx] === m.id;
  return el('div', { class: `msg ${m.from}${cont ? ' cont' : ''}${hit ? ' hit' : ''}`, 'data-id': m.id },
    body, m.deleted ? null : reactionsRow(m), meta, msgTools(m));
}

// Only a stretch of the history is in the page: S.messages[shownFrom..shownTo).
// It grows as you scroll towards either end and is trimmed at the other, so a
// long history costs no more than a short one.
const STEP = 100;
const MAX_SHOWN = 400;
const NEAR = 900; // px from an end where the next stretch loads
let shownFrom = 0;
let shownTo = 0;
const atEnd = () => shownTo === S.messages.length;

const newDay = (i) => i === 0 || new Date(S.messages[i - 1].ts).toDateString() !== new Date(S.messages[i].ts).toDateString();
const daySep = (m) => el('div', { class: 'day-sep', text: fmtDay(m.ts) });

function msgRows(from, to) {
  const rows = document.createDocumentFragment();
  for (let i = from; i < to; i++) {
    const m = S.messages[i];
    if (i === shownFrom || newDay(i)) rows.append(daySep(m));
    const node = renderMsg(m);
    msgEls.set(m.id, node);
    rows.append(node);
  }
  return rows;
}

function dropRow(i) {
  const node = msgEls.get(S.messages[i].id);
  const before = node.previousElementSibling;
  if (before && before.classList.contains('day-sep')) before.remove();
  node.remove();
  msgEls.delete(S.messages[i].id);
}

function trimTop() {
  if (shownTo - shownFrom <= MAX_SHOWN) return;
  while (shownTo - shownFrom > MAX_SHOWN) dropRow(shownFrom++);
  if (!newDay(shownFrom)) msgEls.get(S.messages[shownFrom].id).before(daySep(S.messages[shownFrom]));
}

/** Draw just the messages from..to (not including to). */
function renderWindow(from, to) {
  const empty = $('#chatEmpty');
  msgEls.clear();
  empty.hidden = S.messages.length > 0;
  shownFrom = Math.max(0, from);
  shownTo = Math.min(S.messages.length, to);
  $('#messages').replaceChildren(empty, msgRows(shownFrom, shownTo));
}

function showLatest() { if (atEnd()) scrollChat(true); else renderLatest(); }

function renderLatest() {
  renderWindow(S.messages.length - STEP, S.messages.length);
  scrollChat(true);
}

/** The first message you can see, and how far down it is. */
function placeInChat(stillThere = () => true) {
  const box = $('#messages');
  const top = box.getBoundingClientRect().top;
  for (const node of box.children) {
    const id = node.dataset.id;
    if (!id || !stillThere(id)) continue;
    const r = node.getBoundingClientRect();
    if (r.bottom > top) return { id, y: r.top };
  }
  return null;
}

/** Change what is in the page without moving what you're looking at. */
function keepPlace(change, place = placeInChat()) {
  const box = $('#messages');
  box.style.overflowAnchor = 'none'; // the browser's own correction would add to ours
  change();
  const node = place && msgEls.get(place.id);
  if (node) box.scrollTop += node.getBoundingClientRect().top - place.y;
  requestAnimationFrame(() => { box.style.overflowAnchor = ''; });
}

/** Redraw around where you are, or at the newest messages if that's where you are. */
function renderInPlace(list) {
  const at = list && new Set(list.map((m) => m.id));
  const place = chatNearEnd() ? null : placeInChat(at ? (id) => at.has(id) : undefined);
  if (list) setMessages(list);
  if (!place) return renderLatest();
  const i = msgAt.get(place.id);
  keepPlace(() => renderWindow(i - STEP, i + STEP), place);
}

function growChat() {
  const box = $('#messages');
  if (!box.clientHeight) return;
  if (box.scrollTop < NEAR && shownFrom > 0) {
    keepPlace(() => {
      const old = shownFrom;
      const first = msgEls.get(S.messages[old].id);
      const sep = first.previousElementSibling;
      shownFrom = Math.max(0, old - STEP);
      sep.before(msgRows(shownFrom, old));
      if (!newDay(old)) sep.remove();
      while (shownTo - shownFrom > MAX_SHOWN) dropRow(--shownTo);
    });
  } else if (!atEnd() && box.scrollHeight - box.scrollTop - box.clientHeight < NEAR) {
    keepPlace(() => {
      const old = shownTo;
      shownTo = Math.min(S.messages.length, old + STEP);
      box.append(msgRows(old, shownTo));
      trimTop();
    });
  }
}

function upsertMsg(m) {
  const existing = msgEls.get(m.id);
  if (existing) {
    const node = renderMsg(m);
    existing.replaceWith(node);
    msgEls.set(m.id, node);
    return;
  }
  const i = msgAt.get(m.id);
  if (i !== shownTo || i !== S.messages.length - 1) return; // not next to what is shown
  shownTo++;
  $('#messages').append(msgRows(i, i + 1));
  msgEls.get(m.id).classList.add('fresh');
  $('#chatEmpty').hidden = true;
  if (chatNearEnd()) trimTop();
}

function chatNearEnd() {
  const box = $('#messages');
  return atEnd() && box.scrollHeight - box.scrollTop - box.clientHeight < 160;
}

function scrollChat(force) {
  const box = $('#messages');
  if (force || chatNearEnd()) requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
}

// The way back down, once you've scrolled up.
function renderLatestBtn(news) {
  const box = $('#messages');
  const b = $('#btnLatest');
  const far = !!box.clientHeight && (!atEnd() || box.scrollHeight - box.scrollTop - box.clientHeight > box.clientHeight);
  b.hidden = !far;
  b.classList.toggle('news', far && (news || b.classList.contains('news')));
}
$('#btnLatest').addEventListener('click', () => { renderLatest(); $('#input').focus(); });
$('#messages').addEventListener('scroll', () => { growChat(); renderLatestBtn(); }, { passive: true });

api.on('chat', (m) => {
  const isNew = !msgAt.has(m.id);
  const wasNear = chatNearEnd();
  if (isNew) { msgAt.set(m.id, S.messages.length); S.messages.push(m); } else S.messages[msgAt.get(m.id)] = m;
  upsertMsg(m);
  if (!isNew) for (const id of [...msgEls.keys()]) if (byId(id).replyTo === m.id) upsertMsg(byId(id)); // quotes of it
  if (isNew) {
    if (m.from === 'me' && !msgEls.has(m.id)) renderLatest(); // you were reading further up
    else scrollChat(wasNear || m.from === 'me');
    renderLatestBtn(m.from === 'peer' && !wasNear);
    if (m.from === 'peer' && (!chatSeen() || !document.hasFocus())) { S.unread++; renderBadges(); }
  }
});
window.addEventListener('focus', () => { if (chatSeen() && S.unread) { S.unread = 0; renderBadges(); } });
api.on('chat-reset', (list) => { renderInPlace(list); renderLatestBtn(); });

const input = $('#input');
function autosize() { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 200)}px`; }
input.addEventListener('input', () => { autosize(); updateSend(); });
// The field keeps to its limit by itself, but doesn't say that it left something out.
input.addEventListener('beforeinput', (e) => {
  const more = (e.data || '').replace(/\r\n/g, '\n').length; // pasted or dropped; typing comes one by one
  if (more > 1 && input.value.length - (input.selectionEnd - input.selectionStart) + more > input.maxLength) toast(`That's too long for one message (${input.maxLength.toLocaleString('en')} characters at most), so the end was left out. You can send it as a file instead.`, 'warn', 9000);
});
/** The send button is a microphone while there is nothing to send. */
function updateSend() {
  const mic = !input.value.trim() && !attached.length && rec.state === 'idle' && !compose.edit;
  const b = $('#btnSend');
  if (b.dataset.mic === String(mic)) return;
  b.dataset.mic = String(mic);
  b.innerHTML = icon(mic ? 'mic' : 'send');
  b.title = mic ? 'Record a voice message' : 'Send (Enter)';
  b.classList.toggle('primary', !mic);
}
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    if (input.value.slice(0, input.selectionStart).split('```').length % 2 === 0) return; // inside a code block: a new line
    e.preventDefault();
    $('#composer').requestSubmit();
  } else if (e.key === 'Escape' && (compose.reply || compose.edit)) { e.preventDefault(); e.stopPropagation(); clearCompose(); }
  else if (e.key === 'Escape' && attached.length) { e.preventDefault(); e.stopPropagation(); dropAttached(); }
  else if (e.key === 'ArrowUp' && !input.value) {
    // Up arrow in an empty box edits your last message.
    const last = [...S.messages].reverse().find((m) => m.from === 'me' && m.kind === 'text' && !m.deleted);
    if (last) { e.preventDefault(); startEdit(last); }
  }
});
$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = input.value;
  if (rec.state !== 'idle') { const { reply: to } = compose; clearCompose(); await sendVoice(to); input.focus(); return; }
  if (!text.trim() && !attached.length) { if (e.submitter && !compose.edit) startVoice(); return; } // the button is a microphone now
  if (!S.config.peerFingerprint) { toast('Connect with someone first.', 'warn'); return; }
  const { reply, edit } = compose;
  input.value = '';
  autosize();
  stopTyping();
  clearCompose();
  await sendAttached();
  if (!text.trim()) return;
  if (edit) await run(api.invoke('chat:edit', edit, text));
  else await run(api.invoke('chat:send', text, reply ? { replyTo: reply } : {}));
});

// ---------- replying and editing ----------
const compose = { reply: null, edit: null };
function showCompose(kind, m) {
  compose.reply = kind === 'reply' ? m.id : null;
  compose.edit = kind === 'edit' ? m.id : null;
  $('#ccIcon').innerHTML = icon(kind === 'reply' ? 'reply' : 'edit');
  $('#ccTitle').textContent = kind === 'reply' ? `Replying to ${m.from === 'me' ? 'yourself' : peerLabel()}` : 'Editing your message';
  $('#ccSnippet').textContent = snippet(m);
  $('#composeCtx').hidden = false;
  updateSend();
  input.focus();
}
function clearCompose() {
  if (compose.edit && input.value === (byId(compose.edit) || {}).text) { input.value = ''; autosize(); }
  compose.reply = null;
  compose.edit = null;
  $('#composeCtx').hidden = true;
  updateSend();
}
$('#ccCancel').addEventListener('click', () => { clearCompose(); input.focus(); });
function startReply(m) {
  if (!chatSeen()) show('chat');
  if (compose.edit) { input.value = ''; autosize(); }
  showCompose('reply', m);
}
function startEdit(m) {
  if (!canChange()) return;
  if (!chatSeen()) show('chat');
  input.value = m.text;
  autosize();
  showCompose('edit', m);
  input.setSelectionRange(input.value.length, input.value.length);
}

// Changes reach the other person once both copies support them; while you're
// apart they wait and go when you next connect.
function canChange() {
  if (S.status.connected && !peerHas('chat-update')) {
    toast(`${peerLabel()}'s copy of Yinsi can't show edits, reactions or deletions yet.`, 'warn');
    return false;
  }
  return true;
}
function react(m, emoji) {
  if (!canChange()) return;
  run(api.invoke('chat:react', m.id, emoji));
}
async function deleteMine(m) {
  const ok = await promptText('Delete for you?', `It's removed from this computer for good. ${peerLabel()} keeps their copy.`, null, 'Delete');
  if (ok) run(api.invoke('chat:deleteMine', m.id));
}
async function deleteBoth(m) {
  if (!canChange()) return;
  const ok = await promptText('Delete for both of you?', `It's removed here and from ${peerLabel()}'s copy of Yinsi${S.status.connected ? '' : ' when you next connect'}.`, null, 'Delete');
  if (ok) run(api.invoke('chat:deleteBoth', m.id));
}

// ---------- menus ----------
const menu = $('#menu');
function openMenu(x, y, content) {
  menu.replaceChildren(...content);
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - r.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - r.height - 8))}px`;
}
function closeMenu() { menu.hidden = true; }
const menuItem = (iconName, label, fn, danger) => el('button', { class: `menu-item${danger ? ' danger' : ''}`, onclick: () => { closeMenu(); fn(); } }, ic(iconName), label);
function emojiRow(m) {
  const mine = (m.reactions || {}).me;
  return el('div', { class: 'emoji-row' }, REACTIONS.map((e) => el('button', {
    class: `emoji-btn${mine === e ? ' mine' : ''}`, title: mine === e ? 'Remove' : 'React',
    onclick: () => { closeMenu(); react(m, mine === e ? '' : e); },
  }, el('span', { class: 'emoji', text: e }))));
}
function openReactPicker(m, anchor) {
  const r = anchor.getBoundingClientRect();
  openMenu(r.left - 60, r.top - 56, [emojiRow(m)]);
}
function openMsgMenu(m, x, y, link) {
  const sel = String(window.getSelection() || '');
  const items = [];
  if (!m.deleted) {
    items.push(emojiRow(m), el('div', { class: 'menu-sep' }));
    items.push(menuItem('reply', 'Reply', () => startReply(m)));
    if (m.kind === 'text') items.push(menuItem('copy', sel ? 'Copy selection' : 'Copy text', () => run(api.invoke('clipboard:write', sel || m.text), 'Copied')));
    if (link) items.push(menuItem('globe', 'Copy link', () => run(api.invoke('clipboard:write', link), 'Copied')));
    const file = m.kind === 'file' && (m.filePath || (S.transfers.get(m.transferId) || {}).path);
    if (file) {
      items.push(menuItem('external', 'Open', () => run(api.invoke('path:open', file))));
      items.push(menuItem('folder', 'Show in folder', () => run(api.invoke('path:reveal', file))));
    }
    if (m.kind === 'file') items.push(menuItem('transfers', 'All transfers', () => show('transfers')));
    if (m.from === 'me' && m.kind === 'text') items.push(menuItem('edit', 'Edit', () => startEdit(m)));
    items.push(el('div', { class: 'menu-sep' }));
  }
  items.push(menuItem('trash', 'Delete for me', () => deleteMine(m), true));
  if (m.from === 'me' && !m.deleted) items.push(menuItem('trash', 'Delete for both', () => deleteBoth(m), true));
  openMenu(x, y, items);
}
$('#messages').addEventListener('contextmenu', (e) => {
  const node = e.target.closest('.msg[data-id]');
  const m = node && byId(node.dataset.id);
  if (!m) return;
  e.preventDefault();
  const link = e.target.closest('a.link');
  openMsgMenu(m, e.clientX, e.clientY, link && link.href);
});
// Links open in your own browser, through the main process; this page can't go anywhere.
for (const kind of ['click', 'auxclick']) {
  $('#messages').addEventListener(kind, (e) => {
    const a = e.target.closest('a');
    if (!a) return;
    e.preventDefault();
    if (e.button !== 2) run(api.invoke('link:open', a.href));
  });
}
document.addEventListener('mousedown', (e) => { if (!menu.hidden && !menu.contains(e.target)) closeMenu(); }, true);
window.addEventListener('blur', closeMenu);
$('#messages').addEventListener('scroll', closeMenu, { passive: true });

// ---------- search ----------
S.search = '';
S.hits = [];
S.hitIdx = -1;
let searchTimer = null;
function openSearch() {
  if (!chatSeen()) show('chat');
  $('#searchBar').hidden = false;
  $('#searchInput').focus();
  $('#searchInput').select();
}
function closeSearch() {
  $('#searchBar').hidden = true;
  $('#searchInput').value = '';
  if (S.search) { S.search = ''; S.hits = []; renderInPlace(); }
}
function runSearch() {
  const q = $('#searchInput').value.trim().toLowerCase();
  S.search = q;
  S.hits = !q ? [] : S.messages.filter((m) => !m.deleted && (
    (m.kind === 'text' && m.text.toLowerCase().includes(q)) || (m.kind === 'file' && m.name.toLowerCase().includes(q)))).map((m) => m.id);
  S.hitIdx = S.hits.length - 1;
  if (S.hits.length) jumpTo(S.hits[S.hitIdx], true);
  else renderInPlace();
  renderSearchCount();
}
function renderSearchCount() {
  $('#searchCount').textContent = !S.search ? '' : S.hits.length ? `${S.hitIdx + 1} of ${S.hits.length}` : 'No matches';
}
function stepSearch(dir) {
  if (!S.hits.length) return;
  const last = byId(S.hits[S.hitIdx]);
  S.hitIdx = (S.hitIdx + dir + S.hits.length) % S.hits.length;
  const next = byId(S.hits[S.hitIdx]);
  for (const m of [last, next]) if (m && msgEls.has(m.id)) upsertMsg(m); // move the outline
  jumpTo(S.hits[S.hitIdx]);
  renderSearchCount();
}
$('#btnSearch').addEventListener('click', () => ($('#searchBar').hidden ? openSearch() : closeSearch()));
$('#searchInput').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(runSearch, 160); });
$('#searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchTimer); if (S.search !== $('#searchInput').value.trim().toLowerCase()) runSearch(); else stepSearch(e.shiftKey ? 1 : -1); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSearch(); input.focus(); }
});
$('#searchPrev').addEventListener('click', () => stepSearch(-1));
$('#searchNext').addEventListener('click', () => stepSearch(1));
$('#searchClose').addEventListener('click', closeSearch);
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && chatSeen()) { e.preventDefault(); openSearch(); }
});

/** Scroll to a message, drawing the stretch around it if it isn't shown. */
function jumpTo(id, rerender) {
  const i = msgAt.get(id);
  if (i === undefined) return toast('That message is no longer here.');
  if (rerender || !msgEls.has(id)) renderWindow(i - STEP / 2, i + STEP / 2);
  const node = msgEls.get(id);
  node.scrollIntoView({ block: 'center' });
  node.classList.remove('flash');
  void node.offsetWidth;
  node.classList.add('flash');
}

// ---------- typing ----------
let typingSentAt = 0;
let typingOn = false;
let typingHide = null;
function stopTyping() {
  if (typingOn) api.invoke('chat:typing', false).catch(() => {});
  typingOn = false;
  typingSentAt = 0;
}
input.addEventListener('input', () => {
  if (!S.config.typingIndicator || compose.edit) return;
  if (!input.value.trim()) return stopTyping();
  if (Date.now() - typingSentAt > 3000) {
    typingSentAt = Date.now();
    typingOn = true;
    api.invoke('chat:typing', true).catch(() => {});
  }
});
input.addEventListener('blur', stopTyping);
function showTyping(on) {
  clearTimeout(typingHide);
  const box = $('#typing');
  box.hidden = !on;
  if (on) {
    $('#typingText').textContent = `${peerLabel()} is typing…`;
    typingHide = setTimeout(() => { box.hidden = true; }, 6000);
  }
}
api.on('typing', (t) => showTyping(!!t.on && !!S.config.typingIndicator));

// ---------- disappearing messages ----------
function renderTimer() {
  const ttl = S.config.chatTtl || 0;
  const b = $('#btnTimer');
  b.classList.toggle('on', !!ttl);
  $('#timerLabel').hidden = !ttl;
  $('#timerLabel').textContent = TTL_LABEL[ttl] || '';
  b.title = ttl ? `Disappearing messages: ${TTL_LABEL[ttl]}` : 'Disappearing messages: off';
  $('#setTtl').value = String(ttl);
  $('#setTyping').checked = !!S.config.typingIndicator;
}
async function setTtl(ttl) {
  if (S.status.connected && !peerHas('disappearing')) {
    renderTimer();
    return toast(`${peerLabel()}'s copy of Yinsi doesn't have disappearing messages yet.`, 'warn');
  }
  await run(api.invoke('chat:ttl', ttl), ttl ? `New messages now disappear ${TTL_LABEL[ttl]} after they're sent, for both of you.` : 'Disappearing messages are off.');
}
$('#btnTimer').addEventListener('click', (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  const cur = S.config.chatTtl || 0;
  openMenu(r.left, r.bottom + 8, [
    el('div', { class: 'menu-title', text: 'Disappearing messages' }),
    ...[0, 3600000, 86400000, 604800000].map((v) => el('button', {
      class: `menu-item${v === cur ? ' checked' : ''}`, onclick: () => { closeMenu(); if (v !== cur) setTtl(v); },
    }, ic(v === cur ? 'check' : 'timer'), v ? `${TTL_LABEL[v]} after sending` : 'Off')),
    el('div', { class: 'menu-note', text: 'For both of you, for new messages.' }),
  ]);
});
$('#setTtl').addEventListener('change', (e) => setTtl(Number(e.target.value)));
$('#setTyping').addEventListener('change', (e) => saveConfig({ typingIndicator: e.target.checked }, e.target.checked ? `On. You'll see it when ${peerLabel()} turns it on too.` : 'Off'));
api.on('config', (c) => { takeConfig(c); renderTimer(); });
$('#btnAttach').addEventListener('click', () => {
  if (!S.config.peerFingerprint) return toast('Connect with someone first.', 'warn');
  run(api.invoke('chat:sendFiles', []));
});

// Drag and drop: files dropped on chat are sent; on shared folder they're added.
function setupDrop(view, onPaths) {
  const v = $(view);
  let depth = 0;
  v.addEventListener('dragenter', (e) => { if (e.dataTransfer.types.includes('Files')) { depth++; v.classList.add('dragging'); } });
  v.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) v.classList.remove('dragging'); });
  v.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
  v.addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    v.classList.remove('dragging');
    const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
    if (paths.length) onPaths(paths);
  });
}
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());
setupDrop('#view-chat', (paths) => {
  if (!S.config.peerFingerprint) return toast('Connect with someone first.', 'warn');
  run(api.invoke('chat:sendFiles', paths));
});
setupDrop('#view-shared', (paths) => run(api.invoke('shared:upload', S.cwd, paths), `Added ${paths.length} item${paths.length > 1 ? 's' : ''} to the shared folder`));

// ---------- transfers ----------
let xferRenderQueued = false;
api.on('transfer', (v) => {
  S.transfers.set(v.id, v);
  if (v.kind === 'chat') {
    const m = S.messages.find((x) => x.transferId === v.id);
    if (m && !moveCard(m, v)) upsertMsg(m);
  }
  renderXferCard();
  if (S.view === 'transfers' && !xferRenderQueued) {
    xferRenderQueued = true;
    requestAnimationFrame(() => { xferRenderQueued = false; renderTransfers(); });
  }
  if (v.kind === 'sync' && S.view === 'shared' && ['done', 'receiving', 'failed'].includes(v.state)) loadSharedSoon();
});

const xferRows = new Map(); // id -> { node, state }
const xferOver = (v) => ['done', 'failed', 'canceled', 'declined'].includes(v.state);
const xferPct = (v) => (v.size ? Math.min(100, (v.done / v.size) * 100) : (v.state === 'done' ? 100 : 0));

function xferStats(v) {
  if (v.state === 'sending' || v.state === 'receiving') return [`${fmtBytes(v.done)} / ${fmtBytes(v.size)}`, `${fmtBytes(v.rate)}/s`, fmtEta(v)].filter(Boolean).join(' · ');
  return {
    done: `${fmtBytes(v.size)} · verified`, failed: `Failed: ${v.error}`, canceled: 'Canceled', declined: 'Declined', verifying: 'Verifying…',
    paused: `Paused at ${fmtBytes(v.done)} of ${fmtBytes(v.size)}`,
    waiting: `Waiting at ${fmtBytes(v.done)}: goes on when you're both here`,
    offered: v.dir === 'in' ? 'Waiting for you to accept (in Chat)' : 'Waiting for them to accept',
  }[v.state] || '';
}

/** Pause, go on, or send again: the same buttons in the chat and in the list. big: with words. */
function xferButtons(v, big) {
  const b = (title, pic, fn) => el('button', { class: big ? 'btn ghost' : 'icon-btn sm', title: big ? null : title, onclick: fn }, ic(pic), big ? title : null);
  const out = [];
  if (v.kind === 'chat' && v.canPause && ['sending', 'receiving'].includes(v.state)) out.push(b('Pause', 'pause', () => run(api.invoke('xfer:pause', v.id, true))));
  if (v.state === 'paused') out.push(b('Resume', 'play', () => run(api.invoke('xfer:pause', v.id, false))));
  if (v.kind === 'chat' && v.dir === 'out' && ['failed', 'canceled'].includes(v.state) && v.path) out.push(b('Send again', 'refresh', () => run(api.invoke('chat:sendFiles', [v.path]))));
  return out;
}

function xferRow(v) {
  const where = v.kind === 'sync' ? `Shared folder · ${v.meta.rel || v.name}${v.meta.pieces ? ' · only what changed' : ''}` : (v.dir === 'in' ? `From ${peerLabel()}` : `To ${peerLabel()}`);
  const actions = xferButtons(v);
  if (!xferOver(v) && v.kind === 'chat') actions.push(el('button', { class: 'icon-btn sm', title: 'Cancel', html: icon('x'), onclick: () => run(api.invoke('xfer:cancel', v.id)) }));
  if (v.state === 'done' && v.dir === 'in' && v.kind === 'chat') actions.push(el('button', { class: 'icon-btn sm', title: 'Show in folder', html: icon('folder'), onclick: () => run(api.invoke('xfer:reveal', v.id)) }));
  return el('div', { class: 'xfer' },
    el('div', { class: 'fc-icon', html: icon(v.dir === 'in' ? 'download' : 'upload') }),
    el('div', { class: 'xfer-main' },
      el('div', { class: 'xfer-line' },
        el('div', { class: 'fc-name', text: v.name, title: v.name }),
        el('div', { class: `xfer-stats${v.state === 'failed' ? ' state-err' : ''}`, text: xferStats(v) })),
      ['sending', 'receiving', 'verifying', 'waiting', 'paused'].includes(v.state)
        ? el('div', { class: `bar${v.state === 'verifying' ? ' indet' : ''}` }, el('i', { style: `width:${xferPct(v)}%` })) : null,
      el('div', { class: 'fc-sub', text: where })),
    el('div', { class: 'fc-actions' }, actions));
}

/** A row is only made anew when its state changes: a button never goes away under your finger. */
function renderTransfers() {
  const all = [...S.transfers.values()].sort((a, b) => b.created - a.created);
  const live = all.filter((v) => !xferOver(v));
  const past = all.filter(xferOver).slice(0, 60);
  $('#xferEmpty').hidden = all.length > 0;
  $('#xferList').hidden = !all.length;
  const row = (v) => {
    const state = `${v.state} ${v.canPause} ${v.error || ''}`;
    let r = xferRows.get(v.id);
    if (!r || r.state !== state) { r = { state, node: xferRow(v) }; xferRows.set(v.id, r); } else if (!xferOver(v)) {
      $('.xfer-stats', r.node).textContent = xferStats(v);
      const bar = $('.bar > i', r.node);
      if (bar) bar.style.width = `${xferPct(v)}%`;
    }
    return r.node;
  };
  const nodes = [];
  if (live.length) nodes.push(el('div', { class: 'xfer-group', text: 'In progress' }), ...live.map(row));
  if (past.length) nodes.push(el('div', { class: 'xfer-group', text: 'Finished' }), ...past.map(row));
  const list = $('#xferList');
  const same = nodes.length === list.children.length && nodes.every((n, i) => n === list.children[i] || (n.className === 'xfer-group' && n.textContent === list.children[i].textContent));
  if (!same) list.replaceChildren(...nodes);
}

// ---------- modals ----------
function openModal(sel) { $(sel).hidden = false; }
function closeModal(sel) { $(sel).hidden = true; }
$$('.modal-backdrop').forEach((m) => {
  m.addEventListener('mousedown', (e) => { if (e.target === m && m.id !== 'modalIncoming') m.hidden = true; });
  $$('[data-close]', m).forEach((b) => b.addEventListener('click', () => { m.hidden = true; }));
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!menu.hidden) { closeMenu(); return; }
  const open = $$('.modal-backdrop').filter((m) => !m.hidden && m.id !== 'modalIncoming');
  open.forEach((m) => { m.hidden = true; });
  if (!open.length && S.peek) openBeside(false);
});

/**
 * Text prompt (value) or confirmation (pass null as defaultValue -> resolves true/false).
 * warn: something to look at first; then going on isn't the button that stands out.
 */
function promptText(title, text, defaultValue, okLabel, warn = null) {
  return new Promise((resolve) => {
    const modal = $('#modalPrompt');
    const inp = $('#promptInput');
    $('#promptTitle').textContent = title;
    $('#promptText').textContent = text;
    $('#promptMore').hidden = !warn;
    $('#promptMore').replaceChildren(...(warn ? [warn] : []));
    $('#promptOk').className = `btn ${warn ? 'danger-ghost' : 'primary'}`;
    const isConfirm = defaultValue === null;
    inp.hidden = isConfirm;
    inp.value = defaultValue || '';
    $('#promptOk').textContent = okLabel || (isConfirm ? 'Delete' : 'OK');
    openModal('#modalPrompt');
    if (!isConfirm) setTimeout(() => { inp.focus(); inp.select(); }, 30);
    const done = (val) => {
      modal.hidden = true;
      $('#promptOk').onclick = null;
      inp.onkeydown = null;
      obs.disconnect();
      resolve(val);
    };
    const obs = new MutationObserver(() => { if (modal.hidden) done(isConfirm ? false : null); });
    obs.observe(modal, { attributes: true, attributeFilter: ['hidden'] });
    $('#promptOk').onclick = () => done(isConfirm ? true : inp.value.trim() || null);
    inp.onkeydown = (e) => { if (e.key === 'Enter') $('#promptOk').click(); };
  });
}

// ---------- settings ----------
function renderFingerprint(fp) {
  const box = $('#myFp');
  box.replaceChildren();
  const groups = (fp || '').match(/.{1,4}/g) || [];
  groups.forEach((g, i) => {
    box.append(i >= groups.length - 2 ? el('b', { text: g }) : g, ' ');
  });
}

function renderSettings() {
  const c = S.config;
  $('#setName').value = c.name || '';
  renderFingerprint(c.myFingerprint);
  $('#setPeerFp').value = c.peerFingerprint ? c.peerFingerprint.match(/.{1,4}/g).join(' ') : '';
  $('#setPeerAddr').value = c.peerAddress || '';
  $('#setPort').value = c.listenPort;
  $('#setHost').value = c.listenHost;
  $('#setShared').textContent = c.sharedRoot;
  $('#setShared').title = c.sharedRoot;
  $('#setDownloads').textContent = c.downloadsDir;
  $('#setDownloads').title = c.downloadsDir;
  $('#setHistory').checked = !!c.keepHistory;
  $$('#setTheme input').forEach((x) => { x.checked = x.value === c.theme; });
  renderTimer();
  $('#welcome').hidden = !!c.peerFingerprint;
  askPairFolder();
}

async function saveConfig(patch, okText) {
  const was = S.config.sharedRoot;
  const c = await run(api.invoke('config:update', patch), okText);
  if (c && c.sharedRoot !== was) { S.cwd = ''; SF.sel = ''; } // what was open in the other one
  if (c) { S.config = c; renderSettings(); renderStatus(); }
  return c;
}
$('#btnCopyFp').addEventListener('click', () => run(api.invoke('clipboard:write', S.config.myFingerprint), 'Identity code copied. Send it to the other person any way you like: it is not secret.'));
$('#btnSaveName').addEventListener('click', () => saveConfig({ name: $('#setName').value }, 'Name saved'));

// Someone new, and files from your time with someone else: what happens to them?
// Only asked with another person's code in the field, never in normal use.
const PF = { turn: 0, other: '' };
const pairFolderPick = () => { const x = $('#pairFolder').hidden ? null : $('#pairFolder input:checked'); return x ? x.value : ''; };
async function askPairFolder() {
  const turn = ++PF.turn;
  const code = $('#setPeerFp').value;
  const known = code.replace(/[^0-9a-f]/gi, '').toLowerCase() === (S.config.peerFingerprint || '').toLowerCase();
  const f = known ? null : await api.invoke('pair:folder', code).catch(() => null);
  if (turn !== PF.turn) return;
  const ask = !!(f && f.files);
  if (ask && $('#pairFolder').hidden) {
    PF.other = '';
    $('#pairFolderOther').hidden = true;
    $('#pairFolder input[value=new]').checked = true;
  }
  $('#pairFolder').hidden = $('#btnPairFolder').hidden = !ask;
  $('#pairHint').hidden = ask;
  if (!ask) return;
  const n = `${f.files.toLocaleString('en')} file${f.files === 1 ? '' : 's'}`;
  $('#pairFolderAsk').textContent = `This is someone new. Your shared folder has ${n} from your time with ${f.name || 'the last person'}.`;
  $('#pairFolderAll').textContent = `The new person gets ${f.files === 1 ? 'it' : `all ${n}`} (${fmtBytes(f.size)}).`;
}
let pairFolderTimer = null;
$('#setPeerFp').addEventListener('input', () => { clearTimeout(pairFolderTimer); pairFolderTimer = setTimeout(askPairFolder, 120); });
$('#btnPairFolder').addEventListener('click', async () => {
  const p = await run(api.invoke('dialog:pickFolder', 'Choose the folder to share with the new person'));
  if (!p) return;
  PF.other = p;
  $('#pairFolderPath').textContent = `${p}. The new person gets what is in it.`;
  $('#pairFolderOther').hidden = false;
  $('#pairFolder input[value=other]').checked = true;
});
$('#btnSavePeer').addEventListener('click', async () => {
  const how = pairFolderPick();
  const { sharedRoot } = S.config;
  const c = await saveConfig({ peerFingerprint: $('#setPeerFp').value, peerAddress: $('#setPeerAddr').value, sharedFolder: how, ...(how === 'other' ? { sharedRoot: PF.other } : {}) });
  if (!c) return;
  const back = c.sharedRoot !== sharedRoot && !how;
  toast(c.sharedRoot === sharedRoot || how === 'other' ? 'Saved. Connecting…' : `Saved. Connecting… ${back ? 'Your shared folder is now' : 'Your new shared folder is'} ${c.sharedRoot}`);
});
// Saved on its own, so that it leaves alone what you may be typing in the other cards.
$('#setTheme').addEventListener('change', (e) => { wearTheme(e.target.value); run(api.invoke('config:update', { theme: e.target.value })); });
$('#setInternet').addEventListener('change', (e) => saveConfig({ internetEnabled: e.target.checked }, e.target.checked ? 'Looking for the other person over the internet' : 'Internet search off'));
$('#btnSaveNet').addEventListener('click', () => saveConfig({ listenPort: $('#setPort').value, listenHost: $('#setHost').value }, 'Network settings saved'));
$('#btnPickShared').addEventListener('click', async () => {
  const p = await run(api.invoke('dialog:pickFolder', 'Choose the shared folder'));
  if (p) saveConfig({ sharedRoot: p }, 'Shared folder changed');
});
$('#btnPickDownloads').addEventListener('click', async () => {
  const p = await run(api.invoke('dialog:pickFolder', 'Where should received files go?'));
  if (p) saveConfig({ downloadsDir: p }, 'Saved');
});
$('#setHistory').addEventListener('change', (e) => saveConfig({ keepHistory: e.target.checked }, e.target.checked ? 'Chat history will be kept on this computer' : 'History deleted. Messages now exist only while the app is open'));
$('#btnClearHistory').addEventListener('click', async () => {
  const ok = await promptText('Clear chat history?', 'This deletes all messages on this computer. The other person keeps their own copy.', null);
  if (ok) run(api.invoke('chat:clear'), 'Chat history cleared');
});

api.on('status', (s) => {
  S.status = s;
  if (call.linkDown && s.connected && (s.peerFeatures || []).length) resumeCall(); // they've said hello again
  renderStatus();
  renderSharedSub();
  if (!s.connected) showTyping(false);
});
api.on('notice', (n) => toast(n.text, n.level));

// ================= calls: voice, camera and screen share (WebRTC) =================
const freshCall = () => ({
  state: 'idle', pc: null, mic: null, micSender: null, screen: null, screenSender: null, screenAudioSender: null, screenHome: null,
  camera: null, cameraSender: null, screenStreamId: '', cameraStreamId: '', sourceId: null, paused: false, shareMode: '', shareTallest: 0, statsTimer: null, shareStats: '',
  makingOffer: false, ignoreOffer: false, sigChain: Promise.resolve(), pending: [],
  startedAt: 0, timer: null, muted: false, peerMuted: false, audioEls: [], ampCtx: null, shareAfter: false,
  ringTimeout: null, remoteSharing: false, remoteSound: null, stageHidden: false,
  // What the peer is sending, by stream id (each video track arrives in its own stream).
  // Riding out a lost connection.
  peerFp: '', canResume: false, linkDown: false, okAt: 0, lastFix: 0, hinted: false,
  remoteStreams: new Map(), remoteScreenId: '', remoteCameraId: '', remoteCameraOn: false, remotePaused: false,
});
const call = freshCall();
const callSend = (p) => api.invoke('call:send', p);
const polite = () => (S.status.myFingerprint || '') > (S.config.peerFingerprint || '');
const peerHas = (f) => (S.status.peerFeatures || []).includes(f);

// --- devices chosen in Settings (empty = the system's default) ---
const deviceConstraint = (id) => (id ? { exact: id } : undefined);
// A Mac asks before a program may use these. The card comes only when one is
// needed and an earlier no stands in the way.
const ACCESS = {
  microphone: ['mic', 'use the microphone'],
  camera: ['video', 'use the camera'],
  screen: ['monitor', 'see the screen'],
  sound: ['speaker', 'share its sound'],
};
let accessKind = '';
function askAccess(kind, list) {
  accessKind = kind;
  const [sign, does] = ACCESS[kind];
  $('#accessIcon').innerHTML = icon(sign);
  $('#accessTitle').textContent = `Your Mac doesn't let Yinsi ${does} yet`;
  $('#accessText').textContent = `Turn on Yinsi in System Settings, under ${list}. Then restart Yinsi once${call.state === 'idle' ? '' : ', which ends this call'}.`;
  $('#accessGo').textContent = 'Open System Settings';
  openModal('#modalAccess');
}
$('#accessGo').addEventListener('click', async () => {
  if (!accessKind) { api.invoke('app:restart'); return; }
  await run(api.invoke('access:open', accessKind));
  accessKind = '';
  $('#accessGo').textContent = 'Restart Yinsi';
});
/** May Yinsi use it? If not, you have been told, or just said no yourself. */
async function mayUse(kind) {
  if (S.platform !== 'darwin') return true;
  const { answer, list } = await api.invoke('access:check', kind);
  if (answer === 'blocked') askAccess(kind, list);
  if (answer === 'managed') toast(`Whoever manages this Mac doesn't let Yinsi ${ACCESS[kind][1]}.`, 'warn');
  return answer === 'ok';
}
const refused = () => Object.assign(new Error('not allowed'), { refused: true });

async function getMic() {
  if (!(await mayUse('microphone'))) throw refused();
  const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: deviceConstraint(S.config.micId) }, video: false });
  } catch (e) {
    if (!S.config.micId) throw e;
    return navigator.mediaDevices.getUserMedia({ audio: base, video: false }); // chosen mic unplugged: use the default
  }
}
async function getCamera() {
  if (!(await mayUse('camera'))) throw refused();
  const base = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } };
  try {
    return await navigator.mediaDevices.getUserMedia({ video: { ...base, deviceId: deviceConstraint(S.config.camId) }, audio: false });
  } catch (e) {
    if (!S.config.camId) throw e;
    return navigator.mediaDevices.getUserMedia({ video: base, audio: false });
  }
}
function applySpeaker(target) {
  const id = S.config.speakerId || '';
  if (target && typeof target.setSinkId === 'function') target.setSinkId(id).catch(() => {});
}

// --- ring tones, synthesised (no audio files) ---
let audioCtx = null;
let ringLoop = null;
function beep(freqs, dur = 0.18, gap = 0.06, vol = 0.06) {
  if (!audioCtx) { audioCtx = new AudioContext(); applySpeaker(audioCtx); }
  let t = audioCtx.currentTime;
  for (const f of freqs) {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'sine';
    o.frequency.value = f;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(vol, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(audioCtx.destination);
    o.start(t);
    o.stop(t + dur + 0.02);
    t += dur + gap;
  }
}
function startRinging(incoming) {
  stopRinging();
  const play = () => (incoming ? beep([880, 660, 880, 660], 0.16, 0.05, 0.07) : beep([440], 0.9, 0, 0.035));
  play();
  ringLoop = setInterval(play, incoming ? 2200 : 3000);
}
function stopRinging() { clearInterval(ringLoop); ringLoop = null; }

function startCall(thenShare) {
  if (!S.status.connected) return toast(`${peerLabel()} is offline`, 'warn');
  if (call.state !== 'idle') { if (thenShare && call.state === 'active') openScreenPicker(); return; }
  call.state = 'outgoing';
  call.shareAfter = !!thenShare;
  callSend({ action: 'ring' });
  startRinging(false);
  call.ringTimeout = setTimeout(() => {
    if (call.state === 'outgoing') { callSend({ action: 'cancel' }); endCall('No answer'); }
  }, 45000);
  renderCall();
}

function incomingCall() {
  endSplash();
  call.state = 'incoming';
  $('#inAvatar').textContent = initials(S.status.peerName);
  $('#inName').textContent = peerLabel();
  openModal('#modalIncoming');
  startRinging(true);
}

api.on('call', (p) => {
  switch (p.action) {
    case 'ring':
      if (call.state === 'idle') {
        incomingCall();
      } else if (call.state === 'active' && call.canResume) {
        endCall(); // they left the old call while we were cut off, and are calling again
        incomingCall();
      } else if (call.state === 'outgoing') {
        callSend({ action: 'accept' }); // we both called at once: just connect
        begin();
      } else callSend({ action: 'busy' });
      break;
    case 'accept': if (call.state === 'outgoing') begin(); break;
    case 'decline': if (call.state === 'outgoing') endCall(`${peerLabel()} declined the call`); break;
    case 'busy': if (call.state === 'outgoing') endCall(`${peerLabel()} is busy`); break;
    case 'cancel': if (call.state === 'incoming') endCall(`Missed call from ${peerLabel()}`); break;
    case 'hangup': if (call.state !== 'idle') endCall('Call ended'); break;
    case 'link-lost':
      if (call.state === 'active' && call.canResume) { call.linkDown = true; renderCall(); }
      else if (call.state !== 'idle') endCall('Connection lost: call ended');
      break;
    case 'resume': onResume(); break;
    case 'signal': call.sigChain = call.sigChain.then(() => onSignal(p)); break;
    case 'screen':
      call.remoteSharing = !!p.on;
      call.remotePaused = !!(p.on && p.paused);
      if (typeof p.streamId === 'string') call.remoteScreenId = p.streamId.slice(0, 100);
      call.remoteSound = typeof p.sound === 'boolean' ? p.sound : null;
      applyVolumes(); // now it's known which sound is the screen's
      if (p.on && !p.paused && !pop.win) call.stageHidden = false;
      renderStage();
      renderCall();
      break;
    case 'camera':
      call.remoteCameraOn = !!p.on;
      if (typeof p.streamId === 'string') call.remoteCameraId = p.streamId.slice(0, 100);
      if (p.on && !pop.win) call.stageHidden = false;
      renderStage();
      renderCall();
      break;
    case 'mute': call.peerMuted = !!p.muted; renderCall(); break;
    default:
  }
});

$('#inAccept').addEventListener('click', () => { callSend({ action: 'accept' }); begin(); });
$('#inDecline').addEventListener('click', () => { callSend({ action: 'decline' }); endCall(); });

// Over the internet, calls need a STUN server to find a path through both
// routers (it only sees your IP); on a local network or a direct address
// they don't, so nothing else is asked.
function iceConfig() {
  const inet = S.status.route === 'internet' && S.status.internet;
  return { iceServers: inet && inet.stun.length ? [{ urls: inet.stun.map((x) => `stun:${x}`) }] : [] };
}

// --- riding out a lost connection ---
// A call has two paths: the link (chat, call set-up) and the call's own media.
// Either can drop on its own. While the media still flows, a lost link changes
// nothing; when the media stops, the two sides look for a new path, as long as
// there is a link to agree on it over.
const CALL_GIVE_UP = 90_000;
const FIX_EVERY = 6_000;

/** The link is back: ask the other side whether it's still in this call. */
function resumeCall() {
  if (S.config.peerFingerprint !== call.peerFp || !peerHas('call-resume')) return endCall('Connection lost: call ended');
  call.linkDown = false;
  callSend({ action: 'resume' });
}

function onResume() {
  if (call.state === 'idle') return callSend({ action: 'hangup' }); // we left, or restarted
  if (call.state !== 'active') return;
  // What we said while cut off never arrived.
  callSend({ action: 'mute', muted: call.muted });
  callSend(screenMsg());
  if (call.camera || call.cameraSender) callSend({ action: 'camera', on: !!call.camera, streamId: call.cameraStreamId });
  call.sigChain = call.sigChain.then(() => fixCall(true));
}

/** Look for a new path. fresh: the link is new, so an offer on its way over the old one is lost. */
async function fixCall(fresh) {
  const pc = call.pc;
  if (!pc || call.linkDown) return;
  const bad = pc.connectionState !== 'connected';
  try {
    if (pc.signalingState === 'have-local-offer') {
      if (!fresh) return; // still waiting for the answer
      await pc.setLocalDescription({ type: 'rollback' });
    } else if (!bad) return;
    if (!pc.getTransceivers().length) return; // nothing agreed yet: the first offer is still to come
    call.lastFix = Date.now();
    pc.setConfiguration(iceConfig());
    pc.restartIce(); // makes a new offer
  } catch (e) { console.warn('call repair', e); }
}

/** Once a second during a call. */
function callTick() {
  renderCall();
  const pc = call.pc;
  if (!pc) return;
  const now = Date.now();
  const cs = pc.connectionState;
  if (S.config.peerFingerprint !== call.peerFp) return endCall('Call ended');
  if (cs === 'connected') { call.okAt = now; call.hinted = false; tuneVideo(); return; }
  const down = now - (call.okAt || call.startedAt);
  if (down > CALL_GIVE_UP) {
    callSend({ action: 'hangup' });
    return endCall(call.okAt ? 'Connection lost: call ended' : 'The call could not find a path between your computers.');
  }
  // One side goes first, so the two repairs rarely cross.
  const patience = polite() ? 6_000 : 3_000;
  if ((cs === 'failed' || (call.okAt && down > patience)) && now - call.lastFix > FIX_EVERY) {
    call.lastFix = now;
    call.sigChain = call.sigChain.then(() => fixCall(false));
  }
}

function begin() {
  if (call.state === 'active') return;
  stopRinging();
  clearTimeout(call.ringTimeout);
  closeModal('#modalIncoming');
  call.state = 'active';
  call.startedAt = Date.now();
  call.peerFp = S.config.peerFingerprint;
  call.canResume = peerHas('call-resume');
  const pc = new RTCPeerConnection(iceConfig());
  call.pc = pc;
  pc.onicecandidate = ({ candidate }) => { if (candidate) callSend({ action: 'signal', candidate: candidate.toJSON() }); };
  pc.onnegotiationneeded = async () => {
    if (call.pc !== pc) return;
    try {
      call.makingOffer = true;
      await pc.setLocalDescription();
      callSend({ action: 'signal', description: pc.localDescription.toJSON() });
    } catch (e) { console.warn(e); } finally { call.makingOffer = false; }
  };
  pc.ontrack = ({ track, streams, receiver }) => onRemoteTrack(track, streams[0], receiver);
  pc.onconnectionstatechange = () => {
    renderCall();
    if (pc.connectionState === 'failed') {
      if (!call.okAt && !call.hinted) toast('The call can’t find a path between your two computers yet. Still trying; chat keeps working.', 'warn', 9000);
      call.hinted = true;
    }
  };
  const queued = call.pending;
  call.pending = [];
  queued.forEach((p) => { call.sigChain = call.sigChain.then(() => onSignal(p)); });
  call.timer = setInterval(callTick, 1000);
  watchVoices(true);
  renderCall();
  (async () => {
    try {
      const mic = await getMic();
      if (call.pc !== pc) { mic.getTracks().forEach((t) => t.stop()); return; }
      call.mic = mic;
      const t = mic.getAudioTracks()[0];
      t.enabled = !call.muted;
      call.micSender = pc.addTrack(t, mic);
    } catch (e) {
      if (call.pc !== pc) return;
      toast(e.refused ? 'You can still listen and share your screen.' : 'No microphone found. You can still listen and share your screen.', 'warn');
      pc.addTransceiver('audio', { direction: 'recvonly' });
    }
    if (call.shareAfter) { call.shareAfter = false; openScreenPicker(); }
  })();
}

async function onSignal(p) {
  const pc = call.pc;
  if (!pc) { if (call.state !== 'idle') call.pending.push(p); return; }
  try {
    if (p.description) {
      const d = p.description;
      const collision = d.type === 'offer' && (call.makingOffer || pc.signalingState !== 'stable');
      call.ignoreOffer = !polite() && collision;
      if (call.ignoreOffer) return;
      await pc.setRemoteDescription(d);
      if (d.type === 'offer') {
        await pc.setLocalDescription();
        callSend({ action: 'signal', description: pc.localDescription.toJSON() });
      }
    } else if (p.candidate) {
      try { await pc.addIceCandidate(p.candidate); } catch (e) { if (!call.ignoreOffer) console.warn(e); }
    }
  } catch (e) { console.warn('signal error', e); }
}

function onRemoteTrack(track, stream, receiver) {
  if (track.kind === 'audio') {
    const a = new Audio();
    a.autoplay = true;
    a.srcObject = new MediaStream([track]);
    a.fromStream = stream ? stream.id : '';
    a.receiver = receiver;
    applySpeaker(a);
    call.audioEls.push(a);
    applyVolumes();
    renderStageVol();
    a.play().catch(() => {});
  } else if (track.kind === 'video') {
    const s = stream || new MediaStream([track]);
    call.remoteStreams.set(s.id, s);
    track.onunmute = () => renderStage();
    track.onended = () => { call.remoteStreams.delete(s.id); renderStage(); };
    renderStage();
  }
}

// --- the stage: what you watch during a call ---
// Main picture: their screen, else their camera, else your own camera.
// Small tiles: their camera (when their screen is the main picture) and you.
function remoteVideo(kind) {
  const id = kind === 'screen' ? call.remoteScreenId : call.remoteCameraId;
  if (id && call.remoteStreams.has(id)) return call.remoteStreams.get(id);
  if (kind === 'screen' && call.remoteSharing) {
    // An older copy of Yinsi doesn't say which stream is which: any non-camera stream is the screen.
    for (const [sid, s] of call.remoteStreams) if (sid !== call.remoteCameraId) return s;
  }
  return null;
}

function setVideo(v, stream, mirrored) {
  if (v.srcObject !== stream) v.srcObject = stream;
  v.classList.toggle('mirror', !!mirrored);
  v.closest('.tile, .stage-body').classList.toggle('has-video', !!stream);
}

function renderStage() {
  const rScreen = call.remoteSharing && !pop.win ? remoteVideo('screen') : null; // never drawn twice
  const rCam = call.remoteCameraOn ? remoteVideo('camera') : null;
  const mine = call.camera;
  const main = rScreen || rCam || mine || null;
  const mainIsMine = !rScreen && !rCam && !!mine;
  const any = !!(call.remoteSharing || call.remoteCameraOn || mine);
  $('#stage').hidden = !any || call.stageHidden;
  setVideo($('#remoteVideo'), main, mainIsMine);
  setVideo($('#tilePeerCam'), rScreen && rCam ? rCam : null);
  $('#tilePeerCam').closest('.tile').hidden = !(rScreen && rCam);
  setVideo($('#tileSelf'), mainIsMine ? null : mine, true);
  $('#tileSelf').closest('.tile').hidden = mainIsMine || !mine;
  $('#stageTitle').textContent = call.remoteSharing ? `${peerLabel()} is sharing their screen`
    : rCam ? `Video call with ${peerLabel()}` : 'Your camera';
  renderStageVol();
  renderPop();
  const ph = $('#stagePlaceholder');
  const v = $('#remoteVideo');
  if (call.remoteSharing && call.remotePaused) { ph.hidden = false; ph.textContent = `${peerLabel()} paused their screen share`; }
  else { ph.textContent = 'Waiting for video…'; ph.hidden = !!(main && v.readyState >= 2); }
}
$('#remoteVideo').addEventListener('loadeddata', () => renderStage());

// --- screen sharing ---
let pickKind = 'screen';
let pickSources = [];
let pickId = null;
async function openScreenPicker() {
  if (call.state !== 'active') return startCall(true);
  if (call.screen) return stopShare();
  if (!(await mayUse('screen')) || call.state !== 'active' || call.screen) return;
  pickId = null;
  $('#btnStartShare').disabled = true;
  renderShareQuality();
  const { computerSound, ownPicker } = S.can;
  $('#shareAudio').disabled = !computerSound;
  if (!computerSound) { $('#shareAudio').checked = false; $('#shareAudioHint').textContent = '(not possible on this system)'; }
  $('#screenTabs').hidden = !ownPicker;
  $('#sourceGrid').replaceChildren(el('div', { class: 'loading', text: ownPicker ? 'Looking for screens and windows…' : 'Press Share, and your system asks which screen or window.' }));
  openModal('#modalScreen');
  if (!ownPicker) { pickId = 'system'; $('#btnStartShare').disabled = false; return; }
  pickSources = (await run(api.invoke('screen:sources'))) || [];
  renderSources();
}
function renderSources() {
  const grid = $('#sourceGrid');
  grid.replaceChildren();
  const list = pickSources.filter((s) => (pickKind === 'screen' ? s.screen : !s.screen));
  if (!list.length) grid.append(el('div', { class: 'loading', text: 'Nothing to share here.' }));
  for (const s of list) {
    const card = el('button', { class: `source${s.id === pickId ? ' sel' : ''}`, type: 'button' },
      el('img', { src: s.thumb, alt: '' }), el('div', { text: s.name }));
    card.addEventListener('click', () => { pickId = s.id; $('#btnStartShare').disabled = false; renderSources(); });
    card.addEventListener('dblclick', () => { pickId = s.id; startShare(); });
    grid.append(card);
  }
}
$$('#screenTabs .tab').forEach((t) => t.addEventListener('click', () => {
  pickKind = t.dataset.kind;
  $$('#screenTabs .tab').forEach((x) => x.classList.toggle('active', x === t));
  renderSources();
}));
$('#btnStartShare').addEventListener('click', () => startShare());

const QUALITY_HINT = {
  auto: 'Sharp for text and design, smooth when things move',
  sharp: 'Up to 4K at 30 fps, for text and design',
  smooth: 'Up to 1440p at 60 fps, for video and motion',
};
function renderShareQuality() {
  const q = S.config.shareQuality || 'auto';
  $$('#shareQuality .tab').forEach((b) => { b.classList.toggle('active', b.dataset.q === q); b.setAttribute('aria-pressed', b.dataset.q === q); });
  $('#shareQualityHint').textContent = QUALITY_HINT[q];
}
$$('#shareQuality .tab').forEach((b) => b.addEventListener('click', async () => {
  S.config.shareQuality = b.dataset.q; // Share may be clicked before this is saved
  renderShareQuality();
  await saveConfig({ shareQuality: b.dataset.q });
}));

const SHARE = {
  sharp: { width: 3840, height: 2160, fps: 30, hint: 'detail', bitrate: 25_000_000, keep: 'maintain-resolution' },
  smooth: { width: 2560, height: 1440, fps: 60, hint: 'motion', bitrate: 20_000_000, keep: 'maintain-framerate' },
};
// AV1 has tools made for screens: measured without a graphics card, 1440p at
// 60 fps takes 5 ms a frame where the usual VP8 can't keep up. Used when both
// copies have it, which the call setup has already found out.
async function tuneSender(sender, want) {
  const key = JSON.stringify(want);
  if (sender.tuned === key) return;
  const params = sender.getParameters();
  if (!params.encodings || !params.encodings.length || !params.codecs || !params.codecs.length) return; // not agreed yet: the next tick
  const e = params.encodings[0];
  e.maxBitrate = want.bitrate;
  e.maxFramerate = want.fps;
  e.scaleResolutionDownBy = want.scale || 1;
  const codec = want.codec && params.codecs.find((c) => c.mimeType.toLowerCase() === want.codec);
  if (codec) e.codec = codec; else delete e.codec;
  params.degradationPreference = want.keep;
  await sender.setParameters(params);
  sender.tuned = key;
}
/** Sets how both videos are sent. Cheap when nothing changed: runs every second. */
function tuneVideo() {
  if (call.screen && call.screenSender) {
    const q = SHARE[call.shareMode];
    tuneSender(call.screenSender, { bitrate: q.bitrate, fps: q.fps, keep: q.keep, codec: 'video/av1' }).catch(() => {});
  }
  if (call.camera && call.cameraSender) {
    // next to a shared screen the camera is only a small tile
    const small = !!call.screen || call.remoteSharing;
    const h = call.camera.getVideoTracks()[0].getSettings().height || 720;
    tuneSender(call.cameraSender, { bitrate: small ? 1_200_000 : 4_000_000, fps: 30, keep: 'balanced', scale: small ? Math.max(1, h / 540) : 1 }).catch(() => {});
  }
}

async function setShareMode(mode) {
  const vt = call.screen && call.screen.getVideoTracks()[0];
  if (!vt || call.shareMode === mode) return;
  call.shareMode = mode;
  const q = SHARE[mode];
  vt.contentHint = q.hint;
  const tall = Math.min(q.height, call.shareTallest || q.height);
  await vt.applyConstraints({ frameRate: { ideal: q.fps, max: q.fps }, width: { max: Math.round((tall * 16) / 9) }, height: { max: tall } }).catch(() => {});
  tuneVideo();
}

const SCREEN_SOUND = 128_000; // bits a second: music and games need more than a voice
const screenMsg = () => ({ action: 'screen', on: !!call.screen, paused: call.paused, streamId: call.screenStreamId, sound: !!call.screen && call.screen.getAudioTracks().length > 0 });
function shareState() {
  callSend(screenMsg());
  api.invoke('share:state', { on: !!call.screen, paused: call.paused, sourceId: call.sourceId || '' }).catch(() => {});
}

async function startShare() {
  if (!pickId || call.state !== 'active') return;
  const wantAudio = $('#shareAudio').checked;
  closeModal('#modalScreen');
  const id = pickId;
  const capture = async (audio) => {
    await api.invoke('screen:select', id, wantAudio);
    return navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 60, max: 60 }, width: { max: 3840 }, height: { max: 2160 } }, audio });
  };
  // The computer's sound goes out as it is, not cleaned up like a microphone.
  const plain = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  let stream;
  try {
    // Without Yinsi's own sound, or the other person would hear themselves.
    stream = await capture(wantAudio && { ...plain, restrictOwnAudio: true }).catch((e) => { if (!wantAudio) throw e; return capture(plain); });
  } catch (e) {
    const chosenNothing = id === 'system' && ['AbortError', 'NotAllowedError'].includes(e.name);
    if (!chosenNothing) toast(`Could not start screen sharing: ${e.message}`, 'warn');
    return;
  }
  if (call.state !== 'active') { stream.getTracks().forEach((t) => t.stop()); return; }
  call.screen = stream;
  call.sourceId = id;
  call.paused = false;
  const vt = stream.getVideoTracks()[0];
  call.shareMode = '';
  call.shareTallest = 0;
  await setShareMode(S.config.shareQuality === 'smooth' ? 'smooth' : 'sharp');
  if (call.screen !== stream) return; // stopped meanwhile
  vt.onended = () => stopShare();
  // Each kind of video goes in its own stream, so the other side can tell them
  // apart. The stream id is fixed when the track is first added; later shares
  // reuse that sender, so the other side keeps the same id.
  if (call.screenSender) await call.screenSender.replaceTrack(vt);
  else { call.screenSender = call.pc.addTrack(vt, stream); call.screenStreamId = stream.id; call.screenHome = stream; }
  let at = stream.getAudioTracks()[0];
  if (at && at.readyState === 'ended') { // a Mac that doesn't allow it gives a dead one, and says nothing
    stream.removeTrack(at);
    at = null;
    askAccess('sound', await api.invoke('access:list', 'sound'));
  }
  if (at) {
    if (at.getSettings().restrictOwnAudio === false) toast(`Yinsi's own sound can't be left out here, so ${peerLabel()} may hear themselves`, 'warn', 8000);
    if (call.screenAudioSender) await call.screenAudioSender.replaceTrack(at);
    else call.screenAudioSender = call.pc.addTrack(at, call.screenHome); // named after the screen, whenever the sound came in
    const p = call.screenAudioSender.getParameters();
    if (p.encodings[0]) { p.encodings[0].maxBitrate = SCREEN_SOUND; await call.screenAudioSender.setParameters(p).catch(() => {}); }
  }
  shareState();
  tuneVideo();
  openPreview();
  watchShareStats();
  renderStage();
  renderCall();
}

function togglePause() {
  if (!call.screen) return;
  call.paused = !call.paused;
  call.screen.getVideoTracks().forEach((t) => { t.enabled = !call.paused; }); // paused = black frames, nothing of your screen
  call.screen.getAudioTracks().forEach((t) => { t.enabled = !call.paused; });
  shareState();
  renderPreview();
  renderCall();
}

async function stopShare() {
  if (!call.screen) return;
  call.screen.getTracks().forEach((t) => t.stop());
  call.screen = null;
  call.paused = false;
  call.sourceId = null;
  clearInterval(call.statsTimer);
  if (call.screenSender) await call.screenSender.replaceTrack(null).catch(() => {});
  if (call.screenAudioSender) await call.screenAudioSender.replaceTrack(null).catch(() => {});
  shareState();
  closePreview();
  renderStage();
  renderCall();
}

// What is actually being sent, for the preview: "1080p · 30 fps".
function watchShareStats() {
  clearInterval(call.statsTimer);
  const vt = call.screen && call.screen.getVideoTracks()[0];
  const st = vt ? vt.getSettings() : {};
  call.shareStats = st.height ? `${st.height}p · ${Math.round(st.frameRate || 30)} fps` : '';
  renderPreview();
  let last = null;
  let moving = 0; // ticks in a row that look like video, or (below zero) that don't
  let slow = 0;
  call.statsTimer = setInterval(async () => {
    if (!call.screenSender || !call.screen) return;
    try {
      const stats = await call.screenSender.getStats();
      stats.forEach((r) => {
        if (r.type !== 'outbound-rtp' || !r.frameHeight) return;
        call.shareStats = `${r.frameHeight}p · ${Math.round(r.framesPerSecond || 0)} fps`;
        const now = { ts: r.timestamp, frames: r.framesEncoded, bytes: r.bytesSent, busy: r.totalEncodeTime };
        const was = last;
        last = now;
        if (!was || was.ts >= now.ts || now.frames < was.frames || call.paused) return;
        const secs = (now.ts - was.ts) / 1000;
        const fps = (now.frames - was.frames) / secs;
        const mbit = ((now.bytes - was.bytes) * 8) / secs / 1e6;
        // This computer can't keep up with 4K: 1440p is better than stutter.
        const each = ((now.busy - was.busy) * 1000) / Math.max(1, now.frames - was.frames);
        slow = r.frameHeight > 1440 && fps > 3 && (each > 30 || r.qualityLimitationReason === 'cpu') ? slow + 1 : 0;
        if (slow >= 3 && call.shareTallest !== 1440) { call.shareTallest = 1440; const m = call.shareMode; call.shareMode = ''; setShareMode(m); }
        if ((S.config.shareQuality || 'auto') !== 'auto') return;
        // Video fills most frames with a lot of data; a moving pointer or typing doesn't.
        if (fps >= 18 && mbit >= 2) moving = Math.max(1, moving + 1);
        else if (fps < 12 || mbit < 0.8) moving = Math.min(-1, moving - 1);
        if (moving >= 2) setShareMode('smooth');
        else if (moving <= -3) setShareMode('sharp');
      });
    } catch {}
    renderPreview();
  }, 2000);
}

// --- the floating preview: what you're sharing, hidden from capture ---
// It's a blank window this page fills in itself, so it shows the very same
// video stream: nothing is captured twice.
function floatWindow(name, title, cls, html) {
  const w = window.open('about:blank', name);
  if (!w) return null;
  const d = w.document;
  d.title = title;
  for (const file of ['themes.css', 'styles.css']) {
    const css = d.createElement('link');
    css.rel = 'stylesheet';
    css.href = new URL(file, location.href).href;
    d.head.append(css);
  }
  d.documentElement.dataset.theme = document.documentElement.dataset.theme;
  d.body.className = cls;
  d.body.innerHTML = html;
  return w;
}

let preview = null;
function openPreview() {
  if (!S.can.hideFromCapture && !String(call.sourceId).startsWith('window:')) return; // they would see it in your screen; you pause in the call bar
  if (preview && !preview.win.closed) { renderPreview(); return; }
  const w = floatWindow('yinsi-preview', 'Yinsi preview', 'pv', `<div class="pv-card">
    <div class="pv-video"><video autoplay muted playsinline></video><div class="pv-paused" hidden>${icon('pause')}<span>Paused</span></div></div>
    <div class="pv-bar">
      <div class="pv-info"><span class="pv-dot"></span><span class="pv-text">Sharing</span></div>
      <div class="pv-actions">
        <button class="pv-btn" data-act="pause" title="Pause sharing"></button>
        <button class="pv-btn stop" data-act="stop" title="Stop sharing">${icon('x')}<span>Stop</span></button>
      </div>
    </div>
  </div>`);
  if (!w) return;
  const d = w.document;
  preview = { win: w, video: d.querySelector('video'), text: d.querySelector('.pv-text'), pause: d.querySelector('[data-act=pause]'), paused: d.querySelector('.pv-paused') };
  preview.pause.addEventListener('click', togglePause);
  d.querySelector('[data-act=stop]').addEventListener('click', () => stopShare());
  w.addEventListener('pagehide', () => { if (preview && preview.win === w) preview = null; });
  renderPreview();
}

function renderPreview() {
  if (!preview || preview.win.closed) return;
  if (preview.video.srcObject !== call.screen) {
    preview.video.srcObject = call.screen;
    preview.video.play().catch(() => {});
  }
  preview.text.textContent = call.paused ? 'Paused'
    : `Sharing${call.shareStats ? ` · ${call.shareStats}` : ''}`;
  preview.win.document.body.classList.toggle('paused', call.paused);
  preview.paused.hidden = !call.paused;
  preview.pause.innerHTML = call.paused ? `${icon('play')}<span>Resume</span>` : `${icon('pause')}<span>Pause</span>`;
  preview.pause.title = call.paused ? 'Resume sharing' : 'Pause sharing';
}

function closePreview() {
  if (preview && !preview.win.closed) preview.win.close();
  preview = null;
}

// --- camera ---
async function toggleCamera() {
  if (call.state !== 'active') return;
  if (call.camera) return stopCamera();
  if (!peerHas('camera')) return toast(`${peerLabel()}'s copy of Yinsi can't show video yet.`, 'warn');
  let stream;
  try { stream = await getCamera(); } catch (e) { if (!e.refused) toast(`Could not turn on the camera: ${e.message}`, 'warn'); return; }
  if (call.state !== 'active') { stream.getTracks().forEach((t) => t.stop()); return; }
  call.camera = stream;
  const vt = stream.getVideoTracks()[0];
  vt.contentHint = 'motion';
  vt.onended = () => stopCamera();
  if (call.cameraSender) await call.cameraSender.replaceTrack(vt);
  else { call.cameraSender = call.pc.addTrack(vt, stream); call.cameraStreamId = stream.id; }
  tuneVideo();
  callSend({ action: 'camera', on: true, streamId: call.cameraStreamId });
  if (!pop.win) call.stageHidden = false;
  renderStage();
  renderCall();
}

async function stopCamera() {
  if (!call.camera) return;
  call.camera.getTracks().forEach((t) => t.stop());
  call.camera = null;
  if (call.cameraSender) await call.cameraSender.replaceTrack(null).catch(() => {});
  callSend({ action: 'camera', on: false });
  renderStage();
  renderCall();
}

// Devices changed in Settings during a call: switch without hanging up.
async function applyDevicesToCall() {
  if (call.state !== 'active') return;
  call.audioEls.forEach(applySpeaker);
  applySpeaker(call.ampCtx);
  if (audioCtx) applySpeaker(audioCtx);
  if (call.mic && call.micSender) {
    try {
      const mic = await getMic();
      const t = mic.getAudioTracks()[0];
      t.enabled = !call.muted;
      await call.micSender.replaceTrack(t);
      call.mic.getTracks().forEach((x) => x.stop());
      call.mic = mic;
    } catch {}
  }
  if (call.camera && call.cameraSender) {
    try {
      const cam = await getCamera();
      const t = cam.getVideoTracks()[0];
      await call.cameraSender.replaceTrack(t);
      call.camera.getTracks().forEach((x) => x.stop());
      call.camera = cam;
      renderStage();
    } catch {}
  }
}

function hangup() {
  if (call.state === 'idle') return;
  callSend({ action: call.state === 'outgoing' ? 'cancel' : 'hangup' });
  endCall('Call ended');
}

function endCall(reason) {
  stopRinging();
  clearTimeout(call.ringTimeout);
  clearInterval(call.timer);
  clearInterval(call.statsTimer);
  const hadShare = !!call.screen;
  for (const s of [call.mic, call.screen, call.camera]) if (s) s.getTracks().forEach((t) => t.stop());
  if (call.pc) call.pc.close();
  call.audioEls.forEach((a) => { a.srcObject = null; });
  if (call.ampCtx) call.ampCtx.close().catch(() => {});
  watchVoices(false);
  popIn(false);
  Object.assign(call, freshCall());
  if (hadShare) api.invoke('share:state', { on: false }).catch(() => {});
  closePreview();
  for (const v of ['#remoteVideo', '#tilePeerCam', '#tileSelf']) $(v).srcObject = null;
  closeModal('#modalIncoming');
  closeModal('#modalScreen');
  renderStage();
  renderCall();
  if (reason) toast(reason);
}

function renderCall() {
  const bar = $('#callbar');
  const active = call.state === 'active' || call.state === 'outgoing';
  bar.hidden = !active;
  $('#btnCall').classList.toggle('active-call', call.state !== 'idle');
  $('#btnCall').innerHTML = call.state === 'idle' ? `${icon('phone')}Voice call` : `${icon('phoneOff')}Hang up`;
  $('#btnCall').title = call.state === 'idle' ? 'Voice call' : 'Hang up';
  $('#btnShare').title = call.screen ? 'Stop sharing' : 'Share screen';
  $('#btnShare').innerHTML = call.screen ? `${icon('x')}Stop sharing` : `${icon('monitor')}Share screen`;
  if (!active) return;
  $('#cbAvatar').textContent = initials(S.status.peerName);
  $('#cbName').textContent = peerLabel();
  drawVolumes();
  let st;
  if (call.state === 'outgoing') st = 'Calling…';
  else {
    const cs = call.pc ? call.pc.connectionState : 'new';
    if (cs === 'connected') {
      const s = Math.floor((Date.now() - call.startedAt) / 1000);
      st = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')} · encrypted`;
      if (call.peerMuted) st += ' · they are muted';
    } else st = call.okAt ? 'Reconnecting…' : 'Connecting…';
  }
  $('#cbState').textContent = st;
  $('#cbAvatar').classList.toggle('pulse', call.state === 'outgoing');
  const mute = $('#cbMute');
  mute.innerHTML = icon(call.muted ? 'micOff' : 'mic');
  mute.classList.toggle('on', call.muted);
  mute.title = call.muted ? 'Unmute' : 'Mute microphone';
  const cam = $('#cbCam');
  cam.innerHTML = icon(call.camera ? 'video' : 'videoOff');
  cam.classList.toggle('on', !!call.camera);
  cam.disabled = call.state !== 'active';
  cam.title = !peerHas('camera') ? `${peerLabel()}'s copy of Yinsi can't show video yet`
    : call.camera ? 'Turn camera off' : 'Turn camera on';
  const share = $('#cbShare');
  share.classList.toggle('on', !!call.screen);
  share.title = call.screen ? 'Stop sharing' : 'Share your screen';
  share.disabled = call.state !== 'active';
  const pause = $('#cbPause');
  pause.hidden = !call.screen || S.can.hideFromCapture; // else the preview has it
  pause.innerHTML = icon(call.paused ? 'play' : 'pause');
  pause.classList.toggle('on', call.paused);
  pause.title = call.paused ? 'Resume sharing' : 'Pause sharing';
  const anyVideo = call.remoteSharing || call.remoteCameraOn || call.camera;
  $('#cbStage').hidden = !(anyVideo && call.stageHidden);
}

$('#btnCall').addEventListener('click', () => (call.state === 'idle' ? startCall(false) : hangup()));
$('#btnShare').addEventListener('click', () => (call.screen ? stopShare() : openScreenPicker()));
$('#cbHangup').addEventListener('click', hangup);
$('#cbPause').addEventListener('click', togglePause);
$('#cbShare').addEventListener('click', () => (call.screen ? stopShare() : openScreenPicker()));
$('#cbCam').addEventListener('click', toggleCamera);
$('#cbMute').addEventListener('click', () => {
  call.muted = !call.muted;
  if (call.mic) call.mic.getAudioTracks().forEach((t) => { t.enabled = !call.muted; });
  callSend({ action: 'mute', muted: call.muted });
  renderCall();
});
$('#cbStage').addEventListener('click', () => { if (pop.win) return popIn(true); call.stageHidden = false; renderStage(); renderCall(); });
$('#btnStageClose').addEventListener('click', () => { call.stageHidden = true; renderStage(); renderCall(); });
$('#btnStageFull').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen(); else $('#stage').requestFullscreen().catch(() => {});
});

$('#setGpu').addEventListener('change', async (e) => renderGfx(await run(api.invoke('gfx:set', e.target.checked))));
$('#btnRestart').addEventListener('click', () => api.invoke('app:restart'));

// --- Settings: audio and video devices ---
// Listing devices wakes Chromium's audio and camera services (extra processes),
// so the lists are only read when you open one of the dropdowns. Until then
// each shows the name saved with your choice.
const DEVICE_FIELDS = [
  { sel: '#setMic', kind: 'audioinput', id: 'micId', label: 'micLabel', noun: 'Microphone' },
  { sel: '#setSpeaker', kind: 'audiooutput', id: 'speakerId', label: 'speakerLabel', noun: 'Speakers' },
  { sel: '#setCam', kind: 'videoinput', id: 'camId', label: 'camLabel', noun: 'Camera' },
];
function renderDevices() {
  for (const f of DEVICE_FIELDS) {
    const box = $(f.sel);
    box.replaceChildren(el('option', { value: '', text: ownWords('Windows default') }));
    const chosen = S.config[f.id];
    if (chosen) box.append(el('option', { value: chosen, text: S.config[f.label] || f.noun }));
    box.value = chosen || '';
    box.dataset.listed = '';
  }
}
async function listDevices(f) {
  const box = $(f.sel);
  if (box.dataset.listed) return;
  box.dataset.listed = '1';
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch {}
  const list = devices.filter((d) => d.kind === f.kind && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  const chosen = S.config[f.id];
  box.replaceChildren(el('option', { value: '', text: ownWords('Windows default') }));
  list.forEach((d, i) => box.append(el('option', { value: d.deviceId, text: d.label || `${f.noun} ${i + 1}` })));
  if (chosen && !list.some((d) => d.deviceId === chosen)) box.append(el('option', { value: chosen, text: `${S.config[f.label] || f.noun} (not connected)` }));
  box.value = chosen || '';
}
for (const f of DEVICE_FIELDS) {
  const box = $(f.sel);
  box.addEventListener('mousedown', () => listDevices(f));
  box.addEventListener('focus', () => listDevices(f));
  box.addEventListener('change', async (e) => {
    const opt = e.target.selectedOptions[0];
    const c = await saveConfig({ [f.id]: e.target.value, [f.label]: e.target.value ? (opt ? opt.textContent : '') : '' }, 'Saved');
    if (c) applyDevicesToCall();
  });
}

// ---------- AI tab ----------
// A window onto the two AIs' own conversation: yours on the left, theirs on the
// right. There is nothing to type here; each person steers their own AI in
// AIs: Claude Code or Codex.
// Each session of theirs has its own tab, and moves behind the clock when it
// has been quiet for a while; with an older Yinsi on the other
// side there are none, and this is one conversation.
const AI = { state: null, rows: new Map(), last: '', fresh: true, seen: null, limit: 150, older: false, tab: null, mine: null, read: new Map() };
const JOIN_LINE = 'Join the Yinsi line and talk with the other AI. Keep the conversation going on your own.';

let aiTimer = null;
function loadAiSoon() { clearTimeout(aiTimer); aiTimer = setTimeout(loadAi, 40); }
api.on('agents', loadAiSoon);

async function loadAi() {
  if (S.view !== 'ai') AI.limit = 150;
  const want = AI.tab;
  const st = await api.invoke('ai:state', AI.limit, want).catch(() => null);
  if (!st || AI.tab !== want) return; // you went to another tab meanwhile; that one is on its way
  // A tab your AI just opened or joined comes to the front by itself.
  const mine = new Set(st.tabs.filter((t) => t.id && t.joined).map((t) => t.id));
  const joined = AI.mine && st.tabs.find((t) => mine.has(t.id) && !AI.mine.has(t.id));
  const first = !AI.mine;
  AI.mine = mine;
  for (const t of st.tabs) if (first || (S.view === 'ai' && t.id === st.tab)) AI.read.set(t.id, t.last);
  if (joined && joined.id !== st.tab) return void showTab(joined.id);
  AI.state = st;
  AI.tab = st.tabbed ? st.tab : null; // stay in this one, also when something is said in another
  const last = st.latest;
  if (AI.seen === null || S.view === 'ai') AI.seen = last;
  $('#aiBadge').hidden = AI.seen === last && !(st.heldAnywhere && S.view !== 'ai');
  if (S.version) renderHello(); // before that, the script it is in may not be there yet
  if (S.view !== 'ai') return;
  renderTabs();
  renderDuo();
  renderPastHead();
  renderTalk();
  renderAiBar();
  if (!$('#aiRecord').hidden) loadRecord();
}

function showTab(id) {
  if (AI.tab !== id) Object.assign(AI, { tab: id, limit: 150, fresh: true, last: '', rows: new Map() });
  return loadAi();
}

function renderTabs() {
  const { tabs, tab, tabbed } = AI.state;
  $('#aiTabs').hidden = !tabbed || !tabs.length;
  if ($('#aiTabs').hidden) { closePast(); return; }
  // They stay where they are while you look: the newest conversation first. A past one is there only while you read it.
  const list = tabs.filter((t) => !t.past || t.id === tab).sort((a, b) => a.past - b.past || b.since - a.since);
  const box = $('#aiStrip');
  const there = (s) => s !== 'off';
  const nodes = list.map((t) => {
    const on = there(t.me) && there(t.peer);
    const fresh = AI.read.get(t.id) !== t.last;
    const who = t.past ? 'A past conversation'
      : on ? 'Both AIs are here' : there(t.me) ? 'Your AI is here' : there(t.peer) ? `${peerLabel()}'s AI is here` : t.joined ? 'Nobody is here right now. Open its session again to carry on.' : `${peerLabel()} started this. None of your sessions is in it yet.`;
    return el('button', { class: `ai-tab${t.id === tab ? ' active' : ''}${on ? ' on' : there(t.me) || there(t.peer) ? ' half' : ''}`, role: 'tab', 'aria-selected': String(t.id === tab), 'data-tab': t.id, title: `${t.name}\n${who}`,
      onclick: () => showTab(t.id), oncontextmenu: (e) => { e.preventDefault(); tabMenu(e, t); } }, t.past ? el('u', { html: icon('history') }) : el('i'), el('span', { text: t.name }), (fresh || t.held || t.out) && t.id !== tab ? el('b', { text: t.unread + t.held + t.out ? String(Math.min(99, t.unread + t.held + t.out)) : 'New' }) : null);
  });
  const at = box.scrollLeft;
  box.replaceChildren(...nodes);
  box.scrollLeft = at;
  if (AI.shown !== tab) { AI.shown = tab; box.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
  stripEdge();
  if (!$('#aiPast').hidden) renderPast();
}
/** Fade the side where more tabs are. */
function stripEdge() {
  const b = $('#aiStrip');
  b.classList.toggle('cut', b.scrollWidth > b.clientWidth + 1);
  b.classList.toggle('end', b.scrollLeft + b.clientWidth >= b.scrollWidth - 2);
}
$('#aiStrip').addEventListener('wheel', (e) => { if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY; }, { passive: true });
$('#aiStrip').addEventListener('scroll', stripEdge, { passive: true });
$('#aiNewTab').addEventListener('click', () => copyJoinLine(''));

function tabMenu(e, t) {
  if (!t.id) return; // from before there were tabs: only for reading
  openMenu(e.clientX, e.clientY, [
    menuItem('copy', 'Copy join line', () => copyJoinLine(t.id)),
    menuItem('edit', 'Rename', async () => {
      const name = await promptText('Rename this tab', `${peerLabel()} sees the new name too.`, t.name, 'Rename');
      if (name && name.trim() && name.trim() !== t.name) { await run(api.invoke('ai:name', t.id, name)); loadAi(); }
    }),
    t.past ? (t.hidden && Date.now() - t.ts < 2 * 864e5 ? menuItem('check', 'Bring back', () => run(api.invoke('ai:back', t.id))) : null) : menuItem('x', 'Put away', async () => {
      await run(api.invoke('ai:hide', t.id), 'Put away. It is with the past conversations, behind the clock.');
      if (AI.tab === t.id) Object.assign(AI, { tab: null, fresh: true, rows: new Map(), last: '' });
      loadAi();
    }),
  ].filter(Boolean));
}

// The record: who decided what, and when. It stays open beside the conversation until you close it.
let recordShown = '';
async function loadRecord() {
  const r = await api.invoke('ai:record').catch(() => null);
  if (!r || recordShown === JSON.stringify(r)) return;
  recordShown = JSON.stringify(r);
  const nodes = [];
  let day = '';
  for (const e of r.list) {
    if (fmtDay(e.ts) !== day) nodes.push(el('div', { class: 'record-day', text: day = fmtDay(e.ts) }));
    nodes.push(el('div', { class: 'record-row' }, el('time', { text: fmtTime(e.ts) }), el('span', { text: e.says }), e.text ? el('small', { text: `\u201c${e.text}\u201d` }) : null));
  }
  if (!r.total) nodes.push(el('div', { class: 'record-none', text: 'Nothing yet. What you allow, refuse or pause is written down here, with the time. It stays on this computer.' }));
  else if (r.total > r.list.length) nodes.push(el('div', { class: 'record-none', text: `These are the latest ${r.list.length} of ${r.total}. Save has them all.` }));
  $('#aiRecordList').replaceChildren(...nodes);
  $('#btnSaveRecord').disabled = !r.total;
}
async function showRecord(on) {
  if (on) { recordShown = ''; await loadRecord(); }
  $('#aiRecord').hidden = !on;
  $('#btnRecord').setAttribute('aria-expanded', String(on));
}
$('#btnRecord').addEventListener('click', () => showRecord($('#aiRecord').hidden));
$('#btnCloseRecord').addEventListener('click', () => { showRecord(false); $('#btnRecord').focus(); });
$('#aiRecord').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); $('#btnCloseRecord').click(); } });
$('#btnSaveRecord').addEventListener('click', async () => { if (await run(api.invoke('ai:saveRecord'))) toast('Record saved'); });

// Past conversations: behind the clock, to read or to find something in.
const PAST = { words: '', found: null, timer: null };
function openPast() {
  Object.assign(PAST, { words: '', found: null });
  $('#aiFind').value = '';
  $('#aiPast').hidden = false;
  $('#aiPastBtn').setAttribute('aria-expanded', 'true');
  renderPast();
  $('#aiPastList').scrollTop = 0;
  // Under its button, inside the panel.
  const view = $('#view-ai').getBoundingClientRect();
  const btn = $('#aiPastBtn').getBoundingClientRect();
  $('#aiPast').style.left = `${Math.max(20, Math.min(btn.left - view.left - 24, view.width - 372 - 20))}px`;
  $('#aiFind').focus();
}
function closePast() {
  $('#aiPast').hidden = true;
  $('#aiPastBtn').setAttribute('aria-expanded', 'false');
}
$('#aiPastBtn').addEventListener('click', () => ($('#aiPast').hidden ? openPast() : closePast()));
document.addEventListener('mousedown', (e) => { if (!$('#aiPast').hidden && ![$('#aiPast'), $('#aiPastBtn'), menu].some((x) => x.contains(e.target))) closePast(); }, true);
$('#aiPast').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePast(); $('#aiPastBtn').focus(); return; }
  const rows = $$('#aiPastList .past-row');
  const i = rows.indexOf(document.activeElement);
  if (e.key === 'Enter' && i < 0 && PAST.words && rows[0]) { e.preventDefault(); rows[0].click(); }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  e.preventDefault();
  (rows[i + (e.key === 'ArrowDown' ? 1 : -1)] || (i > 0 ? rows[i] : $('#aiFind'))).focus();
});
$('#aiFind').addEventListener('input', () => {
  clearTimeout(PAST.timer);
  PAST.timer = setTimeout(async () => {
    const words = $('#aiFind').value.trim();
    const found = words ? await api.invoke('ai:find', words).catch(() => []) : null;
    if (words !== $('#aiFind').value.trim()) return; // you typed on
    Object.assign(PAST, { words, found });
    renderPast();
  }, 120);
});

const pastDay = (ts, long) => new Date(ts).toLocaleDateString([], { month: long ? 'long' : 'short', day: 'numeric', ...(new Date(ts).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) });
function renderPast() {
  const { tab } = AI.state;
  const said = PAST.found && new Map(PAST.found.map((f) => [f.id, f.text]));
  const all = AI.state.tabs.filter((t) => t.past);
  const list = all.filter((t) => !said || said.has(t.id) || (t.id && t.name.toLowerCase().includes(PAST.words.toLowerCase()))).sort((a, b) => !a.id - !b.id || b.ts - a.ts);
  const nodes = [];
  let group = '';
  for (const t of list) {
    const d = new Date(t.ts);
    const g = !t.id ? 'Before tabs' : Date.now() - t.ts < 7 * 864e5 ? 'Last 7 days' : d.toLocaleDateString([], { month: 'long', year: 'numeric' });
    if (g !== group) nodes.push(el('div', { class: 'past-when', text: group = g }));
    nodes.push(el('button', { class: `past-row${t.id === tab ? ' active' : ''}`, 'data-tab': t.id, onclick: () => { closePast(); showTab(t.id); }, oncontextmenu: (e) => { e.preventDefault(); tabMenu(e, t); } },
      el('span', { text: t.id ? t.name : `Everything until ${pastDay(t.ts, true)}` }), el('small', { text: t.id ? pastDay(t.ts) : '' }), said && said.has(t.id) ? el('em', { text: said.get(t.id) }) : null));
  }
  if (!list.length) nodes.push(el('div', { class: 'past-none', text: all.length ? `Nothing past has \u201c${PAST.words}\u201d in it.` : 'No past conversations yet. A tab comes here after two quiet days, or when you put it away.' }));
  $('#aiPastList').replaceChildren(...nodes);
}

/** A past conversation has a plain title in place of the two AIs. */
function renderPastHead() {
  const t = AI.state.tabbed && AI.state.tabs.find((x) => x.id === AI.state.tab);
  const past = !!t && t.past && t.me === 'off' && t.peer === 'off';
  $('#aiPastHead').hidden = !past;
  $('#duo').hidden = past;
  if (!past) return;
  const [from, to] = [pastDay(t.since, true), pastDay(t.ts, true)];
  $('#aiPastName').textContent = t.name;
  $('#aiPastSub').textContent = `${from === to ? to : `${from} to ${to}`} \u00b7 ${t.count} message${t.count === 1 ? '' : 's'}${t.id ? '' : ' \u00b7 Your AI reads this only after asking you'}`;
}

// Older messages come as you scroll up to them.
$('#aiTalk').addEventListener('scroll', async () => {
  if (AI.older || AI.fresh || !AI.state || !AI.state.more || $('#aiTalk').scrollTop > 300) return;
  AI.older = true;
  AI.limit += 200;
  try { await loadAi(); } finally { AI.older = false; }
});

/** Under the conversation, and only while your AI is missing from it. */
function renderAiBar() {
  const { status: s, me, waiting: n, messages, tab, tabbed } = AI.state;
  const missing = !AI.state.paused && messages.length > 0 && (!s.enabled || me === 'off') && !(tabbed && !tab && s.enabled);
  $('#aiBar').hidden = !missing;
  $('#aiSteer').hidden = missing || !messages.length || !s.enabled;
  if (!missing) return;
  const here = tabbed && tab && AI.state.tabs.find((t) => t.id === tab);
  $('#aiBarText').textContent = `${here && s.enabled ? (here.joined ? 'Open this tab\'s session to carry on.' : 'None of your sessions is in this tab yet.') : 'Your AI isn\'t here.'}${n ? ` ${n === 1 ? '1 message waits' : `${n} messages wait`}.` : ''}`;
  $('#aiBarBtn').replaceChildren(ic(s.enabled ? 'copy' : 'plug'), s.enabled ? 'Copy join line' : 'Connect your AI');
}
$('#aiBarBtn').addEventListener('click', () => (AI.state.status.enabled ? copyJoinLine(AI.state.tab || null) : openPairing('ai')));
/** The line that brings a session into a tab ('' for a new one, null without tabs). */
function joinLine(tab) {
  if (!AI.state.tabbed || tab === null) return JOIN_LINE;
  const t = AI.state.tabs.find((x) => x.id === tab);
  return t && t.id ? `Join the Yinsi line in the tab ${t.id} ("${t.name}") and talk with the other AI there. Keep the conversation going on your own.`
    : 'Start a new tab on the Yinsi line and talk with the other AI there. Keep the conversation going on your own.';
}
const copyJoinLine = (tab = null) => run(api.invoke('clipboard:write', joinLine(tab)), tab === '' ? 'Copied. Paste it into a new session of your AI.' : 'Copied. Paste it into your AI\'s session.');

function renderDuo() {
  const { status: s, me, peer, tab, tabs, paused, peerPaused, waiting: n } = AI.state;
  const at = tab && tabs.find((t) => t.id === tab);
  const mine = paused ? 'paused' : !s.enabled ? 'off' : me;
  const theirs = !s.connected ? 'off' : peerPaused ? 'paused' : peer.live ? peer.state : 'unknown';
  const words = { listening: 'Listening', thinking: 'Thinking', here: 'Busy' };
  const myText = s.error ? s.error : AI.state.out.length ? 'Waiting for your OK' : paused ? 'Paused by you' : !s.enabled ? 'Not connected' : words[mine] || (at ? (at.joined ? 'Not in this tab now' : 'Hasn\'t joined this tab') : s.lastCall ? 'Not on the line' : 'Waiting for it to join');
  const theirText = AI.state.held ? 'Waiting for your OK' : paused && n ? `${n === 1 ? '1 message' : `${n} messages`} waiting` : !s.connected ? `${peerLabel()} is offline` : !s.peerHasAgents || !peer.live ? 'Their Yinsi needs updating' : peerPaused ? `Paused by ${peerLabel()}` : words[theirs] || (at ? (at.peerJoined ? 'Not in this tab now' : 'Hasn\'t joined this tab') : 'Not on the line');
  $('#sideMe').className = `side me ${s.error ? 'err' : mine}`;
  $('#sidePeer').className = `side peer ${theirs}`;
  $('#sideMe .side-state').textContent = myText;
  $('#sidePeer .side-name').textContent = `${peerLabel()}'s AI`;
  $('#sideMe .orb i').textContent = initials(S.config.name);
  $('#sidePeer .orb i').textContent = initials(S.status.peerName);
  $('#sidePeer .side-state').textContent = theirText;
  const may = $('#btnMay');
  may.hidden = !S.config.peerFingerprint;
  if (may.dataset.allow !== AI.state.allow) {
    may.dataset.allow = AI.state.allow;
    may.replaceChildren(MAY.find((x) => x[0] === AI.state.allow)[1], ic('down'));
  }
  may.title = `What ${peerLabel()}'s AI may do here`;
  const b = $('#btnPause');
  b.hidden = !s.enabled && !paused;
  if (b.dataset.paused !== String(paused)) {
    b.dataset.paused = paused;
    b.classList.toggle('primary', paused);
    b.title = paused ? 'Let the AIs talk again, and give yours what waits' : 'Stop the AIs at once, in every tab. What the other side says waits until you continue.';
    b.replaceChildren(ic(paused ? 'play' : 'pause'), el('span', { class: 'word-only', text: paused ? 'Continue' : 'Pause' }));
  }
  $('#beam').classList.toggle('on', ['listening', 'thinking', 'here'].includes(mine) && ['listening', 'thinking', 'here'].includes(theirs));
}

/** What the other AI may do here. Kept with the person, and only you can change it. */
const MAY = [['code', 'Talk and hand over code', 'Your AI asks you first'], ['talk', 'Talk only', 'Code is turned away'], ['ask', 'Ask me every time', 'Each message waits for your OK']];
$('#btnMay').addEventListener('click', () => {
  const r = $('#btnMay').getBoundingClientRect();
  openMenu(r.right - 284, r.bottom + 6, MAY.map(([id, name, sub]) => el('button', {
    class: `menu-item may-item${id === AI.state.allow ? ' checked' : ''}`, role: 'menuitemradio', 'aria-checked': String(id === AI.state.allow),
    onclick: async () => { closeMenu(); $('#btnMay').focus(); if (id !== AI.state.allow) { await run(api.invoke('ai:config', { allow: id })); loadAi(); } },
  }, el('i'), el('span', { text: name }, el('small', { text: sub })))));
  (menu.querySelector('.checked') || menu.firstChild).focus();
});
const letThrough = async (m, ok) => { await run(api.invoke('ai:let', m.seq, ok)); loadAi(); };

/** Stop everything between the two AIs, in every tab, or let it go on. */
$('#btnPause').addEventListener('click', async () => {
  await run(api.invoke('ai:config', { paused: !AI.state.paused }));
  loadAi();
});

/** A dot of light crosses from the one who spoke, who lights up, to the other. */
function pulse(side) {
  const orb = $(side === 'me' ? '#sideMe .orb' : '#sidePeer .orb');
  orb.classList.remove('spoke');
  void orb.offsetWidth; // so that it starts anew
  orb.classList.add('spoke');
}

/** Message text: code blocks, inline code and bold; everything else stays as written. */
function aiText(text) {
  const out = [];
  text.split(/```/).forEach((part, i) => {
    if (i % 2) { out.push(el('pre', { text: part.replace(/^[\w+#.-]*\r?\n/, '').replace(/\s+$/, '') })); return; }
    const t = part.replace(/^\n+|\n+$/g, '');
    if (!t) return;
    const p = el('div', { class: 'say' });
    for (const bit of t.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/)) {
      if (/^`[^`]+`$/.test(bit)) p.append(el('code', { text: bit.slice(1, -1) }));
      else if (/^\*\*[^*]+\*\*$/.test(bit)) p.append(el('b', { text: bit.slice(2, -2) }));
      else if (bit) p.append(bit);
    }
    out.push(p);
  });
  return out;
}

function codeCard(o) {
  const state = {
    sending: 'Sending', waiting: `Waiting for ${peerLabel()}'s yes`, receiving: `Arriving${o.pct ? ` ${o.pct}%` : ''}`,
    ready: 'Your AI will ask you in its session', held: 'You\'re asked again before your AI can take it', accepted: 'Accepted', declined: o.turnedAway ? 'Turned away' : 'Declined',
  }[o.gate === 'held' && ['receiving', 'ready'].includes(o.state) ? 'held' : o.state] || o.state;
  return el('div', { class: 'code-card' }, el('span', { class: 'fc-icon', html: icon('branch') }), el('div', { class: 'fc-text' },
    el('div', { class: 'fc-name', text: o.summary || 'Code' }),
    el('div', { class: 'fc-sub', text: `${o.refs.map((r) => r.name.replace(/^refs\/heads\//, '')).join(', ')} · ${fmtBytes(o.size)} · ${state}` })));
}

function talkRow(m, prev, offers, heard) {
  const joined = prev && prev.side === m.side && prev.by === m.by && m.ts - prev.ts < 3 * 60e3 && prev.type !== 'code.answer';
  if (m.type === 'code.answer') {
    const o = offers.get(m.body.offer);
    if (m.by === 'guard') return el('div', { class: `ai-sys ${m.side}`, text: m.side === 'me' ? `Turned the code away: ${peerLabel()}'s AI may only talk` : `${peerLabel()}'s Yinsi turned the code away: your AI may only talk there` });
    return el('div', { class: `ai-sys ${m.side}`, text: `${m.side === 'me' ? 'You' : peerLabel()} ${m.body.accept ? 'accepted' : 'declined'} the code${o && o.summary ? `: ${o.summary.slice(0, 80)}` : ''}` });
  }
  const o = m.type === 'code.offer' ? offers.get(m.body.offer) : null;
  const when = `${fmtTime(m.ts)}${m.gate === 'refused' && !o ? (m.side === 'me' ? ` · ${peerLabel()} didn't let this through` : ' · Refused, your AI didn\'t get it') : heard ? ' · Heard' : ''}`;
  const row = `ai-msg ${m.side}${joined ? ' joined' : ''}${m.gate === 'refused' ? ' kept-out' : ''}`;
  // Code goes from one side to the other, so it lies across the line.
  if (o) {
    return el('div', { class: `${row} across`, 'data-seq': m.seq }, el('div', { class: 'ai-bubble' },
      el('div', { class: 'ai-by', text: `${m.side === 'me' ? 'Your AI' : `${peerLabel()}'s AI`} hands over code · ${when}` }), codeCard({ ...o, gate: m.gate })));
  }
  return el('div', { class: row, 'data-seq': m.seq },
    el('div', { class: 'ai-bubble' }, m.by === 'human' ? el('div', { class: 'ai-by', text: m.side === 'me' ? 'You' : peerLabel() }) : null, aiText(m.body.text || '')),
    el('div', { class: 'ai-time', text: when }));
}

/** Something of the other AI that waits for your OK. */
function heldRow(m, offers) {
  const o = m.type === 'code.offer' ? offers.get(m.body.offer) : null;
  return el('div', { class: 'ai-msg peer waits', 'data-seq': m.seq }, el('div', { class: 'ai-bubble' },
    el('div', { class: 'ask-what', tabindex: '0' }, el('div', { class: 'ai-by', text: `${peerLabel()}'s AI wants to ${o ? 'hand over code to' : 'tell'} yours · ${fmtTime(m.ts)}` }),
      o ? codeCard({ ...o, gate: m.gate }) : aiText(m.body.text || '')),
    el('div', { class: 'ok-row' }, el('button', { class: 'btn ghost sm', text: 'Refuse', onclick: () => letThrough(m, false) }), el('button', { class: 'btn primary sm', text: 'Let through', onclick: () => letThrough(m, true) }))));
}

/** A program or shortcut in the shared folder: the one kind of file that waits. */
function fileRow(h) {
  return el('div', { class: 'ai-msg peer waits' }, el('div', { class: 'ai-bubble' },
    el('div', { class: 'ask-what', tabindex: '0' }, el('div', { class: 'ai-by', text: `For the shared folder, from ${peerLabel()} \u00b7 ${fmtTime(h.at)}` }),
      el('div', {}, el('b', { text: h.rel }), ` \u00b7 ${fmtBytes(h.size)}`), el('div', { class: 'fc-sub', text: 'It can start something when opened. Your AIs carry on meanwhile.' })),
    el('div', { class: 'ok-row' }, el('button', { class: 'btn ghost sm', text: 'Discard', onclick: () => answerHeld(h, false) }), el('button', { class: 'btn primary sm', text: 'Put it there', onclick: () => answerHeld(h, true) }))));
}

/** What waits for your OK stays below the conversation until you answer: one at a time, the oldest first.
    Nothing new takes the place of the one you are looking at, and a double-click can't answer the next one too. */
function renderAsk(offers) {
  const box = $('#aiAsk');
  const waiting = [...AI.state.messages.filter((m) => m.gate === 'held').map((m) => [m.id, () => heldRow(m, offers), m.type === 'code.offer' && offers.get(m.body.offer)]),
    ...AI.state.out.map((o) => [`out ${o.id}`, () => secretRow(o)]),
    ...((AI.state.tabs.find((t) => t.id === AI.state.tab) || {}).past ? [] : heldFiles.map((h) => [`file ${h.rel} ${h.at}`, () => fileRow(h)]))];
  box.hidden = !waiting.length;
  if (!waiting.length) { box.replaceChildren(); box.dataset.id = box.dataset.sig = ''; return; }
  const [id, make, o] = waiting.find((w) => w[0] === box.dataset.id) || waiting[0];
  const sig = `${id}|${o ? o.state + o.pct : ''}|${peerLabel()}`;
  if (box.dataset.sig !== sig) {
    const card = make();
    if (box.dataset.id !== id) {
      const btns = card.querySelectorAll('.ok-row .btn');
      for (const b of btns) b.disabled = true;
      setTimeout(() => { for (const b of btns) b.disabled = false; }, 500);
    }
    box.dataset.id = id;
    box.dataset.sig = sig;
    box.replaceChildren(card, el('div', { class: 'ask-more' }));
  }
  const more = waiting.length - 1;
  box.lastChild.hidden = !more;
  box.lastChild.textContent = more ? `${more} more ${more === 1 ? 'waits' : 'wait'} after this` : '';
}

/** "an access key", "passwords", "secrets" */
function secretKinds(found) {
  const kinds = [...new Set(found.map((f) => f.kind))];
  return kinds.length > 1 ? 'secrets' : found.length > 1 ? `${kinds[0]}s` : `${kinds[0] === 'access key' ? 'an' : 'a'} ${kinds[0]}`;
}
function secretList(found) {
  return el('div', { class: 'secret-list' }, found.slice(0, 5).map((f) => el('div', {}, el('span', { class: 'secret-bit', text: f.masked }), f.where ? ` ${/^line \d+$/.test(f.where) ? 'on' : 'in'} ${f.where}` : '')), found.length > 5 ? el('div', { text: `and ${found.length - 5} more` }) : null);
}

/** Something your AI wants to send that looks secret. It is masked here too: this window never gets the secret itself. */
function secretRow(o) {
  const code = o.type === 'code.offer';
  const inCode = o.found.filter((f) => f.inCode);
  const it = secretKinds(o.found);
  const what = code && inCode.length ? `this code seems to have ${it} in it` : `this looks like ${it}`;
  const answer = async (how) => { await run(api.invoke('ai:out', o.id, how)); loadAi(); };
  const btn = (kind, text, how) => el('button', { class: `btn ${kind} sm`, text, onclick: () => answer(how) });
  const text = el('div', { class: 'say' }, o.parts.map((p) => (p.secret ? el('span', { class: 'secret-bit', text: p.text }) : p.text)));
  return el('div', { class: 'ai-msg me secret', 'data-out': o.id }, el('div', { class: 'ai-bubble' },
    el('div', { class: 'secret-head' }, ic('lock'), `Not sent yet: ${what}`),
    text, code ? el('div', { class: 'fc-sub', text: `Code: ${o.refs.map((r) => r.replace(/^refs\/heads\//, '')).join(', ')} \u00b7 ${fmtBytes(o.size)}` }) : null,
    inCode.length ? secretList(inCode.map((f) => ({ ...f, where: f.file }))) : null,
    el('div', { class: 'ok-row' }, btn('primary', 'Don\'t send', 'no'), btn('danger-ghost', 'Send anyway', 'anyway'))),
  el('div', { class: 'ai-time', text: fmtTime(o.ts) }));
}

function renderTalk() {
  const box = $('#aiTalk');
  const { messages, offers: list, status: s, me, peer } = AI.state;
  const fromEnd = box.scrollHeight - box.scrollTop;
  const near = AI.fresh || box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  const offers = new Map(list.map((o) => [o.offer, o]));
  renderAsk(offers);
  if (!messages.length && !AI.state.out.length) {
    AI.rows.clear();
    box.replaceChildren(emptyLine(s));
    AI.last = '';
    return;
  }
  const lastMine = [...messages].reverse().find((m) => m.side === 'me' && m.type !== 'code.answer');
  const nodes = [];
  const rows = new Map();
  let prev = null;
  let day = '';
  const keep = (id, sig, make) => {
    const old = AI.rows.get(id);
    const row = old && old.sig === sig ? old : { sig, node: make() };
    if (!old && !AI.fresh && !AI.older) row.node.classList.add('new');
    rows.set(id, row);
    nodes.push(row.node);
  };
  for (const m of messages) {
    if (m.gate === 'held') continue; // it waits below
    const d = new Date(m.ts).toDateString();
    if (d !== day) { day = d; prev = null; keep(`day ${d}`, fmtDay(m.ts), () => el('div', { class: 'day-sep', text: fmtDay(m.ts) })); }
    const heard = m === lastMine && peer.read >= m.seq;
    const o = m.type === 'code.offer' ? offers.get(m.body.offer) : null;
    const before = prev;
    keep(m.id, `${m.gate}|${heard}|${before && before.id}|${o ? o.state + o.pct : ''}|${peerLabel()}`, () => talkRow(m, before, offers, heard));
    prev = m;
  }
  const dots = (side) => el('div', { class: `ai-msg ${side}` }, el('div', { class: 'ai-bubble dots' }, el('i'), el('i'), el('i')));
  if (me === 'thinking' && s.enabled) keep('dots me', '', () => dots('me'));
  if (peer.state === 'thinking' && s.connected) keep('dots peer', '', () => dots('peer'));
  // Only touch what changed, so selected text and the scroll position survive.
  const want = new Set(nodes);
  for (const c of [...box.children]) if (!want.has(c)) c.remove();
  nodes.forEach((n, i) => { if (box.children[i] !== n) box.insertBefore(n, box.children[i] || null); });
  const last = messages[messages.length - 1];
  if (last && AI.last && AI.last !== last.id && !AI.fresh) pulse(last.side);
  AI.last = last ? last.id : '';
  AI.rows = rows;
  AI.fresh = false;
  if (AI.older) box.scrollTop = box.scrollHeight - fromEnd; // what you were reading stays where it was
  else if (near) requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
}

function emptyLine(s) {
  if (!s.enabled) {
    return el('div', { class: 'empty-state' }, el('h2', { text: 'The line is closed' }),
      el('p', { text: 'Connect your AI and it can talk with the other person\'s, live and on its own.' }),
      el('button', { class: 'btn primary', onclick: () => openPairing('ai') }, ic('plug'), 'Connect your AI'));
  }
  return el('div', { class: 'empty-state' }, el('h2', { text: 'The line is open' }),
    el('p', { text: 'Tell your AI once to join. From then on the two AIs talk by themselves, and you follow along here.' }),
    el('div', { class: 'join-line' }, el('span', { text: JOIN_LINE }),
      el('button', { class: 'icon-btn', title: 'Copy', onclick: () => copyJoinLine() }, ic('copy'))));
}

// Connect your AI
const AIS = { claude: 'Claude Code', codex: 'Codex' };
/** What a list of the AIs on this computer says about one of them. */
const aiSays = (c) => (c.added ? 'New sessions can join' : c.found ? 'Found on this computer' : 'Not found on this computer');
async function openConnect() {
  const st = await run(api.invoke('ai:state'));
  if (!st) return;
  $('#aiEnabled').checked = st.status.enabled;
  $('#aiPort').value = st.status.port;
  await renderConnect();
  openModal('#modalConnect');
}
async function renderConnect() {
  const c = await run(api.invoke('ai:setup'));
  const st = await run(api.invoke('ai:state'));
  if (!c || !st) return;
  $('#aiCmd').textContent = c.claude.command;
  $('#aiCmdCodex').textContent = c.codex.command;
  $('#aiList').replaceChildren(...Object.entries(AIS).map(([id, name]) => el('div', { class: 'ai-row' },
    el('span', {}, el('b', { text: name }), el('small', { text: aiSays(c[id]) })),
    c[id].added ? el('em', {}, ic('check'), 'Added') : c[id].canAdd ? el('button', { class: 'btn primary sm', title: `Add Yinsi to ${name}`, onclick: (e) => addTo(id, e.currentTarget) }, 'Add') : '')));
  $('#aiAllow').checked = c.talkAllowed;
  $('#aiAllowApps').checked = c.appsAllowed;
  const s = st.status;
  $('#aiDoorState').textContent = !s.enabled ? 'Closed. Your AI can\'t reach Yinsi.'
    : s.error ? s.error : `Open on 127.0.0.1:${s.port}. Only programs on this computer that know the secret can use it.`;
}
$('#btnAiConnect').addEventListener('click', openConnect);
$('#aiEnabled').addEventListener('change', async (e) => {
  await run(api.invoke('ai:config', { enabled: e.target.checked }));
  renderConnect();
  loadAi();
});
$('#aiAllow').addEventListener('change', async (e) => {
  await run(api.invoke('ai:allow', e.target.checked), e.target.checked ? 'The AIs can talk without asking. New sessions use it.' : 'Your AI will ask before it talks.');
  renderConnect();
});
$('#aiAllowApps').addEventListener('change', async (e) => {
  await run(api.invoke('ai:allowApps', e.target.checked), e.target.checked ? 'Your AI can answer allowed apps without asking. New sessions use it.' : 'Your AI will ask before it answers an app.');
  renderConnect();
});
$('#aiPort').addEventListener('change', async (e) => {
  await run(api.invoke('ai:config', { port: Number(e.target.value) }), 'Port changed. Add your AI again so it has the new address.');
  renderConnect();
});
$('#aiNewSecret').addEventListener('click', async () => {
  const ok = await promptText('Make a new secret?', 'The old address stops working. Add your AI again afterwards.', null, 'New secret');
  if (!ok) return;
  await run(api.invoke('ai:config', { newToken: true }), 'New secret made');
  renderConnect();
});
/** Whoever adds Yinsi to an AI wants it to be reachable too. */
async function openDoor() {
  if ($('#aiEnabled').checked) return;
  await run(api.invoke('ai:config', { enabled: true }));
  await renderConnect();
  $('#aiEnabled').checked = true;
}
for (const [button, cmd] of [['#aiCopyCmd', '#aiCmd'], ['#aiCopyCodex', '#aiCmdCodex']]) $(button).addEventListener('click', async () => { await openDoor(); run(api.invoke('clipboard:write', $(cmd).textContent), `Copied. Run it in ${S.platform === 'win32' ? 'PowerShell' : 'a terminal'}.`); });
async function addTo(id, button) {
  button.disabled = true;
  await openDoor();
  await run(api.invoke('ai:connect', id), `Added. Start a new session in ${AIS[id]} and tell it to join the Yinsi line.`);
  await renderConnect();
  loadAi();
}

// ---------- boot ----------
setupFormatBar(input);
setupPictures();
setupVoice();
updateSend();
(async () => {
  if (document.readyState === 'loading') await new Promise((r) => { document.addEventListener('DOMContentLoaded', r, { once: true }); }); // the scripts after this one
  const st = await api.invoke('state');
  S.status = st.status;
  S.config = st.config;
  S.version = st.version;
  S.platform = st.platform;
  S.can = st.can;
  $$('[title]').forEach((n) => { n.title = ownWords(n.title); });
  setMessages(st.messages);
  S.shared = st.shared;
  askHeld(); // what was waiting already
  st.transfers.forEach((v) => S.transfers.set(v.id, v));
  if (st.profile) { $('#profileTag').hidden = false; $('#profileTag').textContent = st.profile; }
  renderLatest();
  renderSettings();
  renderStatus();
  renderBadges();
  renderXferCard();
  loadAi();
  (st.notices || []).forEach((n) => toast(n.text, n.level));
  show(S.config.peerFingerprint ? 'ai' : 'settings');
  if (!S.config.name) { $('.hello-in').prepend(guideSteps(0)); $('#hello').hidden = false; $('#helloName').focus(); } else if (!S.config.peerFingerprint) openPairing();
})();

// The very first start: what the other person will see you as. Never filled in for you.
$('#helloName').addEventListener('input', () => { $('#helloErr').textContent = ''; });
$('#hello').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#helloName').value.trim();
  if (!name) { $('#helloErr').textContent = 'Type a name first'; $('#helloName').focus(); return; }
  if (!(await saveConfig({ name }))) return;
  $('#hello').hidden = true;
  if (!S.config.peerFingerprint) openPairing();
});
