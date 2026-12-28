'use strict';
// How loud the other person is on this computer, and the glow around whoever is
// speaking. Voice and the sound of a shared screen each have a slider: in the
// glass card behind the name, and the screen's own one above the picture.

// ---------- how loud ----------
const VOL_MAX = 200;
const VOL_STEP = 5;
const volOf = (key) => Math.max(0, Math.min(VOL_MAX, S.config[key] ?? 100));

/** The voice comes first in a call. An older copy of Yinsi may send the screen's sound under another name. */
const isScreenSound = (a) => (!!a.fromStream && a.fromStream === call.remoteScreenId) || call.audioEls.indexOf(a) > 0;

/**
 * Up to 100% the sound's own volume does it. Above that it goes through an
 * amplifier, with a limiter so loud moments don't crackle.
 */
function applyVolumes() {
  let loud = false;
  for (const a of call.audioEls) {
    const v = volOf(isScreenSound(a) ? 'volScreen' : 'volVoice') / 100;
    if (v > 1 && !a.amp) {
      if (!call.ampCtx) { call.ampCtx = new AudioContext(); applySpeaker(call.ampCtx); }
      const limit = call.ampCtx.createDynamicsCompressor();
      Object.entries({ threshold: -3, knee: 0, ratio: 20, attack: 0.003, release: 0.1 }).forEach(([k, x]) => { limit[k].value = x; });
      a.amp = call.ampCtx.createGain();
      call.ampCtx.createMediaStreamSource(a.srcObject).connect(a.amp).connect(limit).connect(call.ampCtx.destination);
    }
    if (a.amp) a.amp.gain.value = v > 1 ? v : 0;
    a.muted = v > 1; // still playing: Chromium only feeds the amplifier while it is
    a.volume = Math.min(1, v);
    loud = loud || v > 1;
  }
  if (call.ampCtx) (loud ? call.ampCtx.resume() : call.ampCtx.suspend()).catch(() => {}); // costs nothing while nobody needs it
}

const volDraws = []; // every slider on the page: they follow each other
function drawVolumes() {
  volDraws.forEach((draw) => draw());
  const off = !volOf('volVoice');
  $('#cbVol').innerHTML = icon(off ? 'speakerOff' : 'speaker');
  $('#cbVol').classList.toggle('off', off);
  $('#cbWho').title = off ? `You turned ${peerLabel()}'s voice off here` : 'Volume';
}

const volBefore = {}; // where a sound was before it was turned off
function setVolume(key, v, save) {
  S.config[key] = v;
  if (v) volBefore[key] = v;
  applyVolumes();
  drawVolumes();
  if (save) run(api.invoke('config:update', { [key]: v }));
}

/** A slider with its on/off button. small: in one line, above the shared screen. */
function volSlider(key, label, small) {
  const pct = el('b', { class: 'vol-pct' });
  const range = el('input', { type: 'range', min: 0, max: VOL_MAX, step: VOL_STEP, 'aria-label': label });
  const toggle = el('button', { class: 'icon-btn sm' });
  volDraws.push(() => {
    const v = volOf(key);
    range.value = v;
    range.style.setProperty('--at', `${(v / VOL_MAX) * 100}%`);
    pct.textContent = v ? `${v}%` : 'Off';
    toggle.innerHTML = icon(v ? 'speaker' : 'speakerOff');
    toggle.classList.toggle('off', !v);
    toggle.title = v ? 'Turn off for you' : 'Turn on';
  });
  range.title = 'Double-click for 100%';
  range.addEventListener('input', () => setVolume(key, Number(range.value), false));
  range.addEventListener('change', () => setVolume(key, Number(range.value), true));
  range.addEventListener('dblclick', () => setVolume(key, 100, true));
  toggle.addEventListener('click', () => setVolume(key, volOf(key) ? 0 : volBefore[key] || 100, true));
  if (small) return [toggle, range, pct];
  return el('div', { class: 'vol-row' }, toggle, el('div', { class: 'vol-mid' }, el('div', { class: 'vol-top' }, el('span', { text: label }), pct), range));
}

// The card behind the name.
const volCard = $('#volCard');
volCard.append(
  el('div', { class: 'vol-title', id: 'volTitle' }),
  volSlider('volVoice', 'Voice'),
  volSlider('volScreen', 'Shared screen sound'),
  el('p', { class: 'hint', text: 'Only changes what you hear. Above 100% makes a quiet sound louder.' }),
);
const closeVolumes = () => { volCard.hidden = true; };
function openVolumes(anchor) {
  if (!volCard.hidden) return closeVolumes();
  if (!S.config.peerFingerprint) return show('settings'); // nobody to hear yet
  $('#volTitle').textContent = peerLabel();
  drawVolumes();
  volCard.hidden = false;
  const top = anchor.getBoundingClientRect().top;
  volCard.style.left = `${$('.sidebar').getBoundingClientRect().right + 10}px`;
  volCard.style.top = `${Math.max(56, Math.min(top, innerHeight - volCard.offsetHeight - 22))}px`;
}
$('#cbWho').addEventListener('click', () => openVolumes($('#callbar')));
$('.peer-card').addEventListener('click', () => (S.config.peerFingerprint ? openVolumes($('.peer-card')) : openPairing()));
for (const s of ['#callbar', '.peer-card']) $(s).addEventListener('contextmenu', (e) => { e.preventDefault(); closeVolumes(); openVolumes($(s)); });
document.addEventListener('mousedown', (e) => { if (!volCard.hidden && !volCard.contains(e.target) && !e.target.closest('#cbWho, .peer-card')) closeVolumes(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !volCard.hidden) { e.stopPropagation(); closeVolumes(); } }, true);
window.addEventListener('resize', closeVolumes);

// Above the shared screen, so it is there in full screen too.
$('#stageVol').append(...volSlider('volScreen', 'Shared screen sound', true));
function renderStageVol() {
  // An older copy of Yinsi doesn't say whether its screen comes with sound.
  const sound = call.remoteSound ?? call.audioEls.some(isScreenSound);
  $('#stageVol').hidden = !call.remoteSharing || !sound;
  $('#stageMute').hidden = !call.remoteSharing || call.remoteSound !== false;
  drawVolumes();
}

// ---------- who is speaking ----------
const SPEAKS_AT = 0.015; // how loud counts as speaking (0 to 1)
const SPEAKS_ON = 450; // the glow stays through the gaps between words
// On or off, never following the loudness: without the graphics card every change
// redraws the glass around it, and that halved the frame rate of a shared screen.
const glow = { timer: null, busy: false, heardAt: 0, me: 0, peer: 0 };

function drawGlow(who, level) {
  const now = Date.now();
  if (level > SPEAKS_AT) glow[who] = now;
  const on = now - glow[who] < SPEAKS_ON;
  const nodes = who === 'me' ? [$('#cbMute'), $('#tileSelf').closest('.tile')] : [$('#cbAvatar'), $('#peerAvatar'), $('#tilePeerCam').closest('.tile')];
  for (const n of nodes) n.classList.toggle('speaking', on);
}

/** The voice that arrives, before your volume: it glows too when you have turned it off. */
function peerLevel() {
  const voice = call.audioEls.find((a) => !isScreenSound(a));
  const src = voice && voice.receiver.getSynchronizationSources()[0];
  if (!src || call.peerMuted || src.timestamp === glow.heardAt) return 0; // nothing new came in
  glow.heardAt = src.timestamp;
  return src.audioLevel || 0;
}

async function myLevel() {
  if (call.muted || !call.micSender) return 0;
  let level = 0;
  (await call.micSender.getStats()).forEach((r) => { if (r.type === 'media-source') level = r.audioLevel || 0; });
  return level;
}

function watchVoices(on) {
  clearInterval(glow.timer);
  glow.me = glow.peer = 0;
  drawGlow('me', 0);
  drawGlow('peer', 0);
  if (!on) return;
  glow.timer = setInterval(async () => {
    if (document.hidden || glow.busy) return;
    glow.busy = true;
    try {
      drawGlow('peer', peerLevel());
      drawGlow('me', await myLevel());
    } catch {} finally { glow.busy = false; }
  }, 120);
}
