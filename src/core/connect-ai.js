'use strict';
// Adding Yinsi to the AIs on this computer: Claude Code and Codex. The window
// and the version without one do it the same way.
const { execFile } = require('child_process');
const codex = require('./codex');
const { findClaude, inTerminal } = require('./programs');

/** What there is on this computer, and what is added already. */
function aiSetup(core) {
  const exe = findClaude();
  const { claude, codex: inCodex, url } = core.aisAdded();
  return {
    claude: { found: !!exe || claude, canAdd: !!exe, added: claude, command: `${exe ? inTerminal(exe) : 'claude'} mcp add --transport http --scope user yinsi-app ${url}` },
    codex: { found: codex.here(), canAdd: codex.here(), added: inCodex, command: `codex mcp add yinsi-app --url ${url}` },
    talkAllowed: core.aisMay('Talk'), appsAllowed: core.aisMay('Apps'),
  };
}

/** Add Yinsi to one of them. talk: they may talk without asking; left out, it stays as the switches are. */
async function connectAi(core, which, talk) {
  const may = { talk: typeof talk === 'boolean' ? talk : core.aisMay('Talk'), apps: core.aisMay('Apps') };
  if (which === 'codex') codex.add(core.aisAdded().url);
  else if (which === 'claude') await connectClaude(core);
  else throw new Error('Unknown AI');
  core.letAis('Talk', may.talk); // the one just added counts now, so all of them have the same
  core.letAis('Apps', may.apps);
}

async function connectClaude(core) {
  const exe = findClaude();
  if (!exe) throw new Error("Couldn't find Claude Code on this computer. Use Copy command and run it where Claude Code is installed.");
  const { url } = core.aisAdded();
  const runIt = (args) => new Promise((resolve) => {
    execFile(exe, args, { timeout: 30_000, windowsHide: true }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}`.trim() }));
  });
  await runIt(['mcp', 'remove', '--scope', 'user', 'yinsi-app']); // replace an older entry (new port or secret)
  const r = await runIt(['mcp', 'add', '--transport', 'http', '--scope', 'user', 'yinsi-app', url]);
  if (!r.ok) throw new Error(`Claude Code said: ${r.out.replaceAll(core.config.agentToken, '\u2026').slice(0, 300) || 'unknown error'}`);
}

module.exports = { aiSetup, connectAi };
