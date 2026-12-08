const hostName = 'com.explainthis.launcher';
const actions = new Set(['status', 'save', 'remove', 'verify', 'start', 'stop']);
const pending = new Map();
let host;

function complete(id, result) {
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  clearTimeout(request.timer);
  request.resolve(result);
}

function connect() {
  if (host) return host;
  const connection = chrome.runtime.connectNative(hostName);
  connection.onMessage.addListener(message => {
    if (connection === host && typeof message?.id === 'string') complete(message.id, message);
  });
  connection.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message ?? '';
    if (connection !== host) return;
    host = undefined;
    const code = /native messaging host (not found|is not registered)|specified native messaging host not found/i.test(error)
      ? 'helper-missing' : 'helper-unavailable';
    for (const id of pending.keys()) complete(id, { code });
  });
  host = connection;
  return connection;
}

export function requestLauncher({ action, key, mode }) {
  if (!actions.has(action)) return Promise.resolve({ code: 'unknown-action' });
  if (action === 'save' && (typeof key !== 'string' || key.length > 512)) {
    return Promise.resolve({ code: 'invalid-format' });
  }
  const id = crypto.randomUUID();
  return new Promise(resolve => {
    pending.set(id, { resolve, timer: setTimeout(() => complete(id, { code: 'helper-timeout' }), 25_000) });
    try {
      connect().postMessage({
        id, action,
        ...(action === 'save' && { key }),
        ...(action === 'start' && { mode: mode === 'demo' ? 'demo' : 'groq' })
      });
    } catch {
      complete(id, { code: 'helper-unavailable' });
    }
  });
}
