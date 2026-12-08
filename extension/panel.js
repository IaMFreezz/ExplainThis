
import { linkUrl, renderMarkdown } from './markdown.js';
import { initConnectionSettings } from './connection-settings.js';

const $ = id => document.getElementById(id);
const apiBase = 'http://127.0.0.1:8765/api/';
const historyPrefix = 'history:';
const levelLabels = { simple: 'Простий', standard: 'Стандартний', detailed: 'Детальний' };
const dateFormat = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'medium', timeStyle: 'short' });
const copyFeedback = new WeakMap();
const defaults = {
  fontSize: 17, theme: 'system', defaultLevel: 'standard', autoExplain: false,
  pageContext: true, model: 'auto', fallbackModel: true, saveHistory: true, decorativeAccents: true
};
const preferencesFields = {
  'font-size': 'fontSize', theme: 'theme', 'default-level': 'defaultLevel', 'auto-explain': 'autoExplain',
  'page-context': 'pageContext', 'model-select': 'model', 'fallback-model': 'fallbackModel',
  'save-history': 'saveHistory', 'decorative-accents': 'decorativeAccents'
};
const initialModels = [
  { id: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B · швидка' },
  { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B · потужніша' }
];
const emptyMessage = 'Виділіть текст на сторінці. Для швидкого запуску виберіть «Пояснити з ExplainThis» у меню виділення або посилання.';
const serverMessage = 'Локальний сервер недоступний. Запустіть його в налаштуваннях ExplainThis або через npm і повторіть спробу.';

let preferences = { ...defaults };
let prefQueue = Promise.resolve(), prefWrites = 0;
let availableModels = initialModels;
let apiMode = 'offline', modeCheck = 0;
let tab, port, connection = 0, seenAction;
let capture, thread, task, autoTimer, precedingSelection;
let view = 'explain', historyCheck = 0, activeHistoryId, historyEntry, historyCache;
let replyToIndex, liveDraft = '', historyDraft = '';

function showStatus(id, text = '', kind = 'info') {
  const node = $(id);
  node.textContent = text;
  node.dataset.kind = kind;
  node.hidden = !text;
}

function updateMode(mode) {
  apiMode = mode;
  const labels = { demo: 'Тестовий режим', groq: 'Режим Groq', offline: 'Сервер недоступний' };
  $('mode').textContent = labels[mode] ?? labels.offline;
  $('mode').dataset.mode = mode;
}

function setModels(models) {
  if (Array.isArray(models) && models.length) availableModels = models;
  const choices = [{ id: 'auto', label: 'Автоматично' }, ...availableModels];
  const list = choices.map(({ id, label }) => {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = label;
    return option;
  });
  $('model-select').replaceChildren(...list);
  $('model-select').value = choices.some(model => model.id === preferences.model) ? preferences.model : 'auto';
}

async function callApi(path, data, userSignal) {
  const timeout = AbortSignal.timeout(data ? 43_000 : 2200);
  const signal = userSignal ? AbortSignal.any([userSignal, timeout]) : timeout;
  let response, result;
  try {
    response = await fetch(apiBase + path, {
      method: data ? 'POST' : 'GET',
      headers: data ? { 'Content-Type': 'application/json', 'X-ExplainThis': '1' } : {},
      body: data ? JSON.stringify(data) : undefined,
      signal,
      cache: 'no-store'
    });
    result = await response.json();
  } catch {
    if (timeout.aborted && data) throw new Error('Сервер не встиг відповісти. Спробуйте ще раз.');
    throw new Error(serverMessage);
  }
  if (!response.ok) throw new Error(result.error?.message || 'Сервер повернув помилку.');
  if (data && (typeof result.answer !== 'string' || !result.answer.trim())) {
    throw new Error('Отримано порожню відповідь. Спробуйте ще раз.');
  }
  return result;
}

async function refreshMode() {
  const check = ++modeCheck;
  const result = await callApi('status').catch(() => ({ mode: 'offline' }));
  if (check !== modeCheck) return;
  updateMode(result.mode);
  if (result.models) setModels(result.models);
  return result.mode;
}

function levels() {
  return $('explain-form').elements.namedItem('level');
}

function updatePreferencesUI() {
  document.documentElement.dataset.theme = preferences.theme;
  document.documentElement.style.setProperty('--text-size', preferences.fontSize + 'px');
  $('font-value').textContent = preferences.fontSize + ' px';
  for (const [id, key] of Object.entries(preferencesFields)) {
    const field = $(id);
    if (field.type === 'checkbox') field.checked = preferences[key];
    else field.value = preferences[key];
  }
  setModels();
  $('zoom-in').disabled = preferences.fontSize >= 28;
  $('zoom-out').disabled = preferences.fontSize <= 14;
}

function savePreference(key, value) {
  preferences = { ...preferences, [key]: value };
  const snapshot = preferences;
  updatePreferencesUI();
  if (key === 'defaultLevel') {
    levels().value = value;
    updateExplainLabel();
  }
  if (key === 'decorativeAccents') repaintThread();
  if (key === 'autoExplain' && !value) clearTimeout(autoTimer);
  prefWrites++;
  prefQueue = prefQueue.catch(() => {}).then(() => chrome.storage.local.set({ preferences: snapshot }));
  void prefQueue.catch(() => showStatus('settings-status', 'Не вдалося зберегти налаштування.', 'error'))
    .finally(() => { prefWrites--; });
}

function updateExplainLabel() {
  const repeat = thread?.input.level === levels().value;
  $('explain-button').textContent = repeat ? 'Пояснити ще раз' : 'Пояснити';
}
$('explain-form').addEventListener('change', updateExplainLabel);

function setBusy(which = '') {
  $('explain-button').disabled = Boolean(which);
  $('follow-button').disabled = Boolean(which);
  $('question').readOnly = Boolean(which);
  for (const radio of levels()) radio.disabled = Boolean(which);
  $('cancel-button').hidden = which !== 'explain';
  $('follow-cancel').hidden = which !== 'ask';
  $('reply-clear').disabled = Boolean(which);
  $('answer-loading').hidden = which !== 'explain' || Boolean(thread);
  if (which !== 'explain') $('answer').removeAttribute('aria-busy');
  for (const button of document.querySelectorAll('.quick-question, [data-reply]')) button.disabled = Boolean(which);
}

function stopRequest() {
  const prior = task;
  task = undefined;
  prior?.controller.abort();
  setBusy();
  if (prior) showStatus(prior.which === 'ask' ? 'follow-status' : 'status');
}

function clearAnswer() {
  thread = undefined;
  updateExplainLabel();
  $('answer').replaceChildren();
  $('answer-note').hidden = true;
  $('page-evidence').hidden = true;
  $('page-evidence').open = false;
  $('response').hidden = true;
  $('follow-area').hidden = true;
  liveDraft = '';
  $('thread').replaceChildren();
  if (!composerInHistory()) {
    $('question').value = '';
    selectReply();
    showStatus('follow-status');
  }
}

function renderSource(prefix, source) {
  const url = linkUrl(source?.url);
  const title = source?.title || (url ? new URL(url).hostname : '');
  $(prefix + '-page').hidden = !title;
  $(prefix + '-title').textContent = title || '';
  const anchor = $(prefix + '-url');
  anchor.hidden = !url;
  anchor.textContent = url;
  anchor.title = url;
  if (url) anchor.href = url;
  else anchor.removeAttribute('href');
}

function snapshotKey(snapshot) {
  if (!snapshot?.text) return snapshot?.error ?? '';
  return JSON.stringify([snapshot.source?.url ?? '', snapshot.text, snapshot.context, snapshot.link?.url]);
}

function scheduleAutomatic(snapshot) {
  clearTimeout(autoTimer);
  if (view !== 'explain' || !preferences.autoExplain || !snapshot?.text) return;
  autoTimer = setTimeout(() => {
    if (snapshot === capture && view === 'explain' && preferences.autoExplain) void explain(true);
  }, 450);
}

function acceptCapture(snapshot, { explicit = false, runNow = false } = {}) {
  if (!explicit && !snapshot?.text && snapshot?.error !== 'long') return;
  const incomingKey = snapshotKey(snapshot);
  const priorKey = snapshotKey(capture);
  if (!explicit && precedingSelection?.key === incomingKey && performance.now() < precedingSelection.until) return;
  if (incomingKey !== priorKey) {
    precedingSelection = explicit && snapshot?.link ? { key: priorKey, until: performance.now() + 700 } : undefined;
  }
  const same = priorKey === incomingKey;
  if (same) {
    if (runNow && snapshot?.text) {
      showView('explain');
      clearTimeout(autoTimer);
      void explain(true);
    }
    return;
  }
  clearTimeout(autoTimer);
  if (task?.scope !== 'history') stopRequest();
  clearAnswer();
  showStatus('status');
  capture = snapshot;

  const hasText = Boolean(snapshot?.text);
  $('explain-form').hidden = !hasText;
  $('empty').hidden = hasText;
  $('selection').textContent = snapshot?.text ?? '';
  $('context').textContent = snapshot?.context ?? '';
  $('context-box').hidden = !snapshot?.context;
  $('context-box').open = false;
  renderSource('source', snapshot?.link ?? snapshot?.source);
  $('empty-help').textContent = {
    long: 'Уривок завеликий. Виділіть до 1500 символів.',
    unsupported: 'Для цієї сторінки зчитування недоступне. Спробуйте звичайну вебсторінку.',
    'link-title': 'Не вдалося визначити назву посилання. Виділіть потрібний заголовок і виберіть «Пояснити з ExplainThis».',
    empty: emptyMessage
  }[snapshot?.error] ?? emptyMessage;

  if (runNow && hasText) {
    showView('explain');
    void explain(true);
  } else if (hasText) {
    scheduleAutomatic(snapshot);
  }
}

async function requestWorker(message) {
  const reply = await chrome.runtime.sendMessage(message);
  if (reply?.error) throw new Error('Помилка локального сховища.');
  return reply?.value;
}

async function readAction(currentTab, generation) {
  const key = 'capture:' + currentTab;
  const value = (await chrome.storage.session.get(key))[key];
  if (connection !== generation || !value || seenAction === value.id) return;
  seenAction = value.id;
  const runNow = value.runNow && Date.now() - (value.createdAt ?? 0) < 6000;
  if (capture?.text && !value.text && value.error !== 'link-title') return;
  acceptCapture(value, { explicit: true, runNow });
}

function disconnectPort() {
  if (!port) return;
  port.disconnect();
  port = undefined;
}

async function connectTab(force = false) {
  const generation = ++connection;
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (generation !== connection) return;
  const next = active?.id;
  if (!force && next === tab && port) return;

  disconnectPort();
  if (force || tab !== next) {
    tab = next;
    seenAction = undefined;
    acceptCapture(undefined, { explicit: true });
  }
  if (!Number.isInteger(next)) return;

  await readAction(next, generation).catch(() => {});
  if (generation !== connection) return;
  let snapshot;
  try {
    snapshot = await requestWorker({ type: 'prepare-page', tabId: next });
  } catch { /* The page can be closed during preparation. */ }
  if (generation !== connection) return;
  if (!capture?.text) acceptCapture(snapshot, { explicit: Boolean(snapshot?.error) });
  try {
    const currentPort = chrome.tabs.connect(next, { name: 'explainthis-selection', frameId: 0 });
    port = currentPort;
    currentPort.onMessage.addListener(value => {
      if (port !== currentPort || tab !== next || (value.initial && capture?.link && capture.id)) return;
      acceptCapture({ ...value, frameId: 0 });
    });
    currentPort.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port === currentPort) port = undefined;
    });
  } catch { /* Restricted browser pages do not host a content script. */ }
}

function modelText(record) {
  if (record.mode === 'demo') return 'Тестовий режим';
  if (!record.model) return '';
  const labelFor = id => availableModels.find(model => model.id === id)?.label.split(' · ')[0] ?? id;
  return [labelFor(record.model), record.fallback && 'резервна модель',
    record.proofreader && 'вичитка ' + labelFor(record.proofreader)].filter(Boolean).join(' · ');
}

function composerInHistory() {
  return $('follow-form').parentElement === $('history-composer');
}

function turnKey(turn, index) {
  return turn?.id ?? 'legacy-' + index;
}

function selectReply(index, turn) {
  replyToIndex = index;
  $('reply-target').hidden = !turn;
  $('reply-target-text').textContent = turn ? 'До запитання: ' + clip(turn.question, 100) : '';
  if (turn) {
    showStatus('follow-status');
    $('question').focus();
  }
}

function placeComposer(inHistory) {
  if (composerInHistory() === inHistory) return;
  const question = $('question');
  if (inHistory) liveDraft = question.value;
  else historyDraft = question.value;
  $(inHistory ? 'history-composer' : 'live-composer').append($('follow-form'));
  question.value = inHistory ? historyDraft : liveDraft;
  selectReply();
  showStatus('follow-status');
}

$('reply-clear').addEventListener('click', () => {
  selectReply();
  $('question').focus();
});

function renderTimestamp(element, timestamp) {
  element.hidden = !Number.isFinite(timestamp);
  element.textContent = element.hidden ? '' : dateFormat.format(timestamp);
  if (element.hidden) element.removeAttribute('datetime');
  else element.dateTime = new Date(timestamp).toISOString();
}

async function copyResponse(button, answer) {
  const original = button.dataset.copyLabel ?? button.textContent;
  button.dataset.copyLabel = original;
  clearTimeout(copyFeedback.get(button));
  try {
    await navigator.clipboard.writeText(answer.innerText);
    button.textContent = 'Скопійовано';
  } catch {
    button.textContent = 'Не вдалося скопіювати';
  }
  copyFeedback.set(button, setTimeout(() => { button.textContent = original; }, 1800));
}

function renderTurns(target, turns) {
  const byId = new Map(turns.map((turn, index) => [turnKey(turn, index), turn]));
  const nodes = turns.map((turn, index) => {
    const article = document.createElement('article');
    const question = document.createElement('h3');
    const answer = document.createElement('div');
    const meta = document.createElement('div');
    const time = document.createElement('time');
    const details = document.createElement('span');
    const related = document.createElement('p');
    const controls = document.createElement('div');
    const reply = document.createElement('button');
    const copy = document.createElement('button');
    article.className = 'turn';
    answer.className = 'prose answer-scroll';
    answer.tabIndex = 0;
    answer.setAttribute('aria-label', 'Відповідь на уточнення');
    question.textContent = turn.question;
    formatAnswer(answer, turn.answer);
    const parent = byId.get(turn.replyTo);
    related.className = 'subtext turn-related';
    related.hidden = !parent || turn.replyTo === turnKey(turns[index - 1], index - 1);
    related.textContent = parent ? 'До запитання: ' + clip(parent.question, 100) : '';
    meta.className = 'subtext turn-meta';
    renderTimestamp(time, turn.createdAt);
    details.textContent = [modelText(turn), turn.incomplete ? 'Модель повернула неповну відповідь.' : ''].filter(Boolean).join(' · ');
    details.hidden = !details.textContent;
    meta.append(time, details);
    meta.hidden = time.hidden && details.hidden;
    controls.className = 'turn-controls';
    reply.type = copy.type = 'button';
    reply.className = copy.className = 'text-button';
    reply.dataset.reply = '';
    reply.disabled = Boolean(task);
    reply.textContent = 'Уточнити';
    copy.textContent = 'Копіювати';
    copy.setAttribute('aria-live', 'polite');
    reply.addEventListener('click', () => selectReply(index, turn));
    copy.addEventListener('click', () => void copyResponse(copy, answer));
    controls.append(reply, copy);
    article.append(question, related, meta, answer, controls);
    return article;
  });
  target.replaceChildren(...nodes);
}

function formatAnswer(element, value, leadAccent = false) {
  renderMarkdown(element, value, { accents: preferences.decorativeAccents, leadAccent });
}

function repaintThread() {
  if (!thread) return;
  const offset = $('answer').scrollTop;
  formatAnswer($('answer'), thread.record.explanation, true);
  $('answer').scrollTop = offset;
  renderTurns($('thread'), thread.record.turns ?? []);
}

function showThread(record, input, configuration) {
  thread = { record, input, configuration };
  updateExplainLabel();
  formatAnswer($('answer'), record.explanation, true);
  $('page-evidence').hidden = !input.pageContext;
  $('evidence-label').textContent = input.pageCoverage === 'full' ? 'Видимий текст сторінки' : 'Уривки з різних частин сторінки';
  $('evidence-text').textContent = input.pageContext ?? '';
  $('answer').scrollTop = 0;
  renderTimestamp($('answer-time'), record.answeredAt ?? record.createdAt);
  $('answer-meta').textContent = modelText(record);
  $('answer-meta').hidden = !$('answer-meta').textContent;
  $('answer-note').textContent = 'Модель повернула неповну відповідь. Можна попросити продовжити в уточненні.';
  $('answer-note').hidden = !record.incomplete;
  renderTurns($('thread'), record.turns ?? []);
  $('response').hidden = false;
  $('follow-area').hidden = false;
}

async function keyFor(snapshot, level, mode) {
  let url = linkUrl(snapshot.source?.url);
  if (url) {
    const page = new URL(url);
    page.hash = '';
    url = page.href;
  }
  const parts = [mode, url, snapshot.text, snapshot.context, level];
  if (snapshot.link?.url) parts.push(snapshot.link.url);
  const material = JSON.stringify(parts);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
}

const clip = (text, length) => Array.from(text).slice(0, length).join('');

async function explain(useDefault = false, force = false) {
  clearTimeout(autoTimer);
  if (!capture?.text || task) return;
  const snapshot = capture;
  const settings = preferences;
  const level = useDefault ? settings.defaultLevel : levels().value;
  levels().value = level;
  const configuration = JSON.stringify([level, settings.pageContext, settings.model, settings.fallbackModel]);
  if (!force && thread?.configuration === configuration && thread.record.mode === apiMode && !thread.record.incomplete) return;

  const prior = thread?.input.level === level ? thread.record : undefined;
  const previousAnswer = force && prior?.mode === apiMode ? clip(prior.explanation, 2400) : '';
  if (!prior) clearAnswer();
  $('answer').setAttribute('aria-busy', 'true');
  const operation = { controller: new AbortController(), which: 'explain' };
  task = operation;
  setBusy('explain');
  showStatus('status', previousAnswer ? 'Готуємо нове формулювання…' : 'Готуємо пояснення…', 'waiting');
  try {
    const input = {
      text: snapshot.text, context: snapshot.context ?? '', level,
      model: settings.model, fallback: settings.fallbackModel, accents: settings.decorativeAccents
    };
    if (snapshot.link) input.kind = 'link-title';
    if (settings.pageContext && snapshot.source?.url && !snapshot.link) {
      input.pageTitle = snapshot.source.title ?? '';
      const evidence = await requestWorker({
        type: 'page-context', tabId: tab, frameId: snapshot.frameId ?? 0, url: snapshot.source.url,
        text: input.text, nearby: input.context
      }).catch(() => null);
      input.pageContext = typeof evidence === 'string' ? evidence : evidence?.text || '';
      input.pageCoverage = evidence?.coverage;
    }
    if (task !== operation) return;
    const result = await callApi('explain', {
      ...input, ...(previousAnswer ? { previousAnswer } : {})
    }, operation.controller.signal);
    if (task !== operation) return;
    const id = await keyFor(snapshot, level, result.mode);
    if (task !== operation) return;

    const answeredAt = Date.now();
    const record = {
      id, text: input.text, level, source: snapshot.source, explanation: result.answer,
      ...(snapshot.link ? { link: snapshot.link } : {}),
      turns: prior?.id === id ? prior.turns ?? [] : [],
      mode: result.mode, model: result.model, proofreader: result.proofreader,
      fallback: result.fallback, incomplete: result.incomplete, createdAt: answeredAt, answeredAt
    };
    if (!record.source) delete record.source;
    ++modeCheck;
    updateMode(result.mode);
    showThread(record, input, configuration);
    showStatus('status');
    if (settings.saveHistory && preferences.saveHistory) {
      try {
        const stored = await requestWorker({ type: 'save-history', entry: record });
        if (stored && task === operation) showThread(stored, input, configuration);
      } catch {
        if (task === operation) showStatus('status', 'Пояснення доступне, але зберегти його в історії не вдалося.', 'error');
      }
    }
  } catch (error) {
    if (task === operation) {
      showStatus('status', error.message, 'error');
      void refreshMode();
    }
  } finally {
    if (task === operation) { task = undefined; setBusy(); }
  }
}

$('explain-form').addEventListener('submit', event => {
  event.preventDefault();
  void explain(false, true);
});
$('cancel-button').addEventListener('click', stopRequest);
$('copy-answer').addEventListener('click', event => {
  if (thread) void copyResponse(event.currentTarget, $('answer'));
});
$('copy-detail-answer').addEventListener('click', event => {
  if (historyEntry) void copyResponse(event.currentTarget, $('detail-answer'));
});

function conversationPath(turns, index) {
  const indices = new Map(turns.map((turn, position) => [turnKey(turn, position), position]));
  const path = [];
  while (index >= 0 && path.length < 3) {
    const turn = turns[index];
    if (!turn) break;
    path.unshift(turn);
    const parent = Object.hasOwn(turn, 'replyTo') ? indices.get(turn.replyTo) : index - 1;
    if (parent === undefined || parent >= index) break;
    index = parent;
  }
  return path.map(turn => ({ question: turn.question, answer: clip(turn.answer, 1100) }));
}

function applyTurnRecord(record, inHistory) {
  if (thread?.record.id === record.id) {
    thread.record = { ...thread.record, turns: record.turns };
    renderTurns($('thread'), record.turns);
  }
  if (inHistory && activeHistoryId === record.id) showHistoryEntry(record, false);
}

async function ask(question, keepDraft = false, level) {
  const inHistory = composerInHistory();
  const record = inHistory ? historyEntry : thread?.record;
  if (!record || task) return;
  if (!question) {
    showStatus('follow-status', 'Введіть запитання.', 'error');
    $('question').focus();
    return;
  }

  const input = inHistory
    ? { text: record.text, context: '', level: record.level, ...(record.link ? { kind: 'link-title' } : {}) }
    : thread.input;
  const turns = record.turns ?? [];
  const parent = replyToIndex ?? turns.length - 1;
  const operation = { controller: new AbortController(), which: 'ask', scope: inHistory ? 'history' : 'live' };
  task = operation;
  setBusy('ask');
  showStatus('follow-status', 'Шукаємо відповідь…', 'waiting');
  try {
    const result = await callApi('follow-up', {
      ...input,
      level: level ?? input.level,
      model: preferences.model, fallback: preferences.fallbackModel, accents: preferences.decorativeAccents,
      explanation: clip(record.explanation, 12_000),
      question, turns: conversationPath(turns, parent)
    }, operation.controller.signal);
    if (task !== operation) return;
    const turn = {
      id: crypto.randomUUID(), replyTo: parent >= 0 ? turnKey(turns[parent], parent) : null,
      question, answer: result.answer, mode: result.mode, model: result.model, proofreader: result.proofreader,
      fallback: result.fallback, incomplete: result.incomplete, createdAt: Date.now()
    };
    applyTurnRecord({ ...record, turns: [...turns, turn] }, inHistory);
    if (!keepDraft) $('question').value = '';
    selectReply();
    showStatus('follow-status', inHistory && !preferences.saveHistory ? 'Збереження вимкнено. Це уточнення доступне в поточному перегляді.' : '');
    if (preferences.saveHistory) {
      try {
        const saved = await requestWorker({ type: 'append-history', id: record.id, turn });
        if (saved && task === operation) applyTurnRecord(saved, inHistory);
        if (!saved && inHistory && task === operation) {
          showStatus('follow-status', 'Уточнення доступне в поточному перегляді. Зберегти його не вдалося.', 'error');
        }
      } catch {
        if (task === operation) showStatus('follow-status', 'Відповідь доступна, але зберегти уточнення не вдалося.', 'error');
      }
    }
    if (task === operation && view === (inHistory ? 'history' : 'explain')) {
      $(inHistory ? 'detail-thread' : 'thread').lastElementChild?.scrollIntoView({ block: 'nearest' });
    }
  } catch (error) {
    if (task === operation) {
      showStatus('follow-status', error.message, 'error');
      void refreshMode();
    }
  } finally {
    if (task === operation) { task = undefined; setBusy(); }
  }
}

$('follow-cancel').addEventListener('click', stopRequest);
$('follow-form').addEventListener('submit', event => {
  event.preventDefault();
  void ask($('question').value.trim());
});
for (const button of document.querySelectorAll('.quick-question')) {
  button.addEventListener('click', () => void ask(button.dataset.question, true, button.dataset.level));
}
$('question').addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !event.isComposing) {
    event.preventDefault();
    void ask($('question').value.trim());
  }
});

function historyMeta(entry) {
  return [
    levelLabels[entry.level], dateFormat.format(entry.createdAt), modelText(entry),
    entry.turns?.length ? 'Уточнень: ' + entry.turns.length : ''
  ].filter(Boolean).join(' · ');
}

function showHistoryEntry(entry, focus = true) {
  const sameEntry = activeHistoryId === entry.id;
  activeHistoryId = entry.id;
  historyEntry = entry;
  if (!sameEntry) historyDraft = '';
  placeComposer(true);
  if (!sameEntry) {
    $('question').value = '';
    selectReply();
    showStatus('follow-status');
  }
  $('detail-meta').textContent = historyMeta(entry);
  $('detail-selection').textContent = entry.text;
  renderSource('detail', entry.link ?? entry.source);
  renderTimestamp($('detail-answer-time'), entry.answeredAt ?? entry.createdAt);
  formatAnswer($('detail-answer'), entry.explanation, true);
  renderTurns($('detail-thread'), entry.turns ?? []);
  $('history-list-view').hidden = true;
  $('history-detail').hidden = false;
  if (focus) $('history-back').focus();
}

async function renderHistory() {
  const check = ++historyCheck;
  const pending = historyCache ??= chrome.storage.local.get(null).then(stored => Object.entries(stored)
    .filter(([key, entry]) => key.startsWith(historyPrefix) && entry?.text && Number.isFinite(entry.createdAt))
    .map(([, entry]) => entry)
    .sort((first, second) => (second.accessedAt ?? second.createdAt) - (first.accessedAt ?? first.createdAt)));
  let entries;
  try {
    entries = await pending;
  } catch (error) {
    if (historyCache === pending) historyCache = undefined;
    throw error;
  }
  if (view !== 'history' || check !== historyCheck || historyCache !== pending) return;
  const opened = entries.find(entry => entry.id === activeHistoryId);
  if (opened) {
    showHistoryEntry(opened, false);
    return;
  }
  if (task?.scope === 'history') stopRequest();
  activeHistoryId = undefined;
  historyEntry = undefined;
  placeComposer(false);
  historyDraft = '';
  $('history-detail').hidden = true;
  $('history-list-view').hidden = false;

  const query = $('history-search').value.trim().toLocaleLowerCase('uk');
  const matching = query ? entries.filter(entry => [
    entry.text, entry.explanation, entry.source?.title, entry.source?.url, entry.link?.url,
    ...(entry.turns ?? []).flatMap(turn => [turn.question, turn.answer])
  ].some(value => value?.toLocaleLowerCase('uk').includes(query))) : entries;
  const list = matching.map(entry => {
    const item = document.createElement('li');
    const open = document.createElement('button');
    const remove = document.createElement('button');
    const excerpt = document.createElement('span');
    const meta = document.createElement('small');
    open.className = 'history-open';
    open.type = remove.type = 'button';
    excerpt.textContent = clip(entry.text, 100) + (Array.from(entry.text).length > 100 ? '…' : '');
    meta.textContent = [entry.source?.title, historyMeta(entry)].filter(Boolean).join(' · ');
    open.append(excerpt, meta);
    open.addEventListener('click', () => showHistoryEntry(entry));
    remove.className = 'danger';
    remove.textContent = 'Видалити';
    remove.setAttribute('aria-label', 'Видалити пояснення: ' + excerpt.textContent);
    remove.addEventListener('click', async () => {
      try {
        await requestWorker({ type: 'remove-history', id: entry.id });
        reloadHistory();
      } catch {
        $('history-state').textContent = 'Не вдалося видалити пояснення.';
      }
    });
    item.append(open, remove);
    return item;
  });
  $('history-list').replaceChildren(...list);
  $('history-state').textContent = matching.length ? ''
    : query ? 'За цим запитом нічого не знайдено.' : 'Тут з’являться збережені пояснення.';
}

function reloadHistory() {
  void renderHistory().catch(() => { $('history-state').textContent = 'Не вдалося завантажити історію.'; });
}

const refreshConnection = initConnectionSettings({ showStatus, refreshMode });

function showView(nextView) {
  if (nextView !== view && task?.which === 'ask') stopRequest();
  view = nextView;
  if (nextView !== 'history') placeComposer(false);
  for (const name of ['explain', 'history', 'settings']) $(name + '-view').hidden = name !== nextView;
  for (const button of document.querySelectorAll('[data-view]')) {
    button.setAttribute('aria-pressed', String(button.dataset.view === nextView));
  }
  if (nextView !== 'explain') clearTimeout(autoTimer);
  if (nextView === 'history') reloadHistory();
  if (nextView === 'settings') refreshConnection();
}

for (const button of document.querySelectorAll('[data-view]')) {
  button.addEventListener('click', () => showView(button.dataset.view));
}
$('history-back').addEventListener('click', () => {
  if (task?.scope === 'history') stopRequest();
  activeHistoryId = undefined;
  historyEntry = undefined;
  placeComposer(false);
  historyDraft = '';
  $('history-detail').hidden = true;
  $('history-list-view').hidden = false;
  $('history-search').focus();
  reloadHistory();
});
$('history-search').addEventListener('input', reloadHistory);
$('zoom-in').addEventListener('click', () => savePreference('fontSize', Math.min(28, preferences.fontSize + 1)));
$('zoom-out').addEventListener('click', () => savePreference('fontSize', Math.max(14, preferences.fontSize - 1)));
for (const [id, key] of Object.entries(preferencesFields)) {
  $(id).addEventListener(id === 'font-size' ? 'input' : 'change', event => {
    const field = event.target;
    const value = field.type === 'checkbox' ? field.checked : field.type === 'range' ? Number(field.value) : field.value;
    savePreference(key, value);
  });
}
$('clear-history').addEventListener('click', async () => {
  if (!window.confirm('Видалити всі збережені пояснення та уточнення?')) return;
  try {
    stopRequest();
    clearTimeout(autoTimer);
    await requestWorker({ type: 'clear-history' });
    activeHistoryId = undefined;
    showStatus('settings-status', 'Історію очищено.');
  } catch {
    showStatus('settings-status', 'Не вдалося очистити історію.', 'error');
  }
});

const reconnect = force => void connectTab(force).catch(() => {});
chrome.tabs.onActivated.addListener(() => reconnect());
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (tab !== tabId) return;
  if (change.url !== undefined || change.status === 'loading') {
    ++connection;
    disconnectPort();
    acceptCapture(undefined, { explicit: true });
  }
  if (change.status === 'complete') reconnect();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && Number.isInteger(tab) && changes['capture:' + tab]?.newValue) {
    void readAction(tab, connection).catch(() => {});
  }
  if (area !== 'local') return;
  if (changes.preferences && !prefWrites) {
    const accentsBefore = preferences.decorativeAccents;
    preferences = { ...defaults, ...changes.preferences.newValue };
    updatePreferencesUI();
    if (accentsBefore !== preferences.decorativeAccents) repaintThread();
  }
  if (Object.keys(changes).some(key => key.startsWith(historyPrefix))) {
    historyCache = undefined;
    if (view === 'history') reloadHistory();
  }
});

$('extension-version').textContent = 'ExplainThis ' + chrome.runtime.getManifest().version;
const saved = await chrome.storage.local.get('preferences').catch(() => ({}));
preferences = { ...defaults, ...saved.preferences };
updatePreferencesUI();
levels().value = preferences.defaultLevel;
reconnect(true);
void refreshMode();
window.addEventListener('focus', () => { void refreshMode(); if (!port) reconnect(); });
