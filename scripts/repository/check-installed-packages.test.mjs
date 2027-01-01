import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { compareProductionInventory, inspectPackedInstall } from './check-installed-packages.mjs';

test('packed install inventory identifies scripts and native binaries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'packed-inventory-'));
  t.after(() => rm(root, { recursive: true }));
  const dependency = join(root, '@scope', 'package');
  await mkdir(dependency, { recursive: true });
  const manifest = join(dependency, 'package.json');
  await writeFile(manifest, JSON.stringify({ name: '@scope/package', version: '1.0.0' }));
  const clean = await inspectPackedInstall(root);
  assert.deepEqual(clean.packages, [{ name: '@scope/package', version: '1.0.0' }]);
  assert.deepEqual(clean.violations, []);
  await writeFile(manifest, JSON.stringify({ name: '@scope/package', version: '1.0.0', scripts: { install: 'exit 1' } }));
  await writeFile(join(dependency, 'binary'), Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  const unsafe = await inspectPackedInstall(root);
  assert.match(unsafe.violations.join('\n'), /declares install/);
  assert.match(unsafe.violations.join('\n'), /Native file/);
});

test('production inventory detects version drift and duplicate substitutions', () => {
  const lock = { packages: {
    'node_modules/a': { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz' },
    'node_modules/b': { version: '2.0.0', resolved: 'https://registry.npmjs.org/b/-/b-2.0.0.tgz' },
  } };
  const a = { name: 'a', version: '1.0.0' };
  const b = { name: 'b', version: '2.0.0' };
  assert.deepEqual(compareProductionInventory([b, a], lock), []);
  assert.deepEqual(compareProductionInventory([{ ...a, version: '1.0.1' }, b], lock),
    ['Missing a@1.0.0.', 'Unexpected a@1.0.1.']);
  assert.deepEqual(compareProductionInventory([a, a], lock), ['Missing b@2.0.0.', 'Unexpected a@1.0.0.']);
});
