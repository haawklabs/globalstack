import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateWebAppSite } from '../../azure-control-plane/src/app-service-web-apps.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const malformed = [null, '', 5, true, ['plan'], { id: 'plan' }];

test('a web app serverFarmId that is not a string is a validation error', () => {
  for (const serverFarmId of malformed) {
    const result = validateWebAppSite({ kind: 'app,linux', properties: { serverFarmId } });
    assert.equal(result.status, 400, JSON.stringify(serverFarmId));
    assert.equal(result.body.error.code, 'ValidationError', JSON.stringify(serverFarmId));
  }
  assert.equal(validateWebAppSite({ kind: 'app,linux', properties: { serverFarmId: '/subscriptions/s/resourceGroups/g/providers/Microsoft.Web/serverfarms/none' } }).status, 404);
});

test('a web app PUT with a serverFarmId that is not a string returns 400', async t => {
  const store = new ResourceStore();
  store.putResourceGroup(store.subscriptionId, 'web-apps', { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const web = `/subscriptions/${store.subscriptionId}/resourceGroups/web-apps/providers/Microsoft.Web`;
  const call = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}?api-version=2023-12-01`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  for (const serverFarmId of malformed) {
    const result = await call('PUT', `${web}/sites/web-shape-check`, { location: 'westus2', kind: 'app,linux', properties: { serverFarmId } });
    assert.equal(result.status, 400, JSON.stringify(serverFarmId));
    assert.equal(result.body.error.code, 'ValidationError', JSON.stringify(serverFarmId));
  }
  assert.equal((await call('GET', `${web}/sites/web-shape-check`)).status, 404);
  assert.equal((await call('PUT', `${web}/serverfarms/plan`, { location: 'westus2', kind: 'linux', sku: { name: 'B1' }, properties: { reserved: true } })).status, 200);
  const created = await call('PUT', `${web}/sites/web-shape-check`, { location: 'westus2', kind: 'app,linux', properties: { serverFarmId: `${web}/serverfarms/plan` } });
  assert.ok(created.status < 300, JSON.stringify(created.body));
  assert.equal(created.body.properties.reserved, true);
  const serverFarmId = `${web}/serverfarms/windows`, site = `${web}/sites/windows-app`;
  await call('PUT', serverFarmId, { location: 'westus2', sku: { name: 'B1' } });
  const windows = await call('PUT', site, { location: 'westus2', properties: { serverFarmId } });
  assert.equal(windows.body.properties.reserved, false);
  assert.equal((await call('GET', site)).body.properties.reserved, false);
  const listed = async () => (await call('GET', `${web}/sites`)).body.value.map(app => app.properties.reserved).sort();
  assert.deepEqual(await listed(), [false, true]);
  const moving = `${web}/sites/moving-app`;
  assert.equal((await call('PUT', moving, { location: 'westus2', kind: 'app', properties: { serverFarmId, reserved: false } })).body.properties.reserved, false);
  const moved = await call('PUT', moving, { location: 'westus2', kind: 'app,linux', properties: { serverFarmId: `${web}/serverfarms/plan` } });
  assert.equal(moved.body.properties.reserved, true);
  assert.equal((await call('PUT', serverFarmId, { location: 'westus2', kind: 'linux', sku: { name: 'B1' }, properties: { reserved: true } })).status, 200);
  assert.equal((await call('GET', site)).body.properties.reserved, false);
  assert.deepEqual(await listed(), [false, true, true]);
});
