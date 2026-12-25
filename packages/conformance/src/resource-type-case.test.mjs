import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { resourceTypeNames } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const group = 'case';
const spellings = type => [type, type.toLowerCase(), type.toUpperCase()];

async function world(t) {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}/subscriptions/${store.subscriptionId}`;
  const call = async (method, path, body) => {
    const response = await fetch(`${base}${path}${path.includes('?') ? '&' : '?'}api-version=2023-01-01`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  assert.equal((await call('PUT', `/resourceGroups/${group}`, { location: 'eastus' })).status, 201);
  return { store, call };
}

// What a request did, without the parts that differ from one fresh emulator to the next.
const outcome = ({ store }, answer) => ({ status: answer.status, code: answer.body?.error?.code ?? null,
  state: answer.body?.properties?.provisioningState ?? null, failure: answer.body?.properties?.error?.details?.[0]?.code ?? answer.body?.properties?.error?.code ?? null,
  stored: store.listSubscriptionResources(store.subscriptionId).map(resource => resource.type).sort() });

test('a type sent in any case is validated, answered and stored as its listed spelling', async t => {
  for (const type of resourceTypeNames) {
    const namespace = type.split('/')[0];
    const seen = [];
    for (const sent of spellings(type)) {
      const [sentNamespace, ...sentWords] = sent.split('/');
      const emulator = await world(t);
      const path = `/resourceGroups/${group}/providers/${sentNamespace}/${sentWords.map((word, index) => `${word}/name${index}`).join('/')}`;
      seen.push(outcome(emulator, await emulator.call('PUT', path, { location: 'eastus', properties: {} })));
    }
    assert.deepEqual(seen[1], seen[0], `${type} in lower case`);
    assert.deepEqual(seen[2], seen[0], `${type} in upper case`);
    for (const stored of seen[0].stored) assert.ok(!stored.toLowerCase().startsWith(`${namespace.toLowerCase()}/`) || stored.startsWith(`${namespace}/`), `${stored} for ${type}`);
  }
});

test('a template type in any case deploys as its listed spelling', async t => {
  for (const type of resourceTypeNames) {
    const seen = [];
    for (const sent of spellings(type)) {
      const emulator = await world(t);
      const name = type.split('/').slice(1).map((_, index) => `name${index}`).join('/');
      const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
        resources: [{ type: sent, apiVersion: '2023-01-01', name, location: 'eastus', properties: {} }] };
      seen.push(outcome(emulator, await emulator.call('PUT', `/resourceGroups/${group}/providers/Microsoft.Resources/deployments/d`, { properties: { mode: 'Incremental', template } })));
    }
    assert.deepEqual(seen[1], seen[0], `${type} in lower case`);
    assert.deepEqual(seen[2], seen[0], `${type} in upper case`);
  }
});

test('a namespace with an encoded slash names no provider', async t => {
  const { store, call } = await world(t);
  for (const method of ['PUT', 'GET', 'DELETE']) {
    const answer = await call(method, `/resourceGroups/${group}/providers/microsoft.keyvault%2Fvaults/secrets/x`, method === 'PUT' ? { location: 'eastus', properties: {} } : undefined);
    assert.ok(answer.status >= 400, `${method} ${answer.status}`);
  }
  assert.deepEqual(store.listSubscriptionResources(store.subscriptionId), []);
});

test('routes that put the type words first, and actions, are read in any case', async t => {
  const pairs = [
    ['Microsoft.ServiceBus/namespaces/queues/ns/q', 'MICROSOFT.SERVICEBUS/NAMESPACES/QUEUES/ns/q'],
    ['Microsoft.ServiceBus/namespaces/topics/subscriptions/ns/t/s', 'microsoft.servicebus/NAMESPACES/TOPICS/SUBSCRIPTIONS/ns/t/s'],
    ['Microsoft.Storage/storageAccounts/blobServices/containers/acct/default/c', 'microsoft.storage/STORAGEACCOUNTS/BLOBSERVICES/CONTAINERS/acct/default/c'],
    ['Microsoft.EventHub/namespaces/eventhubs/ns/hub', 'MICROSOFT.EVENTHUB/NAMESPACES/EVENTHUBS/ns/hub'],
  ];
  for (const [listed, sent] of pairs) {
    for (const method of ['PUT', 'GET']) {
      const seen = [];
      for (const path of [listed, sent]) {
        const emulator = await world(t);
        seen.push(outcome(emulator, await emulator.call(method, `/resourceGroups/${group}/providers/${path}`, method === 'PUT' ? { location: 'eastus', properties: {} } : undefined)));
      }
      assert.deepEqual(seen[1], seen[0], `${method} ${sent}`);
    }
  }
  const seen = [];
  for (const path of ['Microsoft.Storage/storageAccounts/acct/listKeys', 'microsoft.storage/STORAGEACCOUNTS/acct/LISTKEYS']) {
    const emulator = await world(t);
    seen.push(outcome(emulator, await emulator.call('POST', `/resourceGroups/${group}/providers/${path}`)));
  }
  assert.deepEqual(seen[1], seen[0]);
});
