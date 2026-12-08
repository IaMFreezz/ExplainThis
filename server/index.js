
import { loadEnvFile } from 'node:process';
import { createApi } from './http.js';
import { createGroqProvider, demoProvider } from './provider.js';

const native = process.argv.includes('--native');
const demo = process.argv.includes('--demo');
if (!native) {
  try {
    loadEnvFile();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
const key = process.env.GROQ_API_KEY?.trim();

if (!demo && !key) {
  console.error('Додайте GROQ_API_KEY у файл .env або запустіть npm run demo для тестового режиму.');
  process.exit(1);
}

let api;
try {
  api = createApi({
    mode: demo ? 'demo' : 'groq',
    provider: demo ? demoProvider : createGroqProvider({ key }),
    allowedOrigin: process.env.EXPLAINTHIS_EXTENSION_ORIGIN?.trim()
  });
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
api.on('error', error => {
  if (native) {
    console.log(error.code === 'EADDRINUSE' ? 'port-in-use' : 'start-failed');
    process.stdin.pause();
    process.exitCode = 1;
    return;
  }
  console.error(error.code === 'EADDRINUSE'
    ? 'Порт 8765 уже використовується. Закрийте попередній сервер ExplainThis та спробуйте ще раз.'
    : error.message);
  process.exitCode = 1;
});
api.listen(8765, '127.0.0.1', () => {
  console.log(native ? 'ready' : 'ExplainThis: http://127.0.0.1:8765 (' + (demo ? 'тестовий режим' : 'Groq') + ')');
});
if (native) {
  process.stdin.on('end', () => {
    api.close();
    api.closeAllConnections();
  });
  process.stdin.resume();
}
