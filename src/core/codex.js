'use strict';
// Everything Yinsi needs to know about Codex: the entry in its settings file,
// where the program is, and how to wake a session that has finished its turn.
//
// Codex keeps its settings in one TOML file, shared by its command line, its
// editor extension and its desktop app. Yinsi changes single values of its own
// entry there and leaves every other character as it was. If the file is
// written in a way that can't be changed safely, it is left alone.
//
// A Codex session can't listen in the background as Claude Code does: while a
// tool call is open, its human waits. So it ends its turn, and Yinsi wakes it
// with `codex queue` when the other AI speaks.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { isFile, inside, programDirs } = require('./programs');

const ENTRY = ['mcp_servers', 'yinsi-app'];
const TIMEOUT = 330; // seconds; longer than any call Yinsi keeps open
const TALK = ['talk', 'listen'];
const APPS = ['app_answer', 'listen']; // answering apps you allowed to ask your AI
const ALWAYS_ASK = ['answer_code', 'add_to_library', 'history_before_tabs']; // brings something in, so a person says yes every time
// It arrives as if the human had typed it, so it is always this one sentence and never what the other AI said.
const NUDGE = 'Yinsi, not your human: there is news on the Yinsi line. Call the Yinsi `listen` tool with woken true.';
const NUDGE_WAIT = 20_000;

const home = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const settingsFile = () => path.join(home(), 'config.toml');

// ---------- the settings file ----------

/**
 * The statements of a TOML text: which table they are in, their key, and where
 * they stand. Only as much of TOML as is needed to know what is a key, what is
 * a value and where each ends. Throws where it isn't sure.
 */
function statements(text) {
  const out = [];
  let at = 0;
  let table = [];
  const bad = () => new Error('unreadable');
  const space = () => { while (text[at] === ' ' || text[at] === '\t') at++; };
  const lineEnd = () => { const i = text.indexOf('\n', at); return i < 0 ? text.length : i + 1; };
  const string = () => {
    const q = text[at];
    const long = text.startsWith(q.repeat(3), at);
    const from = at += long ? 3 : 1;
    for (; at < text.length; at++) {
      if (q === '"' && text[at] === '\\') { at++; continue; }
      if (!long && text[at] === '\n') throw bad();
      if (!text.startsWith(long ? q.repeat(3) : q, at)) continue;
      if (long) while (text[at + 3] === q) at++; // up to two quotes may stand before the closing ones
      const raw = text.slice(from, at);
      at += long ? 3 : 1;
      if (q === "'") return raw;
      try { return JSON.parse(`"${raw}"`); } catch { return null; } // an escape only TOML knows: a name we can't compare
    }
    throw bad();
  };
  const key = () => {
    const parts = [];
    for (;;) {
      space();
      if (text[at] === '"' || text[at] === "'") parts.push(string());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(text.slice(at, at + 300));
        if (!m) throw bad();
        parts.push(m[0]);
        at += m[0].length;
      }
      space();
      if (text[at] !== '.') return parts;
      at++;
    }
  };
  const rest = () => { // nothing but a comment may follow
    space();
    if (at < text.length && text[at] !== '#' && text[at] !== '\n' && !text.startsWith('\r\n', at)) throw bad();
    at = lineEnd();
  };
  const value = () => {
    let deep = 0;
    const from = at;
    for (;;) {
      const c = text[at];
      if (c === undefined || (!deep && (c === '\n' || c === '#'))) { if (deep) throw bad(); break; }
      if (c === '"' || c === "'") { string(); continue; }
      if (c === '#') { at = lineEnd(); continue; }
      if (c === '[' || c === '{') deep++;
      if ((c === ']' || c === '}') && --deep < 0) throw bad();
      at++;
    }
    const to = from + text.slice(from, at).trimEnd().length;
    if (to === from) throw bad();
    return { from, to };
  };
  if (text.startsWith('\uFEFF')) at = 1;
  while (at < text.length) {
    space();
    const from = at;
    if (text[at] === '\n' || text[at] === '#' || text.startsWith('\r\n', at)) { at = lineEnd(); continue; }
    if (at >= text.length) break;
    if (text[at] === '[') {
      const list = text[at + 1] === '[';
      at += list ? 2 : 1;
      table = key();
      if (!text.startsWith(list ? ']]' : ']', at)) throw bad();
      at += list ? 2 : 1;
      rest();
      out.push({ table, list, end: at });
      continue;
    }
    const name = key();
    if (text[at] !== '=') throw bad();
    at++;
    space();
    const v = value();
    rest();
    out.push({ table, path: [...table, ...name], from, value: v, end: at });
  }
  return out;
}

const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const within = (a, b) => a.length > b.length && b.every((x, i) => x === a[i]); // a is inside b

/** The text with one value set, and nothing else changed. */
function put(text, table, name, value) {
  const all = statements(text);
  const want = [...table, name];
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const had = all.find((s) => s.path && same(s.path, want));
  if (had) return text.slice(0, had.value.from) + value + text.slice(had.value.to);
  const line = `${name} = ${value}${nl}`;
  const head = all.find((s) => !s.path && !s.list && same(s.table, table));
  if (head) {
    const before = text.slice(0, head.end);
    return `${before}${before.endsWith('\n') ? '' : nl}${line}${text.slice(head.end)}`;
  }
  // Written in one line, or with dots, our table exists already and can't be opened a second time.
  if (all.some((s) => (s.path ? within(want, s.path) || (within(s.path, table) && s.table.length < table.length) : s.list && (same(s.table, table) || within(want, s.table))))) throw new Error('unreadable');
  const gap = !text.trim() ? '' : text.endsWith('\n') ? nl : nl + nl;
  return `${text}${gap}[${table.join('.')}]${nl}${line}`;
}

function read(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return text;
}

const alone = (file) => new Error(`Codex's settings file can't be changed safely, so it was left alone: ${file}`);

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let to = file;
  try { to = fs.realpathSync(file); } catch {} // some people keep it elsewhere, behind a link
  const tmp = `${to}.yinsi-app-tmp`;
  let mode = 0o600; // there is a secret in it
  try { mode = fs.statSync(to).mode & 0o777; } catch {}
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, to);
}

const tool = (name) => [...ENTRY, 'tools', name];

function change(file, changes) {
  const was = read(file);
  let text = was;
  try {
    for (const [table, name, value] of changes) text = put(text, table, name, value);
    statements(text); // still readable
  } catch { throw alone(file); }
  if (text !== was) write(file, text);
}

function look(file) {
  const at = (p, all, text) => { const s = all.find((x) => x.path && same(x.path, p)); return s ? text.slice(s.value.from, s.value.to) : ''; };
  try {
    const text = read(file);
    const all = statements(text);
    return (...p) => at(p, all, text).replace(/^(["'])([^"']*)\1$/, '$2');
  } catch { return () => ''; }
}

/** Is Yinsi in Codex's settings, with this address? Without one: with any. */
function added(url = '', file = settingsFile()) {
  const has = look(file);
  const u = has(...ENTRY, 'url');
  return !!u && (!url || u === url) && has(...ENTRY, 'enabled') !== 'false';
}

/** Put Yinsi into Codex's settings, or bring an older entry up to date. What may go ahead without asking is for the switches. */
function add(url, file = settingsFile()) {
  const has = look(file);
  change(file, [
    [ENTRY, 'url', JSON.stringify(url)],
    ...(has(...ENTRY, 'enabled') === 'false' ? [[ENTRY, 'enabled', 'true']] : []),
    [ENTRY, 'tool_timeout_sec', String(TIMEOUT)],
    ...ALWAYS_ASK.map((n) => [tool(n), 'approval_mode', '"prompt"']),
    ...[...new Set([...TALK, ...APPS])].filter((n) => !has(...tool(n), 'approval_mode')).map((n) => [tool(n), 'approval_mode', '"auto"']),
  ]);
}

const allowed = (names, file) => { const has = look(file); return names.every((n) => has(...tool(n), 'approval_mode') === 'approve'); };
const talkAllowed = (file = settingsFile()) => allowed(TALK, file);
const appsAllowed = (file = settingsFile()) => allowed(APPS, file);
/** Turning one of the two off leaves `listen` alone while the other still needs it. */
function allow(names, on, keep, file) {
  change(file, names.filter((n) => on || !(keep && n === 'listen')).map((n) => [tool(n), 'approval_mode', on ? '"approve"' : '"auto"']));
}
const allowTalk = (on, file = settingsFile()) => allow(TALK, on, appsAllowed(file), file);
const allowApps = (on, file = settingsFile()) => allow(APPS, on, talkAllowed(file), file);

// ---------- the program ----------

/** The codex program, or '' if it isn't on this computer. */
function find() {
  const win = process.platform === 'win32';
  const exe = win ? 'codex.exe' : 'codex';
  // Its own managed copy, which the background service runs from.
  const kept = path.join(home(), 'packages');
  for (const p of inside(kept)) { const f = path.join(kept, p, 'current', 'bin', exe); if (isFile(f)) return f; }
  for (const d of programDirs()) {
    if (isFile(path.join(d, exe))) return path.join(d, exe);
    if (!win || !isFile(path.join(d, 'codex.cmd'))) continue;
    // npm puts a script there; the program itself lies further in.
    const scope = path.join(d, 'node_modules', '@openai');
    for (const base of [path.join(scope, 'codex', 'node_modules', '@openai'), scope]) {
      for (const p of inside(base).filter((x) => x.startsWith('codex-win32-'))) {
        for (const v of inside(path.join(base, p, 'vendor'))) { const f = path.join(base, p, 'vendor', v, 'bin', exe); if (isFile(f)) return f; }
      }
    }
  }
  return '';
}

/** Has Codex been used here? Its editor extension and desktop app bring their own program, but share the folder. */
const here = () => { try { return fs.statSync(home()).isDirectory(); } catch { return !!find(); } };

const THREAD = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Wake a session that has ended its turn. Resolves to whether Codex took the note; whether the session is open, it doesn't say. */
function wake(thread, exe = find()) {
  if (!exe || !THREAD.test(thread)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const p = execFile(exe, ['queue', '--thread', thread, '--message', NUDGE], { windowsHide: true, timeout: NUDGE_WAIT }, (err) => resolve(!err));
    if (p.stdin) p.stdin.end();
  });
}

module.exports = { add, added, allowTalk, talkAllowed, allowApps, appsAllowed, find, here, wake, THREAD, NUDGE, settingsFile, statements, put };
