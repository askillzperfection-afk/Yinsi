'use strict';
// What is different on each system. What calls and the window can do: Windows
// can do all of it; Mac and Linux each lack something, and then Yinsi says so
// or does without. And what to say when Yinsi's own files stay locked.
const os = require('os');

function abilities({ platform = process.platform, release = os.release(), env = process.env } = {}) {
  const win = platform === 'win32';
  const [major, minor] = release.split('.').map(Number);
  return {
    // Mac: since macOS 14.2, which is Darwin 23.2. Linux: nothing Chromium offers.
    computerSound: win || (platform === 'darwin' && (major > 23 || (major === 23 && minor >= 2))),
    // Windows of ours that the other person must not see in a shared screen: the
    // small preview and the glow. Linux has nothing for that, and newer Macs
    // capture them all the same, so both do without those two.
    hideFromCapture: win,
    // On Wayland the system itself asks what to share, and tells us only that one.
    ownPicker: platform !== 'linux' || !(env.XDG_SESSION_TYPE === 'wayland' || env.WAYLAND_DISPLAY),
  };
}

/** What to say when Yinsi's own files can't be read. hasKey: the system gave Yinsi its key, but it doesn't fit them. */
function lockedWords(platform, hasKey) {
  const fresh = 'You can start fresh with a new identity. You and the other person then need to pair again. The unreadable files are kept, renamed with ".unreadable".';
  // A Mac asks before a program gets its key, and asks again when the program is a new version without a paid signature.
  if (platform === 'darwin' && !hasKey) {
    return {
      message: 'Yinsi didn\'t get its key from your Mac.',
      detail: `Your files are fine, but encrypted, and their key is in your Mac's Keychain. Your Mac didn't hand it over. Perhaps "Deny" was chosen when it asked.\n\nQuit, open Yinsi again, enter the password you log in to your Mac with, and choose "Always Allow".\n\nOnly if that doesn't help: ${fresh[0].toLowerCase()}${fresh.slice(1)}`,
    };
  }
  return {
    message: 'Yinsi can\'t unlock its saved data.',
    detail: `Its files were encrypted by a different account or on a different computer${platform === 'linux' ? ', or the key store that has their key isn\'t open' : ''}, so they can't be read here.\n\n${fresh}`,
  };
}

module.exports = { abilities, lockedWords };
