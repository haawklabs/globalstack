import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore, listActionResultForResourceId } from '../../core/src/resource-store.mjs';
import { createRegistryDistribution } from '../../azure-data-plane/src/registry-distribution.mjs';

test('registry admin secrets are scoped and revocation interrupts uploads', async () => {
  const store = new ResourceStore();
  const type = 'Microsoft.ContainerRegistry/registries';
  const id = '/subscriptions/s/resourceGroups/g/providers/' + type + '/images';
  const resource = { id, type, name: 'images', properties: { adminUserEnabled: true } };
  store.resources.set(id.toLowerCase(), resource);
  const router = createRegistryDistribution(store);
  const credentials = owner => listActionResultForResourceId(owner, 'listCredentials').passwords.map(({ value }) =>
    'Basic ' + Buffer.from('images:' + value).toString('base64'));
  async function call(authorization, method = 'GET', url = '/v2/') {
    const req = { method, url, headers: { host: 'images.azurecr.io', authorization },
      async *iterator() { yield Buffer.from('test'); resource.properties.adminUserEnabled = false; } };
    const res = { writeHead(status, headers) { this.status = status; this.headers = headers; }, end() {} };
    await router.handler(req)(req, res);
    return res;
  }
  const [primary, secondary] = credentials(id);
  for (const secret of [primary, secondary]) assert.equal((await call(secret)).status, 200);
  for (const secret of [undefined, 'Bearer invalid', primary + '===', ...credentials(id.replace('/g/', '/other/'))]) {
    assert.equal((await call(secret)).status, 401);
  }
  const session = await call(primary, 'POST', '/v2/app/blobs/uploads/');
  assert.equal(session.status, 202);
  assert.equal((await call(primary, 'PATCH', session.headers.Location)).status, 401);
  assert.equal((await call(secondary)).status, 401);
  assert.deepEqual(router.committed(), []);
});
