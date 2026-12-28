'use strict';
// Message text: **bold**, *italic*, `code`, ``` blocks, lists and web links.
// Everything is built as page elements from plain text, never as HTML, so a
// message can't put anything else on the page.

const INLINE = new RegExp([
  '`[^`\\n]+`',
  '(?:https?:\\/\\/|www\\.)[^\\s<>"\'`]+',
  '\\*\\*(?=\\S)[^\\n]*?\\S\\*\\*',
  '(?<![\\w*])\\*(?=[^\\s*])[^*\\n]*?(?<=\\S)\\*(?![\\w*])',
].join('|'), 'gi');

/** A link without the punctuation that ends the sentence around it. */
function trimLink(text) {
  let t = text.replace(/[.,;:!?…*]+$/, '');
  for (const [open, close] of ['()', '[]', '{}']) {
    while (t.endsWith(close) && t.split(close).length > t.split(open).length) t = t.slice(0, -1).replace(/[.,;:!?…*]+$/, '');
  }
  return t;
}

function linkTo(text, q) {
  let u;
  try { u = new URL(/^www\./i.test(text) ? `https://${text}` : text); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
  return el('a', { class: 'link', href: u.href, title: `Open in your browser: ${u.href}`, draggable: 'false' }, marked(text, q));
}

function inlineText(text, q) {
  const out = [];
  let at = 0;
  const plain = (to) => { if (to > at) out.push(...marked(text.slice(at, to), q)); at = to; };
  for (const m of text.matchAll(INLINE)) {
    if (m.index < at) continue;
    const t = m[0];
    let node = null;
    let used = t.length;
    if (t[0] === '`') node = el('code', {}, marked(t.slice(1, -1), q));
    else if (t.startsWith('**')) node = el('b', {}, inlineText(t.slice(2, -2), q));
    else if (t[0] === '*') node = el('i', {}, inlineText(t.slice(1, -1), q));
    else { const l = trimLink(t); used = l.length; node = linkTo(l, q); }
    if (!node) continue;
    plain(m.index);
    out.push(node);
    at = m.index + used;
  }
  plain(text.length);
  return out;
}

const BULLET = /^\s*[-*•] +(?=\S)/;
const NUMBER = /^\s*(\d{1,3})[.)] +(?=\S)/;

function blockText(text, q) {
  const out = [];
  let lines = [];
  let list = null;
  const flush = () => { if (lines.length) out.push(el('div', { class: 'para' }, inlineText(lines.join('\n'), q))); lines = []; };
  for (const line of text.split('\n')) {
    const b = BULLET.exec(line);
    const n = b ? null : NUMBER.exec(line);
    if (!b && !n) { list = null; lines.push(line); continue; }
    const tag = b ? 'ul' : 'ol';
    if (!list || list.tagName.toLowerCase() !== tag) {
      flush();
      list = el(tag);
      if (n) list.start = Number(n[1]);
      out.push(list);
    }
    list.append(el('li', {}, inlineText(line.slice((b || n)[0].length), q)));
  }
  flush();
  return out;
}

function codeBlock(raw, q) {
  const m = /^([\w+#.-]{1,20})?[ \t]*\n/.exec(raw);
  const code = (m ? raw.slice(m[0].length) : raw).replace(/\s+$/, '');
  const copy = el('button', {
    class: 'code-copy', title: 'Copy code', html: icon('copy'),
    onclick: async () => {
      await run(api.invoke('clipboard:write', code));
      copy.innerHTML = icon('check');
      setTimeout(() => { copy.innerHTML = icon('copy'); }, 1200);
    },
  });
  return el('div', { class: 'code-block' },
    el('div', { class: 'code-head' }, el('span', { text: (m && m[1]) || 'code' }), copy),
    el('pre', {}, marked(code, q)));
}

/** A message as page elements. q: a search to highlight. */
function richText(text, q) {
  const parts = text.split('```');
  if (parts.length % 2 === 0) { // a block that never ends is just text
    const last = parts.pop();
    parts.push(`${parts.pop()}\`\`\`${last}`);
  }
  const out = [];
  parts.forEach((part, i) => {
    if (i % 2) out.push(codeBlock(part, q));
    else if (part.trim()) out.push(...blockText(part.replace(/^\n+|\s+$/g, ''), q));
  });
  return out;
}

/** The same without the marks, for quotes and one-line previews. */
function plainText(text) {
  return text.replace(/```(?:[\w+#.-]{1,20}(?=\n))?/g, ' ').replace(/\*\*(\S[^\n]*?\S|\S)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1');
}

// ---------- the bar that appears over selected text in the message box ----------

/** Put marks around the selection, or take them off again. Undo keeps working. */
function markSelection(box, kind) {
  let a = box.selectionStart;
  let b = box.selectionEnd;
  const v = box.value;
  const put = (from, to, text, sa, sb) => {
    box.focus();
    box.setSelectionRange(from, to);
    document.execCommand('insertText', false, text);
    box.setSelectionRange(sa, sb);
  };
  if (kind === 'list') {
    const from = v.lastIndexOf('\n', a - 1) + 1;
    const end = v.indexOf('\n', b);
    const to = end < 0 ? v.length : end;
    const lines = v.slice(from, to).split('\n');
    const on = lines.every((l) => !l.trim() || BULLET.test(l));
    const text = lines.map((l) => {
      if (on) return l.replace(BULLET, '');
      return l.trim() ? `- ${l}` : l;
    }).join('\n');
    put(from, to, text, from, from + text.length);
    return;
  }
  while (a < b && /\s/.test(v[a])) a++;
  while (b > a && /\s/.test(v[b - 1])) b--;
  if (a === b) return;
  const sel = v.slice(a, b);
  if (kind === 'code' && sel.includes('\n')) {
    const text = `${a && v[a - 1] !== '\n' ? '\n' : ''}\`\`\`\n${sel}\n\`\`\`${b < v.length && v[b] !== '\n' ? '\n' : ''}`;
    put(a, b, text, a, a + text.length);
    return;
  }
  const s = { bold: '**', italic: '*', code: '`' }[kind];
  const n = s.length;
  // "*" is also half of "**": only an odd run of stars is italic
  const stars = (text) => /^\**/.exec(text)[0].length;
  const isOn = (text) => (s === '*' ? stars(text) % 2 === 1 : text.startsWith(s));
  if (sel.length > 2 * n && isOn(sel) && sel.endsWith(s)) return put(a, b, sel.slice(n, -n), a, b - 2 * n);
  const before = [...v.slice(0, a)].reverse().join('');
  if (isOn(before) && isOn(v.slice(b))) return put(a - n, b + n, sel, a - n, b - n);
  put(a, b, s + sel + s, a + n, b + n);
}

function setupFormatBar(box) {
  const bar = $('#formatBar');
  let x = 0;
  const place = () => {
    const picked = box.value.slice(box.selectionStart, box.selectionEnd);
    bar.hidden = document.activeElement !== box || !picked.trim();
    if (bar.hidden) return;
    const area = bar.parentElement.getBoundingClientRect();
    const r = box.getBoundingClientRect();
    const middle = (x >= r.left && x <= r.right ? x : r.left + 90) - area.left;
    bar.style.left = `${Math.max(12, Math.min(area.width - bar.offsetWidth - 12, middle - bar.offsetWidth / 2))}px`;
  };
  document.addEventListener('mouseup', (e) => { x = e.clientX; setTimeout(place); });
  box.addEventListener('keyup', (e) => { if (e.shiftKey || e.ctrlKey || e.key === 'Shift' || !bar.hidden) { x = 0; place(); } });
  box.addEventListener('input', () => { bar.hidden = true; });
  box.addEventListener('blur', () => { bar.hidden = true; });
  for (const b of $$('button', bar)) {
    b.addEventListener('mousedown', (e) => e.preventDefault()); // keep the selection
    b.addEventListener('click', () => { markSelection(box, b.dataset.mark); place(); });
  }
  box.addEventListener('keydown', (e) => {
    const kind = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && { b: 'bold', i: 'italic', e: 'code' }[e.key.toLowerCase()];
    if (!kind) return;
    e.preventDefault();
    markSelection(box, kind);
  });
}
