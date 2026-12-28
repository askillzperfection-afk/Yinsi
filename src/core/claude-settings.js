'use strict';
// Lets Claude Code use Yinsi's conversation tools, or answer Workshop apps,
// without asking each time. Two separate switches, both off until you turn them on.
// Touches exactly those rules in the user's own settings.json, nothing else.
// Everything that brings something in (code, library pages) still asks.
const fs = require('fs');
const os = require('os');
const path = require('path');

const RULES = ['mcp__yinsi-app__talk', 'mcp__yinsi-app__listen'];
const APP_RULES = ['mcp__yinsi-app__app_answer', 'mcp__yinsi-app__listen']; // answering apps you allowed to ask your AI
const settingsFile = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');

function read(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw e;
  }
  if (!text.trim()) return {};
  let s;
  try { s = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { s = null; }
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(`Claude Code's settings file can't be read, so it was left alone: ${file}`);
  return s;
}

function allowed(rules, file) {
  try {
    const p = read(file).permissions;
    return rules.every((r) => !!p && Array.isArray(p.allow) && p.allow.includes(r));
  } catch { return false; }
}

function allow(rules, on, file) {
  const s = read(file);
  const had = (s.permissions && Array.isArray(s.permissions.allow)) ? s.permissions.allow : [];
  const next = had.filter((r) => !rules.includes(r)).concat(on ? rules : []);
  if (next.length === had.length && next.every((r) => had.includes(r))) return;
  s.permissions = { ...(s.permissions || {}), allow: next };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.yinsi-app-tmp`;
  let mode = 0o600;
  try { mode = fs.statSync(file).mode & 0o777; } catch {} // as private as it was
  fs.writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`, { mode });
  fs.renameSync(tmp, file);
}

const talkAllowed = (file = settingsFile()) => allowed(RULES, file);
const appsAllowed = (file = settingsFile()) => allowed(APP_RULES, file);
// Turning one of the two off leaves `listen` alone while the other still needs it.
const allowTalk = (on, file = settingsFile()) => allow(on || !appsAllowed(file) ? RULES : RULES.slice(0, 1), on, file);
const allowApps = (on, file = settingsFile()) => allow(on || !talkAllowed(file) ? APP_RULES : APP_RULES.slice(0, 1), on, file);

/** Is Yinsi in Claude Code's own list, with this address? Only looked at, never changed: `claude mcp add` writes it. */
function added(url, file = path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json')) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers['yinsi-app'].url === url; } catch { return false; }
}

module.exports = { added, allowTalk, talkAllowed, allowApps, appsAllowed, RULES };
