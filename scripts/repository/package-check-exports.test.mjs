import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkPackageContract } from '../../packages/workspace-utils/src/package-check.mjs';

async function contractErrors(t, exportsField) {
  const root = await mkdtemp(join(tmpdir(), 'globalstack-exports-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'exports-regression', type: 'module', files: ['index.mjs'], exports: exportsField }));
  await writeFile(join(root, 'index.mjs'), 'export const valid = true;\n');
  return (await checkPackageContract(root)).errors;
}

test('accepts a string exports field that names an existing file', async t => {
  assert.deepEqual(await contractErrors(t, './index.mjs'), []);
});

test('accepts conditional exports whose targets exist', async t => {
  assert.deepEqual(await contractErrors(t, { '.': { import: './index.mjs', default: './index.mjs' }, './package.json': './package.json', './internal/*': null }), []);
  assert.deepEqual(await contractErrors(t, { import: './index.mjs', default: './index.mjs' }), []);
  assert.deepEqual(await contractErrors(t, { '.': { node: { import: './index.mjs', default: './index.mjs' } } }), []);
});

test('reports a missing target in a string or conditional exports field', async t => {
  assert.deepEqual(await contractErrors(t, './missing.mjs'), ['export . points at missing file ./missing.mjs']);
  assert.deepEqual(await contractErrors(t, { '.': './index.mjs', './feature': { import: './missing.mjs', default: './index.mjs' } }),
    ['export ./feature points at missing file ./missing.mjs']);
});

test('still reports a missing target in a flat exports map', async t => {
  assert.deepEqual(await contractErrors(t, { '.': './index.mjs', './feature': './missing.mjs' }), ['export ./feature points at missing file ./missing.mjs']);
  assert.deepEqual(await contractErrors(t, { './*': './lib/*.mjs' }), ['export ./* points at missing prefix ./lib/*.mjs']);
});
