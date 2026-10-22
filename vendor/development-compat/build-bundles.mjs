import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdtemp, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import semver from 'semver';
import { applyProjection } from './apply.mjs';
import { buildPiBundles } from './pi-bundle-recipe.mjs';

const root = await realpath(fileURLToPath(new URL('../..', import.meta.url)));
const directory = 'node_modules/@earendil-works/pi-coding-agent';
const bundle = resolve(root, directory, 'dist/bundle');
const browserRelative = `${directory}/dist/core/export-html/vendor/highlight.min.js`;
const browser = resolve(root, browserRelative);
const proofPath = new URL('./bundle-proof.json', import.meta.url);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = async path => hash(await readFile(path));
const ordered = object => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a.localeCompare(b)));

async function filesUnder(path) {
  const paths = [];
  for (const name of (await readdir(path)).sort()) {
    const full = join(path, name), stat = await lstat(full);
    assert.ok(!stat.isSymbolicLink(), `symlinked bundle content: ${full}`);
    if (stat.isDirectory()) paths.push(...await filesUnder(full));
    else { assert.ok(stat.isFile()); paths.push(full); }
  }
  return paths;
}
async function tree() {
  const paths = [...await filesUnder(bundle), browser];
  const result = {};
  for (const path of paths) {
    assert.equal(await realpath(path), path);
    result[relative(root, path).replaceAll('\\', '/')] = await digest(path);
  }
  return ordered(result);
}
async function checkInputs(proof) {
  for (const [path, expected] of Object.entries(proof.inputs)) {
    assert.ok(!path.startsWith('../') && !path.includes('/../') && !path.startsWith('/'));
    assert.equal(await realpath(resolve(root, path)), resolve(root, path));
    assert.equal(await digest(resolve(root, path)), expected, `bundle input changed: ${path}`);
  }
}

assert.ok(semver.satisfies(process.versions.node, '^22.22.2 || ^24.15.0 || >=26.0.0'), 'unsupported development Node version');
assert.equal(await realpath(resolve(root, directory)), resolve(root, directory));
const original = JSON.parse(await readFile(new URL('./bundle-source.json', import.meta.url), 'utf8'));
const lock = JSON.parse(await readFile(resolve(root, 'package-lock.json'), 'utf8'));
assert.equal(lock.packages[directory].version, original.version);
assert.equal(lock.packages[directory].integrity, original.integrity);
const projection = JSON.parse(await readFile(new URL('./projection.json', import.meta.url), 'utf8'));
assert.equal((await applyProjection(root, projection, { checkOnly: true })).pending, 0, 'apply verified development ports first');
const lockHash = await digest(resolve(root, 'package-lock.json'));
let previous, previousText;
try { previousText = await readFile(proofPath, 'utf8'); previous = JSON.parse(previousText); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const current = await tree();
if (previous) {
  try {
    assert.equal(lockHash, previous.lockHash, 'lock changed: explicitly refresh bundle proof from a pristine install');
    await checkInputs(previous);
  } catch (error) {
    if (!process.argv.includes('--record')) throw error;
    // Explicit maintainer refresh still requires exact original bundle bytes.
    // Never bless an active bundle built from unknown or changed inputs.
    assert.deepEqual(current, ordered(original.files), 'proof refresh requires a pristine development install');
    previous = undefined;
  }
  if (previous && JSON.stringify(current) === JSON.stringify(ordered(previous.outputs))) {
    console.log(JSON.stringify({ reused: true, files: Object.keys(current).length }));
    process.exit(0);
  }
}
assert.deepEqual(current, ordered(original.files), 'foreign/mixed bundle content: restore a pristine development install');
assert.ok(previous || process.argv.includes('--record'), 'initial bundle build requires explicit --record');
const stage = await mkdtemp(resolve(root, directory, 'dist/.pi-langfuse-stage-'));
const metafiles = await buildPiBundles(root, stage);
const browserStage = join(stage, 'browser-highlight.js');
const browserLicense = await readFile(resolve(root, 'node_modules/highlight.js/LICENSE'), 'utf8');
assert.ok(!browserLicense.includes('*/'));
const browserResult = await build({ absWorkingDir: root,
  banner: { js: `/*!\n${browserLicense}\n*/` },
  entryPoints: [resolve(root, 'vendor/development-compat/highlight-browser.mjs')],
  outfile: browserStage, bundle: true, platform: 'browser', format: 'iife', minify: true,
  legalComments: 'inline', metafile: true, tsconfigRaw: { compilerOptions: {} } });
metafiles.push(browserResult.metafile);

// Verify staged runnable artifacts before replacing any installed entrypoint.
const home = await mkdtemp(resolve(root, 'node_modules/.pi-langfuse-verify-'));
const cli = spawnSync(join(stage, 'cli.js'), ['--version'], {
  cwd: home, encoding: 'utf8', timeout: 15000,
  env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: join(home, 'agent'), NO_COLOR: '1' },
});
assert.equal(cli.status, 0, cli.error?.message ?? cli.stderr);
assert.equal(cli.stdout.trim(), original.version);
const sandbox = {};
runInNewContext(await readFile(browserStage, 'utf8'), sandbox, { timeout: 5000 });
assert.equal(sandbox.hljs?.versionString, lock.packages['node_modules/highlight.js'].version);
assert.match(sandbox.hljs.highlight('const value = 1', { language: 'javascript' }).value, /hljs-keyword/);

const inputs = { 'node_modules/highlight.js/LICENSE': hash(browserLicense) }, virtualInputs = new Set(), packages = {};
for (const meta of metafiles) for (const input of Object.keys(meta.inputs)) {
  if (input.startsWith('lazy-jiti:') || input.startsWith('https-proxy-agent-named-export:')) {
    virtualInputs.add(input); continue;
  }
  assert.ok(!input.startsWith('../') && !input.startsWith('/') && !input.includes('/dist/bundle/'), `unbounded/old input: ${input}`);
  assert.equal(await realpath(resolve(root, input)), resolve(root, input));
  inputs[input] = await digest(resolve(root, input));
  const parent = Object.keys(lock.packages).filter(path => path && input.startsWith(`${path}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (parent) packages[parent.split('node_modules/').at(-1)] = lock.packages[parent].version;
}
for (const name of ['apply.mjs', 'build-bundles.mjs', 'pi-bundle-recipe.mjs', 'projection.json', 'bundle-source.json']) {
  const path = `vendor/development-compat/${name}`; inputs[path] = await digest(resolve(root, path));
}
const candidateOutputs = {};
for (const path of await filesUnder(stage)) {
  const name = path === browserStage ? browserRelative : `${directory}/dist/bundle/${relative(stage, path).replaceAll('\\', '/')}`;
  candidateOutputs[name] = await digest(path);
}
const proof = { schema: 1, lockHash, packages: ordered(packages), inputs: ordered(inputs),
  virtualInputs: [...virtualInputs].sort(), outputs: ordered(candidateOutputs) };
if (previous) assert.deepEqual(proof, previous, 'rebuild is not deterministic for the pinned inputs');

// Preserve the exact old development artifacts. No live/global directory is
// touched or deleted. Interrupted activation fails the next preflight; recovery
// is the retained backup or npm ci + verified development preparation.
assert.deepEqual(await tree(), current, 'installed bundle changed during build');
const backup = await mkdtemp(resolve(root, 'node_modules/.pi-langfuse-backup-'));
await copyFile(browser, join(backup, 'highlight.min.js'));
if (previousText) await writeFile(join(backup, 'bundle-proof.json'), previousText);
await writeFile(join(backup, 'recovery.json'), JSON.stringify({ package: original.package,
  version: original.version, files: current, bundle, browser, stage }, null, 2) + '\n');
await rename(bundle, join(backup, 'bundle'));
await rename(stage, bundle);
await rename(join(bundle, 'browser-highlight.js'), browser);
assert.deepEqual(await tree(), proof.outputs);
if (!previous) {
  if (previousText) assert.equal(await readFile(proofPath, 'utf8'), previousText, 'proof changed during build');
  await writeFile(proofPath, JSON.stringify(proof, null, 2) + '\n', { flag: previousText ? 'w' : 'wx' });
}
console.log(JSON.stringify({ reused: false, files: Object.keys(proof.outputs).length, backup: relative(root, backup) }));
