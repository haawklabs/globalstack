import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { createGrader, graderResources } from '../../../apps/emulator/grader.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

test('summary counts the same inventory without sorting or reading resource payloads', async t => {
  const store = new ResourceStore();
  const token = randomUUID();
  const { server } = createGrader({ settings: { token }, store: () => store });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/grader/v1/summary';
  const read = async () => {
    const response = await fetch(url, { headers: { authorization: 'Bearer ' + token }, redirect: 'error' });
    assert.equal(response.status, 200);
    return (await response.json()).resources;
  };
  const base = '/subscriptions/sub/resourceGroups/G';
  store.resourceGroups.set('g', { id: base, type: 'group' });
  store.deployments.set('d', { id: base + '/deployments/d', type: 'deployment' });
  for (const name of ['z', 'A', 'a', 'B']) {
    store.resources.set(name, { id: base + '/providers/P/t/' + name, name, type: 'P/t' });
  }
  assert.deepEqual(graderResources(store, { resourceGroup: 'g', type: 'p/T' }).map(r => r.name), ['A', 'a', 'B', 'z']);
  let settles = 0;
  store.settleHeldProvisioning = () => { settles++; };
  Object.defineProperty(store.resources.get('z'), 'properties', { get: () => assert.fail('read payload') });
  assert.deepEqual(await read(), { count: 6, byType: { group: 1, deployment: 1, 'P/t': 4 } });
  store.resources.clear();
  assert.deepEqual(await read(), { count: 2, byType: { group: 1, deployment: 1 } });
  assert.equal(settles, 2);
});
