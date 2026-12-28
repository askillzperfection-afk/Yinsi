'use strict';
// The other person's screen in a small window of its own, on top of whatever else
// you're doing. Like the preview of your own screen it is a blank window that
// this page fills in, with the same video stream. The main program gives it its
// shape and makes it see-through (main.js).

const POP_SEE_MIN = 40; // fainter than this and the window is hard to find again
const pop = { win: null, video: null, note: null, draws: [], shape: 0, see: 100 };

function popOut() {
  if (pop.win) return pop.win.focus();
  if (!call.remoteSharing) return;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  const w = floatWindow('yinsi-popout', 'Yinsi shared screen', 'po', `
    <video autoplay muted playsinline></video>
    <div class="po-note" hidden></div>
    <div class="po-bar po-top"><span class="po-name"></span><button class="icon-btn sm" data-act="back" title="Back into Yinsi">${icon('popIn')}</button><button class="icon-btn sm" data-act="close" title="Close (the call keeps going)">${icon('x')}</button></div>
    <div class="po-bar po-low"><div class="stage-vol"></div><span class="po-mute" hidden>${icon('speakerOff')}No sound</span><div class="stage-vol po-see" title="How see-through this window is">${icon('seeThrough')}<input type="range" min="${POP_SEE_MIN}" max="100" step="5" aria-label="How see-through this window is"><b class="vol-pct"></b></div></div>`);
  if (!w) return;
  const d = w.document;
  const at = (sel) => d.querySelector(sel);
  const before = volDraws.length;
  at('.stage-vol').append(...volSlider('volScreen', 'Shared screen sound', true));
  Object.assign(pop, { win: w, video: at('video'), note: at('.po-note'), draws: volDraws.slice(before), shape: 0 });
  at('.po-name').textContent = peerLabel();
  at('[data-act=back]').addEventListener('click', () => popIn(true));
  at('[data-act=close]').addEventListener('click', () => popIn(false));
  for (const e of ['loadedmetadata', 'resize']) pop.video.addEventListener(e, shapePop);

  const see = at('.po-see input');
  const fade = () => {
    pop.see = Number(see.value);
    see.style.setProperty('--at', `${((pop.see - POP_SEE_MIN) / (100 - POP_SEE_MIN)) * 100}%`);
    at('.po-see .vol-pct').textContent = `${pop.see}%`;
    api.invoke('pop:look', { see: pop.see / 100 }).catch(() => {});
  };
  see.value = pop.see;
  see.addEventListener('input', fade);
  fade();

  // Drag it by the picture. A real title bar area would swallow the mouse, and the controls would never show.
  d.body.addEventListener('pointerdown', (e) => {
    if (e.button || e.target.closest('button, input')) return;
    const move = (m) => api.invoke('pop:move', { x: m.screenX - e.screenX, y: m.screenY - e.screenY }).catch(() => {});
    api.invoke('pop:move', null).catch(() => {}); // from where it is now
    d.body.setPointerCapture(e.pointerId);
    d.body.addEventListener('pointermove', move);
    d.body.addEventListener('lostpointercapture', () => d.body.removeEventListener('pointermove', move), { once: true });
  });
  w.addEventListener('pagehide', () => { if (pop.win === w) popIn(false); }); // closed some other way
  call.stageHidden = true;
  renderStage();
  renderCall();
}

/** Close the small window. show: put the screen back into Yinsi, and bring Yinsi forward. */
function popIn(show) {
  const w = pop.win;
  if (!w) return;
  for (const x of pop.draws) volDraws.splice(volDraws.indexOf(x), 1);
  Object.assign(pop, { win: null, video: null, note: null, draws: [] });
  if (!w.closed) w.close();
  call.stageHidden = !show;
  renderStage();
  renderCall();
  if (show) api.invoke('pop:back').catch(() => {});
}

/** The window takes the shape of the screen in it, so there are no black bars. */
function shapePop() {
  const { videoWidth: w, videoHeight: h } = pop.video || {};
  if (!w || !h || Math.abs(w / h - pop.shape) < 0.01) return;
  pop.shape = w / h;
  api.invoke('pop:look', { shape: pop.shape }).catch(() => {});
}

function renderPop() {
  $('#btnStagePop').hidden = !call.remoteSharing;
  if (!pop.win) return;
  if (!call.remoteSharing) return popIn(false);
  const stream = remoteVideo('screen');
  if (pop.video.srcObject !== stream) { pop.video.srcObject = stream; pop.video.play().catch(() => {}); }
  pop.note.hidden = !call.remotePaused;
  pop.note.textContent = `${peerLabel()} paused their screen share`;
  const silent = $('#stageVol').hidden;
  pop.win.document.querySelector('.stage-vol').hidden = silent;
  pop.win.document.querySelector('.po-mute').hidden = !silent;
}
$('#btnStagePop').addEventListener('click', popOut);
