import assert from 'node:assert/strict';
import test from 'node:test';
import { StorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';
import { tagNetworkOrigin } from '../../azure-data-plane/src/private-link-access.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { validateResourceInputs } from '../../azure-control-plane/src/provider-validation.mjs';

test('storage network filter fields must be strings before resource writes', () => {
  const validate = networkAcls => validateResourceInputs('Microsoft.Storage/storageAccounts', { properties: { networkAcls } });
  for (const [list, field] of [['ipRules', 'value'], ['ipv6Rules', 'value'], ['virtualNetworkRules', 'id']]) {
    for (const key of [field, 'action']) {
      for (const value of [{}, [], 1, false]) {
        assert.equal(validate({ defaultAction: 'Deny', [list]: [{ [field]: 'valid', [key]: value }] })?.status, 400);
      }
    }
    assert.equal(validate({ defaultAction: 'Deny', [list]: [{ [field]: 'valid', action: 'Allow' }] }), null);
  }
});

test('storage account writes reject malformed filters without changing stored rules', async () => {
  const send = createReplayTransport();
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rules';
  const account = `${group}/providers/Microsoft.Storage/storageAccounts/testrules01?api-version=2023-05-01`;
  const body = { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } };
  const networkAcls = { defaultAction: 'Deny', ipRules: [{ value: '192.0.2.0/24', action: 'Allow' }] };
  const createdGroup = await send('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' });
  assert.equal(createdGroup.status, 201);
  const createdAccount = await send('PUT', account, { ...body, properties: { networkAcls } });
  assert.ok([200, 201, 202].includes(createdAccount.status));
  for (const method of ['PUT', 'PATCH']) {
    const changed = await send(method, account, { ...body, properties: { networkAcls: { ...networkAcls, ipRules: [{ value: {} }] } } });
    assert.equal(changed.status, 400);
  }
  const actual = await send('GET', account);
  assert.deepEqual(actual.body.properties.networkAcls.ipRules, networkAcls.ipRules);
});

test('malformed stored firewall lists return an internal error on each storage service', async () => {
  const account = 'brokenrules', caller = '/app';
  const properties = { networkAcls: { defaultAction: 'Deny', ipRules: 5, virtualNetworkRules: {} } };
  const store = { resources: new Map([
    [account, { name: account, type: 'Microsoft.Storage/storageAccounts', properties }],
    [caller, { type: 'Microsoft.Web/sites', properties: { virtualNetworkSubnetId: '/vnet/subnets/app' } }],
  ]), settleHeldProvisioning() {} };
  const router = new StorageDataPlaneRouter({ store });
  router.registerStorageAccount({ accountName: account });
  for (const [service, path] of [['blob', '/c?restype=container'], ['queue', '/q'], ['table', '/Tables']]) {
    for (const origin of [null, caller]) {
      const req = { method: 'GET', url: path, headers: { host: `${account}.${service}.core.windows.net` },
        socket: { destroy() {} }, handlerFailed(error) { failure = error; } };
      tagNetworkOrigin(req, origin);
      let status, body, failure;
      const res = { getHeaderNames: () => [], writeHead(code) { status = code; return this; }, end(data) { body = String(data); } };
      await router[`${service}Handler`]()(req, res);
      assert.ok(failure instanceof Error, service);
      assert.equal(status, 500, service);
      if (service === 'table') assert.equal(JSON.parse(body)['odata.error'].code, 'InternalError');
      else assert.match(body, /<Code>InternalError<\/Code>/);
    }
  }
});
