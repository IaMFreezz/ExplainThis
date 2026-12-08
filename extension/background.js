import { requestLauncher } from './native-launcher.js';

const explainMenu = 'explain-selection';
const inProgress = new Map();
const captureKey = tabId => 'capture:' + tabId;
const historyPrefix = 'history:';
let historyQueue = Promise.resolve();

chrome.runtime.onInstalled.addListener(() => {
  void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: explainMenu,
      title: 'Пояснити з ExplainThis',
      contexts: ['selection', 'link'],
      documentUrlPatterns: ['http://*/*', 'https://*/*']
    });
  });
});

async function sendToPage(tabId, frameId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId });
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: ['capture.js']
    });
    return chrome.tabs.sendMessage(tabId, message, { frameId });
  }
}

async function capture(tabId, frameId, runNow, linkUrl) {
  const id = crypto.randomUUID();
  inProgress.set(tabId, id);
  let value;
  try {
    const message = linkUrl ? { type: 'capture-link', url: linkUrl } : { type: 'capture-selection' };
    value = (await sendToPage(tabId, frameId, message)) ?? { error: linkUrl ? 'link-title' : 'empty' };
  } catch {
    value = { error: 'unsupported' };
  }
  if (inProgress.get(tabId) === id) {
    inProgress.delete(tabId);
    await chrome.storage.session.set({ [captureKey(tabId)]: { id, frameId, runNow, createdAt: Date.now(), ...value } });
  }
}

function openAndCapture(tab, frameId, runNow, linkUrl) {
  if (!Number.isInteger(tab?.id)) return;
  void chrome.sidePanel.open({ tabId: tab.id }).catch(error => console.warn('ExplainThis:', error.message));
  void capture(tab.id, frameId, runNow, linkUrl).catch(error => console.warn('ExplainThis:', error.message));
}

chrome.action.onClicked.addListener(tab => openAndCapture(tab, 0, false));
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== explainMenu || info.editable) return;
  if (info.selectionText?.trim()) {
    openAndCapture(tab, info.frameId ?? 0, true);
  } else if (info.linkUrl) {
    openAndCapture(tab, info.frameId ?? 0, true, info.linkUrl);
  }
});

function clearCapture(tabId) {
  inProgress.delete(tabId);
  void chrome.storage.session.remove(captureKey(tabId)).catch(() => {});
}
chrome.tabs.onRemoved.addListener(clearCapture);
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === 'loading' || change.url !== undefined) clearCapture(tabId);
});

async function changeHistory(message) {
  const storage = chrome.storage.local;
  if (message.type === 'clear-history') {
    const keys = Object.keys(await storage.get(null)).filter(key => key.startsWith(historyPrefix));
    await storage.remove(keys);
    return null;
  }
  if (message.type === 'remove-history') {
    await storage.remove(historyPrefix + message.id);
    return null;
  }
  const configuration = await storage.get('preferences');
  if (configuration.preferences?.saveHistory === false) return null;
  if (message.type === 'save-history') {
    const entry = message.entry;
    const key = historyPrefix + entry.id;
    const existing = (await storage.get(key))[key];
    if (existing) {
      const updated = {
        ...entry, createdAt: existing.createdAt, accessedAt: entry.createdAt, turns: existing.turns ?? []
      };
      await storage.set({ [key]: updated });
      return updated;
    }
    await storage.set({ [key]: entry });
    return entry;
  }

  const key = historyPrefix + message.id;
  const entry = (await storage.get(key))[key];
  if (!entry) return null;
  const turns = [...(entry.turns ?? []), message.turn];
  const updated = { ...entry, turns, accessedAt: Date.now() };
  await storage.set({ [key]: updated });
  return updated;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const panel = sender.url === chrome.runtime.getURL('panel.html');
  if (!panel) return;
  if (message.type === 'native-launcher') {
    requestLauncher(message).then(respond, () => respond({ code: 'helper-unavailable' }));
    return true;
  }
  if (message.type === 'prepare-page' || message.type === 'page-context') {
    const pageMessage = message.type === 'prepare-page'
      ? { type: 'capture-selection' }
      : { type: 'page-context', url: message.url, text: message.text, nearby: message.nearby };
    sendToPage(message.tabId, message.frameId ?? 0, pageMessage)
      .then(value => respond({ value }), () => respond({ value: null }));
    return true;
  }

  if (!['save-history', 'append-history', 'remove-history', 'clear-history'].includes(message.type)) return;
  const operation = historyQueue.then(() => changeHistory(message));
  historyQueue = operation.catch(() => {});
  operation.then(value => respond({ value }), () => respond({ error: true }));
  return true;
});
