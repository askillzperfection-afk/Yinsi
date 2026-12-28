'use strict';
// Counts the calls a Workshop app makes. Two limits, both by the clock it is given:
//
// - calls beyond PER_SECOND are refused. An app that asks too often is only slowed down;
// - an app that keeps making far more than any real one is a flood, to be stopped.
//   Every call adds one to a pile that shrinks by FLOOD_PER_SECOND; more than FLOOD
//   on it is a flood. A pause shrinks the pile but never clears it at once, or an app
//   could go on for ever by flooding in bursts.
//
// If Yinsi itself was held up, an app's calls from that time arrive all together.
// FLOOD leaves room for that: 25 seconds' worth from an app that makes PER_SECOND.

const PER_SECOND = 200; // an app at 60 frames a second stays well below this
const FLOOD_PER_SECOND = 1000;
const FLOOD = 5000;

class CallMeter {
  constructor(now) {
    this.at = now;
    this.credit = PER_SECOND;
    this.pile = 0;
  }

  /** One more call: 'ok', 'refused' or 'flood'. now is in ms. */
  count(now) {
    const s = Math.max(0, now - this.at) / 1000; // the computer's clock can be set back
    this.at = now;
    this.credit = Math.min(PER_SECOND, this.credit + s * PER_SECOND);
    this.pile = Math.max(0, this.pile - s * FLOOD_PER_SECOND) + 1;
    if (this.pile > FLOOD) return 'flood';
    if (this.credit < 1) return 'refused';
    this.credit--;
    return 'ok';
  }
}

module.exports = { CallMeter, PER_SECOND, FLOOD_PER_SECOND, FLOOD };
