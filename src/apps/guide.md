# Making an app for Yinsi's Workshop

An app is one self-contained HTML page. It appears on a shelf in Yinsi and both people can use it live. Write it to a file, save it with app_save, check it with app_test (you get its errors and a picture), and fix what you see. If the app is open while you save a new version, your human sees it right away, with the state that was in it, so keep your reducer able to read older actions. Errors your human ran into show up in app_list. Your human opens it from the shelf, and decides whether to share it with the other person.

## The box it runs in
No network, files, storage (localStorage, IndexedDB, cookies), popups, alert/confirm/prompt, web workers, WebGL or downloads. No external scripts, fonts or images: inline everything, draw with CSS, SVG or a 2D canvas. Images can be data: or blob: URLs. Sound with WebAudio works after a click. The page can be up to 1 MB. It fills a panel about 1000 x 700, and sometimes the whole window, so lay it out to resize. A `<form>` can't submit in the box, and its submit event never comes: use a button's click, and the Enter key on the input.

## State: actions and a reducer
Never keep anything you want remembered or shared in plain variables. Send an action; Yinsi stores it and gives the same actions in the same order to both computers, where your reducer works out the same state.

```html
<div id="n"></div><button class="primary" onclick="count.act({ add: 1 })">Add</button>
<script>
const count = yinsi.open({
  initial: { total: 0, by: { p1: 0, p2: 0 } },
  reduce(state, action, info) {            // change state in place, or return a new one
    if (action.add !== 1) throw new Error('Only one at a time'); // refused: nothing changes, act() rejects
    state.total++;
    state.by[info.by]++;
  },
  change(state) { document.getElementById('n').textContent = state.total; } // runs at the start and after every change
});
</script>
```

- `yinsi.open({ space, initial, reduce, change })` gives a store. `space: 'shared'` (default) is the same for both people; `'private'` stays on this computer. You can open one of each.
- `store.act(action)`: plain JSON, up to 64 KB. A promise; it rejects with your reducer's error if refused. `store.state` is the current state. `store.reset()` starts a new round from `initial` for everyone in that space. `store.ready` resolves when what was saved has loaded.
- `reduce` must give the same result on both computers: use only `state`, `action` and `info`. No Date, Math.random, yinsi.* or outside variables in it. `info` has `by` ('p1' or 'p2'), `at` (time in ms), `random()` (0 to 1, the same on both sides), `id` and `ai` (true if an AI made the move).
- Check every action in `reduce`: whose turn it is, whether the move is legal. Actions made while apart arrive later and are slotted into their place, so the state can change by more than one step. Always draw from the whole state.
- Don't put "me" or yinsi.me in an action; use `info.by`.
- Don't act on every mouse move. For quick things that needn't be kept (a cursor, a paddle, a stroke being drawn) use `yinsi.live(data)`, up to 60 a second, 4 KB each. It only arrives while the other person has the app open.

## People
`yinsi.me` and `yinsi.other` are 'p1' or 'p2'; `yinsi.names[yinsi.me]` is a name. `yinsi.together`: this app is shared with them. `yinsi.connected`: they are online. `yinsi.here`: they have this app open now.
`yinsi.on('people', fn)` when that changes. `yinsi.on('live', fn)` for live data. `yinsi.status('Your move')` sets the line on the app's tile.
An app should be useful or fun for one person too, as the other is often away.

## Asking an AI
`const text = await yinsi.askAI('...')` puts a question to the Claude Code of whoever has the app open, if they allow it for this app. Describe the situation fully each time and say exactly what form the answer should have, for example one word. Check the answer; if it can't be used, ask again and say why. Record the result with `store.actForAi(action)`. `yinsi.ai` is 'listening', 'thinking', 'here' or 'off', and `yinsi.on('ai', fn)` follows it. It costs their Claude allowance, so ask only when something needs deciding. It can take a while, or fail: show that, and catch errors.

## Running code
`const results = await yinsi.run(code, inputs)` runs JavaScript from a person or an AI in a separate sealed process, so a mistake or an endless loop can't hurt your app. `code` defines a function `solve`, called once for each of up to 50 inputs. You get one `{ value }` or `{ error }` per input. It has 1.5 seconds per input and 8 in all.

## Look
Yinsi is dark frosted glass in one colour: silver, or another theme its human picked in Settings. Calm, spacious, subtle. The page starts with that style: a transparent background, and classes `card`, `row`, `col`, `spread`, `center`, `pill`, `dot` (`on`), `muted`, `small`, and buttons `primary` or `quiet`. Variables: --text, --text-2, --text-3, --glass, --glass-2, --glass-3, --stroke, --stroke-2, --silver, --danger. Use these variables rather than greys of your own, so the app follows the theme. Tools stay in that one colour. Games may add color where it helps play, such as telling the players apart. Keep it usable by keyboard, and make text at least 13px.

## Testing
app_test runs the saved app hidden, with empty state, and returns console output, errors and a picture. `script` runs in the page after it loads (it may use await), and what it returns comes back. In a test only, `yinsiBridge.call('actAs', 'p2', 'shared', action)` plays the other person, and `ai_answers` are given to askAI in order.
