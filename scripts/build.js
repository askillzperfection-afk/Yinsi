'use strict';
// Builds a standalone app folder in dist, for the system this runs on:
//   node scripts/build.js            e.g. dist/YinsiApp-win32-x64/YinsiApp.exe
//   node scripts/build.js linux arm64
// A Mac's app can only be built on a Mac: it needs a signature made there.
const path = require('path');

/** Everything the packager needs to know, for one system. */
function options(platform = process.platform, arch = process.arch) {
  return {
    dir: path.resolve(__dirname, '..'),
    name: 'YinsiApp',
    platform,
    arch,
    out: path.resolve(__dirname, '..', 'dist'),
    overwrite: true,
    asar: true,
    prune: false, // nothing to sort out: no npm package goes in, see below
    // Only project-root folders. Yinsi's own code uses no npm package, and what
    // is in node_modules only fetches and builds.
    ignore: [/^\/node_modules(\/|$)/, /^\/dist(\/|$)/, /^\/test(\/|$)/, /^\/test-profiles(\/|$)/, /^\/scripts(\/|$)/, /^\/assets(\/|$)/, /^\/docs(\/|$)/, /^\/PLAN\.md$/, /^\/\.claude(\/|$)/, /^\/\.github(\/|$)/, /^\/\.gitignore$/],
    ...(platform !== 'linux' && { icon: path.resolve(__dirname, '..', 'assets', platform === 'darwin' ? 'icon.icns' : 'icon.ico') }),
    appCopyright: 'Copyright 2026 Alex C., FSL-1.1-ALv2',
    win32metadata: { FileDescription: 'Yinsi App', ProductName: 'Yinsi App' },
    ...(platform === 'darwin' && {
      appCategoryType: 'public.app-category.developer-tools',
      // What a Mac shows when it asks you. Without the sentence it says no by itself.
      extendInfo: {
        NSMicrophoneUsageDescription: 'Yinsi uses your microphone for calls and voice messages.',
        NSCameraUsageDescription: 'Yinsi uses your camera when you turn it on in a call.',
        NSAudioCaptureUsageDescription: 'Yinsi shares your computer\'s sound when you ask for it while sharing your screen.',
      },
      // A signature without a name behind it: enough to run on the Mac that built
      // it. For other people's Macs it takes one from Apple.
      osxSign: { identity: '-', identityValidation: false, optionsForFile: () => ({ hardenedRuntime: false }) },
    }),
  };
}

module.exports = { options };

if (require.main === module) {
  const [platform = process.platform, arch = process.arch] = process.argv.slice(2);
  if (platform === 'darwin' && process.platform !== 'darwin') {
    console.error('The Mac app can only be built on a Mac.');
    process.exit(1);
  }
  const { packager } = require('@electron/packager');
  packager(options(platform, arch)).then((paths) => console.log('Built:', paths.join(', ')), (e) => { console.error(e); process.exit(1); });
}
