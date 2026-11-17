import assert from 'node:assert/strict';
import test from 'node:test';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { webApplicationSettingsDictionary } from '../../azure-control-plane/src/web-application-settings.mjs';

// Contract: Microsoft.Web 2024-11-01 List Application Settings. These fixture
// checks do not establish live Azure or native worker consumption parity.
test('application settings list reads updated site state without a deployment record or mutation', async t => {
  const subscriptionId = '00000000-0000-0000-0000-000000000000', group = 'settings-contract';
  const siteRoute = { subscriptionId, resourceGroupName: group, providerNamespace: 'Microsoft.Web', typePath: 'sites/worker' };
  const store = new ResourceStore(); store.putResourceGroup(subscriptionId, group, { location: 'westus2' });
  const put = value => store.putResource({ ...siteRoute, capability: capabilityForResourceType('Microsoft.Web/sites'), apiVersion: '2024-11-01', body: { location: 'westus2',
    kind: 'functionapp,linux', properties: { siteConfig: { appSettings: [{ name: 'DB_NAME', value },
      { name: '__proto__', value: 'synthetic-prototype-setting' }] } } } });
  put('documents'); let callbacks = 0;
  const server = createArmServer({ store, onResourcePut: () => callbacks++, onResourceDelete: () => callbacks++ });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
  const id = `/subscriptions/${subscriptionId}/resourceGroups/${group}/providers/Microsoft.Web/sites/worker`;
  const path = `${id}/config/appsettings/list?api-version=2024-11-01`;
  const send = async (route = path, authorization = 'Bearer globalstack-local-token', method = 'POST') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method, headers: { authorization } });
    return { status: response.status, body: await response.json() };
  };
  const initial = await send(); assert.equal(initial.status, 200);
  assert.equal(initial.body.id, `${id}/config/appsettings`); assert.equal(initial.body.name, 'appsettings');
  assert.equal(Object.hasOwn(initial.body, 'kind'), false);
  assert.equal(initial.body.type, 'Microsoft.Web/sites/config'); assert.equal(initial.body.properties.DB_NAME, 'documents');
  assert.equal(initial.body.properties.__proto__, 'synthetic-prototype-setting');
  put('updated_database'); assert.equal((await send()).body.properties.DB_NAME, 'updated_database');
  assert.equal(callbacks, 0); assert.equal(store.resources.size, 1);
  assert.equal((await send(path.replace('/sites/worker/', '/sites/missing/'))).status, 404);
  assert.equal((await send(path.replace(subscriptionId, '11111111-1111-4111-8111-111111111111'))).status, 403);
  assert.equal((await send(path, '')).status, 401);
  assert.equal((await send(path.split('?')[0])).status, 400);
  assert.equal((await send(path, 'Bearer globalstack-local-token', 'GET')).status, 405);
});

test('ambiguous stored setting shapes fail closed instead of inventing a successful dictionary', () => {
  for (const settings of [{ DB_NAME: 'documents' }, [{ name: 'A', value: 1 }],
    [{ name: 'A', value: 'one' }, { name: 'A', value: 'two' }]]) {
    assert.equal(webApplicationSettingsDictionary({ id: '/owned/site', properties: { siteConfig: { appSettings: settings } } }), null);
  }
  assert.deepEqual(Object.keys(webApplicationSettingsDictionary({ id: '/owned/site', properties: {} }).properties), []);
});
