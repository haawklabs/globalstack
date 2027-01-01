import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { clientModulesDigest } from '../sandbox-profile.mjs';

test('the locked SDK install is a self-contained client mount', async () => {
  const modules = fileURLToPath(new URL('./node_modules', import.meta.url));
  assert.match(await clientModulesDigest(modules), /^[a-f0-9]{64}$/);
  const sdk = fileURLToPath(new URL(import.meta.resolve('@azure/core-rest-pipeline')));
  assert.ok(sdk.startsWith(modules + '/'));
});

test('the digest refuses a link outside the client mount', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'sandbox-client-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const modules = join(folder, 'node_modules');
  await mkdir(modules);
  assert.match(await clientModulesDigest(modules), /^[a-f0-9]{64}$/);
  await mkdir(join(folder, 'workspace'));
  await symlink('../workspace', join(modules, 'workspace'));
  await assert.rejects(clientModulesDigest(modules), /links must stay inside the mounted directory/);
});
