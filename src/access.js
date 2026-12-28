'use strict';
// A Mac asks you before a program may use the microphone, the camera or the
// screen. It asks once; after a no, only you can change it, in System Settings.
// Nothing here asks before you use it.
const os = require('os');

const has = (kind) => Object.hasOwn(LISTS, kind);
const NAMED = Number(os.release().split('.')[0]) >= 24 ? 'Screen & System Audio Recording' : 'Screen Recording'; // since macOS 15
const LISTS = {
  microphone: { pane: 'Privacy_Microphone', list: 'Microphone' },
  camera: { pane: 'Privacy_Camera', list: 'Camera' },
  screen: { pane: 'Privacy_ScreenCapture', list: NAMED },
  sound: { pane: 'Privacy_ScreenCapture', list: NAMED },
};

/**
 * mac: how to ask this Mac. status(kind) and ask(kind) are Electron's; look()
 * tries to see the screen, which is how Yinsi gets into the list you turn it on in.
 */
class Access {
  constructor(mac) { this.mac = mac; }

  /**
   * May Yinsi use it now?
   *   ok       yes
   *   no       you just said no: nothing more to say about it
   *   blocked  an earlier no, or never turned on: only System Settings changes that
   *   managed  decided by whoever manages this Mac
   */
  async check(kind) {
    if (!has(kind) || kind === 'sound') throw new Error('Unknown permission');
    let state = this.mac.status(kind);
    if (state === 'restricted') return 'managed';
    if (state === 'granted') return 'ok';
    if (kind === 'screen') {
      await Promise.resolve().then(() => this.mac.look()).catch(() => {});
      state = this.mac.status(kind);
      return state === 'granted' ? 'ok' : 'blocked';
    }
    if (state === 'denied') return 'blocked';
    return (await this.mac.ask(kind)) ? 'ok' : 'no';
  }

  list(kind) { return has(kind) ? LISTS[kind].list : ''; }

  /** The page of System Settings with that list. */
  address(kind) {
    if (!has(kind)) throw new Error('Unknown permission');
    return `x-apple.systempreferences:com.apple.preference.security?${LISTS[kind].pane}`;
  }
}

module.exports = { Access };
