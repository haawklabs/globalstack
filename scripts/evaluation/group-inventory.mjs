// Run with node --expose-gc scripts/evaluation/group-inventory.mjs.
// Two loopback servers, identical state, alternating request order. No cloud calls.
import assert from 'node:assert/strict';
import { availableParallelism } from 'node:os';
import { once } from 'node:events';
import { createArmServer } from '../../packages/azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../packages/core/src/state-format.mjs';

function fixture(count) {
  const store = new ResourceStore();
  const subscriptionId = store.subscriptionId;
  for (let i = 0; i < count; i++) {
    const resourceGroupName = 'rg' + Math.floor(i / 10);
    if (i % 10 === 0) store.putResourceGroup(subscriptionId, resourceGroupName, { location: 'eastus' });
    store.putResource({ subscriptionId, resourceGroupName, providerNamespace: 'Microsoft.Network',
      typePath: 'networkSecurityGroups/nsg' + i, capability: { primaryModes: ['test'] }, body: { location: 'eastus' } });
  }
  return serializeState(store);
}

async function start(document, indexGroups) {
  const store = new ResourceStore({ indexGroups });
  if (indexGroups && typeof store.resources.groupKeys !== 'function') return null;
  global.gc();
  const before = process.memoryUsage().heapUsed;
  const start = performance.now();
  restoreState(store, document);
  const restoreMs = performance.now() - start;
  global.gc();
  const heapBytes = process.memoryUsage().heapUsed - before;
  const server = createArmServer({ store });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const root = 'http://127.0.0.1:' + server.address().port + '/subscriptions/' + store.subscriptionId;
  const samples = [];
  async function read(group, measure) {
    const start = performance.now();
    const response = await fetch(root + '/resourceGroups/' + group + '/resources?api-version=2021-04-01',
      { headers: { authorization: 'Bearer globalstack-local-token' }, redirect: 'error' });
    assert.equal(response.status, 200);
    const body = await response.json();
    if (measure) samples.push(performance.now() - start);
    assert.equal(body.value.length, 10);
    return body;
  }
  return { server, read, stats: { indexGroups, restoreMs, heapBytes, samples } };
}

assert.ok(global.gc, 'Run with --expose-gc');
for (const count of [100, 1000, 10000, 50000]) {
  const document = fixture(count);
  const modes = [];
  try {
    modes.push(await start(document, false));
    // Older revisions only support the baseline. Never label a scan as indexed.
    const indexed = await start(document, true);
    if (indexed) modes.push(indexed);
    for (let i = 0; i < 100; i++) {
      const group = 'rg' + (i * 391 % (count / 10));
      const first = await modes[i % modes.length].read(group, i >= 20);
      const offset = Number(group.slice(2)) * 10;
      assert.deepEqual(first.value.map(r => r.name), Array.from({ length: 10 }, (_, j) => 'nsg' + (offset + j)));
      if (indexed) assert.deepEqual(await modes[1 - i % 2].read(group, i >= 20), first);
    }
    console.log(JSON.stringify({ node: process.version, cpus: availableParallelism(), count, modes: modes.map(m => m.stats) }));
  } finally {
    for (const { server } of modes) {
      server.close();
      server.closeAllConnections();
    }
  }
}
