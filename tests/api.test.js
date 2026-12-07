
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApi } from '../server/http.js';
import { ApiError, demoProvider } from '../server/provider.js';

const extensionOrigin = 'chrome-extension://' + 'a'.repeat(32);
const valid = { text: 'ключ', context: 'Первинний ключ бази даних', level: 'standard' };

async function fixture(t, provider = demoProvider) {
  const received = [];
  const server = createApi({
    mode: 'demo',
    allowedOrigin: extensionOrigin,
    provider: (input, signal) => {
      received.push(input);
      return provider(input, signal);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (route, input, headers = {}) => fetch(base + '/api/' + route, {
    method: 'POST',
    headers: { Origin: extensionOrigin, 'Content-Type': 'application/json', 'X-ExplainThis': '1', ...headers },
    body: typeof input === 'string' ? input : JSON.stringify(input)
  });
  return { received, base, post };
}

test('demo presentation distinguishes both senses of “ключ”', async t => {
  const { post } = await fixture(t);
  const database = await (await post('explain', valid)).json();
  const music = await (await post('explain', { ...valid, context: 'Скрипковий ключ у нотному записі' })).json();
  assert.match(database.answer, /рядок/u);
  assert.match(music.answer, /другій лінійці/u);
});

test('all three levels are forwarded and have distinct demo answers', async t => {
  const { post, received } = await fixture(t);
  const levels = ['simple', 'standard', 'detailed'];
  const answers = [];
  for (const level of levels) {
    const response = await post('explain', { ...valid, level });
    assert.equal(response.status, 200);
    answers.push((await response.json()).answer);
  }
  assert.equal(new Set(answers).size, levels.length);
  assert.deepEqual(received.map(item => item.level), levels);
  assert.equal((await post('explain', { ...valid, level: 'other' })).status, 400);
});

test('selection must be nonempty and at most 1500 Unicode code points', async t => {
  const { post, received } = await fixture(t);
  assert.equal((await post('explain', { ...valid, text: ' \t ' })).status, 400);
  assert.equal((await post('explain', { ...valid, text: '😀'.repeat(1500) })).status, 200);
  assert.equal((await post('explain', { ...valid, text: '😀'.repeat(1501) })).status, 400);
  assert.equal(received.length, 1);
});

test('missing nearby text is accepted; page context has an enforced size', async t => {
  const { post, received } = await fixture(t);
  const plain = { text: 'Первинний ключ', level: 'standard' };
  assert.equal((await post('explain', { ...plain, pageContext: 'а'.repeat(6200) })).status, 200);
  assert.equal(received[0].context, '');
  assert.equal((await post('explain', { ...plain, pageContext: 'а'.repeat(6201) })).status, 400);
});

test('follow-up uses the initial explanation and supplied dialogue', async t => {
  const { post, received } = await fixture(t);
  const input = {
    ...valid, explanation: 'Первинний ключ визначає рядок.',
    turns: [{ question: 'Що це?', answer: 'Це властивість таблиці.' }],
    question: 'Чи може він складатися з кількох стовпців?'
  };
  const response = await post('follow-up', input);
  assert.equal(response.status, 200);
  assert.match((await response.json()).answer, /кілька стовпців/u);
  assert.deepEqual(received[0].turns, input.turns);
  assert.equal(received[0].explanation, input.explanation);
  assert.equal((await post('follow-up', { ...input, question: '  ' })).status, 400);
});

test('follow-up rejects oversized transcripts and malformed turns', async t => {
  const { post, received } = await fixture(t);
  const input = { ...valid, explanation: 'Пояснення', question: 'Що це?' };
  for (const turns of [[null], [{ question: 'Що це?', answer: 'x'.repeat(1501) }], Array(5).fill({ question: 'Що?', answer: 'Відповідь.' })]) {
    assert.equal((await post('follow-up', { ...input, turns })).status, 400);
  }
  assert.equal(received.length, 0);
});

test('link titles exclude unrelated page data and the destination URL', async t => {
  const { post, received } = await fixture(t);
  const response = await post('explain', {
    ...valid, kind: 'link-title', pageTitle: 'Пошук', pageContext: 'Інший матеріал',
    pageCoverage: 'full', url: 'https://example.invalid', privateValue: 'discard'
  });
  assert.equal(response.status, 200);
  assert.equal(received[0].kind, 'link-title');
  for (const field of ['pageTitle', 'pageContext', 'pageCoverage', 'url', 'privateValue']) {
    assert.equal(received[0][field], undefined);
  }
});

test('regular web origins and requests without the client header are rejected', async t => {
  const { post, received } = await fixture(t);
  assert.equal((await post('explain', valid, { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await post('explain', valid, { Origin: 'chrome-extension://' + 'b'.repeat(32) })).status, 403);
  assert.equal((await post('explain', valid, { 'X-ExplainThis': '' })).status, 403);
  assert.equal(received.length, 0);
});

test('non-JSON, malformed JSON and over-limit bodies get explicit status codes', async t => {
  const { post, received } = await fixture(t);
  assert.equal((await post('explain', valid, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('explain', '{"text":')).status, 400);
  assert.equal((await post('explain', { ...valid, payload: 'a'.repeat(161_000) })).status, 413);
  assert.equal(received.length, 0);
});

test('provider errors return a stable error code and do not return a success payload', async t => {
  const { post } = await fixture(t, async () => { throw new ApiError(502, 'provider_unavailable', 'Сервіс недоступний.'); });
  const response = await post('explain', valid);
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error.code, 'provider_unavailable');
  assert.equal(body.answer, undefined);
});

test('regeneration sends the previous answer and replaces the demo wording', async t => {
  const { post, received } = await fixture(t);
  const previous = (await (await post('explain', valid)).json()).answer;
  const changed = await (await post('explain', { ...valid, previousAnswer: previous, accents: false })).json();
  assert.notEqual(changed.answer, previous);
  assert.equal(received.at(-1).previousAnswer, previous);
  assert.equal(received.at(-1).accents, false);
});

test('live API requires an exact extension origin', () => {
  assert.throws(() => createApi({ mode: 'groq', provider: demoProvider }), /EXPLAINTHIS_EXTENSION_ORIGIN/);
  assert.throws(() => createApi({ mode: 'groq', provider: demoProvider, allowedOrigin: 'https://example.invalid' }), /EXPLAINTHIS_EXTENSION_ORIGIN/);
  assert.ok(createApi({ mode: 'groq', provider: demoProvider, allowedOrigin: extensionOrigin }));
});
