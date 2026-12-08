
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { ApiError, demoProvider } from '../server/provider.js';
import { createApi } from '../server/http.js';

const executable = process.env.EXPLAINTHIS_BROWSER || [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].find(existsSync);
if (!executable) throw new Error('Set EXPLAINTHIS_BROWSER to Edge, Chromium or Chrome for Testing.');

async function waitFor(check, description) {
  for (let attempt = 0; attempt < 90; attempt++) {
    const result = await check();
    if (result) return result;
    await pause(65);
  }
  throw new Error('Timed out: ' + description);
}

async function connect(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', event => {
    const { id, result, error } = JSON.parse(event.data);
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    clearTimeout(item.timer);
    if (error) item.reject(new Error(error.message));
    else item.resolve(result);
  });
  const command = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Browser command timed out: ' + method));
    }, 4000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return {
    close: () => socket.close(),
    command,
    async evaluate(expression) {
      const response = await command('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true, userGesture: true
      });
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description);
      return response.result.value;
    }
  };
}

async function browserSession(profile, extension, exercise) {
  const portFile = path.join(profile, 'DevToolsActivePort');
  await rm(portFile, { force: true });
  const child = spawn(executable, [
    '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-gpu',
    '--disable-crashpad-for-testing', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, '--load-extension=' + extension, 'about:blank'
  ], { stdio: 'ignore', windowsHide: true });
  let launchError;
  child.on('error', error => { launchError = error; });
  const clients = [];
  let browser;
  try {
    const port = await waitFor(async () => {
      if (launchError) throw launchError;
      if (child.exitCode !== null) throw new Error('Browser exited: ' + child.exitCode);
      return Number((await readFile(portFile, 'utf8').catch(() => '')).split('\n')[0]);
    }, 'browser endpoint');
    const base = 'http://127.0.0.1:' + port;
    const targets = async () => (await fetch(base + '/json/list')).json();
    browser = await connect((await (await fetch(base + '/json/version')).json()).webSocketDebuggerUrl);
    const open = async url => {
      const { targetId } = await browser.command('Target.createTarget', { url });
      const target = await waitFor(async () => (await targets()).find(item => item.id === targetId), url);
      const client = await connect(target.webSocketDebuggerUrl);
      clients.push(client);
      return { targetId, ...client };
    };
    const extensionOrigin = () => waitFor(async () => {
      for (const target of await targets()) {
        if (target.type !== 'service_worker' || !target.url.endsWith('/background.js')) continue;
        const worker = await connect(target.webSocketDebuggerUrl);
        try {
          if (await worker.evaluate('chrome.runtime.getManifest().name').catch(() => '') === 'ExplainThis') {
            return target.url.slice(0, -'/background.js'.length);
          }
        } finally {
          worker.close();
        }
      }
      return null;
    }, 'ExplainThis service worker');
    await exercise({ open, extensionOrigin, activate: targetId => browser.command('Target.activateTarget', { targetId }) });
  } finally {
    for (const client of clients) client.close();
    await browser?.command('Browser.close').catch(() => {});
    browser?.close();
    if (child.exitCode === null && child.signalCode === null && !launchError) {
      await Promise.race([once(child, 'exit'), pause(1200)]);
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  }
}

const tempRoot = await realpath(tmpdir());
const scratch = await mkdtemp(path.join(tempRoot, 'explainthis-test-'));
const extension = path.join(scratch, 'extension');
const profile = path.join(scratch, 'profile');
const requests = [];
let failing = false;
const api = createApi({ mode: 'demo', provider: async input => {
  requests.push(input);
  await pause(180);
  if (failing) throw new ApiError(502, 'provider_unavailable', 'Тестовий сервіс недоступний.');
  return demoProvider(input);
} });
api.listen(0, '127.0.0.1');
await once(api, 'listening');
const port = api.address().port;
let origin;

try {
  await cp(fileURLToPath(new URL('../extension', import.meta.url)), extension, { recursive: true });
  for (const name of ['manifest.json', 'panel.js']) {
    const file = path.join(extension, name);
    await writeFile(file, (await readFile(file, 'utf8')).replaceAll(':8765', ':' + port));
  }

  await browserSession(profile, extension, async browser => {
    origin = await browser.extensionOrigin();
    const panel = await browser.open(origin + '/panel.html');
    await waitFor(() => panel.evaluate('document.querySelector("#mode")?.dataset.mode === "demo"'), 'panel startup');
    const page = await browser.open('http://127.0.0.1:' + port + '/demo');
    await browser.activate(page.targetId);
    await waitFor(() => page.evaluate('!!document.querySelector("#music strong")'), 'reading page');

    const text = selector => panel.evaluate('document.querySelector(' + JSON.stringify(selector) + ').textContent');
    const click = selector => panel.evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
    const choose = async (selector, field, expected) => {
      await page.evaluate('(() => { const range=document.createRange(); range.selectNodeContents(document.querySelector('
        + JSON.stringify(selector) + ')); getSelection().removeAllRanges(); getSelection().addRange(range); })()');
      await waitFor(async () => (await text(field)).includes(expected), 'live page selection');
    };
    const idle = () => waitFor(() => panel.evaluate('!document.querySelector("#explain-button").disabled'), 'completed request');

    await click('[data-view=settings]');
    await waitFor(() => panel.evaluate('document.querySelector("#connection-settings").getAttribute("aria-busy") === "false"'), 'connection settings');
    assert.equal(await panel.evaluate('document.querySelector("#groq-key").type'), 'password');
    assert.ok(await panel.evaluate('Boolean(document.querySelector("[data-launcher-action=start][data-mode=groq]"))'));
    await click('#connection-settings button[type=submit]');
    assert.match(await text('#connection-status'), /введіть і збережіть/u);
    await click('[data-view=explain]');

    assert.equal(await panel.evaluate('document.querySelector("#explain-form").hidden'), true);
    await choose('#database strong', '#context', 'бази даних');
    const answers = [];
    for (const level of ['simple', 'standard', 'detailed']) {
      await click('[value=' + level + ']');
      await click('#explain-button');
      assert.equal(await panel.evaluate('document.querySelector("#status").dataset.kind'), 'waiting');
      await idle();
      assert.equal(requests.at(-1).level, level);
      answers.push(await text('#answer'));
    }
    assert.equal(new Set(answers).size, 3);
    assert.match(answers[0], /квитка/u);
    assert.match(answers[2], /унікальність/i);
    console.log('PASS КП-1, КП-3: виділення, очікування та три рівні.');

    await choose('#music strong', '#context', 'скрипковий');
    await click('[value=standard]');
    await click('#explain-button');
    await idle();
    assert.match(await text('#answer'), /соль/u);
    await page.evaluate('(() => {const p=document.createElement("p"); p.id="only"; p.textContent="Первинний ключ"; document.body.replaceChildren(p)})()');
    await choose('#only', '#selection', 'Первинний ключ');
    await click('#explain-button');
    await idle();
    assert.equal(requests.at(-1).context, '');
    console.log('PASS КП-2: два значення слова й пояснення без сусіднього тексту.');

    const before = requests.length;
    await panel.evaluate('document.querySelector("#question").value="   "');
    await click('#follow-button');
    assert.match(await text('#follow-status'), /Введіть запитання/u);
    assert.equal(requests.length, before);
    await panel.evaluate('document.querySelector("#question").value="Чи може він складатися з кількох стовпців?"');
    await click('#follow-button');
    await idle();
    assert.match(await text('#thread'), /кілька стовпців/u);
    console.log('PASS КП-4: порожнє та змістовне уточнення.');

    await page.evaluate('(() => { const p=document.querySelector("#only"); const marker=document.createElement("strong"); marker.id="marker"; marker.textContent="ключ"; p.textContent="У базі даних первинний "; const hidden=document.createElement("span"); hidden.style.display="none"; const contents=document.createElement("span"); contents.style.display="contents"; contents.textContent=" CSS_PRIVATE_MARKER "; hidden.append(contents); const visible=document.createElement("span"); visible.style.display="contents"; visible.textContent=" видимий орієнтир "; p.append(marker,hidden,visible); const input=document.createElement("input"); input.value="PRIVATE_FORM_VALUE"; document.body.append(input); })()');
    await choose('#marker', '#context', 'видимий орієнтир');
    await click('#explain-button');
    await idle();
    const payload = requests.at(-1);
    assert.match(payload.pageContext, /видимий орієнтир/u);
    assert.doesNotMatch(payload.context, /CSS_PRIVATE_MARKER/u);
    assert.doesNotMatch(payload.pageContext, /CSS_PRIVATE_MARKER|PRIVATE_FORM_VALUE/u);
    console.log('PASS КП-7: видимий контекст без прихованого тексту та значень полів.');

    const historyCount = () => panel.evaluate('chrome.storage.local.get(null).then(rows => Object.keys(rows).filter(key => key.startsWith("history:")).length)');
    const saved = await historyCount();
    failing = true;
    try {
      await click('#explain-button');
      await idle();
      assert.match(await text('#status'), /сервіс недоступний/u);
      assert.equal(await historyCount(), saved);
    } finally {
      failing = false;
    }
    await click('#explain-button');
    await idle();
    assert.match(await text('#answer'), /ключ/u);
    console.log('PASS КП-6: помилка сервісу, історія та повторна спроба.');

    await page.evaluate('(() => { const items=document.createDocumentFragment(); for (let i=0;i<10500;i++) { const p=document.createElement("p"); p.textContent="Нейтральний матеріал для перевірки великої сторінки."; items.append(p); } const tail=document.createElement("p"); tail.textContent="У підсумку первинний ключ визначає запис. TAIL_CONTEXT_MARKER"; items.append(tail); document.body.append(items); })()');
    await click('#explain-button');
    await idle();
    assert.equal(requests.at(-1).pageCoverage, 'selected');
    assert.match(requests.at(-1).pageContext, /TAIL_CONTEXT_MARKER/u);
    console.log('PASS: обмежений обхід зберігає релевантний контекст наприкінці великої сторінки.');
  });

  const beforeRestart = requests.length;
  await browserSession(profile, extension, async browser => {
    const panel = await browser.open(origin + '/panel.html');
    await waitFor(() => panel.evaluate('!!document.querySelector("[data-view=history]")'), 'panel after restart');
    await panel.evaluate('document.querySelector("[data-view=history]").click()');
    await waitFor(() => panel.evaluate('document.querySelectorAll("#history-list li").length >= 2'), 'persisted history');
    await panel.evaluate('document.querySelector("#history-list .history-open").click()');
    const entry = await panel.evaluate('({text:document.querySelector("#detail-selection").textContent, meta:document.querySelector("#detail-meta").textContent, answer:document.querySelector("#detail-answer").textContent, time:document.querySelector("#detail-answer-time").dateTime})');
    assert.match(entry.text, /ключ/u);
    assert.match(entry.meta, /Простий|Стандартний|Детальний/u);
    assert.ok(entry.answer && entry.time);
    assert.equal(requests.length, beforeRestart);
    console.log('PASS КП-5: історія після перезапуску браузера без нового запиту.');
  });
} finally {
  api.closeAllConnections();
  await new Promise(resolve => api.close(resolve));
  if (path.dirname(scratch) === tempRoot && path.basename(scratch).startsWith('explainthis-test-')) {
    await rm(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
}
