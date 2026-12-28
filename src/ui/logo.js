'use strict';
// Yinsi's sign and its name, drawn here and nowhere else. The window takes them
// from here, and scripts/icons.js makes the icon files from them.
(() => {
  /** The sign for a 128 grid: two lines that become one, and a Y. */
  const sign = (paint) => `<path fill="none" stroke="${paint}" stroke-width="9" stroke-linecap="round" stroke-linejoin="round" d="M39 40C45 57 64 58 64 80V97M89 40C83 57 64 58 64 80"/><g fill="${paint}" stroke="none"><circle cx="39" cy="38" r="10.5"/><circle cx="89" cy="38" r="10.5"/></g>`;

  /** The same for the 24 grid of the line icons, in the colour of the text. */
  const small = `<g transform="translate(-6.56 -6.7) scale(.29)">${sign('currentColor')}</g>`;

  /** The name, with the sign as its Y. Its letters are drawn too, so it needs no font. */
  const name = `<svg viewBox="0 0 408 140" role="img" aria-label="Yinsi"><defs><linearGradient id="yinsiName" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="408" y2="140"><stop offset="0" style="stop-color: rgb(var(--accent-1))"/><stop offset=".5" style="stop-color: rgb(var(--accent-2))"/><stop offset="1" style="stop-color: rgb(var(--accent-3))"/></linearGradient></defs>`
    + '<path fill="none" stroke="url(#yinsiName)" stroke-width="13" stroke-linecap="round" stroke-linejoin="round" d="M23 26C33 58 62 60 62 94V120M101 26C91 58 62 60 62 94M144 20V120M184 120V20L248 120V20M345 40C340 27 330 20 318 20C301 20 290 30 290 45C290 62 303 66 318 70C334 74 347 79 347 96C347 111 335 120 318 120C303 120 292 113 288 99M388 20V120"/>'
    + '<g fill="url(#yinsiName)"><circle cx="23" cy="26" r="14"/><circle cx="101" cy="26" r="14"/></g></svg>';

  /**
   * The app's icon. tiny: for 24 pixels and less, where the sign fills more of it.
   * margin: how much stays free around it (a Mac's icons leave more).
   */
  const tile = ({ tiny = false, margin = 0 } = {}) => {
    const z = 1 - 2 * margin / 128;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><defs>
<linearGradient id="s" gradientUnits="userSpaceOnUse" x1="30" y1="28" x2="98" y2="102"><stop offset="0" stop-color="#fff"/><stop offset=".45" stop-color="#d9d9de"/><stop offset="1" stop-color="#9d9da6"/></linearGradient>
<linearGradient id="t" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#222226"/><stop offset="1" stop-color="#0f0f11"/></linearGradient></defs>
<g transform="translate(${margin} ${margin}) scale(${z})"><rect x="4" y="4" width="120" height="120" rx="28" fill="url(#t)"/><rect x="4.75" y="4.75" width="118.5" height="118.5" rx="27.25" fill="none" stroke="#fff" stroke-opacity=".16" stroke-width="1.5"/>
${tiny ? `<g transform="translate(-16 -15.5) scale(1.25)">${sign('url(#s)')}</g>` : sign('url(#s)')}</g>
</svg>
`;
  };

  const LOGO = { small, name, tile };
  if (typeof module === 'object') module.exports = LOGO;
  else window.LOGO = LOGO;
})();
