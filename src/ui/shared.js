'use strict';
// The shared folder: the list, search, deleted files in their old place, the
// panel beside the list (preview, details, older versions), and the question
// about files both of you changed.

const SF = {
  q: '', // what you search for
  hits: null, // { hits, more } while searching
  deleted: false, // show deleted files too
  sel: '', // the file in the panel
  list: [], // what the list shows, in order
  rows: new Map(), // rel -> { node, sig }
  side: '', // what the panel shows now, to redraw it only when that changed
  turn: 0,
};

const nameOf = (rel) => rel.split('/').pop();
const folderOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');

let sharedTimer = null;
function loadSharedSoon() { if (!sharedTimer) sharedTimer = setTimeout(() => { sharedTimer = null; loadShared(); }, 250); }
api.on('shared-changed', () => { if (S.view === 'shared') loadSharedSoon(); });
api.on('shared-status', (s) => { S.shared = s; askHeld(); renderSharedSub(); if (S.view === 'shared') loadSharedSoon(); });

function renderSharedSub() {
  const s = S.shared;
  const parts = [`${s.files || 0} file${s.files === 1 ? '' : 's'}`];
  if (!S.status.connected) parts.push('offline: changes sync when you reconnect');
  else if (s.pending) parts.push(`receiving ${s.pending} file${s.pending > 1 ? 's' : ''}…`);
  else if (s.peerKnown) parts.push(`in sync with ${peerLabel()}`);
  $('#sharedSub').textContent = parts.join(' · ');
  const waiting = (s.both || 0) + (s.held || 0);
  $('#sharedBadge').hidden = !waiting;
  $('#sharedBadge').textContent = waiting;
}

// ---------- held for review ----------

async function loadHeld() {
  const list = (await api.invoke('shared:quarantine').catch(() => [])) || [];
  const box = $('#heldBox');
  box.hidden = !list.length;
  if (!list.length) return box.replaceChildren();
  box.replaceChildren(
    el('div', { class: 'held-head' }, ic('shield'), el('div', {},
      el('b', { text: `${list.length} file${list.length > 1 ? 's' : ''} from ${peerLabel()} held for review` }),
      el('div', { class: 'hint', text: 'Programs, installers and shortcuts wait here, outside the shared folder, until you release them. Discarding removes only your copy.' }))),
    ...list.map((h) => el('div', { class: 'held-row' },
      el('div', { class: 'f-name', title: h.rel }, el('span', { html: icon(fileIcon(h.rel)), class: 'ic-wrap' }), el('span', { text: h.rel })),
      el('div', { class: 'f-dim', text: fmtBytes(h.size) }),
      el('div', { class: 'f-dim', text: fmtDate(h.at) }),
      el('div', { class: 'held-actions' },
        el('button', { class: 'btn ghost', onclick: () => releaseHeld(h) }, ic('check'), 'Release'),
        el('button', { class: 'btn danger-ghost', onclick: () => discardHeld(h) }, ic('trash'), 'Discard')))));
}
/** The same files wait for your OK in the AI tab, where you are looking while the two AIs work. */
let heldFiles = [];
async function askHeld() {
  const list = S.shared.held || heldFiles.length ? (await api.invoke('shared:quarantine').catch(() => [])) || [] : [];
  if (JSON.stringify(list) === JSON.stringify(heldFiles)) return;
  heldFiles = list;
  if (S.view === 'ai') renderTalk();
}
async function answerHeld(h, ok) {
  const done = await run(api.invoke(ok ? 'shared:release' : 'shared:discard', h.rel), ok ? `"${nameOf(h.rel)}" is in the shared folder.` : undefined);
  await askHeld();
  return done;
}
async function releaseHeld(h) {
  const name = nameOf(h.rel);
  const ok = await promptText(`Release "${name}"?`, `It goes into your shared folder. Only open it if you expected it from ${peerLabel()} and know what it does.`, null, 'Release');
  if (ok && await run(api.invoke('shared:release', h.rel), `"${name}" is in the shared folder.`)) loadShared();
}
async function discardHeld(h) {
  const name = nameOf(h.rel);
  const ok = await promptText(`Discard "${name}"?`, `Your held copy is deleted. ${peerLabel()}'s file isn't touched, and this version won't be fetched again.`, null, 'Discard');
  if (ok) { await run(api.invoke('shared:discard', h.rel)); loadShared(); }
}

// ---------- both changed ----------

let bothSig = '';
async function loadBoth() {
  const list = (await api.invoke('shared:both').catch(() => [])) || [];
  const sig = JSON.stringify([list, peerLabel()]);
  if (sig === bothSig) return; // leave the buttons alone
  bothSig = sig;
  const box = $('#bothBox');
  box.hidden = !list.length;
  const answer = (c, how) => async (e) => {
    const buttons = $$('button', e.currentTarget.parentElement);
    buttons.forEach((b) => { b.disabled = true; });
    const ok = await run(api.invoke('shared:settle', c.id, how).then(() => true));
    if (!ok) buttons.forEach((b) => { b.disabled = false; });
    loadShared();
  };
  const row = (c) => {
    const mineIsOld = c.older === 'me';
    const [mine, theirs] = mineIsOld ? [c.oldAt, c.newAt] : [c.newAt, c.oldAt];
    return el('div', { class: 'both-row' },
      el('button', { class: 'both-name', title: `Show ${c.rel}`, onclick: () => goTo(c.rel) }, ic(fileIcon(c.rel)), el('span', { text: c.rel })),
      el('div', { class: 'f-dim', text: `You: ${fmtDate(mine)}${mineIsOld ? '' : ' (newer)'} · ${peerLabel()}: ${fmtDate(theirs)}${mineIsOld ? ' (newer)' : ''}` }),
      el('div', { class: 'held-actions' },
        el('button', { class: 'btn ghost', onclick: answer(c, mineIsOld ? 'older' : 'newer') }, 'Keep mine'),
        el('button', { class: 'btn ghost', onclick: answer(c, mineIsOld ? 'newer' : 'older') }, `Keep ${S.status.peerName ? `${peerLabel()}'s` : 'theirs'}`),
        el('button', { class: 'btn ghost', onclick: answer(c, 'both') }, 'Keep both')));
  };
  box.replaceChildren(...(list.length ? [
    el('div', { class: 'held-head' }, ic('branch'), el('div', {},
      el('b', { text: list.length === 1 ? 'You both changed this file' : `You both changed these ${list.length} files` }),
      el('div', { class: 'hint', text: 'The newer version is in the folder for now, and the other one is safe. Which should stay?' }))),
    el('div', { class: 'both-list' }, list.map(row))] : []));
}

// ---------- the list ----------

async function loadShared() {
  const turn = ++SF.turn;
  loadHeld();
  loadBoth();
  let list;
  if (SF.q) {
    const r = await run(api.invoke('shared:search', SF.q));
    if (!r || turn !== SF.turn) return;
    SF.hits = r;
    list = r.hits;
  } else {
    SF.hits = null;
    list = await run(api.invoke('shared:list', S.cwd, SF.deleted));
    if (turn !== SF.turn) return;
    if (!list) { if (S.cwd) { S.cwd = ''; loadShared(); } return; }
  }
  SF.list = list;
  renderCrumbs();
  renderSharedSub();
  renderSharedRows();
  renderSide();
}

function sharedChip(f) {
  if (f.deleted) return el('span', { class: 'chip', title: f.there ? `The last copy is on ${peerLabel()}'s computer` : '', text: 'Deleted' });
  const xfer = f.transferId && S.transfers.get(f.transferId);
  if (f.status === 'synced') return el('span', { class: 'chip synced' }, ic('check'), 'Synced');
  if (f.status === 'downloading') return el('span', { class: 'chip busy', text: xfer && xfer.size ? `Receiving ${Math.floor((xfer.done / xfer.size) * 100)}%` : 'Receiving' });
  if (f.status === 'sending') return el('span', { class: 'chip busy', text: f.dir ? 'Syncing' : 'Sending' });
  if (f.status === 'unsyncable') return el('span', { class: 'chip', text: 'Name not allowed' });
  if (f.status === 'double') return el('span', { class: 'chip', title: 'Another one here has the same name, apart from capitals or accents, and that one is shared. Rename this one to share it too.', text: 'Same name twice' });
  return el('span', { class: 'chip', text: 'Offline' });
}

/** Where a search found it: the line of text, or just its folder. */
function hitLine(f) {
  if (!f.text) return el('div', { class: 'f-hit', text: folderOf(f.rel) || 'Shared' });
  const { line, from, len, n } = f.text;
  return el('div', { class: 'f-hit' }, folderOf(f.rel) ? `${folderOf(f.rel)} · ` : '', `Line ${n}: `, line.slice(0, Math.max(0, from)), el('mark', { text: line.slice(Math.max(0, from), from + len) }), line.slice(from + len));
}

function sharedRow(f, chip) {
  const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
  const tool = (title, pic, fn) => el('button', { class: 'icon-btn sm', title, html: icon(pic), onclick: stop(fn) });
  const actions = f.incoming ? [] : f.deleted ? [
    el('button', { class: 'btn ghost', onclick: stop(() => bringBack(f)) }, ic('history'), 'Restore'),
  ] : [
    SF.q && tool('Show in its folder', 'folder', () => goTo(f.rel)),
    !f.dir && tool('Open', 'external', () => run(api.invoke('shared:open', f.rel))),
    !SF.q && tool(ownWords('Show in File Explorer'), 'folder', () => run(api.invoke('shared:reveal', f.rel))),
    tool('Delete (recoverable)', 'trash', () => confirmDelete(f)),
  ];
  const row = el('div', { class: `row${f.dir ? ' is-dir' : ''}${f.deleted ? ' is-gone' : ''}`, 'data-rel': f.rel },
    el('div', { class: 'f-name', title: f.name }, el('span', { html: icon(f.dir ? 'folder' : fileIcon(f.name)), class: 'ic-wrap' }),
      el('div', { class: 'f-text' }, el('div', { class: 'f-title' }, SF.q ? marked(f.name, SF.q.split(/\s+/)[0]) : f.name), SF.q ? hitLine(f) : null)),
    el('div', { class: 'f-dim', text: f.dir ? '—' : fmtBytes(f.size) }),
    el('div', { class: 'f-dim', text: f.mtime ? fmtDate(f.mtime) : '' }),
    el('div', {}, SF.q ? null : chip),
    el('div', { class: 'f-actions' }, actions));
  row.addEventListener('click', () => { if (f.dir) openFolder(f.rel); else if (!f.incoming) selectShared(SF.sel === f.rel ? '' : f.rel); });
  if (!f.dir && !f.incoming && !f.deleted) row.addEventListener('dblclick', () => { selectShared(f.rel); run(api.invoke('shared:open', f.rel)); });
  return row;
}

/** Only rows that changed are drawn again: the rest keep their place, hover and buttons. */
function renderSharedRows() {
  const box = $('#fileRows');
  const rows = new Map();
  const nodes = SF.list.map((f) => {
    const chip = sharedChip(f);
    const sig = JSON.stringify([SF.q, f.name, f.dir, f.size, f.mtime, f.deleted, f.there, f.incoming, f.text, chip.textContent]);
    const old = SF.rows.get(f.rel);
    const r = old && old.sig === sig ? old : { sig, node: sharedRow(f, chip) };
    r.node.classList.toggle('selected', f.rel === SF.sel);
    rows.set(f.rel, r);
    return r.node;
  });
  SF.rows = rows;
  if (nodes.length !== box.children.length || nodes.some((n, i) => box.children[i] !== n)) box.replaceChildren(...nodes);
  $('#sharedCount').textContent = SF.hits ? (SF.hits.hits.length ? `${SF.hits.hits.length}${SF.hits.more ? '+' : ''} found` : 'Nothing found') : '';
  $('#fileHead').hidden = !nodes.length;
  $('#sharedBody').classList.toggle('searching', !!SF.q);
  $('#sharedEmpty').hidden = nodes.length > 0 || !!SF.q;
}

function openFolder(rel) {
  S.cwd = rel;
  if (SF.q) { SF.q = ''; $('#sharedSearch').value = ''; }
  SF.sel = '';
  loadShared();
}

/** Show a file where it lives, with the panel open. */
async function goTo(rel) {
  openFolder(folderOf(rel));
  SF.sel = rel;
  await loadShared();
  const r = SF.rows.get(rel);
  if (r) r.node.scrollIntoView({ block: 'nearest' });
}

function renderCrumbs() {
  const c = $('#crumbs');
  c.hidden = !!SF.q;
  c.replaceChildren(el('button', { class: 'crumb', onclick: () => openFolder('') }, ic('home'), 'Shared'));
  let acc = '';
  for (const part of S.cwd ? S.cwd.split('/') : []) {
    acc = acc ? `${acc}/${part}` : part;
    const target = acc;
    c.append(el('span', { class: 'sep', html: icon('chevron') }), el('button', { class: 'crumb', text: part, onclick: () => openFolder(target) }));
  }
}

async function confirmDelete(f) {
  const ok = await promptText(`Delete "${f.name}"?`, `It is removed from both computers. ${f.dir ? 'The files inside' : 'It'} can be restored for up to a year: turn on "Show deleted".`, null);
  if (ok) { await run(api.invoke('shared:remove', f.rel)); if (SF.sel === f.rel) SF.sel = ''; loadShared(); }
}

async function bringBack(f) {
  const n = await run(api.invoke('shared:undelete', f.rel, !!f.there));
  if (n) toast(f.dir ? `Restored ${n} file${n > 1 ? 's' : ''} in "${f.name}"` : `Restored "${f.name}"`);
  loadShared();
}

// ---------- the panel beside the list ----------

function selectShared(rel) {
  SF.sel = rel;
  for (const [k, r] of SF.rows) r.node.classList.toggle('selected', k === rel);
  renderSide();
}

/** Stop a playing video or sound, and let go of the file. */
function clearPreview() {
  for (const m of $$('#sidePreview video, #sidePreview audio')) { m.pause(); m.removeAttribute('src'); m.load(); }
  $('#sidePreview').replaceChildren();
}

function renderSide() {
  const f = SF.sel && SF.list.find((x) => x.rel === SF.sel && !x.dir);
  $('#fileSide').hidden = !f;
  $('#sharedBody').classList.toggle('with-side', !!f);
  if (!f) { SF.sel = ''; SF.side = ''; clearPreview(); return; }
  const sig = JSON.stringify([f.rel, f.size, f.mtime, f.deleted, f.there]);
  if (sig === SF.side) return;
  SF.side = sig;
  $('#sideName').textContent = f.name;
  $('#sideName').title = f.rel;
  $('#sideFacts').textContent = `${fmtBytes(f.size)} · ${f.deleted ? 'deleted' : 'changed'} ${fmtDate(f.mtime)}`;
  $('#sideActions').replaceChildren(...(f.deleted
    ? [el('button', { class: 'btn primary', onclick: () => bringBack(f) }, ic('history'), 'Restore')]
    : [el('button', { class: 'btn ghost', onclick: () => run(api.invoke('shared:open', f.rel)) }, ic('external'), 'Open'),
      el('button', { class: 'btn ghost', onclick: () => run(api.invoke('shared:reveal', f.rel)) }, ic('folder'), ownWords('In Explorer'))]));
  showPreview(f, null);
  loadVersions(f);
}

/** version: an older copy on this computer, or null for the file as it is now. */
async function showPreview(f, version) {
  const sig = SF.side;
  const box = $('#sidePreview');
  clearPreview();
  $$('#sideVersions .ver').forEach((n) => n.classList.toggle('shown', n.dataset.version === (version || '')));
  const nothing = (text) => box.replaceChildren(el('div', { class: 'no-preview' }, ic(fileIcon(f.name)), el('span', { text })));
  if (f.there && !version) return nothing(`The last copy is on ${peerLabel()}'s computer`);
  const p = await api.invoke('shared:preview', f.rel, version).catch(() => null);
  if (sig !== SF.side) return;
  if (!p) return nothing('Can\'t show this file right now');
  if (!p.kind) return nothing('No preview for this kind of file');
  let node;
  if (p.kind === 'picture') {
    node = el('img', { src: p.url, alt: f.name, draggable: 'false' });
    node.addEventListener('error', () => { if (node.isConnected) nothing('This picture can\'t be shown'); });
    node.addEventListener('load', () => { if (node.naturalWidth * node.naturalHeight > PIC_PIXELS) nothing('This picture is too big to show here'); });
  } else if (p.kind === 'video' || p.kind === 'sound') {
    node = el(p.kind === 'video' ? 'video' : 'audio', { src: p.url, controls: true, preload: 'metadata', controlslist: 'nodownload noremoteplayback', disablepictureinpicture: true });
    node.addEventListener('error', () => { if (node.isConnected) nothing('This file can\'t be played here'); });
  } else if (p.kind === 'pdf') {
    node = el('iframe', { src: `${p.url}#toolbar=0&navpanes=0&view=FitH`, title: f.name });
  } else {
    node = el('pre', { class: fileIcon(f.name) === 'code' && !/\.md$/i.test(f.name) ? 'code' : '', tabindex: '0' }, p.text || 'This file is empty.', p.cut ? el('div', { class: 'hint', text: 'Only the beginning is shown.' }) : null);
  }
  box.replaceChildren(node);
}

async function loadVersions(f) {
  const sig = SF.side;
  const box = $('#sideVersions');
  box.replaceChildren();
  const list = await api.invoke('shared:versions', f.rel).catch(() => []);
  if (sig !== SF.side) return;
  const row = (v, title, sub) => el('div', { class: `ver${v && v.there ? '' : ' can'}`, 'data-version': v ? v.version : '', onclick: v && v.there ? null : () => showPreview(f, v ? v.version : null), title: v && v.there ? `This copy is on ${peerLabel()}'s computer` : 'Show this version' },
    el('div', { class: 'ver-text' }, el('div', { text: title }), el('div', { class: 'fc-sub', text: sub })),
    v ? el('button', { class: 'icon-btn sm', title: 'Restore this version', html: icon('history'), onclick: async (e) => {
      e.stopPropagation();
      if (await run(api.invoke('shared:restore', f.rel, v.version, v.there).then(() => true), `Restored the version of ${fmtDate(v.savedAt)}`)) loadShared();
    } }) : null);
  const now = f.deleted ? [] : [row(null, 'Now', fmtBytes(f.size))];
  box.replaceChildren(...now, ...list.map((v) => row(v, fmtDate(v.savedAt), `${fmtBytes(v.size)}${v.there ? ` · on ${peerLabel()}'s computer` : ''}`)));
  if (now[0]) now[0].classList.add('shown');
  $('#sideNote').textContent = list.length ? 'Kept for 30 days, then one a week for a year.' : 'No older versions yet.';
}

// ---------- controls ----------

let sharedSearchTimer = null;
$('#sharedSearch').addEventListener('input', () => {
  clearTimeout(sharedSearchTimer);
  sharedSearchTimer = setTimeout(() => { SF.q = $('#sharedSearch').value.trim(); loadShared(); }, 180);
});
$('#showDeleted').addEventListener('change', (e) => { SF.deleted = e.target.checked; loadShared(); });
$('#sideClose').addEventListener('click', () => selectShared(''));
$('#btnUploadFiles').addEventListener('click', () => run(api.invoke('shared:upload', S.cwd, [], false)).then((ok) => ok && loadShared()));
$('#btnUploadFolder').addEventListener('click', () => run(api.invoke('shared:upload', S.cwd, [], true)).then((ok) => ok && loadShared()));
$('#btnOpenRoot').addEventListener('click', () => run(api.invoke('shared:reveal', S.cwd)));
$('#btnNewFolder').addEventListener('click', async () => {
  const name = await promptText('New folder', 'It appears on both computers.', 'New folder');
  if (name) { await run(api.invoke('shared:mkdir', S.cwd, name)); loadShared(); }
});

// Ctrl+F searches; arrows walk through the files, Enter opens, Delete deletes, Escape steps back.
document.addEventListener('keydown', (e) => {
  if (S.view !== 'shared' || $$('.modal-backdrop').some((m) => !m.hidden)) return;
  const box = $('#sharedSearch');
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); box.focus(); box.select(); return; }
  const inSearch = e.target === box;
  if (e.key === 'Escape') {
    if (SF.sel) selectShared('');
    else if (SF.q) { box.value = ''; SF.q = ''; loadShared(); }
    box.blur();
    return;
  }
  if (e.ctrlKey || e.altKey || e.metaKey || (!inSearch && e.target.closest('input, textarea, video, audio, pre, button'))) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const files = SF.list.filter((f) => !f.dir && !f.incoming);
    if (!files.length) return;
    const at = files.findIndex((f) => f.rel === SF.sel);
    const next = files[at < 0 ? 0 : Math.max(0, Math.min(files.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
    box.blur();
    selectShared(next.rel);
    SF.rows.get(next.rel).node.scrollIntoView({ block: 'nearest' });
    return;
  }
  const f = !inSearch && SF.list.find((x) => x.rel === SF.sel);
  if (!f || f.deleted) return;
  if (e.key === 'Enter') run(api.invoke('shared:open', f.rel));
  else if (e.key === 'Delete') confirmDelete(f);
});
