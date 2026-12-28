// The `yinsi` object every Workshop app gets. Runs inside the app's own sealed
// page, before the app's code. See guide.md for how apps use it.
(() => {
  'use strict';
  const bridge = window.yinsiBridge;
  const info = window.yinsiInfo || {};
  delete window.yinsiInfo;
  const wear = (theme) => { document.documentElement.dataset.theme = theme || 'silver'; }; // Yinsi's colours, see kit.css
  wear(info.theme);
  const listeners = { people: [], live: [], ai: [] };
  const stores = {};
  const KEEP_AFTER = 100;
  const copy = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

  // The same "random" numbers on both computers: they come from the action's id.
  function randomFrom(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return () => {
      h = (h + 0x6D2B79F5) | 0;
      let t = Math.imul(h ^ (h >>> 15), 1 | h);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function makeStore({ space, initial, reduce, change }) {
    const start = () => copy(typeof initial === 'function' ? initial() : initial);
    let events = [];
    let round = '';
    let loaded = false;
    let before = 0; // actions the kept state already holds
    let since = 0; // actions worked through since Yinsi last kept the state
    const store = { state: start(), ready: null };
    // So that opening stays quick however long this has been in use.
    const keep = () => {
      if (since < KEEP_AFTER || !events.length) return;
      since = 0;
      const json = JSON.stringify(store.state);
      if (json) bridge.call('keep', space, before + events.length, events[events.length - 1].id, json).catch(() => {});
    };
    // An action the reducer refuses (throws on) changes nothing, on both sides.
    const step = (state, e) => {
      const draft = copy(state);
      try {
        const next = reduce(draft, copy(e.a), { by: e.by, ai: e.ai, at: e.at, id: e.id, random: randomFrom(`${round} ${e.id}`) });
        return { state: next === undefined ? draft : next };
      } catch (err) { return { state, error: err }; }
    };
    const show = (last) => { if (change) change(store.state, { last, round }); };
    store._events = (msg) => {
      if (msg.add) {
        if (!loaded) return;
        for (const e of msg.add) {
          if (events.some((x) => x.id === e.id)) continue;
          events.push(e);
          const r = step(store.state, e);
          store.state = r.state;
          store._refused = r.error ? { id: e.id, error: r.error } : store._refused;
        }
        since += msg.add.length;
        keep();
        show(msg.add[msg.add.length - 1]);
        return;
      }
      events = msg.events; // after `state`, if Yinsi kept one
      round = msg.round;
      loaded = true;
      since = events.length;
      before = msg.after || 0;
      let state = 'state' in msg ? msg.state : start();
      for (const e of events) { const r = step(state, e); state = r.state; if (r.error) store._refused = { id: e.id, error: r.error }; }
      store.state = state;
      show(null);
      keep();
    };
    /**
     * Do something. Resolves once it counts; rejects with the reducer's reason
     * if refused. It is tried here first: a refused action is never sent, or it
     * could turn legal later, when something from the other side slots in before it.
     */
    let queue = Promise.resolve();
    const add = (name, action) => {
      const run = queue.then(() => send(name, action));
      queue = run.catch(() => {});
      return run;
    };
    const send = async (name, action) => {
      await store.ready;
      const trial = step(store.state, { a: copy(action), by: info.me, ai: name === 'actForAi', at: Date.now(), id: 'trial' });
      if (trial.error) throw trial.error;
      const id = await bridge.call(name, space, action);
      if (store._refused && store._refused.id === id) throw store._refused.error;
    };
    store.act = (action) => add('act', action);
    store.actForAi = (action) => add('actForAi', action);
    store.reset = () => bridge.call('reset', space).then(() => {});
    store.ready = bridge.call('read', space).then((m) => { if (!loaded) store._events(m); });
    return store;
  }

  const yinsi = {
    get me() { return info.me; },
    get other() { return info.other; },
    get names() { return info.names; },
    get together() { return info.together; },
    get connected() { return info.connected; },
    get here() { return info.here; },
    get ai() { return info.ai; },
    open(options) {
      const space = options.space === 'private' ? 'private' : 'shared';
      if (typeof options.reduce !== 'function') throw new Error('yinsi.open needs a reduce function');
      if (stores[space]) throw new Error(`The ${space} space is already open`);
      stores[space] = makeStore({ ...options, space });
      return stores[space];
    },
    live(data) { bridge.call('live', data).catch(() => {}); },
    askAI(text) { return bridge.call('askAI', String(text)); },
    run(code, inputs) { return bridge.call('run', String(code), inputs); },
    status(text) { bridge.call('status', String(text || '')).catch(() => {}); },
    on(name, fn) { if (!listeners[name]) throw new Error(`No event ${name}`); listeners[name].push(fn); },
    random: randomFrom,
  };
  window.yinsi = Object.freeze(yinsi);

  const tell = (name, data) => { for (const fn of listeners[name]) try { fn(data); } catch (e) { console.error(e); } };
  bridge.on((name, data) => {
    if (name === 'events') { if (stores[data.space]) stores[data.space]._events(data); }
    else if (name === 'people') { Object.assign(info, data); tell('people', yinsi); }
    else if (name === 'live') tell('live', data);
    else if (name === 'theme') wear(data);
    else if (name === 'ai') { info.ai = data; tell('ai', data); }
  });
})();
