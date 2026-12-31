import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { evaluateArmExpression, localIdentity } from '../../azure-control-plane/src/server-support.mjs';

const evaluate = (expression, extra = {}) => evaluateArmExpression(expression, { __subscriptionId: 's', __resourceGroupName: 'g', __resourceGroupLocation: 'westus2', ...extra });

test('string, number and collection functions follow ARM semantics', () => {
  assert.equal(evaluate("join(createArray('a','b','c'), '-')"), 'a-b-c');
  assert.equal(evaluate("startsWith('Contoso', 'con')"), true, 'case-insensitive');
  assert.equal(evaluate("endsWith('Contoso', 'SO')"), true);
  assert.equal(evaluate("indexOf('abcABC', 'C')"), 2);
  assert.equal(evaluate("lastIndexOf('abcABC', 'c')"), 5);
  assert.equal(evaluate("indexOf(createArray('x','y'), 'y')"), 1);
  assert.equal(evaluate("substring('abcdef', 1, 3)"), 'bcd');
  assert.throws(() => evaluate("substring('abc', 2, 5)"), /out of range/);
  assert.equal(evaluate("padLeft('7', 3, '0')"), '007');
  assert.equal(evaluate("base64ToString(base64('hello'))"), 'hello');
  assert.equal(evaluate("int('42')"), 42);
  assert.equal(evaluate("bool('True')"), true);
  assert.equal(evaluate('add(2, mul(3, 4))'), 14);
  assert.equal(evaluate('div(7, 2)'), 3);
  assert.equal(evaluate('mod(7, 2)'), 1);
  assert.equal(evaluate('max(createArray(4, 9, 2))'), 9);
  assert.equal(evaluate('min(4, 9, 2)'), 2);
  assert.deepEqual(evaluate('range(5, 3)'), [5, 6, 7]);
  assert.equal(evaluate("greater('b', 'a')"), true);
  assert.equal(evaluate('lessOrEquals(3, 3)'), true);
  assert.equal(evaluate("coalesce(null(), null(), 'x')"), 'x');
  assert.deepEqual(evaluate("items(createObject('b', 2, 'a', 1))"), [{ key: 'a', value: 1 }, { key: 'b', value: 2 }]);
  assert.deepEqual(evaluate("intersection(createArray(1,2,3), createArray(2,3,4))"), [2, 3]);
  assert.deepEqual(evaluate('array(5)'), [5]);
});

test('uniqueString is a deterministic 13-character lowercase value', () => {
  const value = evaluate('uniqueString(resourceGroup().id)');
  assert.match(value, /^[a-z2-7]{13}$/);
  assert.equal(value, evaluate("uniqueString('/subscriptions/s/resourceGroups/g')"));
  assert.notEqual(value, evaluate("uniqueString('/subscriptions/s/resourceGroups/other')"));
});

test('lambda functions map, filter, reduce, sort and toObject', () => {
  const list = { __variables: { apps: [{ name: 'api', replicas: 3 }, { name: 'web', replicas: 1 }, { name: 'job', replicas: 2 }] } };
  assert.deepEqual(evaluate("map(variables('apps'), lambda('a', lambdaVariables('a').name))", list), ['api', 'web', 'job']);
  assert.deepEqual(evaluate("filter(variables('apps'), lambda('a', greater(lambdaVariables('a').replicas, 1)))", list).map(app => app.name), ['api', 'job']);
  assert.equal(evaluate("reduce(variables('apps'), 0, lambda('sum', 'a', add(lambdaVariables('sum'), lambdaVariables('a').replicas)))", list), 6);
  assert.deepEqual(evaluate("map(sort(variables('apps'), lambda('x', 'y', less(lambdaVariables('x').replicas, lambdaVariables('y').replicas))), lambda('a', lambdaVariables('a').name))", list), ['web', 'job', 'api']);
  assert.deepEqual(evaluate("toObject(variables('apps'), lambda('a', lambdaVariables('a').name), lambda('a', lambdaVariables('a').replicas))", list), { api: 3, web: 1, job: 2 });
  assert.throws(() => evaluate("lambdaVariables('missing')"), /not defined/);
});

test('scope functions return resourceGroup, subscription and tenant objects', () => {
  assert.deepEqual(evaluate('resourceGroup()'), { id: '/subscriptions/s/resourceGroups/g', name: 'g', type: 'Microsoft.Resources/resourceGroups', location: 'westus2', properties: { provisioningState: 'Succeeded' } });
  assert.equal(evaluate('subscription().id'), '/subscriptions/s');
  assert.equal(evaluate('tenant().tenantId'), localIdentity.tenantId);
});

test('a deployment expands variable and property copy loops and uses the new functions', async t => {
  const store = new ResourceStore(), arm = createArmServer({ store });
  await new Promise(done => arm.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => arm.close(done)));
  const base = `http://127.0.0.1:${arm.address().port}`, group = `/subscriptions/${localIdentity.subscriptionId}/resourceGroups/loops`;
  const call = async (method, path, body) => { const r = await fetch(`${base}${path}`, { method, body: body && JSON.stringify(body),
    headers: { authorization: `Bearer ${localIdentity.accessToken}`, 'content-type': 'application/json' } }); return { status: r.status, body: await r.json().catch(() => null) }; };
  await call('PUT', `${group}?api-version=2021-04-01`, { location: 'westus2' });
  const template = {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    parameters: { prefixes: { type: 'array', defaultValue: ['10.70.1.0/24', '10.70.2.0/24', '10.70.3.0/24'] } },
    variables: {
      suffix: '[uniqueString(resourceGroup().id)]',
      copy: [{ name: 'subnetNames', count: "[length(parameters('prefixes'))]", input: "[format('snet-{0}', copyIndex('subnetNames'))]" }],
    },
    resources: [{ type: 'Microsoft.Network/virtualNetworks', apiVersion: '2024-05-01', name: "[format('vnet-{0}', variables('suffix'))]", location: '[resourceGroup().location]',
      properties: { addressSpace: { addressPrefixes: ['10.70.0.0/16'] },
        copy: [{ name: 'subnets', count: "[length(parameters('prefixes'))]",
          input: { name: "[variables('subnetNames')[copyIndex('subnets')]]", properties: { addressPrefix: "[parameters('prefixes')[copyIndex('subnets')]]" } } }] } }],
    outputs: {
      names: { type: 'string', value: "[join(map(parameters('prefixes'), lambda('p', first(split(lambdaVariables('p'), '/')))), ',')]" },
      vnet: { type: 'string', value: "[format('vnet-{0}', variables('suffix'))]" },
    },
  };
  const deployed = await call('PUT', `${group}/providers/Microsoft.Resources/deployments/loops?api-version=2021-04-01`, { properties: { mode: 'Incremental', template } });
  assert.ok(deployed.status < 300, JSON.stringify(deployed.body));
  const outputs = deployed.body.properties.outputs;
  assert.equal(outputs.names.value, '10.70.1.0,10.70.2.0,10.70.3.0');
  const vnet = await call('GET', `${group}/providers/Microsoft.Network/virtualNetworks/${outputs.vnet.value}?api-version=2024-05-01`);
  assert.equal(vnet.status, 200);
  assert.deepEqual(vnet.body.properties.subnets.map(subnet => [subnet.name, subnet.properties.addressPrefix]),
    [['snet-0', '10.70.1.0/24'], ['snet-1', '10.70.2.0/24'], ['snet-2', '10.70.3.0/24']]);
});

test('listKeys returns the result of the provider listKeys route', () => {
  const subscription = '00000000-0000-0000-0000-000000000000', store = new ResourceStore();
  store.putResourceGroup(subscription, 'g', { location: 'westus2' });
  const base = { subscriptionId: subscription, resourceGroupName: 'g' };
  const storageRoute = { ...base, providerNamespace: 'Microsoft.Storage', typePath: 'storageAccounts/stlistkeys01' };
  store.putResource({ ...storageRoute, apiVersion: '2023-05-01', capability: capabilityForResourceType('Microsoft.Storage/storageAccounts'),
    body: { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} } });
  const namespaceRoute = { ...base, providerNamespace: 'Microsoft.ServiceBus', typePath: 'namespaces/sblistkeys01' };
  store.putResource({ ...namespaceRoute, apiVersion: '2022-10-01-preview', capability: capabilityForResourceType('Microsoft.ServiceBus/namespaces'),
    body: { location: 'westus2', sku: { name: 'Standard' }, properties: {} } });

  const storage = store.getResource(storageRoute), namespace = store.getResource(namespaceRoute);
  const fromRoute = store.listStorageAccountKeys(storageRoute);
  assert.equal(evaluate(`listKeys('${storage.id}', '2023-05-01').keys[0].value`), fromRoute.keys[0].value);
  assert.equal(evaluate(`listKeys('${storage.id.toUpperCase()}', '2023-05-01').keys[1].value`), fromRoute.keys[1].value, 'the ID is case-insensitive');
  assert.deepEqual(evaluate(`listKeys('${storage.id}', '2023-05-01')`).keys.map(key => [key.keyName, key.permissions]), [['key1', 'FULL'], ['key2', 'FULL']]);

  const rule = `${namespace.id}/AuthorizationRules/RootManageSharedAccessKey`;
  assert.deepEqual(evaluate(`listKeys('${rule}', '2022-10-01-preview')`), store.listServiceBusNamespaceKeys(namespaceRoute, 'RootManageSharedAccessKey'));
  assert.equal(evaluate(`listKeys('${rule}', '2022-10-01-preview').primaryConnectionString`).startsWith('Endpoint=sb://sblistkeys01.servicebus.windows.net/;'), true);
});

test('messaging rule listKeys matches the template result at each scope', async () => {
  const store = new ResourceStore(), send = createReplayTransport({ store }), location = 'northeurope';
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/providers';
  await send('PUT', group + '?api-version=2022-09-01', { location });
  for (const [provider, entity] of [['EventHub', ''], ['ServiceBus', '/queues/orders'], ['ServiceBus', '/topics/orders']]) {
    const namespace = group + '/providers/Microsoft.' + provider + '/namespaces/access01';
    const parent = namespace + entity, rules = parent + '/authorizationRules', rule = rules + '/report-consumer';
    const call = (method, path, body) => send(method, path + '?api-version=2024-01-01', body);
    const put = rights => call('PUT', rule, { properties: { rights } });
    await call('PUT', namespace, { location, sku: { name: 'Standard', tier: 'Standard' } });
    if (entity) {
      for (let read = 0; read < 5; read++) {
        if ((await call('GET', namespace)).body.properties.provisioningState === 'Succeeded') break;
      }
      assert.equal((await call('PUT', parent, { properties: {} })).status, 200);
    } else {
      const root = rules + '/RootManageSharedAccessKey', id = root.toLowerCase();
      assert.deepEqual((await call('GET', root)).body.properties.rights, ['Listen', 'Manage', 'Send']);
      const keys = (await call('POST', root + '/listKeys')).body;
      assert.equal(keys.keyName, 'RootManageSharedAccessKey');
      assert.deepEqual(evaluate(`listKeys('${root}', '2024-01-01')`), keys);
      store.resources.delete(id); // Older namespaces had no stored root rule.
      assert.deepEqual((await call('POST', root + '/listKeys')).body, keys);
      assert.equal((await call('DELETE', root)).status, 204);
      assert.equal((await call('POST', root + '/listKeys')).status, 404);
      await call('PUT', root, { properties: { rights: ['Listen', 'Manage', 'Send'] } });
      assert.deepEqual((await call('POST', root + '/listKeys')).body, keys);
      assert.equal((await call('DELETE', root)).status, 200);
      assert.equal((await call('POST', root + '/listKeys')).status, 404);
    }
    assert.equal((await put(['Listen'])).status, 200);
    assert.equal((await put(['Manage'])).status, 400);
    assert.deepEqual((await call('GET', rule)).body.properties.rights, ['Listen']);
    assert.ok((await call('GET', rules)).body.value.some(item => item.name === 'report-consumer'));
    const keys = (await call('POST', rule + '/listKeys')).body;
    assert.ok(keys.primaryKey);
    assert.deepEqual(evaluate(`listKeys('${rule}', '2024-01-01')`), keys);
    if (entity) {
      assert.match(keys.primaryConnectionString, /;EntityPath=orders$/);
      assert.notEqual(keys.primaryKey, evaluate(`listKeys('${namespace}/AuthorizationRules/report-consumer', '2024-01-01').primaryKey`));
    }
    await call('DELETE', rule);
    assert.equal((await call('GET', rule)).status, 404);
    await put(['Send']);
    await call('DELETE', parent);
    assert.equal((await call('POST', rule + '/listKeys')).status, 404);
    assert.equal((await put(['Listen'])).status, 404);
  }
});
