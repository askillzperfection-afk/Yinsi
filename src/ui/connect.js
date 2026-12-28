'use strict';
// The screen for connecting with someone: make an invite or paste one, then
// compare the number. One page of it shows at a time. At the first start it is a
// guide in four steps: after your name and your person come your AI and hello.

const CN = { page: '', then: null, other: '', hint: null, guide: false, asked: false };
const doorOpen = () => (AI.state ? AI.state.status.enabled : S.config.agentsEnabled);
/** Does the page about your AI still have to come? Once it was there, it doesn't come by itself again. */
const aiNext = () => !S.config.guided && !doorOpen();
const connectOpen = () => !$('#connect').hidden;
const connected = () => S.status.connected && (S.status.peerFeatures || []).length > 0;

/** The four steps, with the one you are at. Only what is really done has a tick. */
function guideSteps(at) {
  const done = [!!S.config.name, !!S.config.peerFingerprint, doorOpen(), false];
  return el('ol', { class: 'cn-steps', 'aria-label': 'Steps' }, ...['Your name', 'Your person', 'Your AI', 'Say hello'].map((name, i) => {
    const tick = i !== at && done[i];
    return el('li', { class: i === at ? 'now' : tick ? 'done' : '', ...(i === at ? { 'aria-current': 'step' } : {}) }, el('em', {}, tick ? ic('check') : String(i + 1)), name);
  }));
}
function renderSteps() {
  $$('#connect .cn-steps').forEach((x) => x.remove());
  const at = { choose: 1, folder: 1, wait: 1, check: 1, ai: 2, hello: 3 }[CN.page];
  if (CN.guide && at) $(`#connect [data-page=${CN.page}]`).prepend(guideSteps(at));
}

function connectPage(page) {
  CN.page = page;
  if (page === 'check') CN.asked = true;
  $$('#connect > section').forEach((s) => { s.hidden = s.dataset.page !== page; });
  clearTimeout(CN.hint);
  $('#cnSlow').hidden = true;
  if (page === 'wait') CN.hint = setTimeout(() => { $('#cnSlow').hidden = false; }, 30_000);
  $('#connect').scrollTop = 0;
  renderConnectScreen();
  const first = { choose: '#cnPaste', folder: '#cnFolderGo', wait: '#cnLeave', check: '#cnLater', different: '#cnAgain', ai: '#cnAdd', hello: '#cnJoinCopy' }[page];
  if (!S.config.invite || page !== 'choose') $(first).focus({ preventScroll: true });
}

function openPairing(page = 'choose') {
  if (S.view === 'app') show('workshop'); // an app would cover it
  $('#cnPaste').value = '';
  $('#cnErr').textContent = '';
  CN.guide = page === 'ai' || aiNext();
  CN.asked = false;
  $('#connect').hidden = false;
  if (page === 'ai') aiPage(); else connectPage(page);
}
function closePairing() {
  clearTimeout(CN.hint);
  $('#connect').hidden = true;
  CN.page = '';
}
/** The part about the other person is over: on to your AI, or out of here. */
function goOn(view) {
  if (aiNext()) { CN.guide = true; aiPage(); return; }
  closePairing();
  if (view) show(view);
}

const untilText = (ts) => {
  const d = new Date(ts);
  const day = d.toDateString() === new Date().toDateString() ? 'today' : 'tomorrow';
  return `${day} at ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
};
const twoGroups = (n) => [n.slice(0, 3), n.slice(3)].map((x) => el('span', { text: x }));

function renderConnectScreen() {
  const c = S.config;
  const out = c.invite;
  $('#cnNow').textContent = c.peerFingerprint && !c.joining ? `Now you're connected with ${peerLabel()}. Someone new takes their place.` : 'Someone you trust: you\'ll share a folder and see each other\'s internet address.';
  $('#cnMake').hidden = !!out;
  $('#cnOut').hidden = !out;
  if (out) $('#cnUntil').textContent = `Send it any way you like, and keep Yinsi open. It works once, until ${untilText(out.until)}.`;
  $('#cnWaitFor').textContent = S.status.peerName ? `Connecting to ${S.status.peerName}…` : 'Connecting…';
  const n = c.check && c.check.number;
  if (n) $('#cnNumber').replaceChildren(...twoGroups(n));
  $('#cnMe').textContent = initials(c.name);
  $('#cnThem').textContent = initials(S.status.peerName);
  $('#cnWho').textContent = `You're connected to ${peerLabel()}`;
  $('#cnAsk').textContent = `Does ${peerLabel()} see the same number? Ask on a call, or in a different app than you used for the invite.`;
  $('#cnSkip').textContent = out && aiNext() ? 'Go on meanwhile' : 'Later';
  $('#cnAiSub').textContent = `Yinsi adds itself to the AI you work with. ${S.status.peerName || 'The other person'} does the same on their computer.`;
  renderSteps();
  renderHello();
  renderCheckPrompt();
}

/** Outside this screen: a line under their name, and the number in Settings. */
function renderCheckPrompt() {
  const { check, peerFingerprint } = S.config;
  const open = !!(check && check.number && !check.checked);
  $('#peerCheck').hidden = !(open && S.status.connected);
  $('#numRow').hidden = !peerFingerprint;
  $('#numHint').textContent = !check || !check.number ? 'Once you\'re connected, you both see a number here. If it\'s the same, nobody is in between.'
    : check.checked ? `You compared this number on ${new Date(check.checked).toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' })}. It was the same.`
      : 'Not compared yet. Ask on a call, or in a different app than you used for the invite: if you both see this number, nobody is in between.';
  $('#numValue').replaceChildren(...(check && check.number ? twoGroups(check.number) : []));
  $('#numValue').hidden = !(check && check.number);
  $('#btnCompare').hidden = !open;
}

/** Someone came, or the number is there: go on to the page that fits. */
function connectMoved() {
  if (!S.version) return;
  if (connectOpen() && CN.page === 'wait' && connected()) {
    if (S.config.check && S.config.check.checked) { goOn('ai'); toast(`Connected to ${peerLabel()}`); }
    else if (S.config.check && S.config.check.number) connectPage('check');
    else if (!S.status.peerFeatures.includes('check')) goOn('ai');
  }
  renderConnectScreen();
}

function takeConfig(c) {
  if (!S.version) return; // still opening: all of it is asked for then
  const was = S.config;
  S.config = { ...S.config, ...c };
  if (c.sharedRoot !== was.sharedRoot) { S.cwd = ''; SF.sel = ''; }
  if (c.peerFingerprint !== was.peerFingerprint || c.sharedRoot !== was.sharedRoot) { renderSettings(); renderStatus(); }
  if (connectOpen() && CN.page === 'choose' && was.invite && !c.invite && c.peerFingerprint && c.peerFingerprint !== was.peerFingerprint) connectPage('wait');
  connectMoved();
}
api.on('status', connectMoved);
api.on('guest', (name) => { if (!['choose', 'wait'].includes(CN.page)) toast(`${name} accepted your invite. Compare the number when you can: it's under their name.`); });

const said = (e) => String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** Files from your time with someone else: does the new person get them? Then go on. */
function askConnectFolder(f, then) {
  if (!f || !f.files) return then({});
  const n = `${f.files.toLocaleString('en')} file${f.files === 1 ? '' : 's'}`;
  $('#cnFiles').textContent = `It has ${n} from your time with ${f.name || 'the last person'}. What does someone new get?`;
  $('#cnAllFiles').textContent = `They get ${f.files === 1 ? 'it' : `all ${n}`} (${fmtBytes(f.size)}), and what they change in them changes here too.`;
  CN.other = '';
  $('#cnOther').hidden = true;
  $('#cnFolder input[value=new]').checked = true;
  CN.then = then;
  connectPage('folder');
}

async function copyInvite() {
  await run(api.invoke('clipboard:write', S.config.invite.text), 'Invite copied. Send it to the person you want to connect with.');
}
$('#cnMake').addEventListener('click', async () => {
  const f = await run(api.invoke('pair:holds'));
  askConnectFolder(f, async (opts) => {
    const c = await run(api.invoke('pair:invite', opts));
    if (CN.page !== 'choose') connectPage('choose');
    if (!c) return;
    takeConfig(c);
    copyInvite();
  });
});
$('#cnCopy').addEventListener('click', copyInvite);
$('#cnWithdraw').addEventListener('click', async () => { const c = await run(api.invoke('pair:withdraw'), 'The invite doesn\'t work any more'); if (c) takeConfig(c); });

let pasteTurn = 0;
$('#cnPaste').addEventListener('input', async () => {
  const turn = ++pasteTurn;
  const text = $('#cnPaste').value;
  $('#cnErr').textContent = '';
  if (!text.trim()) return;
  await new Promise((r) => { setTimeout(r, 150); });
  if (turn !== pasteTurn) return;
  try {
    const look = await api.invoke('pair:look', text);
    if (turn !== pasteTurn || CN.page !== 'choose') return;
    askConnectFolder(look.folder, async (opts) => {
      const c = await run(api.invoke('pair:accept', text, opts));
      if (!c) { connectPage('choose'); return; }
      takeConfig(c);
      connectPage('wait');
      connectMoved();
    });
  } catch (e) { if (turn === pasteTurn) $('#cnErr').textContent = said(e); }
});

$('#cnPick').addEventListener('click', async () => {
  const p = await run(api.invoke('dialog:pickFolder', 'Choose the folder to share with the new person'));
  if (!p) return;
  CN.other = p;
  $('#cnOtherPath').textContent = `${p}. They get what is in it.`;
  $('#cnOther').hidden = false;
  $('#cnFolder input[value=other]').checked = true;
});
$('#cnFolderGo').addEventListener('click', () => {
  const how = $('#cnFolder input:checked').value;
  const { then } = CN;
  CN.then = null;
  if (then) then({ folder: how, root: how === 'other' ? CN.other : '' });
});
$('#cnFolderBack').addEventListener('click', () => { $('#cnPaste').value = ''; connectPage('choose'); });

$('#cnCancel').addEventListener('click', async () => {
  const c = await saveConfig({ peerFingerprint: '', peerAddress: '' });
  if (c) openPairing();
});
$('#cnSame').addEventListener('click', async () => {
  const c = await run(api.invoke('pair:compared', true));
  if (!c) return;
  takeConfig(c);
  goOn('ai');
  toast(`Good. Nobody is between you and ${peerLabel()}.`);
});
$('#cnDifferent').addEventListener('click', async () => {
  const c = await run(api.invoke('pair:compared', false));
  if (c) { takeConfig(c); connectPage('different'); }
});
$('#cnAgain').addEventListener('click', () => openPairing());
$('#cnClose').addEventListener('click', closePairing);
$('#cnSkip').addEventListener('click', () => { if (S.config.invite) goOn(); else closePairing(); });
for (const id of ['#cnLeave', '#cnLater']) $(id).addEventListener('click', () => goOn());
$('#cnCodes').addEventListener('click', () => { closePairing(); show('settings'); $('#setPeerFp').scrollIntoView({ block: 'center' }); $('#setPeerFp').focus({ preventScroll: true }); });
document.addEventListener('keydown', (e) => { 
  if (e.key !== 'Escape' || !connectOpen() || !$('#modalConnect').hidden) return; // the dialog on top closes first
  e.stopPropagation();
  if (CN.page === 'ai') leaveAi(); else if (CN.page === 'hello') leaveHello(); else closePairing();
}, true);

// Step 3: your AI.
let adding = false;
async function aiPage() {
  $('#cnAiErr').textContent = '';
  connectPage('ai');
  await listAis();
  if (CN.page === 'ai' && !$('#cnAdd').disabled && document.activeElement === document.body) $('#cnAdd').focus({ preventScroll: true });
}
const ticked = () => $$('#cnAis input:checked:not(:disabled)').map((x) => x.value);
function addText() {
  const t = ticked();
  $('#cnAdd').disabled = adding || !t.length;
  $('#cnAddText').textContent = adding ? 'Adding…' : t.length > 1 ? 'Add to both' : t.length ? `Add to ${AIS[t[0]]}` : 'Add';
}
/** The AIs on this computer. Those that are here are ticked, unless you took the tick away. */
async function listAis(tick = {}) {
  const c = await api.invoke('ai:setup').catch(() => null);
  if (!c || adding) return;
  $('#cnAis').replaceChildren(...Object.entries(AIS).map(([id, name]) => {
    const box = el('input', { type: 'checkbox', value: id });
    box.checked = c[id].canAdd ? tick[id] !== false : c[id].added;
    box.disabled = !c[id].canAdd;
    box.addEventListener('change', addText);
    return el('label', { class: 'ai-row' }, box, el('i', {}, ic('check')), el('span', {}, el('b', { text: name }), el('small', { text: c[id].added ? 'Already added' : aiSays(c[id]) })));
  }));
  if (!c.claude.found && !c.codex.found) $('#cnAiErr').textContent = 'If you have one of them somewhere else, set it up by hand.';
  addText();
}
const wasGuided = () => (S.config.guided ? null : saveConfig({ guided: true }));
async function helloPage() {
  await wasGuided();
  await loadAi();
  connectPage('hello');
}
/** Out of the guide. The number comes first, if nobody has shown it to you yet. */
function leaveGuide(view) {
  const { check } = S.config;
  if (!CN.asked && connected() && check && check.number && !check.checked) { connectPage('check'); return; }
  closePairing();
  show(view);
}
async function leaveAi() {
  await wasGuided();
  leaveGuide(S.view === 'ai' || S.config.peerFingerprint ? 'ai' : 'settings');
}
const leaveHello = () => leaveGuide('ai');
$('#cnAdd').addEventListener('click', async () => {
  const want = ticked();
  if (adding || !want.length) return;
  adding = true;
  addText();
  $('#cnAiErr').textContent = '';
  const was = doorOpen();
  const failed = [];
  const done = [];
  try {
    const st = await api.invoke('ai:config', { enabled: true });
    if (st.error) throw new Error(st.error);
    for (const id of want) {
      try { await api.invoke('ai:connect', id, $('#cnTalk').checked); done.push(id); } catch (e) { failed.push(said(e)); }
    }
  } catch (e) { failed.push(said(e)); }
  if (!was && !done.length) await api.invoke('ai:config', { enabled: false }).catch(() => {}); // nobody uses the door, so it closes again
  adding = false;
  if (!failed.length) { CN.added = done; addText(); if (CN.page === 'ai') await helloPage(); return; }
  await listAis(Object.fromEntries(Object.keys(AIS).map((id) => [id, want.includes(id) && !done.includes(id)]))); // what worked is said in the list; the rest can be tried again
  $('#cnAiErr').textContent = failed.join(' ');
});
$('#cnAiLater').addEventListener('click', leaveAi);
$('#cnByHand').addEventListener('click', async () => { $('#modalConnect .ai-more').open = true; await openConnect(); });
new MutationObserver(async () => { // that dialog closed: go on if the door is open now
  if (!$('#modalConnect').hidden || CN.page !== 'ai' || adding) return;
  await loadAi();
  if (doorOpen() && CN.page === 'ai') helloPage();
}).observe($('#modalConnect'), { attributes: true, attributeFilter: ['hidden'] });

// Step 4: hello. You see each AI come in.
function renderHello() {
  if (CN.page !== 'hello' || !AI.state) return;
  const { status: s, anywhere, peerAnywhere, paused, peerPaused } = AI.state;
  const words = { listening: 'Listening', thinking: 'Thinking', here: 'Here' };
  const them = peerLabel();
  const mine = s.enabled && !s.error && !!words[anywhere];
  const theirs = S.status.connected && !!words[peerAnywhere];
  const put = (id, on, state, err) => { $(id).className = `side${on ? '' : ' off'}${err ? ' err' : ''}`; $(`${id} small`).textContent = state; };
  put('#cnMine', mine, s.error || (paused ? 'Paused by you' : words[anywhere] || 'Waiting for it to join'), !!s.error);
  put('#cnTheirs', theirs, !S.config.peerFingerprint ? 'Nobody is connected yet' : !S.status.connected ? `${them} is offline` : peerPaused ? `Paused by ${them}` : words[peerAnywhere] || 'Waiting for it to join');
  $('#cnMine .orb i').textContent = initials(S.config.name);
  $('#cnTheirs .orb i').textContent = S.config.peerFingerprint ? initials(S.status.peerName) : '';
  $('#cnTheirs b').textContent = S.config.peerFingerprint ? `${them}'s AI` : 'Their AI';
  $('#cnBeam').classList.toggle('on', mine && theirs);
  $('#cnHi').textContent = mine && theirs ? 'They can talk now' : mine ? 'Your AI is here' : 'Say hello';
  $('#cnHiSub').textContent = mine && theirs ? `Your AI and ${them}'s have found each other. Follow along in the AI tab.`
    : mine ? 'As soon as the other one joins, they talk by themselves.' : `Start a new session in ${(CN.added || []).length ? CN.added.map((id) => AIS[id]).join(' or ') : 'your AI'} and paste this. You only do this once.`;
  $('#cnJoinText').textContent = JOIN_LINE;
  $('#cnJoin').hidden = mine;
  $('#cnWatch').hidden = !mine;
  $('#cnHiFoot').hidden = mine;
}
$('#cnJoinCopy').addEventListener('click', () => copyJoinLine());
for (const id of ['#cnWatch', '#cnHiLater']) $(id).addEventListener('click', leaveHello);

for (const id of ['#btnWelcome', '#btnInvite']) $(id).addEventListener('click', () => openPairing());
$('#btnCompare').addEventListener('click', () => openPairing('check'));
$('#peerCheck').addEventListener('click', (e) => { e.stopPropagation(); openPairing('check'); });
