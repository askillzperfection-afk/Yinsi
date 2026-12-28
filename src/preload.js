'use strict';
// The only bridge between the page and the app. The page can call just these
// channels: no Node.js, no file system, no shell.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const INVOKE = new Set([
  'state', 'config:update', 'pair:folder', 'pair:holds', 'pair:invite', 'pair:withdraw', 'pair:look', 'pair:accept', 'pair:compared', 'chat:send', 'chat:clear', 'chat:sendFiles',
  'chat:edit', 'chat:deleteBoth', 'chat:deleteMine', 'chat:react', 'chat:ttl', 'chat:typing', 'chat:sendPicture', 'chat:sendVoice', 'voice:data', 'picture:data', 'link:open',
  'shared:quarantine', 'shared:release', 'shared:discard',
  'ai:state', 'ai:name', 'ai:hide', 'ai:back', 'ai:find', 'ai:let', 'ai:out', 'ai:record', 'ai:saveRecord', 'ai:config', 'ai:setup', 'ai:connect', 'ai:allow',
  'xfer:accept', 'xfer:decline', 'xfer:cancel', 'xfer:open', 'xfer:reveal', 'path:open', 'path:reveal',
  'shared:list', 'shared:upload', 'shared:mkdir', 'shared:remove', 'shared:open', 'shared:reveal',
  'shared:versions', 'shared:restore', 'shared:search', 'shared:preview', 'shared:undelete', 'shared:both', 'shared:settle', 'xfer:pause', 'dialog:pickFolder', 'clipboard:write',
  'ws:list', 'ws:picture', 'ws:open', 'ws:close', 'ws:stop', 'ws:place', 'ws:cover', 'ws:permit', 'ws:ai', 'ws:letPlay', 'ws:allow', 'ws:check', 'ws:share', 'ws:remove', 'ws:versions', 'ws:goBack', 'ai:allowApps',
  'call:send', 'access:check', 'access:list', 'access:open', 'screen:sources', 'screen:select', 'share:state', 'pop:look', 'pop:move', 'pop:back', 'gfx:get', 'gfx:set', 'app:restart',
]);
const EVENTS = new Set([
  'status', 'chat', 'chat-reset', 'transfer', 'shared-changed', 'shared-status', 'shared-progress', 'notice', 'call',
  'config', 'guest', 'typing', 'agents', 'workshop', 'ws:offered', 'ws:permit', 'ws:gone', 'ws:stuck', 'ws:full', 'ws:swapped',
]);

contextBridge.exposeInMainWorld('yinsi', {
  invoke: (channel, ...args) => {
    if (!INVOKE.has(channel)) return Promise.reject(new Error(`Unknown channel ${channel}`));
    return ipcRenderer.invoke(channel, ...args);
  },
  on: (event, cb) => {
    if (!EVENTS.has(event)) throw new Error(`Unknown event ${event}`);
    const h = (_e, data) => cb(data);
    ipcRenderer.on(event, h);
    return () => ipcRenderer.off(event, h);
  },
  pathForFile: (file) => webUtils.getPathForFile(file),
});
