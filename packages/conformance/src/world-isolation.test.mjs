import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorld, WorldStartError } from '../../../apps/emulator/world.mjs';

const subscription = '00000000-0000-0000-0000-000000000000';
const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };

async function start(t) {
  const world = await createWorld({ env: {} });
  const ports = {};
  for (const name of ['arm', 'blob']) {
    await new Promise(resolve => world.servers[name].listen(0, '127.0.0.1', resolve));
    ports[name] = world.servers[name].address().port;
  }
  t.after(async () => {
    for (const name of ['arm', 'blob']) { world.servers[name].closeAllConnections(); await new Promise(resolve => world.servers[name].close(resolve)); }
    await world.dispose();
  });
  const arm = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${ports.arm}${path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return { world, ports, arm };
}

test('two worlds in one process share no control-plane or storage state', async t => {
  const one = await start(t), two = await start(t);
  assert.notEqual(one.world.store, two.world.store);
  assert.notEqual(one.world.runtime.storageRouter, two.world.runtime.storageRouter);

  const group = `/subscriptions/${subscription}/resourceGroups/world-one`;
  const account = `${group}/providers/Microsoft.Storage/storageAccounts/worldonedata`;
  assert.ok([200, 201].includes((await one.arm('PUT', `${group}?api-version=2025-04-01`, { location: 'westus2' })).status));
  assert.ok([200, 201, 202].includes((await one.arm('PUT', `${account}?api-version=2023-05-01`, { location: 'westus2', sku: { name: 'Standard_LRS' }, kind: 'StorageV2' })).status));

  assert.equal((await one.arm('GET', `${group}?api-version=2025-04-01`)).status, 200);
  assert.equal((await two.arm('GET', `${group}?api-version=2025-04-01`)).status, 404);
  assert.equal((await two.arm('GET', `${account}?api-version=2023-05-01`)).status, 404);
  assert.equal(two.world.store.resourceGroups.size, 0);
  assert.equal(two.world.store.resources.size, 0);

  // The data plane of the second world does not know the account of the first.
  assert.ok(one.world.runtime.storageRouter.account('worldonedata'));
  assert.equal(two.world.runtime.storageRouter.account('worldonedata'), null);

  // The same names can be used in the second world without meeting the first.
  assert.ok([200, 201].includes((await two.arm('PUT', `${group}?api-version=2025-04-01`, { location: 'eastus' })).status));
  assert.equal((await one.arm('GET', `${group}?api-version=2025-04-01`)).body.location, 'westus2');
  assert.equal((await two.arm('GET', `${group}?api-version=2025-04-01`)).body.location, 'eastus');
});

test('disposing one world leaves the other serving', async t => {
  const kept = await start(t);
  const gone = await createWorld({ env: {} });
  await gone.dispose();
  const group = `/subscriptions/${subscription}/resourceGroups/kept-rg`;
  assert.ok([200, 201].includes((await kept.arm('PUT', `${group}?api-version=2025-04-01`, { location: 'westus2' })).status));
  assert.equal((await kept.arm('GET', `${group}?api-version=2025-04-01`)).status, 200);
});

test('a state setting that keeps a world from starting is thrown, not fatal', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-world-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await assert.rejects(createWorld({ env: { GLOBALSTACK_STATE_DIR: directory }, stateSaveSeconds: -1 }, { initial: true }),
    error => error instanceof WorldStartError && /GLOBALSTACK_STATE_SAVE_INTERVAL_SECONDS/.test(error.message));
  // A path below a regular file cannot be created.
  const file = join(directory, 'file');
  await writeFile(file, 'x');
  await assert.rejects(createWorld({ env: { GLOBALSTACK_STATE_DIR: join(file, 'state') } }, { initial: true }),
    error => error instanceof WorldStartError && /is not writable/.test(error.message) && error.cause instanceof Error);
});
