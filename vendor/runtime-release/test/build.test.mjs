import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, lstat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const builder = join(root, 'vendor/runtime-release/build.mjs');
const npmCli = process.env.PI_LANGFUSE_NPM_CLI || process.env.npm_execpath;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith('LANGFUSE_') && !key.startsWith('OTEL_') && !key.startsWith('PI_LANGFUSE_')));
function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 120000 });
  assert.equal(result.status, 0, `${result.error || ''}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}
async function inventory(dir, prefix = '') {
  const result = {};
  for (const name of (await readdir(join(dir, prefix))).sort()) {
    const key = prefix ? `${prefix}/${name}` : name;
    const info = await lstat(join(dir, key));
    assert.equal(info.isSymbolicLink(), false, `symlink: ${key}`);
    if (info.isDirectory()) Object.assign(result, await inventory(dir, key));
    else result[key] = sha(await readFile(join(dir, key)));
  }
  return result;
}

test('real release is deterministic, strictly installed and independent of fork dependencies', async () => {
  assert.ok(npmCli, 'invoke with pinned npm 12.2.1 or PI_LANGFUSE_NPM_CLI');
  const temp = await mkdtemp(join(tmpdir(), 'langfuse-release-proof-'));
  const first = join(temp, 'first');
  const second = join(temp, 'second');
  for (const output of [first, second]) {
    run(process.execPath, [builder, '--output', output, '--npm-cli', npmCli], root);
  }
  assert.deepEqual(await inventory(first), await inventory(second));
  const proof = JSON.parse(await readFile(join(first, 'release.json'), 'utf8'));
  assert.equal(proof.schemaVersion, 1);
  assert.equal(proof.id, sha(JSON.stringify({ inputs: proof.inputs, files: proof.files, dependencies: proof.dependencies })));
  for (const [path, hash] of Object.entries(proof.files)) {
    assert.equal(sha(await readFile(join(first, path))), hash, path);
  }
  const manifest = JSON.parse(await readFile(join(first, 'package.json'), 'utf8'));
  assert.equal(manifest.main, 'index.js');
  assert.deepEqual(manifest.exports, { '.': './index.js', './quality': './src/quality.js' });
  assert.equal(manifest.devDependencies, undefined);
  assert.equal(manifest.scripts, undefined);
  assert.equal(manifest.peerDependencies['@earendil-works/pi-coding-agent'], '*');
  assert.equal(manifest.peerDependenciesMeta['@earendil-works/pi-coding-agent'].optional, true);
  run(process.execPath, [npmCli, 'ci', '--offline', '--ignore-scripts', '--strict-peer-deps', '--omit=dev', '--no-audit', '--no-fund'], first);
  run(process.execPath, [npmCli, 'ls', '--all', '--json'], first);
  const tree = await inventory(join(first, 'node_modules'));
  assert.deepEqual(tree, proof.dependencies, 'installed bytes match build-time locked dependency inventory');
  assert.ok(tree['@langfuse/otel/dist/index.mjs']);
  assert.equal(Object.keys(tree).some(path => /(^|\/)(@earendil-works|@grpc|protobufjs|sdk-node|sdk-trace-base|tsx|typescript)(\/|$)/.test(path)), false);
  const script = `
    import assert from 'node:assert/strict';
    import register from './index.js';
    import { createObservationCapturePort, createServiceEvidencePort } from './src/quality.js';
    import { LangfuseSpanProcessor } from '@langfuse/otel';
    import { TracerProvider } from '@opentelemetry/sdk-trace';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    assert.equal(typeof register, 'function');
    assert.equal(typeof createObservationCapturePort, 'function');
    assert.equal(typeof createServiceEvidencePort, 'function');
    assert.equal(typeof require('@langfuse/otel').LangfuseSpanProcessor, 'function');
    const sent = [];
    const processor = new LangfuseSpanProcessor({ publicKey: 'pk-offline', secretKey: 'sk-offline',
      exportMode: 'immediate', shouldExportSpan: () => true,
      exporter: { export(spans, cb) { sent.push(...spans); cb({ code: 0 }); }, shutdown: async () => {} } });
    const provider = new TracerProvider({ spanProcessors: [processor] });
    provider.getTracer('release-proof').startSpan('installed span').end();
    await provider.forceFlush();
    assert.equal(sent.length, 1);
    await provider.shutdown();
  `;
  await writeFile(join(first, 'installed-contract.mjs'), script);
  run(process.execPath, ['installed-contract.mjs'], first);
  // Exercise the public export from an installed package, not the source tree.
  await writeFile(join(first, 'quality-types.mts'), `
    import { createObservationCapturePort, createServiceEvidencePort } from 'pi-langfuse/quality';
    import type { QualityPortGapScope, QualityPortGap, ObservationCaptureRequest, ObservationCaptureResult,
      ObservationCapturePort, LangfuseEvidenceRow, BoundedEvidencePage, TraceEvidenceQuery,
      ObservationEvidenceQuery, ScoreEvidenceQuery, AnnotationEvidenceQuery, AnnotationEvidenceResult,
      ServiceEvidencePort } from 'pi-langfuse/quality';
    const capture: ObservationCapturePort = createObservationCapturePort();
    const service: ServiceEvidencePort = createServiceEvidencePort();
    const request: ObservationCaptureRequest = { name: 'typed', delivery: 'buffered' };
    const result: Promise<ObservationCaptureResult> = capture.capture(request);
    // @ts-expect-error delivery is required, not an implicit-any port
    const invalid: ObservationCaptureRequest = { name: 'missing delivery' };
  `);
  run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--skipLibCheck', 'false',
    '--module', 'NodeNext', '--target', 'ES2022', 'quality-types.mts'], first);
  console.log(`retained proof: ${temp}`);
});

test('builder refuses existing output instead of modifying a release', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'langfuse-release-existing-'));
  await writeFile(join(temp, 'sentinel'), 'preserve');
  const result = spawnSync(process.execPath, [builder, '--output', temp, '--npm-cli', npmCli || 'absent'], { cwd: root, env, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /output already exists/);
  assert.equal(await readFile(join(temp, 'sentinel'), 'utf8'), 'preserve');
});
