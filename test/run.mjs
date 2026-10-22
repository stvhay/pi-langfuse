import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const home = await mkdtemp(join(tmpdir(), 'pi-langfuse-tests-'));
const env = { HOME: home, NO_COLOR: '1' };
for (const key of ['PATH', 'TMPDIR', 'LANG', 'TERM', 'SystemRoot', 'ComSpec', 'PATHEXT']) {
  if (process.env[key] !== undefined) env[key] = process.env[key];
}
const args = process.argv.slice(2);
const files = args.length ? args : (await readdir(new URL('.', import.meta.url)))
  .filter(name => name.endsWith('.test.ts')).sort().map(name => `test/${name}`);
try {
  const child = spawn(process.execPath, [createRequire(import.meta.url).resolve('tsx/cli'), '--test', ...files],
    { cwd: root, env, stdio: 'inherit' });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code ?? 1));
  });
} finally {
  await rm(home, { recursive: true, force: true });
}
