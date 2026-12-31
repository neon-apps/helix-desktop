// Runs in an isolated world with access to a small, safe bridge only.
// The web app can feature-detect `window.helix` to know it's running inside
// the desktop shell and, optionally, drive the Dock/taskbar badge itself.
// Nothing here exposes Node or the filesystem to page code.
const { contextBridge, ipcRenderer } = require('electron');

// Whether this page is the tab on screen. main.js answers once up front and
// then sends every change; the page hears about it as a 'helix:tab-change'
// event on window.
let tabActive = true;
try {
  const state = ipcRenderer.sendSync('tab:get-state');
  tabActive = !(state && state.active === false);
} catch {
  /* not a tab: treat as on screen */
}
ipcRenderer.on('tab:state', (_e, state) => {
  const next = !(state && state.active === false);
  if (next === tabActive) return;
  tabActive = next;
  window.dispatchEvent(new Event('helix:tab-change'));
});

contextBridge.exposeInMainWorld('helix', {
  isDesktop: true,
  platform: process.platform,
  // App shell version (e.g. "1.0.4") so the web UI can show it + tell users when
  // to update. Resolved synchronously at load from the main process.
  version: ipcRenderer.sendSync('helix:get-version'),
  setBadge: (count) => ipcRenderer.send('helix:set-badge', count),
  // True from v1.0.5: the shell draws its own top bar with back/forward,
  // refresh, copy link and feedback, so the web app hides its floating
  // options button.
  toolbar: true,
  // Bring the window to the front (v1.0.7+), e.g. when a notification is
  // clicked while Helix is in the background or minimized. The tab that asks
  // comes to the front with it (v1.1.0+).
  focus: () => ipcRenderer.send('helix:focus'),
  // Tabs (v1.1.0+). Every tab runs its own copy of the web app, so anything
  // that should happen once per app (OS notifications, the softphone) checks
  // these. isActive(): this tab is the one on screen. show(): bring this tab
  // up without taking focus from another app (an incoming call).
  tabs: {
    isActive: () => tabActive,
    show: () => ipcRenderer.send('tab:show'),
  },
  // From v1.2.0 the page can record the screen (getDisplayMedia works).
  // recording(true) while it does, so a hidden window keeps up.
  screen: true,
  // From v1.3.0 the page may use the camera, too (its circle in a recording).
  camera: true,
  recording: (on) => ipcRenderer.send('helix:recording', on === true),
});
