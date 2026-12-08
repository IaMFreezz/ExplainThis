
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { ApiError } from './provider.js';
import { modelOptions } from './models.js';

const maxBody = 160_000;
const levels = new Set(['simple', 'standard', 'detailed']);
const models = new Set(['auto', ...modelOptions.map(model => model.id)]);
const extensionOrigin = /^chrome-extension:\/\/[a-p]{32}$/;

function send(response, status, data, headers = {}) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': 'application/json; charset=utf-8',
    ...headers
  });
  response.end(data === null ? undefined : JSON.stringify(data));
}

async function readInput(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new ApiError(415, 'content_type', 'Сервер приймає запити у форматі JSON.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) {
      request.resume();
      throw new ApiError(413, 'body_too_large', 'Запит завеликий. Скоротіть уривок або запитання.');
    }
    chunks.push(chunk);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, 'invalid_json', 'Запит містить некоректні дані.');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new ApiError(400, 'invalid_input', 'Запит містить некоректні дані.');
  }
  return data;
}

function field(data, name, max, message, optional = false) {
  if (optional && data[name] === undefined) return '';
  const value = typeof data[name] === 'string' ? data[name].trim() : null;
  if (value === null || (!optional && !value) || Array.from(value).length > max) {
    throw new ApiError(400, 'invalid_input', message);
  }
  return value;
}

function validate(data, followUp) {
  const text = field(data, 'text', 1500, 'Виділіть від 1 до 1500 символів звичайного тексту.');
  const context = field(data, 'context', 1200, 'Сусідній текст має містити до 1200 символів.', true);
  if (!levels.has(data.level)) {
    throw new ApiError(400, 'invalid_level', 'Оберіть один із трьох рівнів пояснення.');
  }
  const model = data.model ?? 'auto';
  if (!models.has(model)) throw new ApiError(400, 'invalid_model', 'Оберіть доступну модель.');
  if (data.fallback !== undefined && typeof data.fallback !== 'boolean') {
    throw new ApiError(400, 'invalid_input', 'Перевірте налаштування резервної моделі.');
  }
  const input = { text, context, level: data.level, model, fallback: data.fallback !== false };
  if (typeof data.accents === 'boolean') input.accents = data.accents;
  const headline = data.kind === 'link-title';
  if (headline) input.kind = 'link-title';
  if (!headline && data.pageTitle !== undefined) {
    input.pageTitle = field(data, 'pageTitle', 200, 'Назва сторінки завелика.', true);
  }
  if (!headline && data.pageContext !== undefined) {
    input.pageContext = field(data, 'pageContext', 6200, 'Контекст сторінки завеликий.', true);
  }
  if (!headline && ['full', 'selected'].includes(data.pageCoverage)) input.pageCoverage = data.pageCoverage;
  if (!followUp && data.previousAnswer !== undefined) {
    input.previousAnswer = field(data, 'previousAnswer', 2400, 'Попереднє пояснення завелике.', true);
  }
  if (followUp) {
    input.explanation = field(data, 'explanation', 12_000, 'Потрібне початкове пояснення до 12 000 символів.');
    input.question = field(data, 'question', 500, 'Введіть запитання від 1 до 500 символів.');
    const turns = data.turns ?? [];
    if (!Array.isArray(turns) || turns.length > 4 || turns.some(turn => !turn || typeof turn !== 'object' || Array.isArray(turn))) {
      throw new ApiError(400, 'invalid_input', 'Неприпустимий формат попередніх уточнень.');
    }
    input.turns = turns.map(turn => ({
      question: field(turn, 'question', 500, 'Попереднє запитання завелике.'),
      answer: field(turn, 'answer', 1500, 'Попередня відповідь завелика.')
    }));
  }
  return input;
}

export function createApi({ provider, mode, allowedOrigin }) {
  if (mode === 'groq' && !extensionOrigin.test(allowedOrigin ?? '')) {
    throw new Error('Укажіть EXPLAINTHIS_EXTENSION_ORIGIN=chrome-extension://ID для локального API.');
  }
  return createServer({ requestTimeout: 25_000, headersTimeout: 10_000 }, async (request, response) => {
    const origin = request.headers.origin ?? '';
    const approvedOrigin = extensionOrigin.test(origin) && (!allowedOrigin || allowedOrigin === origin);
    const cors = approvedOrigin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
    try {
      if (request.url === '/demo' && request.method === 'GET' && mode === 'demo') {
        const page = await readFile(new URL('../demo/reading.html', import.meta.url));
        response.writeHead(200, {
          'Cache-Control': 'no-store',
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff'
        });
        return response.end(page);
      }
      if (request.url === '/api/status' && request.method === 'GET') {
        if (origin && !approvedOrigin) throw new ApiError(403, 'origin', 'Джерело запиту не дозволене.');
        return send(response, 200, { mode, models: modelOptions }, cors);
      }

      const followUp = request.url === '/api/follow-up';
      if (!followUp && request.url !== '/api/explain') {
        throw new ApiError(404, 'route', 'Такої адреси API немає.');
      }
      if (!approvedOrigin) throw new ApiError(403, 'origin', 'Джерело запиту не дозволене.');
      if (request.method === 'OPTIONS') {
        return send(response, 204, null, {
          ...cors, 'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Content-Type, X-ExplainThis'
        });
      }
      if (request.method !== 'POST') throw new ApiError(405, 'method', 'Використовуйте метод POST.');
      if (request.headers['x-explainthis'] !== '1') {
        throw new ApiError(403, 'client', 'Запустіть дію через розширення ExplainThis.');
      }

      const input = validate(await readInput(request), followUp);
      const disconnected = new AbortController();
      response.once('close', () => {
        if (!response.writableEnded) disconnected.abort();
      });
      const result = await provider(input, disconnected.signal);
      if (response.destroyed) return;
      const payload = typeof result === 'string' ? { answer: result } : result;
      return send(response, 200, { ...payload, mode }, cors);
    } catch (error) {
      const known = error instanceof ApiError
        ? error
        : new ApiError(500, 'server_error', 'Сталася помилка сервера. Повторіть запит.');
      if (!response.destroyed) {
        send(response, known.status, { error: { code: known.code, message: known.message } }, cors);
      }
    }
  });
}
