import aliasStorage from './storage.js';
import { resolve, matchAliases } from './resolve.js';
import { runCommand } from './commands.js';

const LAUNCHER_PATH = 'launcher.html';
const launcherUrl = () => chrome.runtime.getURL(LAUNCHER_PATH);
const isLauncher = (url) => typeof url === 'string' && url.startsWith(launcherUrl());

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const startsWithInput = (alias, text) => alias.toLowerCase().startsWith(text.trim().toLowerCase());

// ---------------------------------------------------------------------------
// Omnibox keyword ("q" + Tab) in normal browser windows.

chrome.omnibox.onInputChanged.addListener(async (text, suggest) => {
  try {
    const aliases = await aliasStorage.getAll();
    const matches = matchAliases(text, aliases);
    const target = resolve(text, aliases);
    const head = matches[0];
    if (head && (startsWithInput(head.alias, text) || !target)) {
      chrome.omnibox.setDefaultSuggestion({
        description: `<match>${escapeXml(head.alias)}</match><dim> → </dim><url>${escapeXml(head.url)}</url>`,
      });
      matches.shift();
    } else if (target) {
      chrome.omnibox.setDefaultSuggestion({
        description: `<match>${escapeXml(target.label)}</match><dim> → </dim><url>${escapeXml(target.url)}</url>`,
      });
    }
    suggest(
      matches.map(({ alias, url }) => ({
        content: url,
        description: `<match>${escapeXml(alias)}</match><dim> → </dim><url>${escapeXml(url)}</url>`,
      })),
    );
  } catch (error) {
    console.error('Alia: omnibox suggestions failed', error);
    suggest([]);
  }
});

chrome.omnibox.onInputEntered.addListener(async (text, disposition) => {
  let url;
  try {
    const aliases = await aliasStorage.getAll();
    // Mirrors onInputChanged: a prefix alias match is the default suggestion.
    const head = matchAliases(text, aliases)[0];
    const target = resolve(text, aliases);
    url = target?.kind === 'search' && head && startsWithInput(head.alias, text) ? head.url : target?.url;
  } catch (error) {
    console.error('Alia: omnibox resolve failed', error);
  }
  if (!url) return;
  if (disposition === 'currentTab') chrome.tabs.update({ url });
  else chrome.tabs.create({ url, active: disposition === 'newForegroundTab' });
});

// ---------------------------------------------------------------------------
// "Alia windows": app windows opened on launcher.html, plus the popup windows
// their new-tab links get moved into. Kept in session storage because the
// service worker is torn down between events.

async function getAliaWindows() {
  const { aliaWindows = [] } = await chrome.storage.session.get('aliaWindows');
  return new Set(aliaWindows);
}

async function markAliaWindow(windowId) {
  const windows = await getAliaWindows();
  if (windows.has(windowId)) return;
  windows.add(windowId);
  await chrome.storage.session.set({ aliaWindows: [...windows] });
}

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.url && isLauncher(changeInfo.url)) markAliaWindow(tab.windowId).catch(() => {});
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  const windows = await getAliaWindows();
  if (windows.delete(windowId)) await chrome.storage.session.set({ aliaWindows: [...windows] });
});

// target=_blank / window.open / Ctrl-click from an Alia window lands as a tab
// in a normal (tabbed) window. Ctrl-click is the awkward case: the new tab is
// created in the *same* tab-strip-less window, so it is invisible there. Move
// every such tab into a tab-strip-less popup window instead, which Hyprland
// tiles as the next horizontal cell. Keep the tab itself so window.opener
// (OAuth flows etc.) still works.
chrome.tabs.onCreated.addListener(async (tab) => {
  if (tab.openerTabId === undefined || tab.id === undefined) return;
  try {
    const opener = await chrome.tabs.get(tab.openerTabId);
    // Any chromeless window counts: web apps opened with --app never pass
    // through the launcher, so they are not marked.
    const chromeless = (await chrome.windows.get(opener.windowId)).type !== 'normal';
    if (!chromeless && !(await getAliaWindows()).has(opener.windowId)) return;
    const sameWindow = opener.windowId === tab.windowId;
    // A same-window tab (Ctrl-click) always needs a window of its own. A tab
    // that already landed in another window only needs moving when that window
    // is a tabbed one.
    if (!sameWindow && (await chrome.windows.get(tab.windowId)).type !== 'normal') return;
    const popup = await chrome.windows.create({ tabId: tab.id, type: 'popup', focused: true });
    if (popup?.id !== undefined) await markAliaWindow(popup.id);
  } catch (error) {
    console.error('Alia: could not move new tab out of the tab strip', error);
  }
});

// ---------------------------------------------------------------------------
// The bar: Alt+L (chrome://extensions/shortcuts) opens it over the current
// page; where scripts cannot run (chrome://, the Web Store) it falls back to
// the launcher page.

async function openBar(tab) {
  if (tab?.id === undefined) return;
  if (isLauncher(tab.url)) {
    chrome.runtime.sendMessage({ type: 'focus-bar' }).catch(() => {});
    return;
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['js/overlay.js'] });
  } catch {
    const from = tab.url ? `?from=${encodeURIComponent(tab.url)}` : '';
    await chrome.tabs.update(tab.id, { url: `${launcherUrl()}${from}` });
  }
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'open-bar') return;
  if (!tab) [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  await openBar(tab);
});

// ---------------------------------------------------------------------------
// Messages from the overlay (content script) and the launcher page.

async function handleMessage(message, sender) {
  switch (message?.type) {
    case 'register-window': {
      if (sender.tab?.windowId !== undefined) await markAliaWindow(sender.tab.windowId);
      return { ok: true };
    }
    case 'query': {
      const aliases = await aliasStorage.getAll();
      return { target: resolve(message.text, aliases), matches: matchAliases(message.text, aliases) };
    }
    case 'submit': {
      const aliases = await aliasStorage.getAll();
      const here = isLauncher(sender.tab?.url) ? undefined : sender.tab?.url;
      const command = await runCommand(message.text, aliasStorage, aliases, message.currentUrl ?? here);
      if (command.done) return command;
      const url = message.url ?? resolve(message.text, aliases)?.url;
      if (url && sender.tab?.id !== undefined) await chrome.tabs.update(sender.tab.id, { url });
      return { done: true, ok: Boolean(url) };
    }
    default:
      return undefined;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!['register-window', 'query', 'submit'].includes(message?.type)) return false;
  handleMessage(message, sender).then(sendResponse, (error) => {
    console.error('Alia: message failed', error);
    sendResponse({ done: true, ok: false, message: String(error?.message ?? error) });
  });
  return true;
});

// ---------------------------------------------------------------------------
// Window bar: publish open browser windows' active tab favicons through a
// native messaging host so the Omarchy topbar and windowbar can persist them.
// The host downloads icons to bounded local files; the browser never talks to
// QML. Failures are silent — the bar falls back to the app icon.

const WINDOWBAR_HOST = 'com.trentbrew.windowbar';
let lastWindowbarSync = '';
let syncInFlight = false;
let syncQueued = false;
let queuedWindowId;

async function probeTabNavState(tab) {
  if (!tab || tab.id === undefined) return { canGoBack: true, canGoForward: true };
  const url = typeof tab.url === 'string' ? tab.url : '';
  if (isLauncher(url)) {
    return { canGoBack: url.includes('?from=') || url.includes('&from='), canGoForward: false };
  }
  if (!/^https?:/i.test(url)) {
    return { canGoBack: true, canGoForward: true };
  }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        if (window.navigation && typeof window.navigation.canGoBack === 'boolean') {
          return {
            canGoBack: window.navigation.canGoBack,
            canGoForward: Boolean(window.navigation.canGoForward),
          };
        }
        return { canGoBack: window.history.length > 1, canGoForward: false };
      },
    });
    const res = results?.[0]?.result;
    if (res && typeof res.canGoBack === 'boolean' && typeof res.canGoForward === 'boolean') {
      return res;
    }
  } catch {
    void chrome.runtime.lastError;
  }
  return { canGoBack: true, canGoForward: true };
}

function serializeWindowbarTab(tab, nav, audibleWindows) {
  return {
    audible: audibleWindows.has(tab.windowId),
    windowId: typeof tab.windowId === 'number' ? tab.windowId : 0,
    tabId: typeof tab.id === 'number' ? tab.id : 0,
    url: typeof tab.url === 'string' ? tab.url : '',
    favicon: typeof tab.favIconUrl === 'string' ? tab.favIconUrl : '',
    title: typeof tab.title === 'string' ? tab.title : '',
    canGoBack: typeof nav?.canGoBack === 'boolean' ? nav.canGoBack : true,
    canGoForward: typeof nav?.canGoForward === 'boolean' ? nav.canGoForward : true,
  };
}

async function syncWindowbar(preferredWindowId) {
  if (syncInFlight) {
    syncQueued = true;
    if (preferredWindowId !== undefined) queuedWindowId = preferredWindowId;
    return;
  }
  syncInFlight = true;
  try {
    const [allActive, audibleTabs, focusedTabs] = await Promise.all([
      chrome.tabs.query({ active: true }),
      chrome.tabs.query({ audible: true }),
      preferredWindowId !== undefined && preferredWindowId !== chrome.windows.WINDOW_ID_NONE
        ? chrome.tabs.query({ active: true, windowId: preferredWindowId }).catch(() => [])
        : chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    ]);

    const navEntries = await Promise.all(allActive.map(async (t) => [t.id, await probeTabNavState(t)]));
    const navByTabId = new Map(navEntries);
    // A window counts as audible if any of its tabs is, not only the shown one.
    const audibleWindows = new Set(audibleTabs.filter((t) => !t.mutedInfo?.muted).map((t) => t.windowId));
    const tabs = allActive
      .map((t) => serializeWindowbarTab(t, navByTabId.get(t.id), audibleWindows))
      .sort((a, b) => a.windowId - b.windowId);
    const focusedTab = focusedTabs[0] ?? null;
    const activeTab = focusedTab
      ? serializeWindowbarTab(focusedTab, navByTabId.get(focusedTab.id) ?? (await probeTabNavState(focusedTab)), audibleWindows)
      : null;
    const signature = JSON.stringify({ active: activeTab, tabs });
    if (signature === lastWindowbarSync) return;
    lastWindowbarSync = signature;

    await chrome.runtime.sendNativeMessage(WINDOWBAR_HOST, {
      type: 'sync',
      active: activeTab,
      tabs,
    });
  } catch {
    void chrome.runtime.lastError;
  } finally {
    syncInFlight = false;
    if (syncQueued) {
      const nextWindowId = queuedWindowId;
      syncQueued = false;
      queuedWindowId = undefined;
      syncWindowbar(nextWindowId);
    }
  }
}

chrome.tabs.onActivated.addListener((activeInfo) => {
  ensureBridge();
  syncWindowbar(activeInfo.windowId);
});
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  // Sound can start or stop in a background tab of a window.
  if (changeInfo.audible !== undefined || changeInfo.mutedInfo) {
    ensureBridge();
    syncWindowbar();
    return;
  }
  if (!tab?.active) return;
  if (changeInfo.url || changeInfo.favIconUrl || changeInfo.title || changeInfo.status === 'complete') {
    ensureBridge();
    syncWindowbar();
  }
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    ensureBridge();
    syncWindowbar(windowId);
  }
});
chrome.windows.onRemoved.addListener(() => syncWindowbar());
chrome.runtime.onStartup.addListener(() => {
  ensureBridge();
  syncWindowbar();
});

// ---------------------------------------------------------------------------
// Two-way desktop bridge: keeps a persistent native messaging port open so the
// Hyprland groupbar and Quickshell URL pill can navigate/reload/back/forward
// browser tabs directly through chrome.tabs.* without synthetic keystrokes.

let bridgePort = null;
let bridgeRetryTimer = null;

function stripBrowserTitleSuffix(title) {
  return String(title ?? '')
    .replace(/\s+[—–-]\s+(?:Chromium|Google Chrome|Mozilla Firefox|Brave|Zen Browser|Microsoft Edge|Vivaldi)$/i, '')
    .trim();
}

async function resolveBridgeTab(cmd) {
  const winId = typeof cmd?.windowId === 'number' && cmd.windowId > 0 ? cmd.windowId : 0;
  if (winId) {
    const byWin = await chrome.tabs.query({ active: true, windowId: winId }).catch(() => []);
    if (byWin[0]) return byWin[0];
  }
  const wantedTitle = stripBrowserTitleSuffix(cmd?.title);
  if (wantedTitle) {
    const allActive = await chrome.tabs.query({ active: true }).catch(() => []);
    const exact = allActive.find((t) => stripBrowserTitleSuffix(t.title) === wantedTitle);
    if (exact) return exact;
  }
  const focused = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  return focused[0] ?? null;
}

async function handleBridgeCommand(msg) {
  const id = msg?.id;
  const cmd = msg?.cmd;
  try {
    if (cmd === 'openPage') {
      const pages = ['history', 'downloads', 'bookmarks', 'extensions', 'settings'];
      if (!pages.includes(msg.page)) return { type: 'bridge.reply', id, ok: false, error: 'unknown page' };
      const popup = await chrome.windows.create({ url: `chrome://${msg.page}/`, type: 'popup', focused: true });
      if (popup?.id !== undefined) await markAliaWindow(popup.id);
      return { type: 'bridge.reply', id, ok: true };
    }
    const tab = await resolveBridgeTab(msg);
    if (!tab || tab.id === undefined) {
      return { type: 'bridge.reply', id, ok: false, error: 'tab not found' };
    }
    switch (cmd) {
      case 'goBack':
        await chrome.tabs.goBack(tab.id);
        setTimeout(() => syncWindowbar(tab.windowId), 250);
        return { type: 'bridge.reply', id, ok: true, tabId: tab.id, windowId: tab.windowId };
      case 'goForward':
        await chrome.tabs.goForward(tab.id);
        setTimeout(() => syncWindowbar(tab.windowId), 250);
        return { type: 'bridge.reply', id, ok: true, tabId: tab.id, windowId: tab.windowId };
      case 'reload':
        await chrome.tabs.reload(tab.id);
        return { type: 'bridge.reply', id, ok: true, tabId: tab.id, windowId: tab.windowId };
      case 'getTab':
        return {
          type: 'bridge.reply',
          id,
          ok: true,
          tab: {
            tabId: tab.id,
            windowId: tab.windowId,
            url: tab.url ?? '',
            title: tab.title ?? '',
            status: tab.status ?? '',
          },
        };
      case 'navigate': {
        const text = typeof msg.text === 'string' ? msg.text.trim() : '';
        const explicitUrl = typeof msg.url === 'string' ? msg.url.trim() : '';
        let url = explicitUrl;
        if (text) {
          const aliases = await aliasStorage.getAll();
          const here = isLauncher(tab.url) ? undefined : tab.url;
          const command = await runCommand(text, aliasStorage, aliases, here);
          if (command.done) {
            return { type: 'bridge.reply', id, ok: Boolean(command.ok), message: command.message ?? '' };
          }
          if (!url) url = resolve(text, aliases)?.url ?? '';
        }
        if (!url) return { type: 'bridge.reply', id, ok: false, error: 'empty url' };
        await chrome.tabs.update(tab.id, { url });
        return { type: 'bridge.reply', id, ok: true, url, tabId: tab.id, windowId: tab.windowId };
      }
      default:
        return { type: 'bridge.reply', id, ok: false, error: `unknown cmd: ${String(cmd)}` };
    }
  } catch (error) {
    return { type: 'bridge.reply', id, ok: false, error: String(error?.message ?? error) };
  }
}

function ensureBridge() {
  if (bridgePort) return;
  try {
    const port = chrome.runtime.connectNative(WINDOWBAR_HOST);
    bridgePort = port;
    port.onMessage.addListener((msg) => {
      if (msg?.type !== 'bridge.cmd') return;
      handleBridgeCommand(msg).then((reply) => {
        try {
          port.postMessage(reply);
        } catch {
          void chrome.runtime.lastError;
        }
      });
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (bridgePort === port) bridgePort = null;
      if (!bridgeRetryTimer) {
        bridgeRetryTimer = setTimeout(() => {
          bridgeRetryTimer = null;
          ensureBridge();
        }, 5000);
      }
    });
    port.postMessage({ type: 'bridge.hello' });
  } catch {
    void chrome.runtime.lastError;
    bridgePort = null;
  }
}

ensureBridge();
syncWindowbar();
