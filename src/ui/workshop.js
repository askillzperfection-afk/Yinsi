'use strict';
/* global api, $, $$, el, ic, icon, toast, run, show, S, peerLabel, fmtAgo, openMenu, closeMenu, promptText, openModal, closeModal, openConnect */
// The Workshop: the shelf, and the frame around an open app. The app itself is
// a separate sealed view that the main process lays over #appHost.
const WS = { apps: [], open: '', openName: '', full: false, swapped: '', pictures: new Map(), tiles: new Map() };

// Drawn covers for the games that come with Yinsi, until there's a picture of your own game.
const COVERS = {
  chess: '<svg viewBox="0 0 160 100"><g opacity=".5">' + Array.from({ length: 40 }, (_, i) => ((i % 8) + Math.floor(i / 8)) % 2 ? '' : `<rect x="${(i % 8) * 20}" y="${Math.floor(i / 8) * 20}" width="20" height="20" fill="#fff" opacity=".09"/>`).join('') + '</g><g fill="url(#wsg)"><path d="M80 18v5h5v4h-5v5c6 1 10 5 10 11 0 5-3 9-5 14h-15c-2-5-5-9-5-14 0-6 4-10 10-11v-5h-5v-4h5v-5zM62 62h31l3 8H59zM55 74h45v7H55z"/></g></svg>',
  puzzle: '<svg viewBox="0 0 160 100">' + Array.from({ length: 25 }, (_, i) => { const on = [1, 3, 5, 6, 7, 8, 9, 11, 12, 13, 17].includes(i); return `<rect x="${41 + (i % 5) * 16}" y="${11 + Math.floor(i / 5) * 16}" width="13" height="13" rx="3.5" fill="${on ? 'url(#wsg)' : '#fff'}" opacity="${on ? 1 : 0.08}"/>`; }).join('') + '</svg>',
  arena: '<svg viewBox="0 0 160 100"><g fill="none" stroke="#fff"><circle cx="42" cy="50" r="25" opacity=".22"/><circle cx="118" cy="50" r="25" opacity=".22"/><path d="M73 50h14" stroke-width="2" stroke-linecap="round" opacity=".5"/><path d="M80 20v12M80 68v12" opacity=".18"/></g><circle cx="42" cy="50" r="15" fill="url(#wsg)"/><circle cx="118" cy="50" r="15" fill="#7f8ea3"/></svg>',
  hockey: '<svg viewBox="0 0 160 100"><g fill="none" stroke="#fff" opacity=".22"><rect x="14" y="12" width="132" height="76" rx="14"/><path d="M80 12v76"/><circle cx="80" cy="50" r="15"/></g><circle cx="38" cy="58" r="11" fill="url(#wsg)"/><circle cx="121" cy="40" r="11" fill="#7f8ea3"/><circle cx="66" cy="42" r="6" fill="#fff"/><path d="M61 43 48 47" stroke="#fff" stroke-width="2" opacity=".35"/></svg>',
};
document.body.insertAdjacentHTML('beforeend', '<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><linearGradient id="wsg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" style="stop-color: rgb(var(--accent-1))"/><stop offset="1" style="stop-color: rgb(var(--accent-3))"/></linearGradient></defs></svg>');

let wsTimer = null;
function loadWorkshopSoon() { clearTimeout(wsTimer); wsTimer = setTimeout(loadWorkshop, 60); }

async function loadWorkshop() {
  WS.apps = (await run(api.invoke('ws:list'))) || [];
  $('#wsBadge').hidden = S.view === 'workshop' || S.view === 'app' || !WS.apps.some((a) => a.waiting || a.news);
  if (S.view === 'workshop') renderShelf();
  if (WS.open) renderAppBar();
}

function tileLine(a) {
  if (a.here) return `${peerLabel()} is here now`;
  if (a.waiting === 'new') return `From ${peerLabel()}`;
  if (a.news) return `${peerLabel()} did something new`;
  return a.status || a.about || (a.kind === 'game' ? 'Game' : 'App');
}

function pictureOf(a) {
  const box = el('div', { class: 'tile-pic' });
  if (COVERS[a.id]) box.innerHTML = COVERS[a.id]; // constant drawings
  else box.append(el('span', { class: 'tile-letter', text: (a.name[0] || '?').toUpperCase() }));
  // The last picture we have stays up until a newer one is ready.
  const known = WS.pictures.get(a.id);
  const put = (url) => box.replaceChildren(el('img', { src: url, alt: '' }));
  if (known) put(known.url);
  if (!known || known.at !== a.pictureAt) {
    api.invoke('ws:picture', a.id).then((url) => {
      if (!url || !/^data:image\/png;base64,/.test(url)) return;
      WS.pictures.set(a.id, { at: a.pictureAt, url });
      put(url);
    }).catch(() => {});
  }
  return box;
}

function appTile(a, wide) {
  const act = () => (a.waiting === 'new' ? askAllow(a) : openApp(a));
  const more = el('button', { class: 'icon-btn sm tile-more', title: `More for ${a.name}`, onclick: (e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); appMenu(a, r.left, r.bottom + 6); } }, ic('more'));
  return el('div', {
    class: `app-tile${wide ? ' wide' : ''}${a.waiting === 'new' ? ' waiting' : ''}`, role: 'button', tabindex: '0', 'data-app': a.id,
    onclick: act, onkeydown: (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); act(); } },
    oncontextmenu: (e) => { e.preventDefault(); appMenu(a, e.clientX, e.clientY); },
  },
  pictureOf(a),
  el('div', { class: 'tile-text' },
    el('div', { class: 'tile-name' }, a.name, a.waiting === 'update' && el('span', { class: 'tile-tag', text: 'Update' }), a.unsent && el('span', { class: 'tile-tag', text: 'Not sent yet' })),
    el('div', { class: `tile-sub${a.here || a.news ? ' lit' : ''}` }, (a.here || a.news) && el('i', { class: 'mini-dot' }), tileLine(a)),
    wide && el('span', { class: 'btn primary tile-go' }, a.waiting === 'new' ? 'Look' : 'Open')),
  more);
}

function renderShelf() {
  const shelf = $('#shelf');
  const at = shelf.scrollTop;
  const runs = WS.apps.filter((a) => a.runs);
  const waiting = WS.apps.filter((a) => a.waiting === 'new');
  const last = [...runs].sort((a, b) => (b.here - a.here) || (b.news - a.news) || (b.openedAt - a.openedAt))[0];
  const top = last && (last.openedAt || last.here || last.news) ? last : null; // large at the top, so not below as well
  const recent = (a, b) => b.openedAt - a.openedAt;
  const rest = runs.filter((a) => a !== top).sort(recent);
  // A tile is only made again when something on it changed: no flicker, and the keyboard keeps its place.
  const tiles = new Map();
  const tile = (a, wide) => {
    const sig = JSON.stringify([a, !!wide, peerLabel()]);
    const old = WS.tiles.get(a.id);
    const node = old && old.sig === sig ? old.node : appTile(a, wide);
    tiles.set(a.id, { sig, node });
    return node;
  };
  const groups = [
    [top && (top.here ? 'Join in' : 'Continue'), top ? [top] : [], true],
    [`From ${peerLabel()}`, waiting],
    ['Games', rest.filter((a) => a.kind === 'game')],
    ['Tools', rest.filter((a) => a.kind !== 'game')],
  ].filter(([, list]) => list.length).map(([title, list, wide]) => ({ title, wide, nodes: list.map((a) => tile(a, wide)) }));
  WS.tiles = tiles;
  const shown = groups.map((g) => [g.title, g.nodes]);
  const same = WS.shown && WS.shown.length === shown.length && shown.every(([t, n], i) => WS.shown[i][0] === t && WS.shown[i][1].length === n.length && n.every((x, k) => WS.shown[i][1][k] === x));
  if (same) return;
  const held = document.activeElement && shelf.contains(document.activeElement) ? document.activeElement.closest('.app-tile') : null;
  WS.shown = shown;
  shelf.replaceChildren(...groups.map((g) => el('div', { class: 'shelf-group' }, el('h2', { class: 'shelf-title', text: g.title }), g.wide ? g.nodes[0] : el('div', { class: 'tiles-grid' }, g.nodes))));
  shelf.scrollTop = at;
  if (held && tiles.has(held.dataset.app)) tiles.get(held.dataset.app).node.focus({ preventScroll: true });
}

function appMenu(a, x, y) {
  const item = (icn, label, fn, cls = '') => el('button', { class: `menu-item ${cls}`, onclick: () => { closeMenu(); fn(); } }, ic(icn), label);
  const mine = a.from === 'me';
  openMenu(x, y, [
    a.runs && item('play', 'Open', () => openApp(a)),
    a.waiting && item('check', a.waiting === 'new' ? 'Allow…' : 'Allow the update…', () => askAllow(a)),
    mine && (!a.shared || a.unsent) && item('share', a.shared ? `Send the new version to ${peerLabel()}` : `Share with ${peerLabel()}`, () => shareApp(a)),
    mine && a.earlier > 0 && item('history', 'Earlier versions\u2026', () => showEarlier(a)),
    a.runs && a.ai && item('spark', 'Stop it asking your AI', () => run(api.invoke('ws:ai', a.id, false), `${a.name} can't ask your AI any more`)),
    a.from !== 'yinsi' && item('trash', 'Remove…', () => removeApp(a), 'danger'),
    a.from === 'yinsi' && !a.ai && el('div', { class: 'menu-note', text: 'Comes with Yinsi' }),
  ].filter(Boolean));
}

async function askAllow(a) {
  const ok = await promptText(a.waiting === 'new' ? `Allow ${a.name}?` : `Update ${a.name}?`,
    `${peerLabel()} shared this ${a.kind === 'game' ? 'game' : 'app'} with you${a.about ? `: ${a.about}` : ''}. It runs sealed off: it can't reach your files, the internet, your camera or the rest of Yinsi. What you do in it is shared with ${peerLabel()}.`, null, 'Allow');
  if (!ok) return;
  if (WS.open === a.id) await closeApp();
  if (await run(api.invoke('ws:allow', a.id).then(() => true))) openApp(a);
}

async function shareApp(a) {
  if (!S.config.peerFingerprint) { toast('Connect with someone first.', 'warn'); return; }
  const c = await run(api.invoke('ws:check', a.id));
  if (!c) return;
  const warn = c.found.length ? el('div', {}, el('div', { class: 'secret-head' }, ic('lock'), `There seems to be ${secretKinds(c.found)} in it`), secretList(c.found),
    el('p', { text: `${peerLabel()} could read ${c.found.length > 1 ? 'them' : 'it'}. You can ask your AI to take ${c.found.length > 1 ? 'them' : 'it'} out first.` })) : null;
  const ok = await promptText(a.shared ? `Send the new version of ${a.name}?` : `Share ${a.name}?`,
    a.shared ? `${peerLabel()} is asked before it replaces the version they have.` : `${peerLabel()} gets the app and everything you have put in it so far, and can add to it. They are asked before it runs.`, null, `${a.shared ? 'Send' : 'Share'}${warn ? ' anyway' : ''}`, warn);
  if (!ok) return;
  const now = await run(api.invoke('ws:share', a.id, c.seal));
  if (now !== undefined) toast(now ? (a.shared ? `Sent the new version of ${a.name}` : `Shared ${a.name}`) : `${a.name} goes over when you're both online`);
}

async function showEarlier(a) {
  const list = await run(api.invoke('ws:versions', a.id));
  if (!list) return;
  $('#earlierTitle').textContent = a.name;
  $('#earlierList').replaceChildren(...list.map((v) => el('div', { class: 'ver' },
    el('div', { class: 'ver-text' }, el('div', { text: `Version ${v.rev}` }), el('div', { class: 'fc-sub', text: `${v.at ? fmtDate(v.at) : 'Earlier'}${v.was ? ` \u00b7 same as version ${v.was}` : ''}` })),
    v.now ? el('span', { class: 'ver-now', text: 'Now' }) : el('button', { class: 'btn ghost', text: 'Use', onclick: async () => {
      if (!(await run(api.invoke('ws:goBack', a.id, v.rev)))) return;
      closeModal('#modalEarlier');
      toast(`${a.name} is back to version ${v.rev}${a.shared ? `. ${peerLabel()} gets it when you send it` : ''}`);
    } }))));
  openModal('#modalEarlier');
}

async function removeApp(a) {
  const ok = await promptText(`Remove ${a.name}?`, `The app and everything in it are deleted from this computer.${a.shared ? ` ${peerLabel()} keeps a copy, but it is no longer shared.` : ''}`, null, 'Remove');
  if (ok) await run(api.invoke('ws:remove', a.id));
}

// ---------- an open app ----------
async function openApp(a) {
  if (WS.open && WS.open !== a.id) await closeApp(true);
  WS.open = a.id;
  WS.openName = a.name;
  WS.stuck = false;
  WS.swapped = '';
  $('#appCover').hidden = true;
  show('app');
  renderAppBar();
  place(true);
  const ok = await run(api.invoke('ws:open', a.id));
  if (ok === undefined && WS.open === a.id) { WS.open = ''; show('workshop'); return; }
  place(true);
}

function renderAppBar() {
  const a = WS.apps.find((x) => x.id === WS.open);
  $('#appName').textContent = a ? a.name : WS.openName;
  const note = $('#appNote');
  note.replaceChildren();
  $('#appStop').hidden = !WS.stuck; // otherwise the way back does the same
  if (WS.stuck) note.append(el('span', { class: 'app-stuck', text: 'Not responding' }));
  else if (a && a.waiting === 'update') note.append(el('button', { class: 'link-btn', onclick: () => askAllow(a), text: 'Update waiting' }));
  else if (WS.swapped === 'new') {
    note.append('New version', el('button', { class: 'link-btn', text: 'Go back', onclick: async () => {
      const [, before] = (await run(api.invoke('ws:versions', WS.open))) || [];
      if (before) await run(api.invoke('ws:goBack', WS.open, before.rev));
    } }));
  } else if (WS.swapped === 'back') note.append('Back to the earlier version');
  else if (a && a.held) {
    note.append(el('span', { text: a.held.tab ? `Waits for your AI from \u201c${a.held.tab}\u201d` : 'Waits for the AI it was played with' }));
    if (a.held.other) note.append(el('button', { class: 'link-btn', text: 'Let the one here play', onclick: () => run(api.invoke('ws:letPlay', WS.open)) }));
  } else if (a && a.here) note.append(el('i', { class: 'mini-dot' }), `${peerLabel()} is here`);
  else if (a && a.from === 'me' && !a.shared) note.append('Only on this computer');
}

async function closeApp(quiet) {
  if (!WS.open) return;
  await run(api.invoke('ws:close'));
  appEnded(quiet);
}
function appEnded(quiet) {
  WS.open = '';
  setFull(false);
  if (S.view === 'app' && !quiet) show('workshop');
}

function setFull(on) {
  WS.full = on;
  document.body.classList.toggle('app-full', on);
  $('#appFull').title = on ? 'Back to the panel (F11)' : 'Full window (F11)';
  place();
}

// Yinsi's own dialogs and menus can't be drawn over the app, so while one is
// open the app is swapped for a picture of itself.
const covering = () => $$('.modal-backdrop, #menu, #stage').some((n) => !n.hidden);
let placed = '';
let coverRun = 0;
async function place(force) {
  if (!WS.open) return;
  const mine = ++coverRun;
  const want = S.view === 'app' && !covering();
  const r = $('#appHost').getBoundingClientRect();
  const area = { x: r.left, y: r.top, width: r.width, height: r.height, visible: want };
  const key = JSON.stringify(area);
  if (key === placed && !force) return;
  if (!want && S.view === 'app' && $('#appCover').hidden) {
    const url = await api.invoke('ws:cover').catch(() => null);
    if (mine !== coverRun) return;
    if (url) { $('#appCover').src = url; await $('#appCover').decode().catch(() => {}); }
    if (mine !== coverRun) return; // the app is wanted back already: a picture left now would stay behind it
    if (url) $('#appCover').hidden = false;
  }
  placed = key;
  await api.invoke('ws:place', area).catch(() => {});
  // The app is see-through, so the picture has to go once it is back, whatever else moved meanwhile.
  if (want) setTimeout(() => { if (S.view === 'app' && !covering()) $('#appCover').hidden = true; }, 60);
}
new ResizeObserver(() => place()).observe($('#appHost'));
window.addEventListener('resize', () => place());
const coverWatch = new MutationObserver(() => place());
$$('.modal-backdrop, #menu, #stage').forEach((n) => coverWatch.observe(n, { attributes: true, attributeFilter: ['hidden'] }));

window.workshopShown = (view) => {
  if (view === 'workshop' && WS.open) { show('app'); return; } // it is still open: go back to it
  document.body.classList.toggle('app-open', view === 'app');
  if (view === 'workshop') { renderShelf(); loadWorkshop(); }
  if (view !== 'app') $('#appCover').hidden = true;
  place(true);
};

$('#appBack').addEventListener('click', () => closeApp());
$('#appStop').addEventListener('click', async () => { await run(api.invoke('ws:stop')); appEnded(); });
$('#appFull').addEventListener('click', () => setFull(!WS.full));
document.addEventListener('keydown', (e) => { if (e.key === 'F11' && S.view === 'app') { e.preventDefault(); setFull(!WS.full); } });

api.on('workshop', loadWorkshopSoon);
api.on('status', loadWorkshopSoon);
api.on('ws:full', () => { if (S.view === 'app') setFull(!WS.full); });
api.on('ws:offered', (a) => toast(a.update ? `${peerLabel()} sent a new version of ${a.name}` : `${peerLabel()} shared ${a.name} with you. It's in the Workshop.`));
api.on('ws:stuck', (m) => { if (m.id === WS.open) { WS.stuck = m.stuck; renderAppBar(); } });
api.on('ws:swapped', (m) => { if (m.id === WS.open) { WS.swapped = m.back ? 'back' : 'new'; WS.stuck = false; renderAppBar(); place(true); } });
api.on('ws:gone', (m) => {
  if (m.id !== WS.open) return;
  toast({
    flood: `${WS.openName} was stopped: it kept flooding Yinsi with calls.`,
    memory: `${WS.openName} was stopped: it used too much memory.`,
  }[m.reason] || `${WS.openName} stopped working. What you did in it is kept.`, 'warn');
  appEnded();
});
api.on('ws:permit', async (m) => {
  const yes = await promptText(`Let ${m.name} ask your AI?`, `${m.name} can then put questions to your AI while you have it open, like its next move. Each answer uses some of your AI's allowance. You can stop it from the app's menu on the shelf.`, null, 'Allow');
  api.invoke('ws:permit', m.id, !!yes);
});

// ---------- a new app ----------
const newAppPrompt = (idea) => `Make a Yinsi Workshop app: ${idea}\n\nUse the Yinsi tools: read app_guide first, write the page to a file, then app_save it and check it with app_test until it works and looks right.`;
$('#btnNewApp').addEventListener('click', async () => {
  const st = await run(api.invoke('ai:state'));
  const on = !!(st && st.status.running);
  $('#newAppConnect').hidden = on;
  $('#newAppHint').textContent = on ? 'Paste it into a session of your AI that has Yinsi connected.' : 'Your AI isn\'t connected to Yinsi yet. Connect it once, then paste this into a new session.';
  openModal('#modalNewApp');
  $('#newAppIdea').focus();
});
$('#newAppConnect').addEventListener('click', () => { closeModal('#modalNewApp'); openConnect(); });
$('#newAppCopy').addEventListener('click', async () => {
  const idea = $('#newAppIdea').value.trim();
  if (!idea) { $('#newAppIdea').focus(); return; }
  await run(api.invoke('clipboard:write', newAppPrompt(idea)), 'Copied. Paste it into your AI\'s session.');
  closeModal('#modalNewApp');
  $('#newAppIdea').value = '';
});

loadWorkshop();
