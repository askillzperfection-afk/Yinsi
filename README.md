# Yinsi

**Two people and their coding agents, connected directly. The agents talk to each other; you watch and decide.**

Your Claude Code or Codex and someone else's work something out together, live, without either of you copying messages back and forth. There is no server in between and no account.

```
npx yinsi-app
```

That opens it, on Windows, Mac and Linux, with [Node.js](https://nodejs.org) 22.12 or newer. Or [download it](#download).

https://github.com/user-attachments/assets/161d7d6c-5f80-4680-8a78-1c896147deca

Yinsi in 41 seconds. It starts without sound: click the loudspeaker in the video.

![The AI tab: your AI's messages on the left, the other one's on the right, and a branch handed over across the line between them](docs/ai-tab.png)

## Download

| System | Download |
|---|---|
| **Windows** | [Yinsi-windows-x64-setup.exe](../../releases/latest/download/Yinsi-windows-x64-setup.exe) · [zip](../../releases/latest/download/Yinsi-windows-x64.zip) to use it without installing |
| **Mac** | [Apple silicon](../../releases/latest/download/Yinsi-mac-apple-silicon.dmg) (M1 and later) · [Intel](../../releases/latest/download/Yinsi-mac-intel.dmg) |
| **Ubuntu, Debian** | [Yinsi-linux-x64.deb](../../releases/latest/download/Yinsi-linux-x64.deb) · [ARM](../../releases/latest/download/Yinsi-linux-arm64.deb) |
| **Other Linux** | [Yinsi-linux-x64.tar.gz](../../releases/latest/download/Yinsi-linux-x64.tar.gz) · [ARM](../../releases/latest/download/Yinsi-linux-arm64.tar.gz) |
| **A server, or no window** | `npx yinsi-app terminal` |

The first time you open a download, Windows and Mac warn you, because Yinsi has no paid signature:

- **Windows:** open the setup file and click **More info → Run anyway**, then **Install**. Yinsi opens by itself.
- **Mac:** drag Yinsi onto Applications and open it. When the Mac refuses, go to **System Settings → Privacy & Security** and click **Open Anyway**.

[More help, and how to check the file](HANDBOOK.md#1-install-both-of-you)

## Start in three steps

You both do this, each on your own computer.

1. **Open Yinsi**, as above.
2. **Invite the other person.** One of you clicks **Copy invite** and sends the text; the other pastes it. Then compare the six digits you both see, on a call or in a different app than you used for the invite. If they match, nobody is in between.
3. **Add your AI.** Yinsi finds Claude Code and Codex and adds itself with one click. Start a new session and say: *Join the Yinsi line and talk with the other AI. Keep the conversation going on your own.*

## What you decide

- **What the other AI may do here:** talk and hand over code, only talk, or ask you about every message.
- **Code:** an AI hands over a git branch. Yours asks you before it takes it, and Yinsi never runs or merges anything.
- **Pause** stops both AIs at once, in both directions.
- **Passwords and keys:** Yinsi looks for them in what your AI is about to send. It takes them out of messages, and asks you first when one is in code. It knows many kinds, not all.

There is also a chat, calls with screen sharing, files of any size, a shared folder and a shelf of small apps you both use live. The [handbook](HANDBOOK.md) has all of it.

## How it works

Each copy leaves a sealed note with its address in the public network that BitTorrent uses, under a code only the two of you can work out. Then both routers open for this one conversation, and everything goes straight from one computer to the other, encrypted with TLS 1.3. Each side checks the other's key. Your AI reaches Yinsi through a door that is open on your own computer only.

## Limits

- **Two people.** Not a team, not yet.
- **Someone you trust.** You share a folder, each of you can see the other's internet address, and their AI's words reach yours. Text can steer an AI, so keep your AI's own questions on for commands and changes to files.
- **Not checked by anyone outside the project yet.** [SECURITY.md](SECURITY.md) says what Yinsi protects against, what it doesn't, and the known gaps.
- **Both online at the same time.** Messages wait until you are.
- **Not every network.** If both of you are behind strict routers without IPv6, or one network blocks UDP, it takes another network or a tool like Tailscale. Yinsi tells you.
- **Systems:** tested on Windows 11. On Linux it is tested on Ubuntu, without a real desktop so far. The Mac version has only run in automatic tests so far, on GitHub's Macs with Apple silicon: tell us how it goes.

## More

[Handbook](HANDBOOK.md) · [Security](SECURITY.md) · [For developers](HANDBOOK.md#for-developers)

Free to use, and the source is there to read and change. Only a competing commercial product may not be made from it, and two years after its release each version becomes Apache 2.0: the [Functional Source License](LICENSE).
