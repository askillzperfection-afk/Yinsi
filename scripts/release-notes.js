'use strict';
// The text of a release: what is new, which file is for whom, how to check it.
//   node scripts/release-notes.js owner/project
const { version } = require('../package.json');
const RELEASE = require('../src/release.json');

const repo = process.argv[2] || 'OWNER/PROJECT';
const file = (name) => `[${name}](https://github.com/${repo}/releases/download/v${version}/${name})`;

console.log(`${RELEASE.notes.map((n) => `- ${n}`).join('\n')}

## Get it

With [Node.js](https://nodejs.org) 22.12 or newer, on any system:

\`\`\`
npx yinsi-app@${version}
\`\`\`

Or download it:

| System | File |
|---|---|
| Windows | ${file('Yinsi-windows-x64-setup.exe')}, or without installing ${file('Yinsi-windows-x64.zip')} |
| Mac with Apple silicon (M1 and later) | ${file('Yinsi-mac-apple-silicon.dmg')} |
| Mac with Intel | ${file('Yinsi-mac-intel.dmg')} |
| Ubuntu, Debian and relatives | ${file('Yinsi-linux-x64.deb')}, on ARM ${file('Yinsi-linux-arm64.deb')} |
| Other Linux | ${file('Yinsi-linux-x64.tar.gz')}, on ARM ${file('Yinsi-linux-arm64.tar.gz')} |

Windows and Mac warn at the first start, because the files don't carry a paid signature:

- **Windows:** open the setup file and click **More info → Run anyway**, then **Install**. Yinsi opens by itself.
- **Mac:** drag Yinsi onto Applications and open it. When the Mac refuses, go to **System Settings → Privacy & Security** and click **Open Anyway**.

[More help](https://github.com/${repo}/blob/v${version}/HANDBOOK.md#1-install-both-of-you).

## Check it

The files were built on GitHub's computers, from the source with the tag \`v${version}\`. With [GitHub's command line](https://cli.github.com) you can check that for the one you have:

\`\`\`
gh attestation verify Yinsi-windows-x64-setup.exe --repo ${repo}
\`\`\`

Or compare its checksum with \`SHA256SUMS.txt\`.`);
