import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') throw new Error('Для перевірки потрібна Windows.');

const scratch = await mkdtemp(path.join(tmpdir(), 'explainthis-host-test-'));
const root = fileURLToPath(new URL('..', import.meta.url));
const binary = path.join(scratch, 'ExplainThisHost.exe');
const extensionId = Array.from(randomBytes(32), byte => String.fromCharCode(97 + (byte & 15))).join('');
const origin = 'chrome-extension://' + extensionId;
const compiler = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
let host;
let occupiedPort;

async function health(expected) {
  const response = await fetch('http://127.0.0.1:8765/api/status', { headers: { Origin: origin } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).mode, expected);
}

async function stopped() {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await fetch('http://127.0.0.1:8765/api/status');
    } catch {
      return;
    }
    await pause(100);
  }
  assert.fail('The server is still listening.');
}

function connect(caller = origin) {
  const child = spawn(binary, [caller + '/'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const finished = once(child, 'exit');
  const pending = new Map();
  let bytes = Buffer.alloc(0);
  let sequence = 0;
  child.stdout.on('data', data => {
    bytes = Buffer.concat([bytes, data]);
    while (bytes.length >= 4 && bytes.length >= bytes.readUInt32LE(0) + 4) {
      const end = bytes.readUInt32LE(0) + 4;
      const response = JSON.parse(bytes.toString('utf8', 4, end));
      bytes = bytes.subarray(end);
      pending.get(response.id)?.(response);
    }
  });
  async function request(action, fields) {
    const id = String(++sequence);
    const payload = Buffer.from(JSON.stringify({ id, action, ...fields }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Host did not answer: ' + action)), 10_000);
      pending.set(id, result => {
        pending.delete(id);
        clearTimeout(timer);
        resolve(result);
      });
      child.stdin.write(Buffer.concat([header, payload]));
    });
  }
  return { child, finished, request, close: () => child.stdin.end() };
}

try {
  execFileSync(compiler, ['/nologo', '/target:exe', '/r:System.Web.Extensions.dll', '/r:System.Security.dll',
    '/out:' + binary, path.join(root, 'launcher', 'NativeHost.cs')]);
  await writeFile(path.join(scratch, 'host-config.json'), JSON.stringify({
    origin, projectDirectory: root, nodePath: process.execPath
  }));
  const unauthorized = connect('chrome-extension://' + 'z'.repeat(32));
  unauthorized.close();
  assert.equal((await unauthorized.finished)[0], 1);

  host = connect();
  assert.equal((await host.request('status')).hasKey, false);
  assert.equal((await host.request('verify')).code, 'missing-key');
  assert.equal((await host.request('start', { mode: 'groq' })).code, 'missing-key');
  assert.equal((await host.request('save', { key: 'bad key' })).code, 'invalid-format');

  occupiedPort = createServer().listen(8765, '127.0.0.1');
  await once(occupiedPort, 'listening');
  assert.equal((await host.request('start', { mode: 'demo' })).code, 'port-in-use');
  await new Promise(resolve => occupiedPort.close(resolve));
  occupiedPort = undefined;

  assert.equal((await host.request('start', { mode: 'demo' })).code, 'started');
  await health('demo');
  assert.equal((await host.request('start', { mode: 'demo' })).mode, 'demo');
  host.close();
  assert.equal((await host.finished)[0], 0);
  await stopped();

  host = connect();
  const fakeKey = 'gsk_local_smoke_test_only';
  const saved = await host.request('save', { key: fakeKey });
  assert.equal(saved.code, 'saved');
  assert.equal(saved.hasKey, true);
  assert.ok(!JSON.stringify(saved).includes(fakeKey));
  const encrypted = await readFile(path.join(scratch, 'groq-' + extensionId + '.bin'));
  assert.ok(!encrypted.includes(Buffer.from(fakeKey)));
  host.close();
  assert.equal((await host.finished)[0], 0);

  host = connect();
  assert.equal((await host.request('status')).hasKey, true);
  assert.equal((await host.request('start', { mode: 'groq' })).code, 'started');
  await health('groq');
  assert.equal((await fetch('http://127.0.0.1:8765/api/status',
    { headers: { Origin: 'chrome-extension://' + 'z'.repeat(32) } })).status, 403);
  assert.equal((await host.request('stop')).code, 'stopped');
  await stopped();
  assert.equal((await host.request('remove')).hasKey, false);
  console.log('PASS Windows host: origin, port conflict, demo, shutdown, credential persistence and removal.');
} finally {
  if (occupiedPort?.listening) await new Promise(resolve => occupiedPort.close(resolve));
  if (host && host.child.exitCode === null) {
    await host.request('remove').catch(() => {});
    host.close();
    await host.finished;
  }
  await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
