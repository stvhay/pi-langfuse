// A production-only projection of this maintained source and its selected lock.
// No dependency resolution, install hooks, shared npm writes or activation here.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../..', import.meta.url));
const { values } = parseArgs({ options: { output: { type: 'string' }, 'npm-cli': { type: 'string' } } });
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => `${JSON.stringify(value, null, 2)}\n`;
async function files(dir, prefix = '') {
  const result = [];
  for (const name of (await readdir(join(dir, prefix))).sort()) {
    const key = prefix ? `${prefix}/${name}` : name;
    const stat = await lstat(join(dir, key));
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) throw new Error(`unsafe source: ${key}`);
    if (stat.isDirectory()) result.push(...await files(dir, key));
    else result.push(key);
  }
  return result;
}
function run(args, cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('LANGFUSE_') && !key.startsWith('PI_LANGFUSE_') && !key.startsWith('OTEL_')));
  const result = spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout: 120000 });
  if (result.status !== 0) throw new Error(`build command failed: ${args[0]}\n${result.error || ''}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

try {
  if (!values.output) throw new Error('--output is required (new directory only)');
  const output = resolve(values.output);
  if (await lstat(output).catch(error => { if (error.code !== 'ENOENT') throw error; })) throw new Error('output already exists');
  const npmCli = values['npm-cli'] || process.env.npm_execpath;
  if (!npmCli || run([npmCli, '--version'], root).trim() !== '12.2.1') throw new Error('pinned npm 12.2.1 required via --npm-cli');
  const sdk = join(root, 'vendor/langfuse-otel');
  const sourcePaths = ['package.json', 'package-lock.json', 'tsconfig.json', 'index.ts', 'README.md', 'vendor/runtime-release/build.mjs',
    ...await files(root, 'src'),
    ...await files(root, 'vendor/langfuse-otel/src'),
    ...['package.json', 'package-lock.json', 'tsconfig.json', 'build.mjs', 'provenance.json', 'LICENSE', 'README.md'].map(name => `vendor/langfuse-otel/${name}`),
  ].sort();
  const inputs = Object.fromEntries(await Promise.all(sourcePaths.map(async path => [path, sha(await readFile(join(root, path)))])));
  // Rebuild from maintained TypeScript, never trust stale dist or edit it by hand.
  run([join(sdk, 'build.mjs')], sdk);
  await mkdir(join(output, 'vendor'), { recursive: true });
  const packed = JSON.parse(run([npmCli, 'pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', join(output, 'vendor')], sdk))['@langfuse/otel'];
  const archive = await readFile(join(output, 'vendor', packed.filename));
  const integrity = `sha512-${createHash('sha512').update(archive).digest('base64')}`;
  if (integrity !== packed.integrity) throw new Error('SDK archive integrity mismatch');
  const localSdk = `file:vendor/${packed.filename}`;
  const original = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  const manifest = {
    name: original.name, version: original.version, private: true, type: 'module', license: original.license,
    packageManager: original.packageManager, engines: original.engines,
    main: 'index.js', exports: { '.': './index.js', './quality': './src/quality.js' }, pi: { extensions: ['./index.js'] },
    dependencies: { ...original.dependencies, '@langfuse/otel': localSdk },
    peerDependencies: original.peerDependencies,
    // Pi supplies its host peer; do not auto-install a second host SDK. All
    // OTel peers remain mandatory and are validated by strict npm ci/ls.
    peerDependenciesMeta: { '@earendil-works/pi-coding-agent': { optional: true } },
  };
  const packages = Object.fromEntries(Object.entries(lock.packages).filter(([path, entry]) => path && !entry.dev));
  if (Object.values(packages).some(entry => entry.link)) throw new Error('production lock contains links');
  packages['node_modules/@langfuse/otel'] = { ...packages['node_modules/@langfuse/otel'], resolved: localSdk, integrity };
  const projectedLock = {
    name: manifest.name, version: manifest.version, lockfileVersion: 3, requires: true,
    packages: { '': { name: manifest.name, version: manifest.version, license: manifest.license,
      dependencies: manifest.dependencies, engines: manifest.engines,
      peerDependencies: manifest.peerDependencies, peerDependenciesMeta: manifest.peerDependenciesMeta }, ...packages },
  };
  await writeFile(join(output, 'package.json'), json(manifest));
  await writeFile(join(output, 'package-lock.json'), json(projectedLock));
  await writeFile(join(output, '.npmrc'), 'strict-peer-deps=true\ninstall-links=true\nbin-links=false\n');
  await copyFile(join(root, 'README.md'), join(output, 'README.md'));
  await build({ absWorkingDir: root, entryPoints: ['index.ts', ...sourcePaths.filter(path => path.startsWith('src/') && path.endsWith('.ts'))],
    outdir: output, outbase: root, bundle: false, platform: 'node', format: 'esm', target: 'node22', sourcemap: false, legalComments: 'inline' });
  // Preserve the existing public quality type contract in the compiled release.
  // Its declaration is self-contained; installed-package type tests enforce that.
  const declarations = await mkdtemp(join(tmpdir(), 'pi-langfuse-public-types-'));
  const typeConfig = join(declarations, 'tsconfig.json');
  await writeFile(typeConfig, json({ extends: join(root, 'tsconfig.json'),
    compilerOptions: { noEmit: false, declaration: true, emitDeclarationOnly: true,
      types: ['node'], typeRoots: [join(root, 'node_modules/@types')],
      declarationMap: false, sourceMap: false, newLine: 'lf', outDir: join(declarations, 'output'), rootDir: root },
    include: [join(root, 'src/quality.ts')], exclude: [],
  }));
  run([join(root, 'node_modules/typescript/bin/tsc'), '--project', typeConfig], root);
  await copyFile(join(declarations, 'output/src/quality.d.ts'), join(output, 'src/quality.d.ts'));
  // Reject concurrent input changes; incomplete output is retained, not activated.
  for (const [path, hash] of Object.entries(inputs)) {
    if (sha(await readFile(join(root, path))) !== hash) throw new Error(`source changed during build: ${path}`);
  }
  const inventory = Object.fromEntries(await Promise.all((await files(output)).sort().map(async path => [path, sha(await readFile(join(output, path)))])));
  // Freeze the actual dependency bytes too. Reuse verification must not trust a
  // self-authored installed receipt or merely compare package version strings.
  // Keep this isolated proof tree for diagnosis; it is never an activation root.
  const installed = await mkdtemp(join(tmpdir(), 'pi-langfuse-build-dependencies-'));
  for (const path of Object.keys(inventory)) {
    await mkdir(dirname(join(installed, path)), { recursive: true });
    await copyFile(join(output, path), join(installed, path));
  }
  run([npmCli, 'ci', '--offline', '--ignore-scripts', '--strict-peer-deps', '--omit=dev', '--no-audit', '--no-fund'], installed);
  run([npmCli, 'ls', '--all', '--json'], installed);
  for (const [path, hash] of Object.entries(inventory)) {
    if (sha(await readFile(join(installed, path))) !== hash) throw new Error(`install changed source: ${path}`);
  }
  const modules = join(installed, 'node_modules');
  const dependencies = Object.fromEntries(await Promise.all((await files(modules)).sort().map(async path => [path, sha(await readFile(join(modules, path)))])));
  const proof = { schemaVersion: 1, id: sha(JSON.stringify({ inputs, files: inventory, dependencies })),
    toolchain: { npm: '12.2.1', esbuild: '0.28.2', typescript: '7.0.2' }, inputs, files: inventory, dependencies };
  await writeFile(join(output, 'release.json'), json(proof));
  console.log(JSON.stringify({ id: proof.id, output, files: Object.keys(inventory).length }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
