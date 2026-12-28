'use strict';
// The one bridge between a Workshop app and Yinsi. sealed.js decides which
// calls exist; apps use it through the `yinsi` object in apps/kit.js.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('yinsiBridge', {
  call: async (name, ...args) => {
    const r = await ipcRenderer.invoke('app:call', String(name), ...args);
    if (r.error !== undefined) throw new Error(r.error);
    return r.value;
  },
  on: (cb) => { ipcRenderer.on('app:event', (_e, name, data) => cb(name, data)); },
});
