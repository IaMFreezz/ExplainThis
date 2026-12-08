import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') throw new Error('Build the Windows installer on Windows.');

const root = fileURLToPath(new URL('../', import.meta.url));
const launcher = fileURLToPath(new URL('./', import.meta.url));
const manifest = JSON.parse(await readFile(path.join(root, 'extension', 'manifest.json'), 'utf8'));
if (!manifest.key) throw new Error('extension/manifest.json requires a public key.');
const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex');
const id = Array.from(digest.slice(0, 32), digit => String.fromCharCode(97 + Number.parseInt(digit, 16))).join('');
const compiler = path.join(process.env.WINDIR, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
const buildDirectory = await mkdtemp(path.join(tmpdir(), 'explainthis-installer-'));
const nativeHost = path.join(buildDirectory, 'ExplainThisHost.exe');
const identity = path.join(buildDirectory, 'BuildIdentity.cs');
const installer = path.join(root, 'ExplainThis-Setup.exe');

function compile(args) {
  execFileSync(compiler, ['/nologo', '/optimize+', ...args], { stdio: 'inherit' });
}

try {
  await writeFile(identity, 'internal static class BuildIdentity { public const string ExtensionId = "' + id + '"; }');
  compile(['/target:exe', '/r:System.Web.Extensions.dll', '/r:System.Security.dll',
    '/out:' + nativeHost, path.join(launcher, 'NativeHost.cs')]);
  compile(['/target:winexe', '/codepage:65001', '/r:System.Web.Extensions.dll', '/r:System.Windows.Forms.dll',
    '/resource:' + nativeHost + ',ExplainThisHost', '/out:' + installer,
    path.join(launcher, 'Installer.cs'), identity]);
  execFileSync(installer, ['--check'], { stdio: 'inherit' });
  console.log('Created ExplainThis-Setup.exe for ' + id);
} finally {
  await rm(buildDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
