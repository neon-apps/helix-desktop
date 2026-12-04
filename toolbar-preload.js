// Bridge for the top bar (toolbar.html) only. The Helix page itself uses
// preload.js. Exposes a few calls and nothing else: send a button action to
// the main process, drive find-in-page, work the tab strip, and receive the
// page's navigation state. offline.html reuses it for its "Try again" button
// (the 'retry' action).
const { contextBridge, ipcRenderer } = require('electron');

const ACTIONS = new Set(['back', 'forward', 'reload', 'copy', 'feedback', 'retry']);

contextBridge.exposeInMainWorld('helixBar', {
  send: (action) => {
    if (ACTIONS.has(action)) ipcRenderer.send('toolbar:action', action);
  },
  find: (q) => ipcRenderer.send('toolbar:find', {
    text: String((q && q.text) || ''),
    forward: !(q && q.forward === false),
    findNext: !!(q && q.findNext),
  }),
  findClose: () => ipcRenderer.send('toolbar:find-close'),
  tabs: {
    create: () => ipcRenderer.send('tabs:new'),
    activate: (id) => ipcRenderer.send('tabs:activate', Number(id)),
    close: (id) => ipcRenderer.send('tabs:close', Number(id)),
    move: (id, index) => ipcRenderer.send('tabs:move', { id: Number(id), index: Number(index) }),
    menu: (id) => ipcRenderer.send('tabs:menu', Number(id)),
  },
  onState: (cb) => {
    ipcRenderer.on('toolbar:state', (_e, state) => cb(state));
    ipcRenderer.send('toolbar:ready');
  },
});
