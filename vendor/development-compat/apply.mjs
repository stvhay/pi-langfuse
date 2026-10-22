import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const hash = text => createHash('sha256').update(text).digest('hex');

/** Explicit development-only projection. No install hooks or live/global roots. */
export async function applyProjection(directory, manifest, { checkOnly = false } = {}) {
  const root = await realpath(directory);
  assert.equal(JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')).name, 'pi-langfuse');
  assert.equal(manifest.schema, 1);
  const lock = JSON.parse(await readFile(resolve(root, 'package-lock.json'), 'utf8'));
  const checkedPath = async relative => {
    assert.equal(typeof relative, 'string');
    assert.ok(relative.startsWith('node_modules/') && !relative.includes('\\'));
    assert.ok(relative.split('/').every(part => part && part !== '.' && part !== '..'));
    const path = resolve(root, relative);
    assert.equal(await realpath(path), path, `symlinked projection target: ${relative}`);
    assert.ok((await lstat(path)).isFile(), `non-file projection target: ${relative}`);
    return path;
  };
  for (const entry of manifest.packages) {
    const path = await checkedPath(`${entry.path}/package.json`);
    const installed = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(installed.name, entry.name);
    assert.equal(installed.version, entry.version);
    assert.equal(lock.packages[entry.path]?.version, entry.version);
    assert.equal(lock.packages[entry.path]?.integrity, entry.integrity);
  }
  const plans = [];
  const seen = new Set();
  for (const file of manifest.files) {
    assert.ok(!seen.has(file.path), `duplicate projection target: ${file.path}`);
    seen.add(file.path);
    assert.ok(manifest.packages.some(entry => file.path.startsWith(`${entry.path}/`)));
    const path = await checkedPath(file.path);
    const before = await readFile(path, 'utf8');
    if (hash(before) === file.afterHash) continue;
    assert.equal(hash(before), file.beforeHash, `unexpected source: ${file.path}`);
    let after = '', cursor = 0;
    for (const edit of file.edits) {
      assert.ok(Number.isInteger(edit.start) && Number.isInteger(edit.end));
      assert.ok(edit.start >= cursor && edit.end >= edit.start && edit.end <= before.length);
      assert.equal(before.slice(edit.start, edit.end), edit.before);
      after += before.slice(cursor, edit.start) + edit.after;
      cursor = edit.end;
    }
    after += before.slice(cursor);
    assert.equal(hash(after), file.afterHash, `invalid output proof: ${file.path}`);
    plans.push({ path, before, after });
  }
  // Entire graph preflights before mutation. Known already-applied files are safe
  // on reused installs; foreign or partially modified file contents are rejected.
  if (!checkOnly) for (const { path, before, after } of plans) {
    assert.equal(await realpath(path), path);
    assert.equal(await readFile(path, 'utf8'), before, `source changed during projection: ${path}`);
    const temporary = `${path}.pi-port-${randomUUID()}`;
    try {
      await writeFile(temporary, after, { flag: 'wx', mode: (await lstat(path)).mode & 0o777 });
      await rename(temporary, path);
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }
  return { changed: checkOnly ? 0 : plans.length, pending: checkOnly ? plans.length : 0 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest = JSON.parse(await readFile(new URL('./projection.json', import.meta.url), 'utf8'));
  console.log(await applyProjection(fileURLToPath(new URL('../..', import.meta.url)), manifest,
    { checkOnly: process.argv.includes('--check') }));
}
