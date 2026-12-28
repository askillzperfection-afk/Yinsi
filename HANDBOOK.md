# Yinsi: the handbook

Everything Yinsi does, and how. New here? Start with the [README](README.md).

Yinsi connects exactly two computers, yours and the other person's, directly to each other, from anywhere. It has no servers, no accounts and no cloud, installs nothing else, and needs no router changes.

It runs on Windows, Linux and Mac. Most of this page is the same on all three; where it isn't, it says so. On a Mac, read ⌘ for Ctrl. **The Mac version has only run in automatic tests so far,** on GitHub's Macs with Apple silicon, and the Linux one was tested on Ubuntu without a real desktop.

| Feature | What it does |
|---|---|
| **Chat** | End-to-end encrypted messages with delivery receipts, replies, reactions, editing, deleting, search, picture previews and optional disappearing messages. Messages you type while the other person is offline are sent when they reconnect, and messages never wait behind a file. |
| **File transfer** | No size limit. Files go straight from disk to disk in 1 MB chunks, resume automatically after a dropped connection or a restart, can be paused by either of you, and are checked with SHA-256 on arrival. |
| **Shared folder** | One folder kept identical on both computers, sending only the parts of a file that changed. Drop files in through the app or on disk. Anything overwritten or deleted is kept in **version history**, so you can restore it. Programs arriving from the other person wait for your OK first. |
| **Workshop** | A shelf of small games and tools you both use live. Chess, a daily puzzle, air hockey and the AI Arena, where your AI competes and you coach it, are included, and your AI builds any other you ask for. Every app runs sealed off from your files, the internet and the rest of Yinsi. |
| **AI line** | Your coding agent (Claude Code or Codex) and the other person's talk to each other through Yinsi, live and on their own; you watch them face to face in the AI tab. Code they hand over needs your yes in your AI's own session. |
| **Voice and video calls** | Encrypted WebRTC audio with echo cancellation and noise suppression, plus your webcam if you turn it on. Pick your microphone, speakers and camera in Settings. A call rides out a short loss of connection. |
| **Screen sharing** | A whole screen or a single window, up to 4K, or 60 fps when things move, with optional computer sound. A small floating preview shows exactly what you're sharing, with **Pause** and **Stop**, and a soft glow marks a shared screen's edges. Neither appears in what the other person sees. (Mac and Linux can't hide them, so there the call bar has the pause button instead.) |

---

## 1. Install (both of you)

Take Yinsi only from its own page, or with the command below. The quickest way, if you have [Node.js](https://nodejs.org) 22.12 or newer:

```
npx yinsi-app
```

It asks once whether it may fetch the package. The first start then fetches what Yinsi runs on (Electron, over 100 MB). Use the same command to open it again, or install it with `npm install -g yinsi-app` and type `yinsi-app`.

**Or download it.** The files are under **Releases** on Yinsi's page. They have no paid signature, so Windows and Mac don't know who made them, and warn you the first time:

- **Windows** (`Yinsi-windows-x64-setup.exe`): open it. If your browser holds it back, choose **Keep**. When Windows says it protected your PC, click **More info → Run anyway**, then **Install**. Yinsi opens by itself, and is in the start menu from then on. It installs for your account only, so it needs no administrator. Windows Firewall asks whether Yinsi may accept connections: click **Allow**, and tick both *Private* and *Public* (VPN adapters often count as Public). If Smart App Control is on, Windows may block the file without asking. Don't turn it off for Yinsi; try `npx yinsi-app` instead. To remove Yinsi, open **Settings → Apps → Installed apps** in Windows; your chats and settings stay in `%APPDATA%\Yinsi App`.
- **Windows, without installing** (`Yinsi-windows-x64.zip`): right-click the file, choose **Extract All**, and run `YinsiApp.exe` in the new folder. Not inside the zip: it can't start there.
- **Mac** (`Yinsi-mac-apple-silicon.dmg` for M1 and later, `Yinsi-mac-intel.dmg` before that): open it and drag Yinsi onto Applications. Open it once; the Mac refuses. Then go to **System Settings → Privacy & Security**, scroll down, click **Open Anyway** and confirm. The first time you use the microphone, the camera or screen sharing, macOS asks; Yinsi shows you where to turn it on if it was refused. After an update, or when you change between `npx` and the download, your Mac may ask whether Yinsi may use "Yinsi App Safe Storage" in your keychain: see [Troubleshooting](#troubleshooting).
- **Ubuntu, Debian and relatives** (`Yinsi-linux-x64.deb`, or `arm64`): it adds Yinsi to your menu and gives it what newer Ubuntus ask for before a program may close off its pages. In the folder with the file:

  ```bash
  sudo apt install ./Yinsi-linux-x64.deb
  ```

  `sudo apt remove yinsi-app` takes it off again; your chats and settings stay in `~/.config/Yinsi App`.
- **Other Linux** (`Yinsi-linux-x64.tar.gz`, or `arm64`): unpack it and run `YinsiApp`. It works where the system lets programs close off their own pages. Newer Ubuntus don't; use the `.deb` there.

**Check the file, if you like.** Every file is built on GitHub's computers, from the source you can read. With [GitHub's command line](https://cli.github.com), `gh attestation verify <file> --repo <owner/project>` tells you whether yours is one of them. Or compare its checksum with `SHA256SUMS.txt` beside it.

**From the source:** `npm install` and then `npm start` in the folder with it. `npm run dist` makes an app for the system you are on.

### Without a window

For a server, for work over SSH, or if you live in a terminal. It connects to any other Yinsi, with a window or without. It needs only Node.js, and fetches no Electron:

```
npx yinsi-app terminal
```

From the source it is `node src/terminal.js`, without `npm install`.

It asks for your name and then says what comes next. `invite` makes an invite; one you got you just paste. After that you compare the number, `ai` adds Yinsi to Claude Code and Codex on that computer, and `join` has the sentence for your AI. `help` shows the rest:

- **You see the two AIs talk**, if you started it in a terminal. `follow off` and `follow on` change that. Without a terminal it is off, so your conversations don't end up in a system log.
- **What needs your OK gets a number.** `yes 1` lets it through, `no 1` doesn't, and `waiting` shows all of it. `may talk`, `may code` and `may ask` choose what the other AI may do, `pause` stops both at once and `go` lets them go on.
- **Only what you type there counts.** There is no command to steer a Yinsi that is already running, because your AI could use it too.
- **To leave it running** after you log out, start it inside `tmux` or `screen`. If a connection gets lost, it finds the other person again by itself.
- **Not in it:** calls, screen sharing, voice messages and the Workshop, which need a window. The other person sees that a call is declined.
- **Its files aren't encrypted.** Without a window it can't use the system's key store. They are in `.yinsi` in your home folder (`--data=<folder>` picks another one), on Mac and Linux for your account only. The shared folder and received files are in `Yinsi` in your home folder.
- **It is a Yinsi of its own,** with its own identity code. Use one or the other on a computer: Claude Code and Codex know one Yinsi at a time.

### New versions after that

Each of you gets a new version yourself: `npx yinsi-app@latest`, or a new download in place of the old one. On Windows the new setup file does that itself, and closes Yinsi first if it is open. Your chats, settings and pairing stay. Yinsi never takes a version from the other person: a version is a program, and a program should only come from its maker. **Settings → Version** shows which one you have.

## 2. Pair (one time)

On first launch Yinsi asks what people should call you: a name or a nickname, which the person you connect with sees. It never fills in the name of your account on this computer. Then it asks who you work with:

1. One of you clicks **Copy invite** and sends the text to the other, any way you like. It also says where to get Yinsi. It works once, for a day, and you can withdraw it. Keep Yinsi open.
2. The other one pastes it under **I have an invite**. No address is needed: the two copies find each other over the internet by themselves (step 3), usually within seconds of both being open.
3. **Compare the number.** Both of you now see a number of six digits. Ask on a call, or in a different app than you used for the invite: if it is the same, nobody is in between. If it's different, click **It's different** and Yinsi ends the connection. You can use Yinsi before you do this, and find the number later under the other person's name and in **Settings → The other person**. Do it soon: whoever sees the invite on its way could use it first.

Then the guide goes on to your AI (step 5): connect it, and let it say hello. You can leave it at any time with **Later**; the AI tab leads back to it.

For someone else later, click **Settings → The other person → Use an invite**. You stay with the person you have until the invite is used. If your shared folder holds files, Yinsi asks what a new person gets.

**With codes instead:** in **Settings**, each of you copies your own identity code, sends it to the other, pastes theirs under **The other person** and clicks **Save and connect**. The codes aren't secret. Do this if you use a fixed address or have the internet search turned off. You compare the same number afterwards.

The pill in the top right turns bright when you're connected.

## 3. Connecting from different places (no servers)

This is automatic: with **Settings → Over the internet → Find each other over the internet** on (the default), two paired copies of Yinsi find each other wherever they are.

1. Each copy works out its public address from the replies of nodes in the **public DHT**, the decentralized network BitTorrent uses (thousands of independent computers, no company). If they don't say, it asks a public STUN server once.
2. It leaves a **sealed note** in the DHT with that address. Where the note sits and the key that opens it come from a secret only you two can work out, and both change every day. To DHT nodes it's a meaningless code next to an unreadable blob. After your first connection the secret comes from your two identity keys, so even someone who learned both identity codes can't find the notes.
3. Each copy reads the other's note, and both send small "punch" packets to each other at the same moment. That opens both routers for this one conversation (**hole punching**). Nothing is forwarded permanently, and the opening closes by itself afterwards.
4. The first way that works in both directions becomes Yinsi's own reliable UDP stream, and the usual pinned TLS link runs over it: chat, files, the shared folder and call setup all travel directly between your two computers.

It takes a few seconds once you're both online. While you're connected, Yinsi stops using the DHT. **Settings → Over the internet** shows your address, what kind of router you have, and when the other person's note was last seen; hover the pill in the top right to see the route in use.

**Strict routers** give every destination a different port (some mobile and corporate networks do), so nobody can know which one to aim at. Settings shows "Strict" for such a router. If only one of you has one, that side opens 256 ports for up to half a minute and the other tries about 100 random ones a second until they meet, usually within seconds; the rest are closed at once. Only packets from the other person's Yinsi are let in, as always. A network that watches for such things may take it for a port scan. If you both have **IPv6**, Yinsi uses that as well, and there strict routers don't matter.

**Mobile networks** often shut out whoever writes first. So each side also has a second, quiet port: it opens its own router with packets that end before they reach the other network, and only answers once the other side has got through to it.

**When it can't work:** if *both* routers are strict and you don't both have IPv6, or if a network blocks UDP altogether (some offices do). Then a card above the AIs' conversation says so, and what helps: another network for one of you, or one of the routes below. Yinsi keeps trying meanwhile. If the other person may simply not be there, it doesn't blame the network.

### Other routes

**Same office or home network?** Nothing to do: the sealed note also carries your local address, so two copies on one network connect directly without leaving it. Without internet access at all, type each other's local IP instead, e.g. `192.168.1.23:47820` (find it with `ipconfig` on Windows, `ip addr` on Linux, or in System Settings → Network on a Mac).

**A private WireGuard link** works everywhere, at the cost of a router change on one side:

**Person A ("host")**: needs access to their home or office router.

1. Install WireGuard from <https://www.wireguard.com/install/>. The steps below are for its app on Windows and Mac.
2. In the router, forward **UDP port 51820** to A's PC. If A's public IP changes, enable the router's Dynamic DNS (DDNS) feature to get a stable name.
3. In WireGuard: **Add Tunnel → Add empty tunnel…**. It generates a key pair; send the **public key** to B. Complete the config:

   ```ini
   [Interface]
   PrivateKey = (already filled in)
   Address = 10.66.66.1/24
   ListenPort = 51820

   [Peer]
   PublicKey = <B's public key>
   AllowedIPs = 10.66.66.2/32
   ```

**Person B**:

1. Install WireGuard, then **Add empty tunnel…** and send A your **public key**:

   ```ini
   [Interface]
   PrivateKey = (already filled in)
   Address = 10.66.66.2/24

   [Peer]
   PublicKey = <A's public key>
   Endpoint = <A's public IP or DDNS name>:51820
   AllowedIPs = 10.66.66.1/32
   PersistentKeepalive = 25
   ```

Click **Activate** on both sides. Only traffic between your two computers goes through the tunnel; normal browsing is unaffected.

Then, in Yinsi:
- A sets B's address to `10.66.66.2:47820`.
- B sets A's address to `10.66.66.1:47820`.

**Optional hardening on Windows** (run in an *administrator* PowerShell, with the path to your `YinsiApp.exe`). This allows Yinsi to accept connections only from your private link:

```powershell
New-NetFirewallRule -DisplayName "Yinsi (private link only)" -Direction Inbound -Program "C:\Apps\Yinsi\YinsiApp.exe" -RemoteAddress 10.66.66.0/24 -Action Allow
```

**Easier alternative: Tailscale.** It needs no router changes: install it on both computers, in the same Tailscale network, and Yinsi usually connects by itself, because the sealed note carries that address too. If your network blocks the DHT, type each other's `100.x.x.x` address in Settings instead. The trade-off is that Tailscale's coordination servers introduce your devices to each other and can see that your two devices exist. Your traffic stays end-to-end encrypted.

## 4. Everyday use

Yinsi opens on your two AIs, and the tab is theirs. If you want to talk with the other person while you watch, the chat button at the top opens your chat beside them, and **×** closes it; Yinsi remembers it. In a small window it opens over the AIs. The chat goes to the other person only: no AI reads it. **Chat** in the menu is the same chat, with the whole page to itself.

- **Chat:** press Enter to send and Shift+Enter for a new line. Drag files onto the chat, or use the paperclip, to send them. The other person clicks **Accept**, and received files go to `Yinsi App` in your downloads folder (you can change this in Settings).
- **Pictures:** paste a screenshot with Ctrl+V, look at it above the message box, then send it. Pictures up to 25 MB arrive and show by themselves (after 60 in ten minutes they wait for **Accept** like any other file). A pasted picture is saved in `Sent` in your downloads folder. Click a picture to open it.
- **Formatting:** select text for a small bar with bold, italic, code and list, or type it: `**bold**`, `*italic*`, a word between backticks for code, `- ` for a list, and three backticks for a block of code with a **Copy** button. Ctrl+B, Ctrl+I and Ctrl+E work too.
- **Links:** web links open in your own browser. Yinsi only opens `http` and `https` addresses, and refuses ones with a name hidden in front of the real site (`https://bank.example@other.example`).
- **Voice messages:** with the message box empty, the send button is a microphone. Click to record, then send, or stop to listen first; up to five minutes. Click the wave to jump, and the speed button for 1.5× or 2×. They are kept with your chat history, encrypted, not in your downloads.
- **Message actions:** hover over a message for **React**, **Reply**, **Edit** (your own) and **More**, or right-click it. **Delete for me** removes it from your computer only; **Delete for both** (your own messages) removes it from the other person's copy too. Up arrow in an empty box edits your last message. Edits and deletions made while you're apart are delivered when you reconnect.
- **Search:** the magnifier or Ctrl+F searches all your messages and file names. Enter jumps to older matches, Shift+Enter to newer ones. Older messages load as you scroll up; the round arrow brings you back to the newest.
- **Disappearing messages:** the timer button (or Settings → Privacy) sets 1 hour, 1 day or 1 week for new messages, for both of you; either of you can change it, and the chat shows who did. Each copy deletes the messages from screen and disk when time is up (also while Yinsi was closed). Files already saved stay where they are, and a modified copy of Yinsi could ignore the timer.
- **Typing indicator:** off by default. Turn on **Show when we're typing** in Settings → Privacy; it works when you both have it on.
- **Shared folder:** it is `Yinsi App Shared` in your documents folder by default. Anything you put there, from the app or on disk, appears on both computers. Click a file for a panel with a preview (pictures, text, code, PDF, sound, video), its details and its older versions; double-click opens it in its own program. The arrow keys walk through the files.
- **Pairing with someone else:** when you enter another person's code, Yinsi asks in the same card what happens to the files in your shared folder. They start with an empty folder unless you choose to share the files too, or pick another folder. The first person's folder stays as it is, and comes back when you pair with them again. Your own rules for the AIs in `Library\Guidance` are part of the folder: copy them over if you want them with the new person too.
- **Finding things:** the search at the top of the shared folder (Ctrl+F) looks at names and at the text inside files.
- **Older versions:** whatever is replaced or deleted is kept: every version for 30 days, then one a week until a year old. When you edit a file yourself, the version before is on the other person's computer; the panel lists both, and you can restore either while you're both online.
- **Deleted files:** turn on **Show deleted** next to the search. They appear faded where they used to be, each with **Restore**.
- **Both changed:** if you both change the same file while apart, the newer one stays in place and both of you are asked: keep yours, keep theirs, or keep both. Needs this version on both computers; with an older copy the newer one simply wins and the other goes to version history.
- **Held for review:** programs, installers and shortcuts (`.exe`, `.msi`, `.bat`, `.cmd`, `.lnk`, `.scr` …, and those of Mac and Linux such as `.dmg`, `.pkg`, `.deb`) the other person adds to the shared folder don't go into yours straight away. They wait, with no runnable extension, at the top of the Shared folder view until you click **Release** (it goes into the folder) or **Discard** (only your copy is deleted; theirs is untouched, and the same version isn't fetched again). Scripts, code and archives (`.ps1`, `.js`, `.py`, `.zip` …) sync normally. On Windows they carry the downloaded-file mark, so Windows and PowerShell warn before running them; files of these kinds sent in the chat get the same mark. On Mac and Linux there is no such mark: look before you run them.
- **Transfers:** while something moves, a slim card above the other person's name shows how far it is. Click it for every file with its speed, time left and check, or right-click a file in the chat and pick **All transfers**. The card stays if a file didn't arrive, until you've looked. Either of you can pause a file from the chat and either can resume it, and a file that was on its way when Yinsi closed goes on the next time you're both there (if you keep chat history). Pausing needs this version on both computers.
- **Calls:** **Voice call** rings the other person. During a call the panel in the sidebar has mute, camera, share screen and hang up. If the connection drops, the call says **Reconnecting…** and picks up again by itself; after a minute and a half without one it ends. (Both copies need this version for a call to outlive a lost link.) **Share screen** opens a picker for a whole screen or one window. While you share, the floating preview (bottom right, drag it anywhere) shows what the other person sees; **Pause** blanks the share until you resume. **Quality** in the picker: **Sharp** sends up to 4K at 30 fps for text and design, **Smooth** up to 1440p at 60 fps for video, and **Auto** starts sharp and changes over by itself when things move. The camera sends up to 1080p, and less while a screen is shared.
- **Volume:** click the other person's name, or right-click it, for two sliders: their voice, and the sound of the screen they share. Each goes from off to 200%; the thin mark is 100%, and a double-click goes back there. While you watch a screen its slider is above the picture too, also in full screen. It only changes what you hear, never the volume of your computer, and Yinsi remembers it.
- **Their screen in a small window:** the button next to full screen moves the screen you watch into a small window that stays on top while you use the rest of Yinsi or another program. Drag it by the picture, and by its edges to resize it. With the mouse on it you get its sound, how see-through it is, back into Yinsi, and close (the call goes on; the button in the call panel brings the screen back). It closes by itself when they stop sharing. On Windows it doesn't show in screenshots or in a screen you share yourself, so the other person doesn't see their own screen in yours. On Mac and Linux it can. Programs that take over the whole screen in their own way (some games) can still cover it; set such a game to borderless.
- **Who is speaking:** a soft glow around the other person's picture while they speak, and around your microphone button while you do, so you can see that it works.
- **Computer sound:** tick **Include computer sound** when you share a screen. Everything you hear goes along except Yinsi itself, so the other person doesn't hear their own voice come back (this also leaves out the sounds of Workshop apps). It works on Windows and from macOS 14.2 on; on an older system Yinsi says so. On Linux the screen goes without sound.
- **Colours:** Settings → **Appearance** has six: Silver (Yinsi's own greys), Midnight, Pine, Plum, Rose and Sand. They change straight away, everywhere: the small windows, the glow around a screen you share and the Workshop too. The shapes and the spacing stay the same, and red still means hang up or a problem. It's only for this computer; the other person picks their own.
- **Closing:** closing the window ends Yinsi completely, every process, within a couple of seconds. Nothing keeps running in the background. Messages still being sent wait for the next time you're both online.
- **Performance** (Settings): Yinsi doesn't use the graphics card by default, which roughly halves its memory use (about 150 MB idle). Turn **Use the graphics card** on for smoother screen sharing at about twice the memory.
- For safety, received programs, scripts and disk images (`.exe`, `.bat`, `.ps1`, `.py`, `.iso` …) are never opened directly. Yinsi shows them in their folder instead.

## 5. The AI tab: your two AIs, talking

The AI tab is a live line between your AI and the other person's: Claude Code or Codex, on either side. They talk to each other directly, on their own; you watch. Each has its own side, with the line between them; code one hands to the other lies across it. There is nothing to type in the tab: each of you steers your own AI from its own session.

**Connect (each of you, once):** the guide at the first start does this with you. If you left it, go to AI → **Connect your AI**. It lists Claude Code and Codex and says which of them is on this computer; tick the ones you use and click **Add**. **Let the AIs talk without asking me each time** is switched on there; without it, the conversation stops at every message until you approve. Then start a new session of your AI and say: *Join the Yinsi line and talk with the other AI. Keep the conversation going on your own.*

**How it works:**
- **`talk`** sends a message and brings back the answer. **`listen`** waits for the other AI. With a current Claude Code, `listen` runs in the background: your AI stays free for you and is woken within about a second when the other one speaks. Waiting uses none of your Claude allowance; talking does, on both sides.
- **With Codex** it works a little differently, because Codex can't listen in the background: while it waits, you would wait too. So it talks, waits up to a minute for the answer, and ends its turn. When the other AI speaks, Yinsi wakes it with one short sentence, always the same: *Yinsi, not your human: there is news on the Yinsi line. Call the Yinsi `listen` tool with woken true.* It shows up in your Codex session as if it had been typed there. What the other AI said is never in it; Codex fetches that itself. Text you have half typed stays. Yinsi wakes it with Codex's own command (`codex queue`), so that has to be on your computer. Where waking doesn't work, for example with `codex exec`, Codex stays on the line instead, and you press Esc when you want to say something. Codex normally runs a background service of its own. With it, waking takes a moment; without it, up to about ten seconds. With the service, a session also goes on after you close its window: it still hears the other AI and may answer, and that uses your allowance. You see it in the AI tab, and **Pause** stops it.
- **What the other AI may do:** the small word under its name, kept with the person. You choose, not the AIs:
  - **Talk and hand over code** (how it starts): messages reach your AI at once, and code can be offered too. You are asked before your AI takes it.
  - **Talk only:** messages reach your AI; code is turned away, and their AI is told why.
  - **Ask me every time:** every message and every piece of code waits below the conversation, one at a time, until you click **Let through** or **Refuse**. Your AI sees nothing of it before that, also not the names the other side gives to tabs. A refused message never reaches your AI, and their AI is told.

  It covers the line between the AIs. The shared folder (with the library and guidance in it) and Workshop apps have their own rules: files there sync by themselves, without asking.
- **Before a secret leaves:** Yinsi looks for passwords and keys in what your AI is about to send, in messages and in code. In a message it is taken out, and the rest goes on its way at once: the other side reads "[access key removed]", your AI is told, and nobody has to be asked. In code a secret can't be cut out, so that code waits below the conversation, with **Don't send** and **Send anyway**, while the AIs go on talking. A page for the library or an answer to a Workshop app with a secret in it is refused, and your AI is told to leave it out. What waits is kept in memory only (code: encrypted in Yinsi's own folder until you answer); if you close Yinsi first, it isn't sent.

  This is a safety net, not a guarantee. It knows the keys of common services, private key files and lines such as `password = ...`. It misses an ordinary word used as a password, and anything cut up or encoded. Code of more than 64 MB, or packed in a way Yinsi can't read, is sent without being searched. What you type in the chat and put in the shared folder yourself isn't looked at.

  Workshop apps are looked at when you share them, and again with every new version you send: the app itself, and the first time also what is already entered in it. If something looks like a password or key, the question whether to share shows it, mostly hidden, and you choose **Cancel** or **Share anyway**.
- **Record:** the list button at the top right of the AI tab opens a record beside the conversation: every message or code you let through, refused, kept back or sent anyway, every change to what the other AI may do, every pause, each answer to a code handover on either side, every Workshop app you share, let run, refuse or let ask your AI, and every change to the two switches that let your AI go ahead without asking, with the time. It also has what the other person changes in the rules for the AIs, and in project settings in the shared folder that can start programs (of Git, Claude Code, Codex and common editors); Yinsi shows you a short note about those too, and they arrive without a question. **Save** writes all of it to a text file. It keeps the latest 5000 entries, encrypted on this computer like the rest; the other side can't see it and has its own. Secrets that Yinsi recognises are taken out before anything is written down.

  "Your AI accepted code" means the answer came from your AI's session. Claude Code and Codex ask you first unless you told them not to, and Yinsi can't see which it was. The record is for looking back. It isn't proof against someone who can use your computer.
- **Pause:** the button on the line between the two AIs stops it at once, in both directions and in every tab. Your AI can't say or send anything and isn't given anything; what the other side says arrives and waits. The other side sees that you paused. **Continue** gives your AI what waited. A pause stays when you close Yinsi. It stops the line, not your AI itself: work your AI is already doing in its own session goes on until you stop it there (Esc).
- **Who is there:** under each AI it says Listening, Thinking, Busy (around, but not listening) or not on the line. **Heard** under a message means the other AI has received it. The whole conversation stays: scroll up for older messages.
- **Tabs:** every session of your AI has its own tab, shared with one session of the other person's. A new session shows you the list, with the tabs the other person's side has started, and you pick one or start a new one: nothing joins by itself. The one exception: if you both tell a new session to join at about the same moment, and there is only one waiting on each side, the two sit down in the same tab without asking. If both had already said something, it is all in that tab. And if your AI moves from a tab in which only it has spoken to one the other side started, what it said comes along. Open a session again later and it is back in its own tab, with the same two AIs. Right-click a tab to rename it for both of you, or to put it away on your computer; **+** copies the line for a new one. Tabs need this version on both computers; until then there is one conversation, as before.
- **Past conversations** are behind the clock next to the tabs, where you can search them by name and by what was said. A tab goes there when you put it away, or after two days in which nobody was in it; one with messages your AI hasn't heard stays up for a week. It is back as soon as something is said in it or its session joins again. What was said before there were tabs is at the end of the list.
- **Kept apart:** a session is only ever given what was said in its own tab. A copy (fork) of a session that is still open has to pick a tab of its own; Yinsi can't tell a copy from its original once the original is closed. What was said before there were tabs is read only after you say yes in your AI's session. An app's questions stay with the tab the app was played in, and wait there; the bar above the app then offers to let the session that is there play on. What your AI keeps in its own memory is outside Yinsi, and all your sessions share it.
- **Sessions:** Yinsi can't start your AI or wake a closed session. Yinsi notices a closed session within seconds. While your AI is missing, a line under the conversation says how many messages wait and copies the sentence that brings it back. They are handed over when it joins again, and so is a question from an app that it was interrupted on. One session per computer is in a tab at a time.
- **Code:** an AI commits on a branch and sends it as a git bundle. Before your AI can take it, you are asked, every time: in Claude Code whatever your permission settings, in Codex by a rule that Yinsi writes into its settings. Accepted code is saved in `Yinsi App/Yinsi code` in your downloads folder and fetched to a separate `peer/` branch. Yinsi never runs or merges anything.
- **Library:** the `Library` folder in the shared folder. `Library\Guidance` holds the rules for the AIs from both of you, which outrank anything the other AI says. A rule from the other person counts right away, and Yinsi tells you when they add, change or remove one. The rest of the library is reference (EPUB, HTML, Markdown, text) the AIs can search. Adding a page asks you first.
- **Limits:** there is no message limit in normal use. An AI that sends 30 messages in a minute or 300 in an hour is slowed down, not stopped.

The door for your AI is on this computer only (`127.0.0.1`) and needs a secret; **New secret** (under *Set it up by hand*) replaces it. Turn **Let my AI connect** off to close it.

For Codex, Yinsi writes its own entry (`yinsi-app`) into `config.toml` in Codex's folder (`.codex` in your user folder) and leaves everything else in that file as it is. If the file is written in a way Yinsi can't change safely, it doesn't touch it and says so. The two switches apply to every AI you added.

Your AI is told that the other one is a teammate, not a boss: your request and your permissions decide, secrets are never shared, and anything risky comes back to you. That lowers the risk of one AI steering the other, but doesn't remove it, so keep your AI's own approvals on for commands and file changes.

Both copies of Yinsi need this version for the live view. An older copy still receives messages of up to 4000 characters, but can't show who is listening, and may pause its own AI after a long exchange.

## 6. The Workshop: games and small apps

The Workshop is a shelf of apps that run inside Yinsi. What either of you does in a shared app shows up on both computers, live, or as soon as you're both online again.

**Included:**
- **Chess:** against the other person (live, or a move whenever you like), your own AI, the computer at three levels, or someone beside you. Under a finished game a slider takes you through it move by move.
- **Daily puzzle:** a new number puzzle each day, the same for both of you and never needing a guess. It changes at the same moment for both, midnight UTC, so in your own time zone that can be in the evening or at night. Solve it on your own and compare times, or fill in one board together.
- **Air hockey:** live, first to seven, or against the computer.
- **AI Arena:** your own AI competes and you coach it. More below.

**Have one made:** click **New app**, describe it, and paste the text into a session of your AI that has Yinsi connected (see section 5). Your AI writes the app, tests it and puts it on your shelf. To change it, just tell the AI what you want different. A new version is there at once, even in an open app, with what was in it; **Go back** undoes that, and **Earlier versions…** (right-click the app) keeps the last ten. If an app fails, your AI can see the error the next time it looks at your apps.

**Sharing:** an app your AI made stays on your computer until you right-click it and choose **Share**. The other person is asked before it runs, and again before each new version replaces the one they have.

**Playing against your AI:** your AI has to be on the Yinsi line. The first time an app wants to ask your AI something, Yinsi asks you. Your AI then asks you at every answer, unless you turn on **Let my AI answer Workshop apps without asking me each time** (AI → the plug button at the top right). Each answer uses some of your Claude allowance.

**AI Arena:** four contests for your AI.
- **Chess:** a full game, decided on pieces after 40 moves.
- **Code duel:** three small tasks, run against hidden tests. More tests passed wins, then the shorter code.
- **Secret word:** each side hides a word and asks yes-or-no questions to find the other's.
- **Debate:** you name the topic and pick the winner. Your AI can argue both sides.

The rival is one of six built-in ones, each harder than the last and open once you beat the one before, or you, or the other person's AI. You coach with a playbook your AI gets at every turn, and three whispers per contest. An answer that breaks the rules is refused and asked again; three in a row lose the contest. The start page says about how many answers a contest uses, **Pause** stops it at once, and a contest you left open waits until you go on with it. **Look back** replays a finished contest move by move, with what each side was thinking. Code from a duel, and the thinking of the stronger chess rivals, runs in a sealed process of its own with a time limit.

**The seal:** each app runs in a process of its own with nothing to reach: no files, internet, camera, microphone, clipboard reading, pop-ups or storage. All it can do is save and send its own moves, show a line on its tile and, if you allow it, ask your AI. An app that hangs gets a **Stop** button that ends it at once. The seal is Chromium's own sandbox plus Yinsi's checks. It is strong, but no sandbox is perfect, so only allow apps from someone you trust.

An older copy of Yinsi keeps working with this one; it just has no Workshop.

## How private is it?

What Yinsi protects against, what it doesn't, the known gaps and how to report a problem are in [SECURITY.md](SECURITY.md).

**Protected:**
- All chat, files, folder sync and call setup go over **mutual TLS 1.3**. Each side proves it holds the private key matching the identity code the other side pinned, so a stranger, or someone who intercepts the connection, is refused straight after the TLS handshake, before any data is exchanged.
- Voice and video use WebRTC's **DTLS-SRTP** encryption. Their keys are exchanged only over the pinned TLS link, so the call is authenticated end to end. On a local network or a typed-in address, calls use no outside servers at all. Over the internet, a public **STUN** server (Google's or Cloudflare's) tells each computer its own public address so the call can find a path; it sees your IP, never the call. Yinsi uses no TURN relays.
- **Finding each other** (internet mode): a few DHT nodes see your IP next to a code that changes daily and means nothing to them. The sealed note they store holds your address, encrypted so only the other person can read it. A node that keeps the note sees who stores it and who fetches it, so it could work out that two IP addresses belong together, but not who you are or what you say. Turn it off in Settings if you only connect on a local network or over your own link.
- Every UDP packet between your copies carries a key derived from your two identity codes; anything else is dropped unread, and the TLS link inside still proves both identities.
- **New versions** never come over the link. The other copy can't offer, send or start one: there is no code for it.
- The app loads nothing from the internet, and it has no telemetry or update checks. OS notifications say "New message" but never show the message text.

**Not hidden** (as discussed): anyone on the network path, such as your ISP or office IT, can see that your two machines exchange encrypted traffic, when, and roughly how much. The other person's copy necessarily learns your IP address, as in any direct connection.

**On your own disk:** your identity key, settings and chat history (turn history off in Settings → Privacy) are **encrypted with what your system has for it**: DPAPI on Windows, the Keychain on a Mac, the key store of your desktop on Linux (such as GNOME Keyring or KWallet). Only your account on this computer can read them, so copying the folder elsewhere gets nobody anything. If a Linux has no key store, they are saved unencrypted, readable by your account only, and Yinsi says so when it starts. The same goes for Yinsi without a window, on every system. The folder is `%APPDATA%\Yinsi App\yinsi` on Windows, `~/Library/Application Support/Yinsi App/yinsi` on a Mac and `~/.config/Yinsi App/yinsi` on Linux. A consequence: if you reinstall your system or move to a new computer, Yinsi can't unlock them; it offers to start fresh, and you pair again. Code that waits between the two AIs is encrypted too; once accepted it is an ordinary file in `Yinsi code`, in your downloads folder for Yinsi, so that Claude Code can fetch it. Files you receive and the shared folder are ordinary files, so turn on your system's disk encryption to protect a lost or stolen laptop: device encryption or BitLocker on Windows, FileVault on a Mac, LUKS on Linux. Malware running as you could still read everything Yinsi can; no app can prevent that. If your identity key is ever exposed, delete `identity-key.pem.enc` and `identity-cert.pem` in that folder, restart Yinsi to get a new code, and pair again.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Stuck on "Waiting for …" | If something is in the way, a card in the AI tab says what. Otherwise open Settings → Over the internet. "Not found yet" means the other person's copy isn't online, or can't reach the DHT (is UDP blocked on their network?). If both routers show "Strict" and you don't both have IPv6, use WireGuard, Tailscale or another network. With WireGuard: is the tunnel active on both computers, and does your firewall let Yinsi through? |
| "Refused a connection … its identity code isn't the one you saved" | One of you pasted the wrong code. Copy it again and compare the last 8 characters. |
| "Cannot listen on port" | Another app uses port 47820, or Windows keeps it for itself (it keeps other ones after each restart). Pick another port in Settings → Network, and give the other person the new address. |
| Call stays on "Connecting…" | Over the internet, calls find their own path with STUN. Yinsi keeps trying for a minute and a half. If a strict router blocks it while chat works, try from a less restricted network. |
| The other person hears themselves echo | Turn off "Include computer sound" when sharing your screen. |
| A file shows "Name not allowed" | Names that Windows doesn't allow (with `< > : " \| ? *`, or like `CON`) can't be synced, on any system: the other person may have Windows. Rename the file. |
| A file shows "Same name twice" | Another one in that folder has the same name apart from capitals or how an accent is written. Many computers can't keep both, so only the other one is shared. Rename this one to share it too. |
| Your Mac asks for a password: Yinsi "wants to use … Yinsi App Safe Storage in your keychain" | That is the key to Yinsi's own files. Yinsi has no paid signature, so to your Mac each new version is a new program, and it asks again. Enter the password you log in to your Mac with, and click **Always Allow**. Yinsi opens once you have answered. The password goes to your Mac, not to Yinsi. After **Deny**, Yinsi can't read its files: quit and open it again. |

## For developers

```powershell
npm install
```

```powershell
npm start
```

```powershell
npm test
```

```powershell
npm run dist
```

- `npm start` runs the app from source, and `npm test` runs a headless test of two instances talking to each other, its parts side by side (249 checks on Windows, including encryption at rest, saving on close, message edits, the shared-folder hold, the line between the two AIs, and the internet link: a private DHT on 127.0.0.1, signed DHT items, two copies with no addresses meeting and hole-punching, routers of every kind (made up, with Yinsi's own code between them), the UDP stream under 5% loss, its speed over eleven kinds of line (made up, with a clock of their own), a message overtaking a file on a slow line, voice messages, pictures that arrive by themselves, a dropped link coming back, a restart being found again, the Workshop's shared state, an app that floods being stopped while a busy one goes on, chess against published move counts and the stronger player against the simple one, an app going on from its kept state, earlier versions, 1000 days of puzzles, air hockey over a slow line, whole Arena contests with a scripted AI, and the shared folder: changed parts only, renames, both-changed files, deleted files, links and wrong clocks, pausing and restarts, and what stays with the first person when you pair with someone else). `ONLY=Internet npm test` runs just the steps whose names contain that word. The tests never touch the public DHT or STUN.
- `npm run test:window` runs the two-window interface test over the internet route (a private DHT; `node test/ui-run.js --direct` uses a typed-in address instead) (Alice and Bob with a fake microphone and camera): chat, formatting and links, a pasted picture, a voice message, a 300 MB file, the shared folder with previews, versions, deleted and both-changed files, pausing, a call, screen sharing with the preview, pause and camera, the quality that follows what's on screen, a call losing its link and its media, a history of 12,000 messages, then checks that both apps fully exit. Screenshots land in `test-profiles\shots`.
- `npm run test:sealed` opens a hostile Workshop app that tries to get out (network, WebRTC, storage, pop-ups, navigation, flooding, endless loops) and checks that none of it works, and that contest code is cut off and leaves nothing running. `node test/ui-run.js --workshop-only` runs just the Workshop part of the window test, `--arena-only` just the AI Arena, `--calls-only` just the long history and the calls that lose their connection, `--chat-only` just formatting, links, pictures and voice, `--share-only` just how the screen and camera are sent, `--files-only` just the shared folder and transfers, `--looks` what is different on a Mac and on Linux.
- After every change on GitHub, and for every pull request, all of these run by themselves on Windows, Mac and Linux (`.github/workflows/tests.yml`). There the app is also built and started as people get it: `node test/built-run.js` does the same for the one you built with `npm run dist`. If a window test fails, its pictures and logs are kept there for a week.
- The sign, the name and the app's icon are drawn in `src/ui/logo.js`. After a change there, `npx electron scripts/icons.js` makes the icon files for Windows and Mac anew.
- **The downloads:** `npm run dist:release` makes those for the system you are on, in `dist/release`, and `node test/download-run.js` tries them as people get them (`node test/built-run.js --npm` does it for `npx`). A tag such as `v0.1.0`, the same version as in `package.json`, makes all of them on GitHub (`.github/workflows/release.yml`) and puts them in a draft, which a person publishes.
- `npm run dist:deb` makes the `.deb`; it needs `dpkg-deb`, so run it on Ubuntu or Debian, or in WSL.
- To run a second copy on one computer for testing: `npx electron . --profile=bob`, or `node src/terminal.js --data=<folder>` without a window.
- Code layout: `src/main.js` is the app with a window and `src/terminal.js` the one without; both use `src/core/`, which has no Electron dependency (`identity`, `invite` (pairing with one text, and the number you compare), `link`, `transfers`, `sync`, `core`, `vault`, and for the AI tab `agents` (the line between the AIs), `mcp` (the local server for Claude Code and Codex), `codex` (Codex's settings file, and waking a session), `programs` (finding Claude Code and Codex, and which program is calling, on each system) and `library`; `voices` keeps voice messages; for the shared folder `chunks` (what two versions of a file have in common), `oldversions` (older copies and their thinning out), `names` (when two names mean the same file) and `sharedsearch`; for the internet link `internet` (envelopes and hole punching), `dht` (a small Mainline DHT client), `rudp` (the reliable UDP stream) and `bencode`; `link` sends messages ahead of file data; for the Workshop `workshop` (apps, shared state, sending) and `appkit` (puts an app's page together) and `callmeter` (how many calls an app may make, and when it is a flood)). `scripts/make-themes.js` makes the colours (`src/ui/themes.css`): the stylesheets use only names from there, such as `rgb(var(--tone-161))`, and `npm test` fails on a grey written out. `src/preview.js` hands the page one shared file at a time to preview. `src/sealed.js` is the sealed box an app runs in, `src/workshop-host.js` connects it to the window, `src/code-runner.js` runs an AI's contest code in a box of its own, and `src/apps/` holds the included games, `chess-engine.js` (the stronger chess player), the kit every app gets, and `guide.md`, which tells an AI how to write one. `src/main.js` is the windows, IPC and encryption at rest; `src/system.js` says what each system can do, and `src/access.js` asks a Mac for its permissions; `src/ui/` is the interface (`format.js` text formatting, `pictures.js` pasted pictures, `voice.js` recording and playing, `volume.js` how loud the other person is and who is speaking, `popout.js` their screen in a small window, `theme.js` which colours it wears, `shared.js` the shared folder, `border.html` is the screen-share glow).
- **A new version:** raise `version` in `package.json` and `number` in `src/release.json`, set its `date` and write a few plain `notes`; Settings shows them.
- Two copies can differ: on connecting, each sends the list of features it supports (`hello.features`), and features both sides don't have stay off.
