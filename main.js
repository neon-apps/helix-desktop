// Helix desktop shell.
//
// This is a thin native wrapper around the live Helix web app. It embeds no
// product code and holds no secrets — it just loads https://helix.neonapps.co
// in a native window and layers on the things a browser tab can't do: a Dock /
// taskbar unread badge, real OS notifications, "open external links in the
// system browser", persisted window size, and silent auto-updates of the shell
// itself. Because the window points at the live site, every Helix product
// change ships instantly with zero app update; electron-updater only matters
// when THIS shell changes (Electron version, native behaviour below).

const { app, BrowserWindow, WebContentsView, shell, Menu, nativeImage, ipcMain, session, systemPreferences, dialog, clipboard, net, desktopCapturer, screen } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');

// The site the shell wraps. Overridable so `npm run dev` can point at a local
// Next server (HELIX_URL=http://localhost:3000).
const HELIX_URL = process.env.HELIX_URL || 'https://helix.neonapps.co';
const HELIX_HOST = new URL(HELIX_URL).host;

// Development only: a separate profile (cookies, saved tabs, single-instance
// lock), so a dev run never talks to an installed Helix that is already open.
if (process.env.HELIX_USER_DATA) app.setPath('userData', process.env.HELIX_USER_DATA);

const isMac = process.platform === 'darwin';

// Custom URL scheme: helix://tasks/123 opens https://helix.neonapps.co/tasks/123
// in this app. The web app sends people here from a normal browser tab when
// they turn on "Open Helix links in the desktop app" (see /download).
const PROTOCOL = 'helix';

/** helix://<path> (or a full Helix https URL) -> the Helix URL to load, or null. */
function deepLinkToUrl(link) {
  if (typeof link !== 'string') return null;
  try {
    if (link.startsWith(`${PROTOCOL}:`)) {
      // Take everything after "helix:" as a path: helix://tasks/1, helix:///tasks/1
      // and helix://tasks/1?x=1#y all land on /tasks/1 of the Helix site.
      const rest = link.slice(PROTOCOL.length + 1).replace(/^\/+/, '');
      const target = new URL(`/${rest}`, HELIX_URL);
      return target.host === HELIX_HOST ? target.toString() : null;
    }
    const u = new URL(link);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && u.host === HELIX_HOST) return u.toString();
  } catch {
    /* not a URL */
  }
  return null;
}

// A link that arrives before the window exists (cold start from a helix:// link).
let pendingDeepLink = null;

function openDeepLink(link) {
  const url = deepLinkToUrl(link);
  if (!url) return;
  if (!mainWindow) {
    pendingDeepLink = url;
    // macOS keeps running with no window; a link should bring one back.
    if (app.isReady()) createWindow();
    return;
  }
  focusMainWindow();
  // A link to a page that is already open goes to that tab.
  const existing = tabs.find((t) => sameUrl(tabUrl(t), url));
  if (existing) activateTab(existing.id);
  else openTab(url);
}

function sameUrl(a, b) {
  const norm = (u) => String(u || '').replace(/#.*$/, '').replace(/\/+$/, '');
  return norm(a) === norm(b);
}

function focusMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  const wc = activeWC();
  if (wc) wc.focus();
}

// Where we remember window bounds between launches.
const stateFile = path.join(app.getPath('userData'), 'window-state.json');

function readWindowState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return { width: 1280, height: 860 };
  }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed() || win.isMinimized()) return;
  try {
    fs.writeFileSync(stateFile, JSON.stringify(win.getBounds()));
  } catch {
    /* best-effort only */
  }
}

let mainWindow = null;

// Height of the native top bar (toolbar.html). The macOS traffic lights are
// centred inside it via trafficLightPosition.
const TOOLBAR_HEIGHT = 40;

// Helix's own canvas in its dark and light mode (web app: app/globals.css,
// html.ov-app), and the mode Helix was last seen in. The window, the top bar
// and the offline screen use it whenever there is no Helix page to look at.
const HELIX_BG = { dark: 'rgb(17, 17, 19)', light: 'rgb(244, 244, 246)' };
let helixTheme = 'dark';

/** Remember the mode of the page whose background colour this is. */
function rememberTheme(css) {
  const m = /^rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/.exec(css);
  if (!m || Number(m[4] ?? 1) < 0.5) return;
  const theme = (0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3]) / 255 > 0.6 ? 'light' : 'dark';
  if (theme === helixTheme) return;
  helixTheme = theme;
  scheduleSaveTabs();
}

function pageWebPreferences() {
  return {
    preload: path.join(__dirname, 'preload.js'),
    contextIsolation: true,
    nodeIntegration: false,
    spellcheck: true,
  };
}

function createWindow() {
  const state = readWindowState();
  helixTheme = readSavedTabs().theme;
  toolbarBackground = HELIX_BG[helixTheme];

  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 480,
    minHeight: 600,
    backgroundColor: HELIX_BG[helixTheme],
    title: 'Helix',
    // macOS takes the Dock icon from the app bundle; this is the window/taskbar
    // icon on Windows and Linux, so it uses the edge-to-edge tile.
    icon: path.join(__dirname, isMac ? 'assets/icon.png' : 'assets/icon-win.png'),
    // macOS: no title bar; the traffic lights sit inside our own top bar
    // instead of floating over the page.
    titleBarStyle: isMac ? 'hidden' : 'default',
    ...(isMac ? { trafficLightPosition: { x: 16, y: 13 } } : {}),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'toolbar-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const win = mainWindow;
  win.loadFile(path.join(__dirname, 'toolbar.html'), { query: { platform: process.platform } });
  // The window title follows the Helix page, not toolbar.html.
  win.on('page-title-updated', (e) => e.preventDefault());
  win.webContents.on('before-input-event', handleTabShortcut);

  win.on('resize', layoutViews);
  ['enter-full-screen', 'leave-full-screen'].forEach((evt) =>
    win.on(evt, () => { layoutViews(); pushToolbarState(); })
  );

  // Persist size/position.
  ['resize', 'move', 'close'].forEach((evt) => win.on(evt, () => saveWindowState(win)));

  // Mouse back/forward buttons (Windows/Linux) and three-finger swipes (macOS).
  win.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward') runAction('back');
    if (cmd === 'browser-forward') runAction('forward');
  });
  win.on('swipe', (_e, dir) => {
    if (dir === 'left') runAction('back');
    if (dir === 'right') runAction('forward');
  });

  win.on('close', () => {
    saveTabsNow();
    windowClosing = true;
  });
  win.on('closed', () => {
    stopOfflineRetry();
    // The pages live in views, which the window does not tear down for us:
    // close them, or a closed window would keep a page (and its softphone)
    // running unseen.
    for (const tab of tabs) {
      const wc = tabWC(tab);
      if (wc) wc.close();
    }
    if (offlineView && !offlineView.webContents.isDestroyed()) offlineView.webContents.close();
    offlineView = null;
    offlineAttached = false;
    attachedView = null;
    tabs = [];
    activeTabId = null;
    mainWindow = null;
    windowClosing = false;
  });

  restoreTabs();
}

// ---- Tabs ---------------------------------------------------------------------
// Every tab is its own WebContentsView running its own Helix page. Only the
// active tab's view is in the window; the others keep running in the
// background, like background tabs in a browser. Tabs restored from the last
// session hold just a URL and a title until they are first shown.

let tabs = []; // in display order
let activeTabId = null;
let nextTabId = 1;
let attachedView = null;
let windowClosing = false;
// Recently closed tabs, newest last, for Reopen Closed Tab.
const closedTabs = [];
const MAX_CLOSED_TABS = 25;

function makeTab({ url, title, openerId } = {}) {
  return {
    id: nextTabId++,
    url: url || HELIX_URL,
    title: title || '',
    openerId: openerId || null,
    view: null,
    wcId: null,
    closing: false,
    offline: false,
    failedUrl: null,
    audible: false,
    badge: 0,
    sentActive: null,
  };
}

function tabById(id) {
  return tabs.find((t) => t.id === id) || null;
}

function activeTab() {
  return tabById(activeTabId);
}

/** The tab's live webContents, or null (not loaded yet, or gone). */
function tabWC(tab) {
  if (!tab || !tab.view) return null;
  const wc = tab.view.webContents;
  return wc && !wc.isDestroyed() ? wc : null;
}

function activeWC() {
  return tabWC(activeTab());
}

function tabForSender(sender) {
  if (!sender) return null;
  return tabs.find((t) => t.wcId === sender.id) || null;
}

/** The page's real address, even while the offline screen is up. */
function tabUrl(tab) {
  if (!tab) return HELIX_URL;
  if (tab.offline && tab.failedUrl) return tab.failedUrl;
  const wc = tabWC(tab);
  const live = wc ? wc.getURL() : '';
  if (/^https?:/.test(live)) return live;
  return tab.url || HELIX_URL;
}

function currentPageUrl() {
  return tabUrl(activeTab());
}

/**
 * Give a tab its page. `adopt` is the options Electron hands to a
 * setWindowOpenHandler createWindow callback: the page then keeps its
 * window.open() handle (and loads its URL itself).
 */
function createTabView(tab, adopt) {
  const view = adopt
    ? new WebContentsView({ webContents: adopt.webContents, webPreferences: adopt.webPreferences })
    : new WebContentsView({ webPreferences: pageWebPreferences() });
  view.setBackgroundColor(HELIX_BG[helixTheme]);
  tab.view = view;
  tab.wcId = view.webContents.id;
  wirePage(tab);
  if (!adopt) view.webContents.loadURL(tab.url || HELIX_URL);
  return view;
}

function ensureView(tab) {
  return tab.view || createTabView(tab);
}

function attachView(view) {
  if (!mainWindow || attachedView === view) return;
  if (attachedView) {
    attachedView.setVisible(false);
    try { mainWindow.contentView.removeChildView(attachedView); } catch { /* already gone */ }
  }
  attachedView = view;
  if (view) {
    view.setVisible(true);
    mainWindow.contentView.addChildView(view);
  }
}

function layoutViews() {
  if (!mainWindow) return;
  const [width, height] = mainWindow.getContentSize();
  const bounds = { x: 0, y: TOOLBAR_HEIGHT, width, height: Math.max(0, height - TOOLBAR_HEIGHT) };
  if (attachedView) attachedView.setBounds(bounds);
  if (offlineView && offlineAttached) offlineView.setBounds(bounds);
}

function activateTab(id, { focus = true } = {}) {
  const tab = tabById(id);
  if (!tab || !mainWindow) return;
  const prev = activeTab();
  if (prev && prev !== tab) closeFindFor(prev);
  activeTabId = tab.id;
  attachView(ensureView(tab));
  syncOfflineOverlay();
  layoutViews();
  notifyTabStates();
  const wc = tabWC(tab);
  if (focus && wc) wc.focus();
  mainWindow.setTitle(tab.offline ? 'Offline' : (wc && wc.getTitle()) || tab.title || 'Helix');
  setBadge(tab.badge);
  syncToolbarBackground();
  pushToolbarState();
  scheduleSaveTabs();
}

/** Where a tab opened from `openerId` goes: after the opener and the tabs it already opened. */
function insertionIndexFor(openerId) {
  const at = tabs.findIndex((t) => t.id === openerId);
  if (at === -1) return tabs.length;
  let i = at + 1;
  while (i < tabs.length && tabs[i].openerId === openerId) i++;
  return i;
}

function openTab(url, { background = false, openerId = null, index = null, title = '', adopt = null } = {}) {
  if (!mainWindow) return null;
  const tab = makeTab({ url, title, openerId });
  const at = index != null ? Math.max(0, Math.min(tabs.length, index)) : openerId != null ? insertionIndexFor(openerId) : tabs.length;
  tabs.splice(at, 0, tab);
  if (adopt) createTabView(tab, adopt);
  if (background) {
    ensureView(tab);
    notifyTabStates();
    pushToolbarState();
    scheduleSaveTabs();
  } else {
    activateTab(tab.id);
  }
  return tab;
}

function newTab() {
  if (!mainWindow) {
    // No window (macOS): bring it back. With no saved tabs that already is a
    // single new tab; with saved ones, add the new tab to them.
    const hadSavedTabs = readSavedTabs().tabs.length > 0;
    createWindow();
    if (mainWindow && hadSavedTabs) openTab(HELIX_URL);
    return;
  }
  focusMainWindow();
  openTab(HELIX_URL);
}

function closeTab(id) {
  const tab = tabById(id);
  if (!tab || tab.closing) return;
  const wc = tabWC(tab);
  if (!wc) return removeTab(tab);
  tab.closing = true;
  // Runs the page's beforeunload first; see 'will-prevent-unload' for pages
  // that ask to stay (unsaved changes). 'destroyed' then removes the tab.
  wc.close({ waitForBeforeUnload: true });
}

function closeActiveTab() {
  if (activeTabId != null) closeTab(activeTabId);
}

function closeOtherTabs(id) {
  tabs.filter((t) => t.id !== id).forEach((t) => closeTab(t.id));
}

function closeTabsToTheRight(id) {
  const at = tabs.findIndex((t) => t.id === id);
  if (at === -1) return;
  tabs.slice(at + 1).forEach((t) => closeTab(t.id));
}

function rememberClosedTab(tab, index) {
  const url = tabUrl(tab);
  if (!/^https?:/.test(url)) return;
  closedTabs.push({ url, title: tab.title, index });
  if (closedTabs.length > MAX_CLOSED_TABS) closedTabs.shift();
}

function removeTab(tab) {
  const index = tabs.indexOf(tab);
  if (index === -1) return;
  rememberClosedTab(tab, index);
  tabs.splice(index, 1);
  if (tab.view && attachedView === tab.view) attachView(null);
  tab.view = null;
  if (!tabs.some((t) => t.offline)) stopOfflineRetry();
  if (!tabs.length) {
    // Closing the last tab closes the window, as in a browser.
    if (mainWindow) mainWindow.close();
    return;
  }
  if (activeTabId === tab.id) {
    activeTabId = null;
    const next = tabs[index] || tabs[index - 1];
    activateTab(next.id);
  } else {
    pushToolbarState();
    scheduleSaveTabs();
  }
}

function reopenClosedTab() {
  const last = closedTabs.pop();
  if (!last) return;
  if (!mainWindow) {
    createWindow();
    if (!mainWindow) return;
  }
  openTab(last.url, { index: last.index, title: last.title });
}

function duplicateTab(id) {
  const tab = tabById(id);
  if (!tab) return;
  const at = tabs.indexOf(tab);
  openTab(tabUrl(tab), { index: at + 1, title: tab.title });
}

function moveTab(id, toIndex) {
  const from = tabs.findIndex((t) => t.id === id);
  if (from === -1) return;
  const to = Math.max(0, Math.min(tabs.length - 1, Number(toIndex) || 0));
  if (from === to) return pushToolbarState();
  const [tab] = tabs.splice(from, 1);
  tabs.splice(to, 0, tab);
  // A tab moved by hand no longer belongs to its opener's group.
  tab.openerId = null;
  pushToolbarState();
  scheduleSaveTabs();
}

function cycleTab(delta) {
  if (tabs.length < 2) return;
  const at = tabs.findIndex((t) => t.id === activeTabId);
  const next = tabs[(at + delta + tabs.length) % tabs.length];
  activateTab(next.id);
}

/** Cmd/Ctrl+1..8 picks that tab, 9 (index -1) the last one. */
function selectTabIndex(index) {
  const tab = index < 0 ? tabs[tabs.length - 1] : tabs[index];
  if (tab) activateTab(tab.id);
}

// Tell each page whether it is the tab on screen (window.helix.tabs.isActive).
function notifyTabStates() {
  for (const tab of tabs) {
    const wc = tabWC(tab);
    if (!wc) continue;
    const active = tab.id === activeTabId;
    if (tab.sentActive === active) continue;
    tab.sentActive = active;
    wc.send('tab:state', { active });
  }
}

// Keyboard shortcuts for moving between tabs. Handled here rather than as menu
// accelerators so they work the same on every platform, whichever part of the
// window (top bar, page, offline screen) has the keyboard.
function handleTabShortcut(event, input) {
  if (input.type !== 'keyDown') return;
  const mod = isMac ? input.meta : input.control;
  let handled = true;
  if (input.key === 'Tab' && input.control && !input.meta && !input.alt) {
    cycleTab(input.shift ? -1 : 1);
  } else if (input.control && !input.meta && !input.alt && !input.shift && (input.key === 'PageDown' || input.key === 'PageUp')) {
    cycleTab(input.key === 'PageDown' ? 1 : -1);
  } else if (mod && !input.alt && !input.shift && /^Digit[1-9]$/.test(input.code)) {
    const n = Number(input.code.slice(5));
    selectTabIndex(n === 9 ? -1 : n - 1);
  } else if (isMac && input.meta && input.alt && !input.shift && !input.control && (input.key === 'ArrowRight' || input.key === 'ArrowLeft')) {
    cycleTab(input.key === 'ArrowRight' ? 1 : -1);
  } else if (isMac && input.meta && input.shift && !input.alt && !input.control && (input.code === 'BracketRight' || input.code === 'BracketLeft')) {
    cycleTab(input.code === 'BracketRight' ? 1 : -1);
  } else {
    handled = false;
  }
  if (handled) event.preventDefault();
}

// ---- Saved tabs -------------------------------------------------------------
// The open tabs come back on the next launch (and when the window is reopened
// from the Dock), like Slack or Notion. Background tabs load when first shown.
const tabsFile = path.join(app.getPath('userData'), 'tabs.json');
let saveTabsTimer = null;

function snapshotTabs() {
  const list = [];
  let active = 0;
  for (const tab of tabs) {
    const url = tabUrl(tab);
    if (!deepLinkToUrl(url)) continue;
    if (tab.id === activeTabId) active = list.length;
    const wc = tabWC(tab);
    list.push({ url, title: (wc && wc.getTitle()) || tab.title || '' });
  }
  return { tabs: list, active, theme: helixTheme };
}

function saveTabsNow() {
  if (saveTabsTimer) clearTimeout(saveTabsTimer);
  saveTabsTimer = null;
  if (!mainWindow || windowClosing) return;
  try {
    fs.writeFileSync(tabsFile, JSON.stringify(snapshotTabs()));
  } catch {
    /* best-effort only */
  }
}

function scheduleSaveTabs() {
  if (windowClosing) return;
  if (saveTabsTimer) clearTimeout(saveTabsTimer);
  saveTabsTimer = setTimeout(saveTabsNow, 500);
}

function readSavedTabs() {
  try {
    const saved = JSON.parse(fs.readFileSync(tabsFile, 'utf8'));
    const list = (Array.isArray(saved.tabs) ? saved.tabs : [])
      .map((t) => ({ url: deepLinkToUrl(t && t.url), title: typeof (t && t.title) === 'string' ? t.title : '' }))
      .filter((t) => t.url);
    return { tabs: list, active: Number(saved.active) || 0, theme: saved.theme === 'light' ? 'light' : 'dark' };
  } catch {
    return { tabs: [], active: 0, theme: 'dark' };
  }
}

function restoreTabs() {
  const saved = readSavedTabs();
  tabs = saved.tabs.map((t) => makeTab(t));
  if (!tabs.length) tabs.push(makeTab({ url: HELIX_URL }));
  let active = tabs[Math.max(0, Math.min(tabs.length - 1, saved.active))];

  const startLink = pendingDeepLink || deepLinkFromArgv(process.argv);
  pendingDeepLink = null;
  if (startLink) {
    active = tabs.find((t) => sameUrl(t.url, startLink)) || null;
    if (!active) {
      active = makeTab({ url: startLink });
      tabs.push(active);
    }
  }
  activateTab(active.id);
  const wc = tabWC(active);
  if (wc) wc.once('did-finish-load', () => { if (activeTabId === active.id) wc.focus(); });
}

// ---- One tab's page -----------------------------------------------------------
function wirePage(tab) {
  const page = tab.view.webContents;
  const isActive = () => tab.id === activeTabId;

  page.on('before-input-event', handleTabShortcut);

  // Off-Helix links open in the user's real browser. Helix links that ask for
  // a new window (target=_blank, Cmd/middle click, window.open) open as tabs.
  page.setWindowOpenHandler(({ url, disposition, features }) => {
    const blank = !url || url === 'about:blank';
    if (!blank && isExternal(url)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    // A sized popup (the discovery deck's notes window, the kickoff console)
    // keeps its own small window: it talks to the page that opened it.
    if (disposition === 'new-window' && /\b(popup|width|height)\b/i.test(features || '')) {
      return { action: 'allow' };
    }
    if (!mainWindow) return { action: 'deny' };
    return {
      action: 'allow',
      // The tab stays open when the tab that opened it is closed.
      outlivesOpener: true,
      // A child page does not inherit the preload; give it the same bridge
      // (window.helix) as every other tab.
      overrideBrowserWindowOptions: { webPreferences: pageWebPreferences() },
      createWindow: (options) => {
        const child = openTab(blank ? 'about:blank' : url, {
          background: disposition === 'background-tab',
          openerId: tab.id,
          adopt: options,
        });
        return child.view.webContents;
      },
    };
  });

  page.on('will-navigate', (event, url) => {
    if (!isExternal(url)) return;
    event.preventDefault();
    shell.openExternal(url);
    // A tab opened blank for an external page has nothing left to show.
    const nav = navHistory(page);
    if (!/^https?:/.test(page.getURL()) && !nav.canGoBack) closeTab(tab.id);
  });

  // A page with unsaved changes asks to stay (beforeunload). Ask the person,
  // the way a browser does, instead of silently ignoring Close or Reload.
  page.on('will-prevent-unload', (event) => {
    if (!mainWindow) return;
    if (!isActive()) activateTab(tab.id);
    const closing = tab.closing;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'question',
      buttons: [closing ? 'Close Tab' : 'Leave', 'Stay'],
      defaultId: 1,
      cancelId: 1,
      message: closing ? 'Close this tab?' : 'Leave this page?',
      detail: 'Changes you made may not be saved.',
    });
    if (choice === 0) event.preventDefault();
    else tab.closing = false;
  });

  page.on('destroyed', () => {
    if (windowClosing || !mainWindow) return;
    removeTab(tab);
  });

  // Slack-style unread badge: if the page title carries a "(3) …" count, mirror
  // it onto the Dock / taskbar. Zero web-app changes required — but the web app
  // can also drive it explicitly via window.helix.setBadge() (see preload).
  page.on('page-title-updated', (_e, title) => {
    tab.title = title || '';
    const match = /\((\d+)\)/.exec(title || '');
    tab.badge = match ? parseInt(match[1], 10) : 0;
    if (isActive()) {
      setBadge(tab.badge);
      if (mainWindow) mainWindow.setTitle(tab.offline ? 'Offline' : title || 'Helix');
    }
    pushToolbarState();
    scheduleSaveTabs();
  });

  page.on('did-navigate', (_e, url) => {
    if (/^https?:/.test(url)) tab.url = url;
    pushToolbarState();
    scheduleSaveTabs();
  });
  page.on('did-navigate-in-page', (_e, url, isMainFrame) => {
    if (isMainFrame && /^https?:/.test(url)) tab.url = url;
    pushToolbarState();
    scheduleSaveTabs();
    if (isActive()) syncToolbarBackground();
  });

  // Keep the top bar's back/forward/loading state in step with the page.
  ['did-start-loading', 'did-stop-loading'].forEach((evt) => page.on(evt, () => pushToolbarState()));

  // A playing call or sound shows a speaker on its tab.
  page.on('audio-state-changed', (e) => {
    tab.audible = !!(e && e.audible);
    pushToolbarState();
  });

  // Find in page: report match counts to the bar's search field.
  page.on('found-in-page', (_e, result) => {
    if (isActive()) pushToolbarState({ findResult: { active: result.activeMatchOrdinal, matches: result.matches } });
  });

  page.on('context-menu', (_e, params) => showContextMenu(tab, params));

  // No connection: cover the page with a friendly offline screen and keep
  // retrying, instead of Chromium's bare error page.
  // Chromium still fires did-finish-load for its own error page, so a load
  // only counts as recovered when no failure was seen since it started.
  let loadFailed = false;
  page.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) loadFailed = false;
  });
  page.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
    // -3 is ERR_ABORTED (a navigation replaced by another one), not an outage.
    if (!isMainFrame || code === -3) return;
    loadFailed = true;
    setTabOffline(tab, url);
  });
  page.on('did-finish-load', () => {
    if (!loadFailed) setTabOnline(tab);
    if (isActive()) syncToolbarBackground();
  });
}

// ---- Offline screen ---------------------------------------------------------
// One overlay, shown over the active tab while that tab cannot load. Every
// offline tab is retried in the background.
let offlineView = null;
let offlineAttached = false;
let offlineTimer = null;
let offlineTheme = null;

function ensureOfflineView() {
  if (!offlineView) createOfflineView();
  if (offlineTheme !== helixTheme) {
    offlineTheme = helixTheme;
    offlineView.setBackgroundColor(HELIX_BG[helixTheme]);
    offlineView.webContents.loadFile(path.join(__dirname, 'offline.html'), { hash: `theme=${helixTheme}` });
  }
  return offlineView;
}

function createOfflineView() {
  offlineView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'toolbar-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  offlineTheme = null;
  offlineView.webContents.on('before-input-event', handleTabShortcut);
}

function syncOfflineOverlay() {
  if (!mainWindow) return;
  const tab = activeTab();
  if (tab && tab.offline) {
    ensureOfflineView();
    // Re-adding moves it above the tab's page.
    mainWindow.contentView.addChildView(offlineView);
    offlineAttached = true;
  } else if (offlineView && offlineAttached) {
    try { mainWindow.contentView.removeChildView(offlineView); } catch { /* already gone */ }
    offlineAttached = false;
  }
  layoutViews();
}

function setTabOffline(tab, url) {
  if (url && /^https?:/.test(url)) tab.failedUrl = url;
  if (!tab.offline) {
    tab.offline = true;
    if (tab.id === activeTabId) {
      syncOfflineOverlay();
      syncToolbarBackground();
      if (mainWindow) mainWindow.setTitle('Offline');
    }
    pushToolbarState();
  }
  startOfflineRetry();
}

function setTabOnline(tab) {
  if (!tab.offline) return;
  tab.offline = false;
  if (!tabs.some((t) => t.offline)) stopOfflineRetry();
  if (tab.id === activeTabId) {
    syncOfflineOverlay();
    const wc = tabWC(tab);
    if (wc) wc.focus();
  }
  pushToolbarState();
}

function retryTab(tab) {
  const wc = tabWC(tab);
  if (wc) wc.loadURL(tab.failedUrl || tab.url || HELIX_URL);
}

function startOfflineRetry() {
  if (offlineTimer) return;
  // Retry quickly once the OS reports a connection, slowly otherwise (the
  // network can be "up" while Helix itself is unreachable).
  let ticks = 0;
  offlineTimer = setInterval(() => {
    ticks += 1;
    if (net.isOnline() || ticks % 6 === 0) tabs.filter((t) => t.offline).forEach(retryTab);
  }, 5000);
}

function stopOfflineRetry() {
  if (offlineTimer) clearInterval(offlineTimer);
  offlineTimer = null;
}

// ---- Right-click menus --------------------------------------------------------
// Electron ships no context menu at all, so without this there is no
// copy/paste on right click and the spellchecker's suggestions never show.
function showContextMenu(tab, params) {
  const page = tabWC(tab);
  if (!page || !mainWindow) return;
  const items = [];
  const sep = () => { if (items.length && items[items.length - 1].type !== 'separator') items.push({ type: 'separator' }); };

  if (params.misspelledWord) {
    for (const word of params.dictionarySuggestions.slice(0, 5)) {
      items.push({ label: word, click: () => page.replaceMisspelling(word) });
    }
    if (!params.dictionarySuggestions.length) items.push({ label: 'No suggestions', enabled: false });
    items.push({
      label: 'Add to Dictionary',
      click: () => page.session.addWordToSpellCheckerDictionary(params.misspelledWord),
    });
    sep();
  }

  if (params.linkURL) {
    const helixUrl = deepLinkToUrl(params.linkURL);
    if (helixUrl) {
      items.push({ label: 'Open Link in New Tab', click: () => openTab(helixUrl, { background: true, openerId: tab.id }) });
    }
    items.push({ label: 'Open Link in Browser', click: () => shell.openExternal(params.linkURL) });
    items.push({ label: 'Copy Link', click: () => clipboard.writeText(params.linkURL) });
    sep();
  }

  if (params.mediaType === 'image' && params.srcURL) {
    items.push({ label: 'Copy Image', click: () => page.copyImageAt(params.x, params.y) });
    items.push({ label: 'Save Image As…', click: () => page.downloadURL(params.srcURL) });
    items.push({ label: 'Copy Image Address', click: () => clipboard.writeText(params.srcURL) });
    sep();
  }

  const f = params.editFlags;
  if (params.isEditable) {
    items.push({ role: 'undo', enabled: f.canUndo });
    items.push({ role: 'redo', enabled: f.canRedo });
    sep();
    items.push({ role: 'cut', enabled: f.canCut });
    items.push({ role: 'copy', enabled: f.canCopy });
    items.push({ role: 'paste', enabled: f.canPaste });
    items.push({ role: 'pasteAndMatchStyle', enabled: f.canPaste });
    items.push({ role: 'selectAll', enabled: f.canSelectAll });
  } else if (params.selectionText && params.selectionText.trim()) {
    items.push({ role: 'copy' });
    const q = params.selectionText.trim().slice(0, 60);
    items.push({
      label: `Search Google for “${q.length < params.selectionText.trim().length ? q + '…' : q}”`,
      click: () => shell.openExternal(`https://www.google.com/search?q=${encodeURIComponent(params.selectionText.trim())}`),
    });
  } else if (!params.linkURL && params.mediaType !== 'image') {
    const nav = navHistory(page);
    items.push({ label: 'Back', enabled: nav.canGoBack, click: () => runAction('back') });
    items.push({ label: 'Forward', enabled: nav.canGoForward, click: () => runAction('forward') });
    items.push({ label: 'Reload', click: () => runAction('reload') });
    sep();
    items.push({ label: 'Copy Page Link', click: () => runAction('copy') });
    items.push({ label: 'Duplicate Tab', click: () => duplicateTab(tab.id) });
  }

  if (!app.isPackaged) {
    sep();
    items.push({ label: 'Inspect Element', click: () => page.inspectElement(params.x, params.y) });
  }
  while (items.length && items[items.length - 1].type === 'separator') items.pop();
  if (!items.length) return;
  Menu.buildFromTemplate(items).popup({ window: mainWindow });
}

function showTabMenu(id) {
  const tab = tabById(id);
  if (!tab || !mainWindow) return;
  const at = tabs.indexOf(tab);
  Menu.buildFromTemplate([
    { label: 'New Tab', click: () => openTab(HELIX_URL, { index: at + 1 }) },
    { type: 'separator' },
    { label: 'Reload', click: () => { const wc = tabWC(tab); if (wc && (tab.offline || net.isOnline())) wc.reload(); } },
    { label: 'Duplicate', click: () => duplicateTab(tab.id) },
    { label: 'Copy Link', click: () => clipboard.writeText(tabUrl(tab)) },
    { type: 'separator' },
    { label: 'Close Tab', click: () => closeTab(tab.id) },
    { label: 'Close Other Tabs', enabled: tabs.length > 1, click: () => closeOtherTabs(tab.id) },
    { label: 'Close Tabs to the Right', enabled: at < tabs.length - 1, click: () => closeTabsToTheRight(tab.id) },
    { type: 'separator' },
    { label: 'Reopen Closed Tab', enabled: closedTabs.length > 0, click: () => reopenClosedTab() },
  ]).popup({ window: mainWindow });
}

// ---- Find in page ------------------------------------------------------------
let findText = '';

function openFind() {
  if (!mainWindow) return;
  mainWindow.webContents.focus();
  pushToolbarState({ findOpen: true });
}

// Ask the page to open its smart search. The web app answers 'opened' when it
// did, or 'find' when the search was already open (second Cmd+F means "find
// in page", like Slack). Pages without it (sign-in, older web builds) fall back
// to find in page.
function smartSearchOrFind() {
  const tab = activeTab();
  const wc = tabWC(tab);
  if (!wc || tab.offline) return openFind();
  wc
    .executeJavaScript("window.helixSmartSearch && typeof window.helixSmartSearch.cmdF === 'function' ? window.helixSmartSearch.cmdF() : 'none'", true)
    .then((res) => {
      if (res === 'opened') { if (!wc.isDestroyed()) wc.focus(); } else openFind();
    })
    .catch(() => openFind());
}

// findNext follows Electron's meaning: true = start a new search session,
// false = move to the next/previous match of the current one.
function findInPage(text, forward = true, findNext = true) {
  const page = activeWC();
  if (!page) return;
  findText = text || '';
  if (!findText) {
    page.stopFindInPage('clearSelection');
    pushToolbarState({ findResult: { active: 0, matches: 0 } });
    return;
  }
  page.findInPage(findText, { forward, findNext });
}

function findAgain(forward) {
  if (!findText) return openFind();
  findInPage(findText, forward, false);
}

function closeFind() {
  const page = activeWC();
  if (!page) return;
  page.stopFindInPage('keepSelection');
  findText = '';
  page.focus();
}

/** Switching away from a tab ends its search and closes the bar's find field. */
function closeFindFor(tab) {
  const wc = tabWC(tab);
  if (wc) wc.stopFindInPage('keepSelection');
  if (findText) {
    findText = '';
    pushToolbarState({ findClosed: true });
  }
}

function navHistory(wc) {
  // navigationHistory is the current API; canGoBack() is the older fallback.
  const h = wc.navigationHistory;
  return {
    canGoBack: h ? h.canGoBack() : wc.canGoBack(),
    canGoForward: h ? h.canGoForward() : wc.canGoForward(),
    goBack: () => (h ? h.goBack() : wc.goBack()),
    goForward: () => (h ? h.goForward() : wc.goForward()),
  };
}

let toolbarBackground = null;

function pushToolbarState(extra) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const tab = activeTab();
  const page = tabWC(tab);
  const nav = page ? navHistory(page) : { canGoBack: false, canGoForward: false };
  mainWindow.webContents.send('toolbar:state', {
    canGoBack: nav.canGoBack,
    canGoForward: nav.canGoForward,
    loading: page ? page.isLoading() : false,
    // Chromium titles its error page with the failed host; say what it is.
    title: tab && tab.offline ? 'Offline' : (page && page.getTitle()) || (tab && tab.title) || '',
    fullscreen: mainWindow.isFullScreen(),
    background: toolbarBackground,
    tabs: tabs.map((t) => {
      const wc = tabWC(t);
      return {
        id: t.id,
        title: t.offline ? 'Offline' : (wc && wc.getTitle()) || t.title || '',
        url: tabUrl(t),
        loading: !!(wc && wc.isLoading()),
        audible: t.audible,
        active: t.id === activeTabId,
      };
    }),
    ...extra,
  });
}

// Read the page's background colour so the bar matches the active Helix theme.
function syncToolbarBackground() {
  const tab = activeTab();
  const page = tabWC(tab);
  if (!page) return;
  if (tab.offline) {
    // Under the offline screen is Chromium's error page: not Helix's colour.
    toolbarBackground = HELIX_BG[helixTheme];
    pushToolbarState();
    return;
  }
  page
    .executeJavaScript('getComputedStyle(document.body).backgroundColor', false)
    .then((bg) => {
      if (typeof bg !== 'string' || !bg || tab.offline) return;
      toolbarBackground = bg;
      rememberTheme(bg);
      pushToolbarState();
    })
    .catch(() => {});
}

function runAction(action) {
  const tab = activeTab();
  const page = tabWC(tab);
  if (!page) return;
  const nav = navHistory(page);
  switch (action) {
    case 'back':
      if (nav.canGoBack) nav.goBack();
      break;
    case 'forward':
      if (nav.canGoForward) nav.goForward();
      break;
    case 'reload':
      // Without a connection a reload would only take the open page away.
      if (tab.offline || net.isOnline()) page.reload();
      break;
    case 'copy':
      clipboard.writeText(currentPageUrl());
      pushToolbarState({ copied: true });
      break;
    case 'feedback':
      // The web app's feedback panel listens for this event (OPEN_FEEDBACK_EVENT
      // in components/use-desktop-shell.ts).
      page
        .executeJavaScript("window.dispatchEvent(new CustomEvent('helix:open-feedback'))", true)
        .catch(() => {});
      break;
    case 'retry':
      retryTab(tab);
      return;
    default:
      return;
  }
  // Hand keyboard focus back to the page after a toolbar click.
  page.focus();
}

function fromToolbar(e) {
  return !!mainWindow && e.sender === mainWindow.webContents;
}

ipcMain.on('toolbar:action', (e, action) => {
  const fromOffline = !!offlineView && e.sender === offlineView.webContents;
  if (!fromToolbar(e) && !(fromOffline && action === 'retry')) return;
  runAction(action);
});
ipcMain.on('toolbar:find', (e, q) => {
  if (!fromToolbar(e) || !q) return;
  findInPage(String(q.text || ''), q.forward !== false, !!q.findNext);
});
ipcMain.on('toolbar:find-close', (e) => {
  if (fromToolbar(e)) closeFind();
});
ipcMain.on('toolbar:ready', (e) => {
  if (!fromToolbar(e)) return;
  pushToolbarState();
});
// The tab strip in the top bar.
ipcMain.on('tabs:activate', (e, id) => {
  if (fromToolbar(e)) activateTab(Number(id));
});
ipcMain.on('tabs:close', (e, id) => {
  if (fromToolbar(e)) closeTab(Number(id));
});
ipcMain.on('tabs:new', (e) => {
  if (fromToolbar(e)) newTab();
});
ipcMain.on('tabs:move', (e, q) => {
  if (fromToolbar(e) && q) moveTab(Number(q.id), Number(q.index));
});
ipcMain.on('tabs:menu', (e, id) => {
  if (fromToolbar(e)) showTabMenu(Number(id));
});

// Bring the window forward, e.g. when a Helix notification is clicked. The
// page that asks is the one the person wants to see, so its tab comes up too.
ipcMain.on('helix:focus', (e) => {
  const tab = tabForSender(e.sender);
  if (!tab) return;
  if (tab.id !== activeTabId) activateTab(tab.id);
  focusMainWindow();
});
// Show this tab without taking focus from another app (an incoming call).
ipcMain.on('tab:show', (e) => {
  const tab = tabForSender(e.sender);
  if (tab && tab.id !== activeTabId) activateTab(tab.id, { focus: !!mainWindow && mainWindow.isFocused() });
});
// Synchronous: is the asking page the tab on screen? Pages that are not tabs
// (a popup window) count as on screen.
ipcMain.on('tab:get-state', (e) => {
  const tab = tabForSender(e.sender);
  if (tab) tab.sentActive = tab.id === activeTabId;
  e.returnValue = { active: tab ? tab.id === activeTabId : true };
});

function isExternal(url) {
  try {
    return new URL(url).host !== HELIX_HOST;
  } catch {
    return false;
  }
}


// Grant the Helix page the mic (and notifications) so the WebRTC softphone can
// place/answer calls. Electron denies media permission by default for loaded
// content; without this getUserMedia just fails and calls never connect.
//
// This shell ONLY ever loads Helix (off-Helix navigation opens in the system
// browser — see setWindowOpenHandler / will-navigate), so we grant the softphone
// capabilities outright. Both handlers answer SYNCHRONOUSLY: an async request
// handler, or a check handler that denies on an origin mismatch, was letting
// getUserMedia fail even when macOS had already allowed the mic. The macOS TCC
// prompt itself is handled eagerly at startup via askForMediaAccess().
function enableMediaPermissions() {
  const GRANT = new Set(['media', 'microphone', 'audioCapture', 'notifications']);
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    // The camera of a screen recording: macOS asks the first time it is used,
    // not when the app starts.
    if (isMac && permission === 'media' && ((details && details.mediaTypes) || []).includes('video')) {
      systemPreferences.askForMediaAccess('camera').then(callback, () => callback(false));
      return;
    }
    callback(GRANT.has(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission) => GRANT.has(permission));
}

// ---- Screen recording (Helix > Screen recordings) -------------------------
// The page asks for the screen with getDisplayMedia(), which Electron refuses
// unless the shell says what to show. On macOS 15 and later macOS asks with its
// own picker, and needs no permission for it. Everywhere else a native menu
// lists the screens and the open windows.
function enableScreenRecording() {
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    // Without a picture Electron refuses the request, and says so by throwing.
    const answer = (source) => { try { callback(source ? { video: source } : {}); } catch { /* refused */ } };
    let host = '';
    try { host = new URL(request.securityOrigin).host; } catch { /* not a page */ }
    if (host !== HELIX_HOST) return answer(null);
    chooseSource().then(answer, () => answer(null));
  }, { useSystemPicker: true });
}

/** The screen or window somebody picks from a menu, or null. */
async function chooseSource() {
  if (isMac && systemPreferences.getMediaAccessStatus('screen') === 'denied') {
    await askForScreenAccess();
    return null;
  }
  let sources;
  try {
    sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 64, height: 40 } });
  } catch {
    if (isMac) await askForScreenAccess();
    return null;
  }
  const screens = sources.filter((s) => s.id.startsWith('screen:'));
  const windows = sources.filter((s) => !s.id.startsWith('screen:') && s.name);
  if (!screens.length && !windows.length) return null;
  const here = mainWindow ? String(screen.getDisplayMatching(mainWindow.getBounds()).id) : '';
  return new Promise((resolve) => {
    let picked = null;
    const item = (s, label) => ({
      label,
      icon: s.thumbnail && !s.thumbnail.isEmpty() ? s.thumbnail : undefined,
      click: () => { picked = s; },
    });
    const name = (s, i) => (screens.length === 1 ? 'Entire screen' : `Screen ${i + 1}${s.display_id === here ? ' (this one)' : ''}`);
    Menu.buildFromTemplate([
      { label: 'What do you want to record?', enabled: false },
      ...screens.map((s, i) => item(s, name(s, i))),
      ...(windows.length ? [{ type: 'separator' }] : []),
      ...windows.slice(0, 20).map((s) => item(s, s.name.length > 60 ? `${s.name.slice(0, 57)}...` : s.name)),
    ]).popup({
      window: mainWindow || undefined,
      // The menu closes before the click arrives.
      callback: () => setTimeout(() => resolve(picked), 100),
    });
  });
}

/** macOS before 15: the person has to allow it once in System Settings. */
async function askForScreenAccess() {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'info',
    message: 'Allow Helix to record your screen',
    detail: 'Turn on Helix under Privacy & Security, Screen Recording, then open Helix again.',
    buttons: ['Open System Settings', 'Not now'],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
}

// While a tab records, its timers and its picture must not slow down when
// Helix is behind another window: that is where people are while they record.
ipcMain.on('helix:recording', (e, on) => {
  if (tabForSender(e.sender)) e.sender.setBackgroundThrottling(!on);
});

function setBadge(count) {
  if (process.platform === 'darwin') {
    app.dock.setBadge(count > 0 ? String(count) : '');
  } else if (process.platform === 'win32' && mainWindow) {
    // Windows has no numeric taskbar badge; show a small overlay dot instead.
    if (count > 0) {
      const dot = nativeImage.createFromDataURL(
        'data:image/svg+xml;base64,' +
          Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="7" fill="#ef4444"/></svg>'
          ).toString('base64')
      );
      mainWindow.setOverlayIcon(dot, `${count} unread`);
    } else {
      mainWindow.setOverlayIcon(null, '');
    }
  }
}
// Let the web app drive the badge explicitly via window.helix.setBadge(n). The
// Dock shows the count of the tab on screen.
ipcMain.on('helix:set-badge', (e, count) => {
  const tab = tabForSender(e.sender);
  const n = Number(count) || 0;
  if (tab) tab.badge = n;
  if (!tab || tab.id === activeTabId) setBadge(n);
});

// Synchronous version lookup for the preload bridge (window.helix.version).
ipcMain.on('helix:get-version', (e) => { e.returnValue = app.getVersion(); });

// ---- Auto-update (shell only) --------------------------------------------
// Checks the public release feed on launch and every 6 hours, downloads in the
// background, and installs on the next quit. Fails silently in dev / unsigned.
function initAutoUpdates() {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.checkForUpdatesAndNotify().catch(() => {});
  setInterval(() => autoUpdater.checkForUpdatesAndNotify().catch(() => {}), 6 * 60 * 60 * 1000);
}

// Manual "Check for Updates…" from the app menu. Unlike the silent background
// check, this gives feedback: up-to-date, downloading, or ready-to-restart.
let updateCheckInProgress = false;
function checkForUpdatesInteractive() {
  if (!app.isPackaged) {
    dialog.showMessageBox({
      type: 'info',
      message: 'Updates are only available in the installed app.',
      detail: `You’re running Helix ${app.getVersion()} in development.`,
    });
    return;
  }
  if (updateCheckInProgress) return;
  updateCheckInProgress = true;

  function cleanup() {
    updateCheckInProgress = false;
    autoUpdater.removeListener('update-available', onAvailable);
    autoUpdater.removeListener('update-not-available', onNotAvailable);
    autoUpdater.removeListener('update-downloaded', onDownloaded);
    autoUpdater.removeListener('error', onError);
  }
  function onAvailable(info) {
    dialog.showMessageBox({
      type: 'info',
      message: 'Downloading update…',
      detail: `Helix ${info && info.version ? info.version : ''} is downloading. You’ll be asked to restart when it’s ready.`,
    });
  }
  function onNotAvailable() {
    cleanup();
    dialog.showMessageBox({
      type: 'info',
      message: 'You’re up to date.',
      detail: `Helix ${app.getVersion()} is the latest version.`,
    });
  }
  function onDownloaded(info) {
    cleanup();
    dialog
      .showMessageBox({
        type: 'info',
        buttons: ['Restart now', 'Later'],
        defaultId: 0,
        cancelId: 1,
        message: 'Update ready',
        detail: `Helix ${info && info.version ? info.version : ''} has been downloaded. Restart to install.`,
      })
      .then(({ response }) => {
        if (response === 0) autoUpdater.quitAndInstall();
      });
  }
  function onError(err) {
    cleanup();
    const raw = String((err && err.message) || err || '');
    // A 404 on the update feed means a release is published but its files for
    // this platform aren't there yet: nothing is wrong on the user's side.
    const preparing = /404|latest(-mac)?\.yml/i.test(raw);
    dialog.showMessageBox({
      type: preparing ? 'info' : 'warning',
      message: preparing ? 'A new version is on its way' : 'Couldn’t check for updates',
      detail: preparing
        ? 'It’s still being prepared. Try again in a few minutes.'
        : 'Check your internet connection and try again.',
    });
    console.error('[updater] manual check failed:', raw);
  }

  autoUpdater.autoDownload = true;
  autoUpdater.on('update-available', onAvailable);
  autoUpdater.on('update-not-available', onNotAvailable);
  autoUpdater.on('update-downloaded', onDownloaded);
  autoUpdater.on('error', onError);
  autoUpdater.checkForUpdates().catch(onError);
}

function deepLinkFromArgv(argv) {
  // Windows/Linux pass the helix:// link as a command-line argument.
  const arg = (argv || []).find((a) => typeof a === 'string' && a.startsWith(`${PROTOCOL}://`));
  return arg ? deepLinkToUrl(arg) : null;
}

// ---- App lifecycle --------------------------------------------------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // Register helix:// with the OS (installed app only; in development it
  // would point the scheme at the bare Electron binary).
  if (app.isPackaged) app.setAsDefaultProtocolClient(PROTOCOL);

  // macOS delivers helix:// links here, also on a cold start (before ready).
  app.on('open-url', (event, link) => {
    event.preventDefault();
    openDeepLink(link);
  });

  app.on('second-instance', (_e, argv) => {
    // Windows/Linux: a helix:// link launches a second instance with the link
    // in argv; forward it to the running window.
    const link = (argv || []).find((a) => typeof a === 'string' && a.startsWith(`${PROTOCOL}://`));
    if (link) openDeepLink(link);
    else if (mainWindow) focusMainWindow();
    else createWindow();
  });

  app.whenReady().then(() => {
    enableMediaPermissions();
    enableScreenRecording();
    // macOS: obtain the OS mic grant up front (registers the app under System
    // Settings → Privacy → Microphone). No-op/instant once already granted.
    if (process.platform === 'darwin') {
      systemPreferences.askForMediaAccess('microphone').catch(() => {});
    }
    Menu.setApplicationMenu(buildMenu());
    createWindow();
    initAutoUpdates();

    app.on('activate', () => {
      if (!mainWindow) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    // macOS convention: stay resident until Cmd+Q.
    if (process.platform !== 'darwin') app.quit();
  });
}

function setZoom(delta, reset) {
  const page = activeWC();
  if (!page) return;
  page.setZoomLevel(reset ? 0 : page.getZoomLevel() + delta);
}

// Minimal native menu: keeps Cmd+C/V/Z, reload, zoom, devtools, quit working.
function buildMenu() {
  const checkForUpdatesItem = { label: 'Check for Updates…', click: () => checkForUpdatesInteractive() };
  return Menu.buildFromTemplate([
    // Custom app menu (macOS) so we can add "Check for Updates…" next to About.
    ...(isMac
      ? [{
          label: app.name,
          submenu: [
            { role: 'about' },
            checkForUpdatesItem,
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        }]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => newTab() },
        { label: 'Reopen Closed Tab', accelerator: 'Shift+CmdOrCtrl+T', click: () => reopenClosedTab() },
        { type: 'separator' },
        // Cmd+W closes the tab; on the last tab that closes the window. In a
        // popup (the discovery deck's notes window) it closes the popup.
        {
          label: 'Close Tab',
          accelerator: 'CmdOrCtrl+W',
          click: (_item, win) => (win && win !== mainWindow ? win.close() : closeActiveTab()),
        },
        {
          label: 'Close Window',
          accelerator: 'Shift+CmdOrCtrl+W',
          click: (_item, win) => { const target = win || mainWindow; if (target) target.close(); },
        },
        ...(isMac ? [] : [{ type: 'separator' }, { role: 'quit' }]),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        { type: 'separator' },
        // Cmd+F belongs to Helix's smart search; the page decides (see
        // smartSearchOrFind). Find in page is Shift+Cmd+F, or Cmd+F again
        // while the search is open.
        { label: 'Search Helix…', accelerator: 'CmdOrCtrl+F', click: () => smartSearchOrFind() },
        { label: 'Find in Page…', accelerator: 'Shift+CmdOrCtrl+F', click: () => openFind() },
        { label: 'Find Next', accelerator: 'CmdOrCtrl+G', click: () => findAgain(true) },
        { label: 'Find Previous', accelerator: 'Shift+CmdOrCtrl+G', click: () => findAgain(false) },
      ],
    },
    {
      label: 'View',
      // Explicit handlers instead of roles: roles act on the focused
      // webContents, which may be the top bar rather than the Helix page.
      submenu: [
        { label: 'Back', accelerator: 'CmdOrCtrl+[', click: () => runAction('back') },
        { label: 'Forward', accelerator: 'CmdOrCtrl+]', click: () => runAction('forward') },
        { type: 'separator' },
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => runAction('reload') },
        { label: 'Force Reload', accelerator: 'Shift+CmdOrCtrl+R', click: () => { const wc = activeWC(); if (wc) wc.reloadIgnoringCache(); } },
        { label: 'Copy Page Link', accelerator: 'Shift+CmdOrCtrl+L', click: () => runAction('copy') },
        { label: 'Toggle Developer Tools', accelerator: isMac ? 'Alt+Cmd+I' : 'Ctrl+Shift+I', click: () => { const wc = activeWC(); if (wc) wc.toggleDevTools(); } },
        { type: 'separator' },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => setZoom(0, true) },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => setZoom(0.5) },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', visible: false, acceleratorWorksWhenHidden: true, click: () => setZoom(0.5) },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => setZoom(-0.5) },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Tab',
      // The switching shortcuts are handled in handleTabShortcut; the menu
      // only shows them (registerAccelerator: false), so nothing fires twice.
      submenu: [
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', registerAccelerator: false, click: () => newTab() },
        { label: 'Duplicate Tab', click: () => { if (activeTabId != null) duplicateTab(activeTabId); } },
        { type: 'separator' },
        { label: 'Select Next Tab', accelerator: 'Ctrl+Tab', registerAccelerator: false, click: () => cycleTab(1) },
        { label: 'Select Previous Tab', accelerator: 'Ctrl+Shift+Tab', registerAccelerator: false, click: () => cycleTab(-1) },
        { type: 'separator' },
        { label: 'Close Other Tabs', click: () => { if (activeTabId != null) closeOtherTabs(activeTabId); } },
        { label: 'Reopen Closed Tab', accelerator: 'Shift+CmdOrCtrl+T', registerAccelerator: false, click: () => reopenClosedTab() },
      ],
    },
    // Not the stock Window menu on Windows/Linux: its Close takes Ctrl+W,
    // which closes a tab here.
    isMac ? { role: 'windowMenu' } : { label: 'Window', submenu: [{ role: 'minimize' }] },
    // Windows/Linux have no app menu, so surface updates under Help.
    { role: 'help', submenu: [checkForUpdatesItem] },
  ]);
}
