
import assert from 'node:assert/strict';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { createGroqProvider } from '../server/provider.js';

try {
  loadEnvFile(fileURLToPath(new URL('../.env', import.meta.url)));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const key = process.env.GROQ_API_KEY?.trim();
if (!key) throw new Error('Set GROQ_API_KEY in .env before running the live test.');

const provider = createGroqProvider({ key });
const concepts = { text: 'ключ', level: 'standard', accents: false, model: 'auto', fallback: true };
const cases = [
  {
    name: 'КП-2: первинний ключ',
    input: { ...concepts, context: 'У таблиці реляційної бази даних первинний ключ визначає один запис.' },
    facts: [/запис|рядок/u, /унікальн|однозначн/u]
  },
  {
    name: 'КП-2: скрипковий ключ',
    input: { ...concepts, context: 'У нотному записі скрипковий ключ визначає положення ноти соль.' },
    facts: [/нота|нотн/u, /соль/u, /друг/u]
  }
];

function verify(name, result, facts) {
  assert.equal(result.incomplete, false, name);
  assert.match(result.answer, /[іїєґ]/iu, name);
  for (const fact of facts) assert.match(result.answer.toLocaleLowerCase('uk'), fact, name);
  console.log('PASS ' + name + ' (' + result.model + ')');
}

let first;
for (const scenario of cases) {
  const result = await provider(scenario.input);
  verify(scenario.name, result, scenario.facts);
  first ??= result;
}

const follow = await provider({
  ...cases[0].input, level: 'simple', explanation: first.answer,
  question: 'Чи може первинний ключ складатися з кількох стовпців?'
});
verify('КП-4: уточнення про складений ключ', follow, [/так|може/u, /складен|комбінаці|поєднан/u, /стовпц/u]);
