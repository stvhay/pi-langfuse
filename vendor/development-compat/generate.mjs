// Maintainer command: run only against a pristine npm ci --ignore-scripts tree.
// AST-selected edits retain untouched published code; projection pins each full
// preimage, postimage, package version and registry integrity for later installs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, parseExpression } from '@babel/parser';
import semver from 'semver';
import { transform } from 'esbuild';

const root = fileURLToPath(new URL('../..', import.meta.url));
const lock = JSON.parse(await readFile(resolve(root, 'package-lock.json'), 'utf8'));
const targets = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')).overrides;
const manifest = { schema: 1, packages: [], files: [] };
const parents = new Map();
const hash = text => createHash('sha256').update(text).digest('hex');
let previous = { files: [] };
try { previous = JSON.parse(await readFile(new URL('./projection.json', import.meta.url), 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const expectedSources = new Map(previous.files.map(file => [file.path, file.beforeHash]));

async function patch(path, visitor, required = true) {
  const before = await readFile(resolve(root, path), 'utf8');
  if (expectedSources.has(path)) {
    assert.equal(hash(before), expectedSources.get(path), `pristine source required: ${path}`);
  }
  const source = path.endsWith('.json') ? parseExpression(before)
    : parse(before, { sourceType: 'unambiguous', plugins: ['typescript'] });
  const edits = [];
  const edit = (node, after) => edits.push({ start: node.start, end: node.end,
    before: before.slice(node.start, node.end), after });
  function walk(node) {
    visitor(node, edit, before);
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child.type === 'string') walk(child);
      }
    }
  }
  walk(source);
  if (!edits.length) { assert.ok(!required, `missing port surface: ${path}`); return; }
  edits.sort((a, b) => a.start - b.start);
  let after = '', cursor = 0;
  for (const e of edits) {
    assert.ok(e.start >= cursor, `overlapping port: ${path}`);
    after += before.slice(cursor, e.start) + e.after; cursor = e.end;
  }
  after += before.slice(cursor);
  manifest.files.push({ path, beforeHash: hash(before), afterHash: hash(after), edits });
  const parent = Object.keys(lock.packages).filter(p => p && path.startsWith(`${p}/`))
    .sort((a, b) => b.length - a.length)[0];
  assert.ok(parent && lock.packages[parent].integrity, `unverified registry parent: ${path}`);
  const metadata = JSON.parse(await readFile(resolve(root, parent, 'package.json'), 'utf8'));
  parents.set(parent, { path: parent, name: metadata.name, version: metadata.version,
    integrity: lock.packages[parent].integrity });
}

const defaultRequire = dependency => (node, edit, source) => {
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require'
    && node.arguments.length === 1 && node.arguments[0].type === 'StringLiteral' && node.arguments[0].value === dependency) {
    edit(node, `${source.slice(node.start, node.end)}.default`);
  }
};
await patch('node_modules/cross-spawn/lib/util/resolveCommand.js', defaultRequire('path-key'));
await patch('node_modules/shebang-command/index.js', defaultRequire('shebang-regex'));
for (const file of ['node', 'vertex_internal']) {
  await patch(`node_modules/@google/genai/dist/${file}/index.cjs`, defaultRequire('p-retry'));
}
await patch('node_modules/proper-lockfile/lib/lockfile.js', (node, edit, source) => {
  if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require'
    && node.arguments.length === 1 && node.arguments[0].type === 'StringLiteral' && node.arguments[0].value === 'signal-exit') {
    edit(node, `${source.slice(node.start, node.end)}.onExit`);
  }
});
const namedImport = (module, exported, local = exported) => (node, edit) => {
  if (node.type === 'ImportDeclaration' && node.source.value === module) {
    assert.equal(node.specifiers.find(specifier => specifier.type === 'ImportDefaultSpecifier')?.local.name, local);
    edit(node, `import { ${exported}${local !== exported ? ` as ${local}` : ''} } from '${module}';`);
  }
};
await patch('node_modules/node-fetch/src/body.js', namedImport('fetch-blob', 'Blob'));
await patch('node_modules/node-fetch/src/index.js', (node, edit) => {
  namedImport('data-uri-to-buffer', 'dataUriToBuffer')(node, edit);
  if (node.type === 'NewExpression' && node.callee.type === 'Identifier' && node.callee.name === 'Response'
    && node.arguments[0]?.type === 'Identifier' && node.arguments[0].name === 'data') {
    edit(node.arguments[0], 'data.buffer');
  }
});
await patch('node_modules/formdata-polyfill/esm.min.js', (node, edit) => {
  namedImport('fetch-blob', 'Blob', 'C')(node, edit);
  namedImport('fetch-blob/file.js', 'File', 'F')(node, edit);
});
await patch('node_modules/fetch-blob/from.js', (node, edit) => {
  if (node.type === 'ImportDeclaration' && node.source.value === 'node-domexception') edit(node, "import 'node-domexception';");
  if (node.type === 'NewExpression' && node.callee.type === 'Identifier' && node.callee.name === 'DOMException') {
    edit(node.callee, 'globalThis.DOMException');
  }
});
for (const suffix of ['js', 'd.ts']) {
  await patch(`node_modules/@earendil-works/pi-coding-agent/dist/utils/syntax-highlight.${suffix}`, (node, edit) => {
    if (node.type !== 'StringLiteral') return;
    const name = node.value;
    if (name === 'highlight.js/lib/index.js') edit(node, JSON.stringify('highlight.js'));
    else if (name === 'highlight.js/lib/core.js' || (name.startsWith('highlight.js/lib/languages/') && name.endsWith('.js'))) {
      edit(node, JSON.stringify(name.slice(0, -3)));
    }
  }, suffix === 'js');
}
const clientSource = await readFile(new URL('./anthropic-client.ts', import.meta.url), 'utf8');
const clientOutput = await transform(clientSource, { loader: 'ts', format: 'esm', target: 'node22.22' });
const clientAst = parse(clientOutput.code, { sourceType: 'module' });
const clientClass = clientAst.program.body.find(node => node.type === 'ClassDeclaration' && node.id.name === 'PiAnthropic');
assert.ok(clientClass);
await patch('node_modules/@earendil-works/pi-ai/dist/api/anthropic-messages.js', (node, edit) => {
  if (node.type === 'ClassDeclaration' && node.id.name === 'PiAnthropic') {
    edit(node, clientOutput.code.slice(clientClass.start, clientClass.end));
  }
});
const providerDir = 'node_modules/@earendil-works/pi-ai/dist/providers';
for (const name of await readdir(resolve(root, providerDir))) {
  if (!name.endsWith('.models.d.ts')) continue;
  await patch(`${providerDir}/${name}`, (node, edit, source) => {
    if (node.type === 'ImportDeclaration' && node.source.value.endsWith('.json') && !node.attributes?.length) {
      edit(node.source, `${source.slice(node.source.start, node.source.end)} with { type: "json" }`);
    }
  });
}
await patch('node_modules/@earendil-works/pi-coding-agent/dist/core/tools/find.d.ts', (node, edit) => {
  if (node.type === 'TSQualifiedName' && node.left.type === 'Identifier' && node.left.name === 'path'
    && node.right.name === 'PlatformPath') edit(node, 'typeof path');
});
// Record tested dependency-range adaptations in parent manifests too. Overrides
// select the graph before application; these edits do not claim upstream support.
for (const path of Object.keys(lock.packages)) {
  if (!path.startsWith('node_modules/')) continue;
  if (!['dependencies', 'peerDependencies', 'optionalDependencies'].some(field =>
    Object.keys(lock.packages[path][field] ?? {}).some(name => targets[name]))) continue;
  await patch(`${path}/package.json`, (node, edit) => {
    if (node.type !== 'ObjectProperty' || !['dependencies', 'peerDependencies', 'optionalDependencies', 'overrides'].includes(node.key.value)
      || node.value.type !== 'ObjectExpression') return;
    for (const entry of node.value.properties) {
      const latest = targets[entry.key?.value];
      if (entry.type === 'ObjectProperty' && latest && entry.value.type === 'StringLiteral'
        && !semver.satisfies(latest, entry.value.value)) edit(entry.value, JSON.stringify(latest));
    }
  }, false);
}
manifest.packages = [...parents.values()].sort((a, b) => a.path.localeCompare(b.path));
manifest.files.sort((a, b) => a.path.localeCompare(b.path));
await writeFile(new URL('./projection.json', import.meta.url), JSON.stringify(manifest, null, 2) + '\n');
console.log(`Pinned ${manifest.files.length} files across ${manifest.packages.length} development parents`);
