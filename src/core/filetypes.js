'use strict';
// Which received files need care, in one place: the shared folder, chat files
// and the Open button all use these lists.

const fsp = require('fs').promises;

// Programs, installers and files that point somewhere else. In the shared
// folder they wait for your OK. All systems together: you may hand a file on.
const HOLD = /\.(exe|com|scr|pif|cpl|msi|msp|mst|msix|msixbundle|appx|appxbundle|appinstaller|application|appref-ms|bat|cmd|lnk|url|website|scf|hta|chm|msc|reg|inf|jar|gadget|wsc|sct|diagcab|settingcontent-ms|library-ms|search-ms|searchconnector-ms|dmg|pkg|mpkg|command|tool|terminal|prefpane|mobileconfig|webloc|inetloc|fileloc|deb|rpm|snap|flatpak|flatpakref|flatpakrepo|appimage|run|desktop|jnlp)$/i;
// Files that run when opened, or bring something that does.
const SCRIPT = /\.(ps1|psm1|psd1|vbs|vbe|js|jse|wsf|wsh|py|pyw|sh|bash|zsh|fish|csh|ksh|scpt|scptd|applescript|app|workflow|action|rb|pl|php|ahk|xll|rdp|iso|img|vhd|vhdx)$/i;
// Files that can carry a macro or a program inside.
const CARRIER = /\.(doc|dot|docm|dotm|xls|xlt|xlsb|xlsm|xltm|xlam|ppt|pps|pptm|potm|ppsm|ppam|zip|7z|rar)$/i;
// Settings of a project that can make Git, Claude Code, Codex or an editor start something.
const SETTINGS = [
  /\/\.git$/, // a file that says the real one is elsewhere
  /\/\.git\/(?:(?:modules\/.+|worktrees\/[^/]+)\/)?(?:config(?:\.worktree)?|hooks\/[^/]+(?<!\.sample))$/,
  /\/\.husky\/[^/.]+$/, /\/\.mcp\.json$/, /\/\.claude\/(?:settings(?:\.local)?\.json|hooks\/.+)$/,
  /\/\.codex\/(?:config\.toml|hooks\.json|hooks\/.+)$/,
  /\/\.vscode\/(?:tasks|settings|mcp)\.json$/, /\/\.cursor\/(?:mcp|hooks)\.json$/, /\/\.devcontainer(?:\/.+)?(?:\/devcontainer)?\.json$/,
];
const ZONE_MARK = '[ZoneTransfer]\r\nZoneId=3\r\n';

const isHeld = (name) => HOLD.test(name);
const needsMark = (name) => HOLD.test(name) || SCRIPT.test(name) || CARRIER.test(name);
const startsPrograms = (rel) => { const p = `/${String(rel).toLowerCase()}`; return SETTINGS.some((r) => r.test(p)); };
/** Opening it could run something, so Yinsi only ever shows it in its folder. */
const runsWhenOpened = (name) => {
  const n = String(name).replace(/[. ]+$/, ''); // Windows ignores these at the end
  return HOLD.test(n) || SCRIPT.test(n);
};

/** A picture the chat shows by itself, without waiting for Accept. */
const PICTURE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const PICTURE_MAX = 25 * 1024 * 1024;
const isPicture = (name) => PICTURE.test(name);
const showsItself = (name, size) => isPicture(name) && size > 0 && size <= PICTURE_MAX;

/** Windows' Mark of the Web: Explorer, Office and PowerShell treat the file as downloaded. */
async function markFromElsewhere(file) {
  if (process.platform !== 'win32') return;
  await fsp.writeFile(`${file}:Zone.Identifier`, ZONE_MARK).catch(() => {}); // not NTFS: no mark
}

module.exports = { isHeld, startsPrograms, needsMark, runsWhenOpened, markFromElsewhere, isPicture, showsItself };
