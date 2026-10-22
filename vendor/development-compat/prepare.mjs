import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { applyProjection } from './apply.mjs';

assert.equal(process.argv.length, 2, 'development preparation takes no flags; proof refresh is a separate maintainer action');
const manifest = JSON.parse(await readFile(new URL('./projection.json', import.meta.url), 'utf8'));
console.log(await applyProjection(fileURLToPath(new URL('../..', import.meta.url)), manifest));
await import('./build-bundles.mjs');
