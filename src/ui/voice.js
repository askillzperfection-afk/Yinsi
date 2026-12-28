'use strict';
// Voice messages: recording one in the message box, and playing them.

const VOICE_LONGEST = 5 * 60_000;
const VOICE_BARS = 48;
const rec = { state: 'idle', mic: null, recorder: null, chunks: [], levels: [], startedAt: 0, ms: 0, blob: null, timer: null, audio: null };

const fmtClock = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

/** The loudness over time as bars from 0 to 31. */
function voicePeaks(levels, bars = VOICE_BARS) {
  if (!levels.length) return [];
  const top = Math.max(0.02, ...levels); // a silent recording stays flat
  return Array.from({ length: bars }, (_, i) => {
    const from = Math.floor((i * levels.length) / bars);
    const part = levels.slice(from, Math.max(from + 1, Math.floor(((i + 1) * levels.length) / bars)));
    return Math.round(31 * Math.sqrt(Math.max(...part) / top));
  });
}
const barsOf = (peaks) => peaks.map((p) => el('i', { style: `height:${12 + Math.round((p / 31) * 88)}%` }));

// ---------- recording ----------

async function startVoice() {
  if (rec.state !== 'idle') return;
  if (!S.config.peerFingerprint) { toast('Connect with someone first.', 'warn'); return; }
  if (S.status.connected && !peerHas('voice-notes')) { toast(`${peerLabel()}'s copy of Yinsi can't play voice messages yet.`, 'warn'); return; }
  stopVoicePlay();
  rec.state = 'starting';
  let mic;
  try { mic = await getMic(); } catch (e) { rec.state = 'idle'; if (!e.refused) toast('No microphone found.', 'warn'); return; }
  if (rec.state !== 'starting') { mic.getTracks().forEach((t) => t.stop()); return; }
  Object.assign(rec, { state: 'recording', mic, chunks: [], levels: [], blob: null, startedAt: performance.now(), ms: 0 });
  rec.audio = new AudioContext();
  const ear = rec.audio.createAnalyser();
  ear.fftSize = 2048;
  rec.audio.createMediaStreamSource(mic).connect(ear);
  const wave = new Float32Array(ear.fftSize);
  rec.recorder = new MediaRecorder(mic, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 32000 });
  rec.recorder.ondataavailable = (e) => { if (e.data.size) rec.chunks.push(e.data); };
  rec.recorder.start(1000);
  mic.getTracks()[0].onended = () => { if (rec.state === 'recording') stopVoice(); }; // unplugged
  rec.timer = setInterval(() => {
    ear.getFloatTimeDomainData(wave);
    rec.levels.push(Math.sqrt(wave.reduce((sum, x) => sum + x * x, 0) / wave.length));
    if (performance.now() - rec.startedAt >= VOICE_LONGEST) stopVoice();
    else renderVoiceBar();
  }, 60);
  renderVoiceBar();
}

/** Stop recording and keep it for listening, sending or discarding. */
async function stopVoice() {
  if (rec.state !== 'recording') return;
  rec.state = 'stopping';
  rec.ms = Math.min(VOICE_LONGEST, performance.now() - rec.startedAt);
  clearInterval(rec.timer);
  await new Promise((done) => {
    if (rec.recorder.state === 'inactive') { done(); return; }
    rec.recorder.onstop = done;
    rec.recorder.stop();
  });
  releaseMic();
  if (rec.state !== 'stopping') return; // discarded meanwhile
  rec.blob = new Blob(rec.chunks, { type: 'audio/webm' });
  rec.state = 'review';
  renderVoiceBar();
}

function releaseMic() {
  if (rec.mic) rec.mic.getTracks().forEach((t) => t.stop());
  if (rec.audio) rec.audio.close().catch(() => {});
  rec.mic = null;
  rec.audio = null;
}

function discardVoice() {
  clearInterval(rec.timer);
  if (voicePlay.id === 'draft') stopVoicePlay();
  if (rec.recorder && rec.recorder.state !== 'inactive') rec.recorder.stop();
  releaseMic();
  Object.assign(rec, { state: 'idle', recorder: null, chunks: [], levels: [], blob: null });
  renderVoiceBar();
}

async function sendVoice(replyTo) {
  if (rec.state === 'recording') await stopVoice();
  if (rec.state !== 'review') return;
  const { blob, ms, levels } = rec;
  discardVoice();
  if (ms < 500) { toast('That was too short to send.'); return; }
  await run(api.invoke('chat:sendVoice', new Uint8Array(await blob.arrayBuffer()), ms, voicePeaks(levels), replyTo ? { replyTo } : {}));
}

function renderVoiceBar() {
  const on = rec.state !== 'idle' && rec.state !== 'starting';
  $('#composer').classList.toggle('talking', on);
  $('#voiceBar').hidden = !on;
  updateSend();
  if (!on) return;
  const live = rec.state === 'recording';
  const playing = voicePlay.id === 'draft';
  const at = playing && voicePlay.audio ? voicePlay.audio.currentTime * 1000 : 0;
  $('#vbTime').textContent = fmtClock(live ? performance.now() - rec.startedAt : playing ? at : rec.ms);
  $('#vbDot').hidden = !live;
  $('#vbPlay').hidden = live;
  $('#vbStop').hidden = !live;
  $('#vbPlay').innerHTML = icon(playing && !voicePlay.audio?.paused ? 'pause' : 'play');
  const wave = $('#vbWave');
  if (live) {
    const top = Math.max(0.02, ...rec.levels);
    wave.replaceChildren(...barsOf(rec.levels.slice(-VOICE_BARS * 2).map((l) => 31 * Math.sqrt(l / top))));
  } else {
    if (wave.childElementCount !== VOICE_BARS) wave.replaceChildren(...barsOf(voicePeaks(rec.levels)));
    paintWave(wave, at / rec.ms);
  }
}

// ---------- playing ----------

const voicePlay = { id: null, audio: null, url: '', speed: 1, timer: null, ms: 0 };

function paintWave(wave, part) {
  const n = wave.childElementCount;
  [...wave.children].forEach((b, i) => b.classList.toggle('past', (i + 0.5) / n <= part));
}

function stopVoicePlay() {
  const was = voicePlay.id;
  clearInterval(voicePlay.timer);
  if (voicePlay.audio) voicePlay.audio.pause();
  if (voicePlay.url) URL.revokeObjectURL(voicePlay.url);
  Object.assign(voicePlay, { id: null, audio: null, url: '' });
  if (was) paintVoice(was);
}

/** Play or pause a voice message; part: where to start, 0 to 1. */
async function playVoice(id, part) {
  if (voicePlay.id === id && voicePlay.audio) {
    const a = voicePlay.audio;
    if (part != null) a.currentTime = part * (voicePlay.ms / 1000);
    if (part != null || a.paused) await a.play().catch(() => {}); else a.pause();
    paintVoice(id);
    return;
  }
  stopVoicePlay();
  voicePlay.id = id;
  const m = id === 'draft' ? rec : byId(id);
  const bytes = id === 'draft' ? rec.blob : await run(api.invoke('voice:data', id));
  if (voicePlay.id !== id) return;
  if (!bytes || !m) { voicePlay.id = null; toast('This recording is no longer here.'); return; }
  const url = URL.createObjectURL(new Blob([bytes], { type: 'audio/webm' }));
  const a = new Audio(url);
  Object.assign(voicePlay, { audio: a, url, ms: m.ms });
  applySpeaker(a);
  a.playbackRate = voicePlay.speed;
  a.onended = () => { if (voicePlay.audio === a) stopVoicePlay(); };
  a.onerror = () => { if (voicePlay.audio === a) { stopVoicePlay(); toast('This recording can\'t be played.', 'warn'); } };
  // A recording made live doesn't say how long it is; going to its end once
  // makes the browser find out, so jumping around in it works.
  await new Promise((done) => {
    const ready = () => { if (Number.isFinite(a.duration)) done(); else { a.ondurationchange = () => { if (Number.isFinite(a.duration)) done(); }; a.currentTime = 1e7; } };
    if (a.readyState >= 1) ready(); else a.onloadedmetadata = ready;
    setTimeout(done, 1500);
  });
  if (voicePlay.audio !== a) return;
  a.currentTime = part ? part * (m.ms / 1000) : 0;
  await a.play().catch(() => {});
  voicePlay.timer = setInterval(() => paintVoice(id), 80);
  paintVoice(id);
}

function paintVoice(id) {
  if (id === 'draft') { renderVoiceBar(); return; }
  const m = byId(id);
  if (voicePlay.id === id && (!m || m.deleted)) { stopVoicePlay(); return; }
  const node = msgEls.get(id);
  if (!node || !node.querySelector('.voice')) return;
  const on = voicePlay.id === id && voicePlay.audio;
  const at = on ? voicePlay.audio.currentTime * 1000 : 0;
  $('.v-play', node).innerHTML = icon(on && !voicePlay.audio.paused ? 'pause' : 'play');
  $('.v-time', node).textContent = fmtClock(on ? at : m.ms);
  $('.v-speed', node).hidden = !on;
  $('.v-speed', node).textContent = `${voicePlay.speed}×`;
  paintWave($('.v-wave', node), on ? at / m.ms : 0);
}

function voiceCard(m) {
  const wave = el('div', {
    class: 'v-wave', title: 'Click to jump',
    onclick: (e) => { const r = wave.getBoundingClientRect(); playVoice(m.id, Math.max(0, Math.min(0.99, (e.clientX - r.left) / r.width))); },
  }, barsOf(m.peaks && m.peaks.length ? m.peaks : Array(VOICE_BARS).fill(4)));
  const speed = el('button', {
    class: 'v-speed', title: 'Speed',
    onclick: () => {
      voicePlay.speed = { 1: 1.5, 1.5: 2, 2: 1 }[voicePlay.speed];
      if (voicePlay.audio) voicePlay.audio.playbackRate = voicePlay.speed;
      paintVoice(m.id);
    },
  });
  const on = voicePlay.id === m.id && voicePlay.audio;
  speed.hidden = !on;
  speed.textContent = `${voicePlay.speed}×`;
  if (on) paintWave(wave, (voicePlay.audio.currentTime * 1000) / m.ms);
  return el('div', { class: 'voice' },
    el('button', { class: 'v-play', title: 'Play', html: icon(on && !voicePlay.audio.paused ? 'pause' : 'play'), onclick: () => playVoice(m.id) }),
    wave, el('span', { class: 'v-time', text: fmtClock(on ? voicePlay.audio.currentTime * 1000 : m.ms) }), speed);
}

function setupVoice() {
  $('#vbTrash').addEventListener('click', () => { discardVoice(); $('#input').focus(); });
  $('#vbStop').addEventListener('click', stopVoice);
  $('#vbPlay').addEventListener('click', () => playVoice('draft'));
  $('#vbWave').addEventListener('click', (e) => {
    if (rec.state !== 'review') return;
    const r = e.currentTarget.getBoundingClientRect();
    playVoice('draft', Math.max(0, Math.min(0.99, (e.clientX - r.left) / r.width)));
  });
}
