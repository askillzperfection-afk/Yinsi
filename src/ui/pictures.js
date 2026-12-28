'use strict';
// Pictures in the chat, and pasting them (or copied files) into the message box.
// Pictures are decoded here, in the page's sandbox, and shown scaled down.

const IMAGE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const PIC_KEEP = 200; // scaled-down pictures kept in memory
const PIC_PIXELS = 80e6; // more than this isn't shown, only listed as a file
const isPic = (m) => IMAGE.test(m.name || '');
const pictures = new Map(); // path -> 'loading' | null (can't be shown) | { url, w, h }

async function loadPicture(p) {
  const bytes = await api.invoke('picture:data', p);
  if (!bytes) return null;
  const ext = p.split('.').pop().toLowerCase();
  const url = URL.createObjectURL(new Blob([bytes], { type: `image/${ext === 'jpg' ? 'jpeg' : ext}` }));
  const img = new Image();
  await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = url; }).catch(() => {});
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (!w || w * h > PIC_PIXELS) { URL.revokeObjectURL(url); return null; }
  if (ext === 'gif' && bytes.length < 8e6 && w * h < 4e6) return { url, w, h }; // may be moving
  const scale = Math.min(1, 1000 / w, 760 / h); // twice what is shown, for sharp screens
  const size = [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))];
  const small = await createImageBitmap(img, { resizeWidth: size[0], resizeHeight: size[1], resizeQuality: 'high' });
  URL.revokeObjectURL(url);
  const canvas = new OffscreenCanvas(...size);
  canvas.getContext('2d').drawImage(small, 0, 0);
  small.close();
  return { url: URL.createObjectURL(await canvas.convertToBlob({ type: 'image/webp', quality: 0.92 })), w, h };
}

/** The picture of a file message, or null while it loads or if there is none. */
function chatPicture(m, p) {
  if (!p || !IMAGE.test(m.name)) return null;
  const known = pictures.get(p);
  if (known !== undefined) return known === 'loading' ? null : known;
  pictures.set(p, 'loading');
  loadPicture(p).catch(() => null).then((pic) => {
    pictures.set(p, pic);
    if (pictures.size > PIC_KEEP) {
      const shown = new Set([...$$('#messages img.pic')].map((i) => i.src));
      for (const [path, old] of pictures) {
        if (pictures.size <= PIC_KEEP) break;
        if (old === 'loading' || (old && shown.has(old.url))) continue;
        if (old) URL.revokeObjectURL(old.url);
        pictures.delete(path);
      }
    }
    const cur = pic && byId(m.id);
    if (!cur) return;
    const near = chatNearEnd();
    upsertMsg(cur);
    if (near) scrollChat(true);
  });
  return null;
}

function pictureView(m, p, pic) {
  const scale = Math.min(1, 440 / pic.w, 340 / pic.h);
  return el('img', {
    class: 'pic', src: pic.url, alt: m.name, title: `${m.name} · ${fmtBytes(m.size)}`, draggable: 'false',
    width: Math.max(48, Math.round(pic.w * scale)), height: Math.max(32, Math.round(pic.h * scale)),
    onclick: () => run(api.invoke('path:open', p)),
  });
}

// ---------- pasted pictures and files, waiting to be sent ----------

let attached = []; // { name, blob, ext } for a picture, { name, path } for a file; url: a preview

function renderAttached() {
  const strip = $('#attachStrip');
  strip.hidden = !attached.length;
  strip.replaceChildren(...attached.map((a) => el('div', { class: `att${a.url ? '' : ' att-file'}`, title: a.name },
    a.url ? el('img', { src: a.url, alt: a.name, draggable: 'false' }) : [ic(fileIcon(a.name)), el('span', { text: a.name })],
    el('button', { type: 'button', class: 'att-x', title: 'Remove', html: icon('x'), onclick: () => { dropAttached(a); $('#input').focus(); } }))));
  updateSend();
}

function dropAttached(a) {
  for (const x of a ? [a] : attached) if (x.url) URL.revokeObjectURL(x.url);
  attached = a ? attached.filter((x) => x !== a) : [];
  renderAttached();
}

async function sendAttached() {
  const list = attached;
  attached = [];
  renderAttached();
  for (const a of list) {
    if (a.path) await run(api.invoke('chat:sendFiles', [a.path]));
    else await run(a.blob.arrayBuffer().then((b) => api.invoke('chat:sendPicture', new Uint8Array(b), a.ext)));
    if (a.url) URL.revokeObjectURL(a.url);
  }
}

function pasteInto(e) {
  const at = e.target;
  if (!chatSeen() || (S.view !== 'chat' && !(at.closest && at.closest('#view-chat'))) || (at !== $('#input') && at.closest && at.closest('input, textarea'))) return;
  const files = [...e.clipboardData.files];
  if (!files.length || rec.state !== 'idle') return;
  const fromDisk = files.map((f) => api.pathForFile(f));
  // Word and Excel put a picture of copied text next to the text: the text is what you meant.
  if (!fromDisk.some(Boolean) && e.clipboardData.getData('text/plain').trim()) return;
  e.preventDefault();
  files.forEach((f, i) => {
    const picture = /^image\/(png|jpeg|gif|webp|bmp)$/.exec(f.type);
    if (!fromDisk[i] && !picture) return;
    attached.push({
      name: fromDisk[i] ? f.name : 'Pasted picture', path: fromDisk[i], blob: f, ext: picture ? picture[1].replace('jpeg', 'jpg') : '',
      url: picture && f.size < 40e6 ? URL.createObjectURL(f) : '',
    });
  });
  if (attached.length > 20) { attached.splice(20).forEach((a) => a.url && URL.revokeObjectURL(a.url)); toast('Twenty at a time is the most.'); }
  renderAttached();
  $('#input').focus();
}

function setupPictures() { document.addEventListener('paste', pasteInto); }
