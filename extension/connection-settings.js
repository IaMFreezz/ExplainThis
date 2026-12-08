const messages = {
  'helper-missing': 'Помічник Windows ще не встановлено. Відкрийте ExplainThis-Setup.exe у папці проєкту.',
  'helper-unavailable': 'Помічник Windows недоступний. Повторно відкрийте ExplainThis-Setup.exe та перевірте, чи завантажено нову версію розширення.',
  'helper-timeout': 'Помічник не встиг відповісти. Спробуйте ще раз.',
  'missing-key': 'Спочатку введіть і збережіть свій ключ Groq.',
  'invalid-format': 'Введіть повний ключ Groq без пробілів.',
  'invalid-key': 'Groq відхилив ключ або доступ до нього. Перевірте його в кабінеті Groq.',
  'groq-limit': 'Groq обмежив кількість запитів. Повторіть перевірку пізніше.',
  'groq-unavailable': 'Не вдалося перевірити ключ у Groq. Перевірте підключення до інтернету.',
  'port-in-use': 'Порт 8765 уже зайнятий. Зупиніть попередній сервер і повторіть спробу.',
  'project-missing': 'Не знайдено Node.js або файли проєкту. Повторіть встановлення помічника.',
  'start-failed': 'Локальний сервер не запустився. Перевірте Node.js і повторіть спробу.',
  'windows-error': 'Windows не вдалося виконати дію. Перевірте встановлення помічника.'
};
const success = {
  saved: 'Ключ збережено у сховищі Windows. Тепер можна перевірити ключ або запустити сервер.',
  removed: 'Ключ видалено зі сховища Windows.',
  verified: 'Groq прийняв ключ.',
  started: 'Локальний сервер запущено.',
  stopped: 'Сервер, запущений із панелі, зупинено.'
};

export function initConnectionSettings({ showStatus, refreshMode }) {
  const field = document.getElementById('groq-key');
  const form = field.form;
  const controls = [...form.querySelectorAll('button')];
  const state = document.getElementById('groq-key-state');
  let busy = false;

  async function run(action, details) {
    if (busy) return;
    busy = true;
    form.setAttribute('aria-busy', 'true');
    controls.forEach(button => { button.disabled = true; });
    showStatus('connection-status', 'Зачекайте…', 'waiting');
    try {
      const result = await chrome.runtime.sendMessage({ type: 'native-launcher', action, ...details });
      state.textContent = result.hasKey === true ? 'Ключ збережено у Windows.'
        : result.hasKey === false ? 'Збереженого ключа немає.' : 'Стан ключа невідомий.';
      if (result.code === 'saved' || result.code === 'removed') field.value = '';
      if (result.code === 'status') {
        const currentMode = await refreshMode();
        const status = result.mode ? 'Сервер працює (' + (result.mode === 'groq' ? 'Groq' : 'демо') + ').'
          : currentMode === 'groq' || currentMode === 'demo' ? 'Працює сервер, запущений окремо.'
          : 'Помічник підключено. Сервер готовий до запуску.';
        showStatus('connection-status', status);
      } else {
        const message = success[result.code];
        showStatus('connection-status', message ?? messages[result.code] ?? messages['helper-unavailable'],
          message ? 'info' : 'error');
        if (['start', 'stop', 'save', 'remove'].includes(action)) await refreshMode();
      }
    } catch {
      showStatus('connection-status', messages['helper-unavailable'], 'error');
    } finally {
      controls.forEach(button => { button.disabled = false; });
      form.setAttribute('aria-busy', 'false');
      busy = false;
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const key = field.value.trim();
    if (!key) {
      showStatus('connection-status', messages['missing-key'], 'error');
      field.focus();
      return;
    }
    void run('save', { key });
  });
  for (const button of form.querySelectorAll('[data-launcher-action]')) {
    button.addEventListener('click', () => {
      const { launcherAction, mode } = button.dataset;
      if (launcherAction === 'remove' && !window.confirm('Видалити збережений ключ Groq із Windows?')) return;
      void run(launcherAction, { mode });
    });
  }
  return () => { void run('status'); };
}
