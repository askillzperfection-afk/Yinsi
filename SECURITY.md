# What Yinsi protects against, and what it doesn't

Yinsi connects two people and their coding agents directly. That brings messages, code, files and small apps from another person, and from their AI, onto your computer. This page says what Yinsi does about that, where it stops, and how to report a problem.

**Nobody outside the project has checked Yinsi yet.** What follows describes how it is built. It is not a guarantee.

## Report a problem

Please don't open a public issue for something that could be used against people.

On Yinsi's GitHub page, go to **Security → Report a vulnerability**. Only you and the maintainer can read what you write there. Helpful to include:

- the version (**Settings → Version**) and your system: Windows, Mac or Linux, and which version;
- what someone could do with it, and what they need first: nothing, a place on your network, or being the person you are paired with;
- the steps to see it happen.

Please leave out real passwords, keys and private conversations.

Yinsi is made by one person, so an answer can take some days. Please give the fix time to reach people before you publish the details. If you want to be named, you will be. There is no reward.

Only the newest version gets fixes. Yinsi doesn't look for updates by itself, so check now and then whether there is a new one.

## Strangers

| Someone who | What stops them |
|---|---|
| listens in on the connection | Everything between the two computers is encrypted: TLS 1.3, and WebRTC's own encryption for calls. |
| pretends to be the other person | Each side has to prove that it holds the key behind the identity code the other one saved. Anyone else is refused before a single message or file is exchanged. |
| uses your invite first, or swaps it or a code for their own | **You do.** Compare the number of six digits that Yinsi shows once you're connected, on a call or in a different app than you used for the invite. If someone is in between, you see two different numbers, except with a chance of about one in 50,000 at most. Until you have compared it, you can't be sure who is on the other side. |
| runs a website you visit | The door for your AI answers only on your own computer, needs a secret, and refuses requests that come from web pages. |
| copies Yinsi's own folder | Your key, settings, chat history, the AIs' conversations and code that waits between them are encrypted for your account on this computer, with what the system has for it. On a Linux without a key store they aren't, and in the version without a window they never are; Yinsi says so when it starts. |

There is no Yinsi server and no account, so there is nothing of yours to steal there. The app sends no usage data.

**What strangers can still see:**

- Your internet provider or office network can see that two computers exchange encrypted data, when, and about how much.
- To find each other over the internet, Yinsi uses the public network that BitTorrent also uses, and sometimes a STUN server from Google or Cloudflare. They see your IP address, never what you say. A few computers in that network keep an encrypted note with your address for the other person. Such a computer can't read it, but could work out that two IP addresses belong together. Until you have connected for the first time, someone who has both of your codes, or your invite, could look addresses up. You can turn this off under **Settings → Over the internet** if you connect another way.
- Someone on your own network can tell that Yinsi is running, and can see your identity code. The code isn't secret and gives no access.

## The person you are paired with

**Yinsi assumes that you trust the person you are connected with.** Pair only with someone you would work with. The limits below are there for mistakes, for an AI that goes wrong and for files that aren't what they seem. They are not built to hold off a partner who means harm and changes their own copy of Yinsi.

**What they can't do without your yes:**

- **Hand code to your AI.** It can be sent right away, but Claude Code or Codex asks you before your AI takes it. Set the other AI to **Talk only** and code is turned away. Yinsi never runs or merges it.
- **Put a program in your shared folder.** Programs, installers and shortcuts wait until you release them.
- **Run a Workshop app here.** You are asked before an app of theirs runs, and again for every new version.
- **Send you a file in the chat.** You accept it first. Pictures and voice messages do arrive by themselves.
- **Update Yinsi.** A version never comes from the other person.

**When you pair with someone else later,** what was meant for the first person stays with them: what your AI said to theirs, chat messages and changes that hadn't arrived, and files still on their way. The shared folder too: the new person starts with an empty one, unless you choose to share the files that are in it. Even then they can't see what was deleted or replaced before.

**What they can do:**

- See your IP address.
- Keep, copy or record whatever you say, send or show. Deleting for both and disappearing messages rely on their copy of Yinsi doing as it is asked.
- Add, change and delete files in the shared folder. What is replaced or deleted is kept in the version history for a while.
- Put scripts, archives and documents there. These arrive without waiting. Scripts, archives and the kinds of documents that can carry a program are marked as downloaded on Windows, so that it can warn you. Mac and Linux get no such mark. Look before you open them.
- Write to your AI. More on that below.

## The other AI

Text from outside can steer an AI. A message can be written, on purpose or by accident, so that your AI does something you didn't want. No program can rule that out today, and Yinsi can't either.

**What Yinsi does:**

- You choose what the other AI may do: only talk, also hand over code, or ask you every time. Your own copy of Yinsi enforces that, whatever theirs does.
- The guide at the first start lets the AIs talk without asking you at every message. The switch for that is in plain view and you can turn it off, there or later. Taking code, changing files and running commands still ask you.
- **Pause** stops the line at once, in both directions.
- Your AI is told that the other one is a teammate and not a boss, and that your permissions decide.
- What your AI is about to send is searched for passwords and keys first. In a message, what looks like one is taken out before it goes. Code that seems to have one in it waits for you.
- An app your AI made is searched the same way when you share it, and so is each new version you send. If something looks like a password or key, you see it, mostly hidden, before you decide.
- A record shows what you let through, refused and changed.

**What stays with you:**

- **Keep your AI's own questions on** for commands and changes to files. They are the last stop between a message and your computer. Yinsi can't see or limit what your AI does outside of Yinsi.
- "Your AI asks you" depends on Claude Code or Codex. For Claude Code, Yinsi marks those steps as needing a person; for Codex it writes that into Codex's settings. It can't check that you were asked, and a setting of yours that switches all questions off may go before it.
- The secret of the door is in the settings of the AI you added it to, as text. Whoever can read your files can read it.
- Yinsi wakes Codex by putting one fixed sentence into its session. Nothing the other side wrote is in that sentence.
- The search for secrets is a safety net. It knows common kinds of keys, and misses an ordinary word used as a password or anything cut up or encoded. Code of more than 64 MB, or packed in a way Yinsi can't read, is sent without being searched, and without a warning.
- The record is for looking back. It is no proof against someone who can use your computer. What you allow in Claude Code or Codex itself isn't in it: Yinsi only sees its own switches.

## Workshop apps

Each app runs in a closed-off process of its own: no files, internet, camera, microphone or clipboard, and nothing of Yinsi beyond saving and sending its own moves and, if you allow it, asking your AI. One that floods Yinsi with calls or uses too much memory is stopped. One that hangs gets a **Stop** button.

This rests on the sandbox in Chromium, the browser engine that Yinsi is built with. Holes in it are found and closed regularly, and a fix reaches you only with a new version of Yinsi. So allow apps only from someone you trust.

## Your own computer

- **Programs that run under your account** can read everything Yinsi can. No app can prevent that.
- **Received files, accepted code and the shared folder** are ordinary files. Turn on your system's disk encryption in case the computer gets lost.
- **The app has no paid signature**, so Windows and Mac warn when you first open a download. Take it only from Yinsi's own page or with `npx yinsi-app`. The downloads are built on GitHub's computers from the public source, and you can [check that](HANDBOOK.md#1-install-both-of-you) for the file you have.

## Known gaps

These are known and not solved yet:

- **Guidance in the shared folder.** Your AI is given the files in `Library\Guidance` as rules from both of you, and the other person can put files there too. They count right away. Yinsi tells you when the other person adds, changes or removes one, and writes it in the record; it doesn't ask you first. The choice of what the other AI may do doesn't cover this folder.
- **The rest of the library.** The same goes for its other pages, which your AI reads as reference.
- **Settings of a project in the shared folder** (such as `.git`, `.claude`, `.vscode` and `.mcp.json`) arrive like any other file, and the programs that read them can start something because of them. Yinsi tells you when the other person adds or changes one of the common ones, and writes it in the record; it doesn't ask you first, and it doesn't know every program's settings. Keep projects you work on outside the shared folder, or look at those files before you open the project.
- **Pause and "ask me every time" cover the conversation and code,** not the library or the names and descriptions of apps.
- **What you do yourself isn't searched for secrets:** what you type in the chat, put in the shared folder, or enter in a Workshop app after you shared it.
- **Workshop apps that may ask your AI.** What such an app asks reaches your AI as text, also when the app came from the other person. The choice of what the other AI may do doesn't cover it. You decide per app.
- **If the system can't encrypt** Yinsi's own files, they are saved unencrypted. Yinsi tells you when it starts. This happens on a Linux without a key store, and always in the version without a window (`src/terminal.js`): there, anyone who gets at your files has your identity and your conversations.
- **Files from the other person carry no mark on Mac and Linux.** Windows warns you before you run a script that came from outside. On the other two nothing does. Programs and installers wait for you on all three.
