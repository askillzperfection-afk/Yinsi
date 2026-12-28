'use strict';
// Runs a piece of code an AI wrote for a contest: in a sealed process of its
// own, with nothing to call, and ended as soon as it takes too long.
const { Sealed } = require('./sealed');

const MAX_CODE = 20_000;
const MAX_INPUTS = 50;
const MAX_JSON = 64 * 1024;
const EACH = 1500; // ms for one input
const TOTAL = 8000;

/**
 * code defines a function `solve`; it is called once per input.
 * Gives one { value } or { error } per input, in order. onBox hands out the box, to end it early.
 */
async function runCode(code, inputs, onBox = () => {}) {
  if (typeof code !== 'string' || !code.trim() || code.length > MAX_CODE) throw new Error('The code must be text, 20000 characters at most');
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > MAX_INPUTS) throw new Error('Give 1 to 50 inputs');
  const given = inputs.map((x) => JSON.stringify(x ?? null).replace(/[\u2028\u2029]/g, (c) => (c === '\u2028' ? '\\u2028' : '\\u2029')));
  if (given.some((s) => s.length > MAX_JSON)) throw new Error('An input is too large');
  const box = new Sealed({ page: '<title>Run</title>', host: {}, hidden: { width: 300, height: 300 } });
  onBox(box);
  let last = '';
  box.on('console', (level, text) => { if (level === 'error') last = text.replace(/^Uncaught /, '').slice(0, 300); });
  const end = Date.now() + TOTAL;
  const late = Symbol('late');
  const js = (text) => {
    let timer;
    const ms = Math.max(1, Math.min(EACH, end - Date.now()));
    return Promise.race([
      box.closed ? Promise.reject(new Error('Stopped')) : box.wc.executeJavaScript(text, true),
      new Promise((r) => { timer = setTimeout(() => r(late), ms); }),
    ]).finally(() => clearTimeout(timer));
  };
  const all = (error) => given.map(() => ({ error }));
  try {
    await box.open();
    let found;
    // On lines of its own, so a comment at the end can't swallow what follows.
    try { found = await js(`(() => { try { window.__solve = (() => {\n${code}\n;return typeof solve === 'function' ? solve : null; })(); return window.__solve ? 'ok' : 'There is no function called solve'; } catch (e) { return String(e); } })()`); } catch { return all(last || 'The code has a syntax error'); }
    if (found === late) return all('Too slow');
    if (found !== 'ok') return all(String(found).slice(0, 300));
    const out = [];
    for (const input of given) {
      const r = await js(`(() => { try { const v = JSON.stringify(window.__solve(${input})); if (v !== undefined && v.length > ${MAX_JSON}) return { error: 'The result is too large' }; return { json: v === undefined ? 'null' : v }; } catch (e) { return { error: String(e).slice(0, 300) }; } })()`).catch(() => ({ error: 'It crashed' }));
      if (r === late) { while (out.length < given.length) out.push({ error: 'Too slow' }); break; }
      try { out.push(r && typeof r.json === 'string' ? { value: JSON.parse(r.json) } : { error: String((r && r.error) || 'It crashed').slice(0, 300) }); } catch { out.push({ error: 'It gave something that isn\'t plain data' }); }
    }
    return out;
  } finally { box.kill(); }
}

module.exports = { runCode };
