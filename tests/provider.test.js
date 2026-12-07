
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGroqProvider } from '../server/provider.js';
import { detailedModel, fastModel } from '../server/models.js';

const input = { text: 'Ключ', context: 'Бази даних', level: 'standard', model: 'auto' };
const choice = (content, finish_reason = 'stop') => Response.json({ choices: [{ message: { content }, finish_reason }] });
const unavailable = status => new Response(null, { status });

function stub(responses) {
  const requests = [];
  const generate = createGroqProvider({
    key: 'synthetic-key',
    fetcher: async (_url, { body }) => {
      requests.push(JSON.parse(body));
      assert.ok(responses.length, 'unexpected upstream request');
      return responses.shift();
    }
  });
  return { requests, generate };
}

test('automatic routing uses different models and budgets for standard and detailed', async () => {
  const standard = stub([choice('Стандартне формулювання'), choice('Стандартне формулювання')]);
  const detailed = stub([choice('Детальне формулювання'), choice('Детальне формулювання')]);
  assert.equal((await standard.generate(input)).model, fastModel);
  assert.equal((await detailed.generate({ ...input, level: 'detailed' })).model, detailedModel);
  assert.ok(standard.requests[0].max_completion_tokens < detailed.requests[0].max_completion_tokens);
});

test('quota triggers fallback, while an explicit opt-out preserves the error', async () => {
  const fallback = stub([unavailable(429), choice('Резервна модель'), unavailable(429)]);
  const answer = await fallback.generate(input);
  assert.equal(answer.model, detailedModel);
  assert.equal(answer.fallback, true);
  assert.deepEqual(fallback.requests.slice(0, 2).map(item => item.model), [fastModel, detailedModel]);

  const disabled = stub([unavailable(429)]);
  await assert.rejects(disabled.generate({ ...input, fallback: false }), { status: 429, code: 'provider_limit' });
  assert.equal(disabled.requests.length, 1);
});

test('configuration errors avoid repeated attempts with the same rejected key', async () => {
  const { requests, generate } = stub([unavailable(401)]);
  await assert.rejects(generate(input), { code: 'provider_config' });
  assert.equal(requests.length, 1);
});

test('an incomplete long answer can be continued', async () => {
  const { generate } = stub([choice('Перша частина.', 'length'), choice('Друга частина.'), unavailable(429)]);
  const result = await generate({ ...input, level: 'detailed' });
  assert.equal(result.answer, 'Перша частина.\n\nДруга частина.');
  assert.equal(result.incomplete, false);
});

test('proofreading can improve text without changing the reported generation model', async () => {
  const { generate } = stub([choice('Це локальний сховище.'), choice('Це локальне сховище.')]);
  const result = await generate(input);
  assert.equal(result.answer, 'Це локальне сховище.');
  assert.equal(result.model, fastModel);
  assert.equal(result.proofreader, detailedModel);
});

test('editing failures preserve a complete draft', async () => {
  const { generate } = stub([choice('Пояснення доступне.'), unavailable(429)]);
  assert.equal((await generate(input)).answer, 'Пояснення доступне.');
});

test('decorative palette is offered only when enabled', async () => {
  const on = stub([choice('### [accent:example] Приклад'), unavailable(429)]);
  const off = stub([choice('∑ означає суму.'), unavailable(429)]);
  await on.generate({ ...input, accents: true });
  const answer = await off.generate({ ...input, accents: false });
  assert.match(on.requests[0].messages[0].content, /astronomy 🪐/u);
  assert.doesNotMatch(off.requests[0].messages[0].content, /astronomy/u);
  assert.match(answer.answer, /∑/u);
});

test('an abort while reading the response body preserves the timeout error', async () => {
  const controller = new AbortController();
  const generate = createGroqProvider({
    key: 'synthetic',
    fetcher: async () => ({
      ok: true,
      json: async () => {
        controller.abort();
        throw new Error('interrupted body');
      }
    })
  });
  await assert.rejects(generate(input, controller.signal), { code: 'provider_timeout', status: 504 });
});
