import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { createReplayTransport, operationPath } from './arm-replay-transport.mjs';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

// These checks read the emulator's own diagnostics, which Azure bodies leave out by default.
process.env.GLOBALSTACK_ARM_DIAGNOSTICS = 'include';

const subscriptionPath = '/subscriptions/00000000-0000-0000-0000-000000000000';

function httpJson(port, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined || body === null ? undefined : JSON.stringify(body);
    const req = request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        authorization: 'Bearer globalstack-local-token',
        'content-type': 'application/json',
        ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        text += chunk;
      });
      res.on('end', () => {
        let parsed = text;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          // keep text
        }
        resolve({ status: res.statusCode, body: parsed, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function withServer(fn, options = {}) {
  const server = createArmServer({ persist: false, ...options });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    return await fn(port);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('storage account child lifecycle requires parent and supports create/get/list/delete', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-life?api-version=2021-04-01`, { location: 'eastus' });

    const childBeforeParent = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-life/providers/Microsoft.Storage/storageAccounts/lifestore/blobServices/default/containers/raw?api-version=2023-01-01`,
      { properties: { publicAccess: 'None' } },
    );
    assert.equal(childBeforeParent.status, 404);
    assert.equal(childBeforeParent.body.error.code, 'ParentResourceNotFound');

    const parent = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-life/providers/Microsoft.Storage/storageAccounts/lifestore?api-version=2023-01-01`,
      { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: { allowBlobPublicAccess: false } },
    );
    assert.equal(parent.status, 202);

    const childBeforeParentReady = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-life/providers/Microsoft.Storage/storageAccounts/lifestore/blobServices/default/containers/raw?api-version=2023-01-01`,
      { properties: { publicAccess: 'None' } },
    );
    assert.equal(childBeforeParentReady.status, 409);
    assert.equal(childBeforeParentReady.body.error.code, 'StorageAccountIsNotProvisioned');

    const parentReads = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      parentReads.push(await httpJson(
        port,
        'GET',
        `${subscriptionPath}/resourceGroups/rg-life/providers/Microsoft.Storage/storageAccounts/lifestore?api-version=2023-01-01`,
      ));
    }
    assert.equal(parentReads.at(-1).body.properties.provisioningState, 'Succeeded');

    const child = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-life/providers/Microsoft.Storage/storageAccounts/lifestore/blobServices/default/containers/raw?api-version=2023-01-01`,
      { properties: { publicAccess: 'None' } },
    );
    assert.equal(child.status, 201);
    assert.equal(child.body.type, 'Microsoft.Storage/storageAccounts/blobServices/containers');

    const idempotent = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-life/providers/Microsoft.Storage/storageAccounts/lifestore/blobServices/default/containers/raw?api-version=2023-01-01`,
      { properties: { publicAccess: 'None', metadata: { owner: 'tests' } } },
    );
    assert.equal(idempotent.status, 200);
    assert.equal(idempotent.body.properties.metadata.owner, 'tests');

    const get = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-life/providers/Microsoft.Storage/storageAccounts/lifestore/blobServices/default/containers/raw?api-version=2023-01-01`,
    );
    assert.equal(get.status, 200);
    assert.equal(get.body.name, 'raw');

    const list = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-life/providers/Microsoft.Storage/storageAccounts/lifestore/blobServices/default/containers?api-version=2023-01-01`,
    );
    assert.equal(list.status, 200);
    assert.equal(list.body.value.length, 1);
    assert.equal(list.body.value[0].name, 'raw');

    const del = await httpJson(
      port,
      'DELETE',
      `${subscriptionPath}/resourceGroups/rg-life/providers/Microsoft.Storage/storageAccounts/lifestore/blobServices/default/containers/raw?api-version=2023-01-01`,
    );
    assert.equal(del.status, 200);

    const getAfterDelete = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-life/providers/Microsoft.Storage/storageAccounts/lifestore/blobServices/default/containers/raw?api-version=2023-01-01`,
    );
    assert.equal(getAfterDelete.status, 404);
    assert.equal(getAfterDelete.body.error.code, 'ContainerNotFound');
  });
});

test('storage child resources normalize generic Ansible resource path shape', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-storage-ansible?api-version=2021-04-01`, { location: 'eastus' });
    await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-storage-ansible/providers/Microsoft.Storage/storageAccounts/ansiblestore?api-version=2023-01-01`,
      { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: { supportsHttpsTrafficOnly: true } },
    );
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await httpJson(
        port,
        'GET',
        `${subscriptionPath}/resourceGroups/rg-storage-ansible/providers/Microsoft.Storage/storageAccounts/ansiblestore?api-version=2023-01-01`,
      );
    }

    const children = [
      {
        label: 'blob container',
        requestTypePath: 'storageAccounts/blobServices/containers/ansiblestore/default/raw',
        canonicalTypePath: 'storageAccounts/ansiblestore/blobServices/default/containers/raw',
        expectedType: 'Microsoft.Storage/storageAccounts/blobServices/containers',
        body: { properties: { publicAccess: 'None' } },
      },
      {
        label: 'queue',
        requestTypePath: 'storageAccounts/queueServices/queues/ansiblestore/default/jobs',
        canonicalTypePath: 'storageAccounts/ansiblestore/queueServices/default/queues/jobs',
        expectedType: 'Microsoft.Storage/storageAccounts/queueServices/queues',
        body: { properties: {} },
      },
      {
        label: 'file share',
        requestTypePath: 'storageAccounts/fileServices/shares/ansiblestore/default/files',
        canonicalTypePath: 'storageAccounts/ansiblestore/fileServices/default/shares/files',
        expectedType: 'Microsoft.Storage/storageAccounts/fileServices/shares',
        body: { properties: { shareQuota: 16 } },
      },
      {
        label: 'table',
        requestTypePath: 'storageAccounts/tableServices/tables/ansiblestore/default/ledger',
        canonicalTypePath: 'storageAccounts/ansiblestore/tableServices/default/tables/ledger',
        expectedType: 'Microsoft.Storage/storageAccounts/tableServices/tables',
        body: { properties: {} },
      },
    ];

    for (const child of children) {
      const put = await httpJson(
        port,
        'PUT',
        `${subscriptionPath}/resourceGroups/rg-storage-ansible/providers/Microsoft.Storage/${child.requestTypePath}?api-version=2023-01-01`,
        child.body,
      );
      assert.equal([200, 201].includes(put.status), true, child.label);
      assert.equal(put.body.id.endsWith(`/Microsoft.Storage/${child.canonicalTypePath}`), true, child.label);
      assert.equal(put.body.type, child.expectedType, child.label);

      const get = await httpJson(
        port,
        'GET',
        `${subscriptionPath}/resourceGroups/rg-storage-ansible/providers/Microsoft.Storage/${child.canonicalTypePath}?api-version=2023-01-01`,
      );
      assert.equal(get.status, 200, child.label);
      assert.equal(get.body.type, child.expectedType, child.label);
    }
  });
});

test('event hubs namespace lifecycle supports child list and delete', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-events?api-version=2021-04-01`, { location: 'eastus' });
    const ns = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-events/providers/Microsoft.EventHub/namespaces/lifehub?api-version=2024-01-01`,
      { location: 'eastus', sku: { name: 'Standard', tier: 'Standard', capacity: 1 }, properties: {} },
    );
    assert.equal(ns.status, 201);

    const hub = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-events/providers/Microsoft.EventHub/namespaces/lifehub/eventhubs/telemetry?api-version=2024-01-01`,
      { properties: { partitionCount: 2, messageRetentionInDays: 1 } },
    );
    assert.equal(hub.status, 200);

    const list = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-events/providers/Microsoft.EventHub/namespaces/lifehub/eventhubs?api-version=2024-01-01`,
    );
    assert.equal(list.status, 200);
    assert.equal(list.body.value.length, 1);

    const del = await httpJson(
      port,
      'DELETE',
      `${subscriptionPath}/resourceGroups/rg-events/providers/Microsoft.EventHub/namespaces/lifehub/eventhubs/telemetry?api-version=2024-01-01`,
    );
    assert.equal(del.status, 200);
    const listAfterDelete = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-events/providers/Microsoft.EventHub/namespaces/lifehub/eventhubs?api-version=2024-01-01`,
    );
    assert.equal(listAfterDelete.status, 200);
    assert.equal(listAfterDelete.body.value.length, 0);
  });
});

test('event hubs child resources normalize generic Ansible resource path shape', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-events-ansible?api-version=2021-04-01`, { location: 'eastus' });
    await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-events-ansible/providers/Microsoft.EventHub/namespaces/ansiblehub?api-version=2024-01-01`,
      { location: 'eastus', sku: { name: 'Standard', tier: 'Standard', capacity: 1 }, properties: {} },
    );

    const hub = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-events-ansible/providers/Microsoft.EventHub/namespaces/eventhubs/ansiblehub/telemetry?api-version=2024-01-01`,
      { properties: { partitionCount: 2, messageRetentionInDays: 1 } },
    );
    assert.equal(hub.status, 200);
    assert.equal(hub.body.id.endsWith('/Microsoft.EventHub/namespaces/ansiblehub/eventhubs/telemetry'), true);
    assert.equal(hub.body.type, 'Microsoft.EventHub/namespaces/eventhubs');

    const get = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-events-ansible/providers/Microsoft.EventHub/namespaces/ansiblehub/eventhubs/telemetry?api-version=2024-01-01`,
    );
    assert.equal(get.status, 200);
    assert.equal(get.body.name, 'telemetry');
  });
});

test('load balancer minimal lifecycle matches Azure empty-collection normalization', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-lb?api-version=2021-04-01`, { location: 'eastus' });

    const minimal = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-lb/providers/Microsoft.Network/loadBalancers/life-min-lb?api-version=2023-09-01`,
      { location: 'eastus', properties: {} },
    );
    assert.equal(minimal.status, 201);
    assert.equal(minimal.body.sku.name, 'Basic');
    assert.equal(minimal.body.sku.tier, 'Regional');
    assert.deepEqual(minimal.body.properties.frontendIPConfigurations, []);
    assert.deepEqual(minimal.body.properties.backendAddressPools, []);
    assert.deepEqual(minimal.body.properties.loadBalancingRules, []);
    assert.deepEqual(minimal.body.properties.probes, []);
    assert.equal(minimal.body.properties.provisioningState, 'Succeeded');

    const deleted = await httpJson(
      port,
      'DELETE',
      `${subscriptionPath}/resourceGroups/rg-lb/providers/Microsoft.Network/loadBalancers/life-min-lb?api-version=2023-09-01`,
    );
    assert.equal(deleted.status, 200);
  });
});

test('load balancer accepts empty loadBalancingRules with populated frontend backend and probe collections', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-lb-rules?api-version=2021-04-01`, { location: 'eastus' });

    const publicIp = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-lb-rules/providers/Microsoft.Network/publicIPAddresses/lb-pip?api-version=2023-09-01`,
      { location: 'eastus', sku: { name: 'Standard' }, properties: { publicIPAllocationMethod: 'Static' } },
    );
    assert.equal(publicIp.status, 201);

    const lb = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-lb-rules/providers/Microsoft.Network/loadBalancers/life-rules-lb?api-version=2023-09-01`,
      {
        location: 'eastus',
        sku: { name: 'Standard' },
        properties: {
          frontendIPConfigurations: [
            { name: 'frontend', properties: { publicIPAddress: { id: publicIp.body.id } } },
          ],
          backendAddressPools: [{ name: 'backend', properties: {} }],
          probes: [{ name: 'tcpProbe', properties: { protocol: 'Tcp', port: 80, intervalInSeconds: 5, numberOfProbes: 2 } }],
          loadBalancingRules: [],
        },
      },
    );
    assert.equal(lb.status, 201);
    assert.equal(lb.body.sku.name, 'Standard');
    assert.equal(lb.body.sku.tier, 'Regional');
    assert.deepEqual(lb.body.properties.loadBalancingRules, []);
    assert.equal(lb.body.properties.frontendIPConfigurations.length, 1);
    assert.equal(lb.body.properties.backendAddressPools.length, 1);
    assert.equal(lb.body.properties.probes.length, 1);
  });
});

test('service bus namespace listKeys supports encoded authorization rule names', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-sb?api-version=2021-04-01`, { location: 'eastus' });

    const namespace = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-sb/providers/Microsoft.ServiceBus/namespaces/lifesb?api-version=2021-11-01`,
      { location: 'eastus', sku: { name: 'Standard', tier: 'Standard' }, properties: {} },
    );
    assert.equal(namespace.status, 201);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await httpJson(
        port,
        'GET',
        `${subscriptionPath}/resourceGroups/rg-sb/providers/Microsoft.ServiceBus/namespaces/lifesb?api-version=2021-11-01`,
      );
    }

    const authRule = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-sb/providers/Microsoft.ServiceBus/namespaces/lifesb/AuthorizationRules/RootManageSharedAccessKey?api-version=2021-11-01`,
      { properties: { rights: ['Listen', 'Send', 'Manage'] } },
    );
    // Azure creates this rule with the namespace, so the PUT updates it.
    assert.equal(authRule.status, 200);

    const keys = await httpJson(
      port,
      'POST',
      `${subscriptionPath}/resourceGroups/rg-sb/providers/Microsoft.ServiceBus/namespaces/lifesb/AuthorizationRules/lifesb%2FRootManageSharedAccessKey/listKeys?api-version=2021-11-01`,
    );
    assert.equal(keys.status, 200);
    assert.equal(keys.body.keyName, 'RootManageSharedAccessKey');
    assert.match(keys.body.primaryConnectionString, /^Endpoint=sb:\/\/lifesb\.servicebus\.windows\.net\/;SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=/);
    assert.ok(keys.body.primaryKey);
    assert.ok(keys.body.secondaryKey);
  });
});

test('Service Bus subscription rules survive reload and follow their subscription', async () => {
  const store = new ResourceStore(), replay = createReplayTransport({ store });
  const call = (method, id, properties) => replay(method, id + '?api-version=2021-11-01', properties && { properties });
  store.putResourceGroup(store.subscriptionId, 'demo', { location: 'eastus' });
  const ns = subscriptionPath + '/resourceGroups/demo/providers/Microsoft.ServiceBus/namespaces/ordersbus';
  const topic = ns + '/topics/orders', sub = topic + '/subscriptions/audit', rules = sub + '/rules';
  const rule = rules + '/region', initial = rules + '/$Default';
  const sql = { filterType: 'SqlFilter', sqlFilter: { sqlExpression: '1=1' } };
  await replay('PUT', ns + '?api-version=2021-11-01', { location: 'eastus', sku: { name: 'Standard' } });
  await call('PUT', topic, {});
  assert.equal((await call('PUT', rule, sql)).status, 404);
  await call('PUT', sub, {});
  assert.deepEqual((await call('GET', rules)).body.value.map(r => r.name), ['$Default']);
  const old = serializeState(store);
  old.resources = old.resources.filter(r => r.value.id !== initial);
  restoreState(store, old);
  const defaults = (await call('GET', initial)).body.properties;
  assert.equal(defaults.filterType, 'SqlFilter');
  assert.equal(defaults.sqlFilter.sqlExpression, '1=1');
  assert.equal((await call('DELETE', initial)).status, 200);
  restoreState(store, serializeState(store));
  assert.deepEqual((await call('GET', rules)).body.value, []);
  const correlationFilter = { correlationId: 'c1', label: 'order', properties: { region: 'eu' } };
  const properties = { filterType: 'CorrelationFilter', correlationFilter, action: { sqlExpression: 'SET seen = 1' } };
  const created = await call('PUT', rule, properties);
  assert.equal(created.status, 200);
  assert.equal(created.body.type, 'Microsoft.ServiceBus/namespaces/topics/subscriptions/rules');
  assert.deepEqual(created.body.properties.correlationFilter, correlationFilter);
  assert.deepEqual(created.body.properties.action, properties.action);
  for (const bad of [{ filterType: 'Other' }, { correlationFilter: { properties: { region: 1 } } },
    { correlationFilter: { label: false } }, { action: [] }, { ...sql, sqlFilter: { sqlExpression: 1 } }]) {
    assert.equal((await call('PUT', rule, { ...properties, ...bad })).status, 400);
  }
  assert.deepEqual((await call('GET', rule)).body, created.body);
  assert.equal((await call('PUT', rule, sql)).status, 200);
  const [updated] = (await call('GET', rules)).body.value;
  assert.deepEqual(updated.properties.sqlFilter, sql.sqlFilter);
  assert.equal(updated.properties.correlationFilter, undefined);
  assert.equal(updated.properties.action, undefined);
  await call('DELETE', sub);
  assert.equal((await call('GET', rules)).status, 404);
  assert.equal((await call('GET', rule)).status, 404);
});

test('service bus child resources normalize generic Ansible resource path shape', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-sb-ansible?api-version=2021-04-01`, { location: 'eastus' });
    await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-sb-ansible/providers/Microsoft.ServiceBus/namespaces/ansiblesb?api-version=2021-11-01`,
      { location: 'eastus', sku: { name: 'Standard', tier: 'Standard' } },
    );

    const topic = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-sb-ansible/providers/Microsoft.ServiceBus/namespaces/topics/ansiblesb/claims?api-version=2021-11-01`,
      { properties: { maxSizeInMegabytes: 1024 } },
    );
    assert.equal(topic.status, 200);
    assert.equal(topic.body.id.endsWith('/Microsoft.ServiceBus/namespaces/ansiblesb/topics/claims'), true);
    assert.equal(topic.body.type, 'Microsoft.ServiceBus/namespaces/topics');

    const subscription = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-sb-ansible/providers/Microsoft.ServiceBus/namespaces/topics/subscriptions/ansiblesb/claims/audit?api-version=2021-11-01`,
      { properties: { maxDeliveryCount: 10 } },
    );
    assert.equal(subscription.status, 200);
    assert.equal(subscription.body.id.endsWith('/Microsoft.ServiceBus/namespaces/ansiblesb/topics/claims/subscriptions/audit'), true);
    assert.equal(subscription.body.type, 'Microsoft.ServiceBus/namespaces/topics/subscriptions');

    const get = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-sb-ansible/providers/Microsoft.ServiceBus/namespaces/ansiblesb/topics/claims?api-version=2021-11-01`,
    );
    assert.equal(get.status, 200);
    assert.equal(get.body.name, 'claims');
  });
});

test('operational insights workspace sharedKeys action returns deterministic keys', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-law?api-version=2021-04-01`, { location: 'eastus' });

    const workspace = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-law/providers/Microsoft.OperationalInsights/workspaces/law-ops?api-version=2022-10-01`,
      {
        location: 'eastus',
        properties: {
          sku: { name: 'PerGB2018' },
          retentionInDays: 30,
        },
      },
    );
    assert.equal(workspace.status, 201);
    assert.match(workspace.body.customerId, /^[0-9a-f-]{36}$/i);

    const keys = await httpJson(
      port,
      'POST',
      `${subscriptionPath}/resourceGroups/rg-law/providers/Microsoft.OperationalInsights/workspaces/law-ops/sharedKeys?api-version=2022-10-01`,
    );
    assert.equal(keys.status, 200);
    assert.ok(keys.body.primarySharedKey);
    assert.ok(keys.body.secondarySharedKey);
    assert.notEqual(keys.body.primarySharedKey, keys.body.secondarySharedKey);
  });
});

test('an invalid PATCH leaves provisioning untouched and a failed resource is reported', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store });
  const group = subscriptionPath + '/resourceGroups/cache', location = 'eastus';
  const path = group + '/providers/Microsoft.Cache/redis/orders?api-version=2023-08-01';
  const route = { subscriptionId: subscriptionPath.split('/').at(-1), resourceGroupName: 'cache' };
  await call('PUT', group + '?api-version=2021-04-01', { location });
  const sku = { name: 'Premium', family: 'P', capacity: 1 };
  const created = await call('PUT', path, { location, properties: { sku } });
  const record = () => store.resources.get(created.body.id.toLowerCase());
  const creating = structuredClone(record());
  assert.equal(creating.properties.provisioningState, 'Creating');
  for (const body of [{ toJSON: () => null }, [], { properties: false }, { tags: [] }, { properties: { sku: false } }]) {
    assert.equal((await call('PATCH', path, body)).status, 400);
    assert.deepEqual(record(), creating);
  }
  store.holdProvisioning({ ...route, providerNamespace: 'Microsoft.Cache', typePath: 'redis/orders' },
    { state: 'Creating', until: Date.now() - 1, terminalStatus: 'Failed', error: { code: 'Failed', message: 'Failed' } });
  assert.equal((await call('GET', path)).body.properties.provisioningState, 'Failed');
  const failed = structuredClone(record());
  const rejected = await call('PATCH', path, { tags: { team: 'ops' } });
  assert.equal(rejected.status, 409);
  assert.match(rejected.body.error.message, /provisioning failed/i);
  assert.deepEqual(record().properties, failed.properties);
  assert.deepEqual(record().tags, failed.tags);
});

test('a vault PATCH with a wrong type is refused while it is provisioning and after', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), location = 'eastus';
  const group = subscriptionPath + '/resourceGroups/early', id = group + '/providers/Microsoft.KeyVault/vaults/earlyvault';
  await call('PUT', group + '?api-version=2021-04-01', { location });
  const path = id + '?api-version=2023-07-01';
  await call('PUT', path, { location, properties: { tenantId: crypto.randomUUID(), sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  for (const settled of [false, true]) {
    if (settled) for (let i = 0; i < 3; i++) await call('GET', path);
    const before = structuredClone(store.resources.get(id.toLowerCase()));
    assert.equal(before.properties.provisioningState === 'Succeeded', settled);
    for (const properties of [{ accessPolicies: false }, { sku: { name: { toString: 1 } } }, { sku: { name: ['premium'] } }]) {
      assert.equal((await call('PATCH', path, { properties })).status, 400);
      assert.deepEqual(store.resources.get(id.toLowerCase()), before);
    }
  }
});

test('a refused storage or registry PATCH changes nothing, null included', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), location = 'eastus';
  const group = subscriptionPath + '/resourceGroups/refused';
  await call('PUT', group + '?api-version=2021-04-01', { location });
  const storage = await call('PUT', group + '/providers/Microsoft.Storage/storageAccounts/refused?api-version=2023-05-01',
    { location, kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: { allowSharedKeyAccess: false } });
  const registry = await call('PUT', group + '/providers/Microsoft.ContainerRegistry/registries/refused?api-version=2023-07-01',
    { location, sku: { name: 'Premium' }, properties: { policies: { retentionPolicy: { status: 'enabled', days: 7 } } } });
  for (const [id, version, bodies] of [
    [`${group}/providers/Microsoft.Storage/storageAccounts/refused`, '2023-05-01', [{ sku: { name: 42 } }, { properties: { allowSharedKeyAccess: null } }]],
    [`${group}/providers/Microsoft.ContainerRegistry/registries/refused`, '2023-07-01', [{ sku: { name: 42 } }, { properties: { policies: null } }]],
  ]) {
    const record = () => store.resources.get(id.toLowerCase());
    assert.ok(record(), JSON.stringify([storage.body, registry.body]));
    const before = structuredClone(record());
    for (const body of bodies) {
      assert.ok((await call('PATCH', id + '?api-version=' + version, body)).status >= 400);
      assert.deepEqual(record(), before);
    }
  }
});

test('vault PATCH merges nested properties but replaces arrays and tags', async () => {
  const call = createReplayTransport(), group = subscriptionPath + '/resourceGroups/network', location = 'eastus';
  const path = group + '/providers/Microsoft.KeyVault/vaults/corevault?api-version=2023-07-01';
  await call('PUT', group + '?api-version=2021-04-01', { location });
  const networkAcls = { defaultAction: 'Deny', bypass: 'None', ipRules: [{ value: '192.0.2.1' }] };
  const properties = { tenantId: crypto.randomUUID(), sku: { family: 'A', name: 'standard' }, accessPolicies: [], networkAcls };
  await call('PUT', path, { location, properties, tags: { old: 'yes' } });
  await call('GET', path);
  await call('GET', path);
  const tags = { team: 'ops' };
  const change = { bypass: 'AzureServices', ipRules: [] };
  const updated = await call('PATCH', path, { tags, properties: { networkAcls: change } });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.tags, tags);
  assert.deepEqual(updated.body.properties.networkAcls, { ...networkAcls, ...change });
  for (const networkAcls of [{ bypass: null }, null]) {
    const retained = await call('PATCH', path, { properties: { networkAcls } });
    assert.equal(retained.status, 200);
    assert.deepEqual(retained.body.tags, tags);
    assert.deepEqual(retained.body.properties.networkAcls, updated.body.properties.networkAcls);
  }
  for (const [body, code] of [
    [{ toJSON: () => null }, 'InvalidResource'], [[], 'InvalidRequestContent'], [{ properties: false }, 'InvalidRequestContent'],
  ]) {
    const rejected = await call('PATCH', path, body);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error.code, code);
  }
  assert.equal((await call('PATCH', path, { properties: null, tags: { team: 'net' } })).status, 400);
  for (const key of ['unsupported', '']) assert.equal((await call('PATCH', path, { [key]: null, tags: { team: 'net' } })).status, 400);
  const { tenantId } = updated.body.properties, policy = { tenantId, objectId: tenantId, permissions: { keys: ['get'] } };
  const granted = await call('PATCH', path, { properties: { accessPolicies: [{ ...policy, applicationId: null, permissions: { ...policy.permissions, secrets: null } }] } });
  assert.deepEqual(granted.body.properties.accessPolicies, [policy]);
  for (const properties of [{ accessPolicies: { bad: null } }, { sku: { name: { bad: null } } }]) {
    assert.equal((await call('PATCH', path, { properties, tags: { team: 'net' } })).status, 400);
  }
  assert.deepEqual((await call('GET', path)).body.tags, tags);
  const plain = path.replace('corevault', 'plainvault');
  const { networkAcls: _omitted, ...bare } = properties;
  await call('PUT', plain, { location, properties: { ...bare, tenantId: crypto.randomUUID() } });
  for (let i = 0; i < 3; i++) await call('GET', plain);
  const absent = await call('PATCH', plain, { properties: { networkAcls: { bypass: null } } });
  assert.equal(absent.status, 200);
  assert.ok(!Object.hasOwn(absent.body.properties, 'networkAcls'));
});

test('identity PATCH accepts the stored location and replaces tags', async () => {
  const call = createReplayTransport(), group = `${subscriptionPath}/resourceGroups/rg-mi`;
  const path = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-life?api-version=2023-01-31`;
  await call('PUT', group + '?api-version=2021-04-01', { location: 'eastus' });
  await call('PUT', path, { location: 'eastus', tags: { old: '1' } });
  const updated = await call('PATCH', path, { location: 'eastus', tags: { owner: 'ops' } });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.tags, { owner: 'ops' });
  assert.equal((await call('PATCH', path, { location: 'westus', tags: {} })).status, 501);
  assert.deepEqual((await call('GET', path)).body, updated.body);
});

test('endpoint, topic and vault PATCH replace tags and retain omitted properties', async () => {
  const call = createReplayTransport(), group = `${subscriptionPath}/resourceGroups/rg-update`;
  const base = `${group}/providers`, location = 'eastus', tags = { team: 'core' };
  const profile = `${base}/Microsoft.Cdn/profiles/frontdoor`;
  await call('PUT', group + '?api-version=2021-04-01', { location });
  await call('PUT', profile + '?api-version=2023-05-01', { location, sku: { name: 'Standard_AzureFrontDoor' }, properties: {} });
  const vault = { tenantId: '00000000-0000-0000-0000-000000000000', sku: { family: 'A', name: 'standard' }, accessPolicies: [] };
  for (const [path, initial, patch, change] of [
    [`${profile}/afdEndpoints/edgeapp?api-version=2023-05-01`, { enabledState: 'Enabled' }, { tags }, { enabledState: 'Disabled' }],
    [`${base}/Microsoft.EventGrid/topics/coretopic?api-version=2022-06-15`, { inputSchema: 'EventGridSchema' },
      { properties: {}, tags }, { publicNetworkAccess: 'Disabled', disableLocalAuth: true }],
    [`${base}/Microsoft.KeyVault/vaults/corevault?api-version=2023-07-01`, { ...vault, softDeleteRetentionInDays: 7 },
      { properties: { ...vault, enableRbacAuthorization: true, enabledForDeployment: true }, tags }, { enablePurgeProtection: true }],
  ]) {
    assert.equal((await call('PATCH', path, patch)).status, 404);
    assert.equal((await call('GET', path)).status, 404);
    await call('PUT', path, { location, properties: initial, tags: { old: 'yes' } });
    await call('GET', path);
    assert.equal((await call('PATCH', path, patch)).status, 200);
    const updated = await call('PATCH', path, { properties: change });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body.tags, tags);
    for (const [key, value] of Object.entries({ ...initial, ...patch.properties, ...change })) assert.deepEqual(updated.body.properties[key], value);
    assert.equal((await call('PATCH', path, { tags: {}, properties: { unsupported: true } })).status, 501);
    if (initial.enabledState) assert.equal((await call('PATCH', path, { tags: {}, properties: { enabledState: null } })).status, 501);
    if (initial.tenantId) assert.equal((await call('PATCH', path, { tags: {}, properties: { enablePurgeProtection: false } })).status, 400);
    const stored = (await call('GET', path)).body;
    assert.deepEqual(stored.tags, tags);
    assert.deepEqual(stored.properties, updated.body.properties);
    if (initial.inputSchema) {
      const deleted = await call('DELETE', path);
      assert.equal(deleted.status, 202);
      assert.equal(deleted.body, null);
    }
  }
});

test('registry PATCH changes SKU and settings and rejects an invalid SKU atomically', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), group = `${subscriptionPath}/resourceGroups/rg-acr`;
  const path = `${group}/providers/Microsoft.ContainerRegistry/registries/images?api-version=2023-07-01`;
  await call('PUT', group + '?api-version=2021-04-01', { location: 'eastus' });
  const sku = { name: 'Basic', tier: 'Basic' };
  await call('PUT', path, { location: 'eastus', sku });
  const properties = { adminUserEnabled: true, publicNetworkAccess: 'Disabled' };
  const same = await call('PATCH', path, { sku: { name: 'Basic' }, properties, tags: { owner: 'ops' } });
  assert.equal(same.status, 200);
  assert.deepEqual(same.body.sku, sku);
  const updated = await call('PATCH', path, { sku: { name: 'Standard' }, properties: null });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.sku.name, 'Standard');
  assert.equal(updated.body.tags.owner, 'ops');
  assert.equal(updated.body.properties.adminUserEnabled, true);
  assert.equal(updated.body.properties.publicNetworkAccess, 'Disabled');
  assert.equal((await call('PATCH', path, { sku: { name: 'Other' }, tags: {} })).status, 501);
  assert.equal((await call('PATCH', path, { sku: { name: 'Premium', tier: 'Basic' } })).status, 501);
  assert.deepEqual((await call('GET', path)).body, updated.body);
  const ipRules = [{ action: 'Allow', value: '203.0.113.24' }];
  const patch = networkRuleSet => call('PATCH', path, { properties: { networkRuleSet } });
  assert.equal((await patch({ ipRules })).status, 400);
  assert.deepEqual((await call('GET', path)).body, updated.body);
  const tiered = await call('PATCH', path, { sku: { name: 'Premium', tier: 'Premium' } });
  assert.equal(tiered.status, 200);
  assert.deepEqual(tiered.body.sku, { name: 'Premium', tier: 'Premium' });
  assert.deepEqual(tiered.body.properties.networkRuleSet, { defaultAction: 'Allow', ipRules: [] });
  assert.equal((await patch({ defaultAction: 'Allow', ipRules })).status, 200);
  const denied = await patch({ defaultAction: 'Deny' });
  assert.deepEqual(denied.body.properties.networkRuleSet, { defaultAction: 'Deny', ipRules });
  assert.equal((await patch({ ipRules: [{ action: 'Allow', value: '203.0.113.0/33' }] })).status, 400);
  assert.deepEqual((await call('GET', path)).body, denied.body);
  const put = properties => call('PUT', path, { location: 'eastus', sku: tiered.body.sku, properties });
  const networkRuleSet = { defaultAction: 'Allow', ipRules: [{ action: 'Allow', value: '203.0.113.0/24' }] };
  assert.equal((await put({ networkRuleSet })).status, 200);
  assert.deepEqual((await put({})).body.properties.networkRuleSet, networkRuleSet);
  const stored = store.resources.get(tiered.body.id.toLowerCase()).properties;
  delete stored.networkRuleSet;
  assert.equal((await call('GET', path)).body.properties.networkRuleSet, undefined);
  assert.deepEqual((await put({})).body.properties.networkRuleSet, tiered.body.properties.networkRuleSet);
  assert.equal((await call('PATCH', path, { sku })).status, 200);
});

test('registry data endpoints follow the resulting SKU and ignore supplied host names', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), group = `${subscriptionPath}/resourceGroups/rg-acr`;
  const path = `${group}/providers/Microsoft.ContainerRegistry/registries/MyImages?api-version=2023-07-01`;
  await call('PUT', group + '?api-version=2021-04-01', { location: 'eastus' });
  const put = (properties, name = 'Premium') => call('PUT', path, { location: 'eastus', sku: { name }, properties });
  const enabled = { dataEndpointEnabled: true }, supplied = { dataEndpointHostNames: ['ignored'] };
  const check = ({ body }, expected) => {
    assert.equal(body.properties.dataEndpointEnabled, expected);
    assert.deepEqual(body.properties.dataEndpointHostNames, expected ? ['myimages.eastus.data.azurecr.io'] : []);
  };
  const created = await put(supplied, 'Basic');
  check(created, false);
  const stored = store.resources.get(created.body.id.toLowerCase()).properties;
  delete stored.dataEndpointEnabled;
  delete stored.dataEndpointHostNames;
  check(await call('GET', path), false);
  assert.equal((await put(enabled, 'Basic')).status, 400);
  assert.equal((await call('PATCH', path, { properties: enabled })).status, 400);
  assert.equal((await put({ dataEndpointEnabled: null })).status, 400);
  assert.equal((await call('PATCH', path, { properties: { dataEndpointEnabled: 'true' } })).status, 400);
  check(await call('PATCH', path, { sku: { name: 'Premium' }, properties: { ...enabled, ...supplied } }), true);
  const before = await call('GET', path);
  check(before, true);
  const sku = { name: 'Standard' };
  assert.equal((await call('PATCH', path, { sku, tags: { changed: 'yes' } })).status, 400);
  assert.deepEqual((await call('GET', path)).body, before.body);
  assert.equal((await put({}, 'Standard')).status, 400);
  check(await call('PATCH', path, { sku, properties: { dataEndpointEnabled: false } }), false);
  check(await put({ ...enabled, ...supplied }), true);
  assert.equal(store.resources.get(created.body.id.toLowerCase()).properties.dataEndpointHostNames, undefined);
  check(await call('PATCH', path, { properties: { dataEndpointEnabled: false } }), false);
  check(await call('PATCH', path, { properties: enabled }), true);
  check(await put({}), true);
  const pull = async anonymousPullEnabled => call('PATCH', path, { properties: { anonymousPullEnabled } });
  assert.equal(before.body.properties.anonymousPullEnabled, false);
  assert.equal((await pull(true)).body.properties.anonymousPullEnabled, true);
  assert.equal((await pull('true')).status, 400);
  assert.equal((await call('PATCH', path, { sku: { name: 'Basic' }, properties: { dataEndpointEnabled: false } })).status, 400);
  assert.equal((await call('GET', path)).body.properties.anonymousPullEnabled, true);
  assert.equal((await pull(false)).body.properties.anonymousPullEnabled, false);
  assert.equal((await put({ dataEndpointEnabled: false, anonymousPullEnabled: true }, 'Basic')).status, 400);
  assert.equal((await put({ dataEndpointEnabled: false, anonymousPullEnabled: true }, 'Standard')).status, 200);
  assert.equal((await put({}, 'Standard')).body.properties.anonymousPullEnabled, true);
  const odd = path.replace('MyImages', 'OddImages');
  await call('PUT', odd, { location: { toString: 'eastus' }, sku: { name: 'Premium' }, properties: enabled });
  assert.ok((await call('GET', odd)).status < 500);
  const policy = `${subscriptionPath}/providers/Microsoft.Authorization/policyDefinitions/denyEndpoints`, version = '?api-version=2023-04-01';
  const policyRule = { if: { field: 'Microsoft.ContainerRegistry/registries/dataEndpointEnabled', equals: true }, then: { effect: 'deny' } };
  assert.equal((await call('PUT', policy + version, { properties: { mode: 'All', policyRule } })).status, 201);
  assert.equal((await call('PUT', `${group}/providers/Microsoft.Authorization/policyAssignments/denyEndpoints${version}`, { properties: { policyDefinitionId: policy } })).status, 201);
  assert.equal((await put({ ...enabled, ...supplied, anonymousPullEnabled: false })).status, 403);
  assert.equal((await call('PATCH', path, { properties: enabled })).status, 403);
});

test('user-assigned identity reads include deterministic principal, client, and tenant ids', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-mi?api-version=2021-04-01`, { location: 'eastus' });

    const created = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-mi/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-life?api-version=2023-01-31`,
      { location: 'eastus' },
    );
    assert.equal(created.status, 201);
    assert.equal(created.body.type, 'Microsoft.ManagedIdentity/userAssignedIdentities');
    assert.ok(created.body.properties.principalId);
    assert.ok(created.body.properties.clientId);
    assert.equal(created.body.properties.tenantId, '00000000-0000-0000-0000-000000000000');

    const fetched = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-mi/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-life?api-version=2023-01-31`,
    );
    assert.equal(fetched.status, 200);
    assert.equal(fetched.body.properties.principalId, created.body.properties.principalId);
    assert.equal(fetched.body.properties.clientId, created.body.properties.clientId);
    assert.equal(fetched.body.properties.tenantId, created.body.properties.tenantId);
  });
});

test('virtual network peering supports create, get, list, and delete', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-net?api-version=2021-04-01`, { location: 'eastus' });

    const eastVnet = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-east?api-version=2023-09-01`,
      { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.50.0.0/16'] } } },
    );
    assert.equal(eastVnet.status, 201);

    const westVnet = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-west?api-version=2023-09-01`,
      { location: 'westus2', properties: { addressSpace: { addressPrefixes: ['10.51.0.0/16'] } } },
    );
    assert.equal(westVnet.status, 201);

    const peering = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-east/virtualNetworkPeerings/peer-east-to-west?api-version=2023-09-01`,
      {
        properties: {
          remoteVirtualNetwork: { id: westVnet.body.id },
          allowVirtualNetworkAccess: true,
          allowForwardedTraffic: true,
        },
      },
    );
    assert.equal(peering.status, 201);
    assert.equal(peering.body.type, 'Microsoft.Network/virtualNetworks/virtualNetworkPeerings');
    assert.equal(peering.body.properties.remoteVirtualNetwork.id, westVnet.body.id);
    assert.equal(peering.body.properties.peeringState, 'Initiated');
    assert.equal(peering.body.properties.provisioningState, 'Succeeded');

    const get = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-east/virtualNetworkPeerings/peer-east-to-west?api-version=2023-09-01`,
    );
    assert.equal(get.status, 200);
    assert.equal(get.body.name, 'peer-east-to-west');

    const list = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-east/virtualNetworkPeerings?api-version=2023-09-01`,
    );
    assert.equal(list.status, 200);
    assert.equal(list.body.value.length, 1);
    assert.equal(list.body.value[0].name, 'peer-east-to-west');

    const del = await httpJson(
      port,
      'DELETE',
      `${subscriptionPath}/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-east/virtualNetworkPeerings/peer-east-to-west?api-version=2023-09-01`,
    );
    assert.equal(del.status, 200);

    const getAfterDelete = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-net/providers/Microsoft.Network/virtualNetworks/vnet-east/virtualNetworkPeerings/peer-east-to-west?api-version=2023-09-01`,
    );
    assert.equal(getAfterDelete.status, 404);
  });
});

test('activity log alert lifecycle supports create/get/list/delete', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-alerts?api-version=2021-04-01`, { location: 'eastus' });

    const invalid = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-alerts/providers/Microsoft.Insights/activityLogAlerts/ops-alert?api-version=2020-10-01`,
      {
        location: 'global',
        properties: {
          enabled: true,
        },
      },
    );
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'BadRequest');

    const actionGroup = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-alerts/providers/Microsoft.Insights/actionGroups/ops-group?api-version=2023-01-01`,
      {
        location: 'global',
        properties: {
          groupShortName: 'opsgrp',
          enabled: true,
        },
      },
    );
    assert.equal(actionGroup.status, 201);

    const alert = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-alerts/providers/Microsoft.Insights/activityLogAlerts/ops-alert?api-version=2020-10-01`,
      {
        location: 'global',
        properties: {
          enabled: true,
          scopes: [`${subscriptionPath}/resourceGroups/rg-alerts`],
          condition: {
            allOf: [
              {
                field: 'category',
                equals: 'Administrative',
              },
            ],
          },
          actions: {
            actionGroups: [
              {
                actionGroupId: actionGroup.body.id,
              },
            ],
          },
        },
      },
    );
    assert.equal(alert.status, 201);
    assert.equal(alert.body.type, 'Microsoft.Insights/activityLogAlerts');

    const get = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-alerts/providers/Microsoft.Insights/activityLogAlerts/ops-alert?api-version=2020-10-01`,
    );
    assert.equal(get.status, 200);
    assert.equal(get.body.name, 'ops-alert');
    assert.equal(get.body.properties.condition.allOf[0].field, 'category');

    const list = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-alerts/providers/Microsoft.Insights/activityLogAlerts?api-version=2020-10-01`,
    );
    assert.equal(list.status, 200);
    assert.equal(list.body.value.length, 1);
    assert.equal(list.body.value[0].name, 'ops-alert');

    const del = await httpJson(
      port,
      'DELETE',
      `${subscriptionPath}/resourceGroups/rg-alerts/providers/Microsoft.Insights/activityLogAlerts/ops-alert?api-version=2020-10-01`,
    );
    assert.equal(del.status, 200);

    const getAfterDelete = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-alerts/providers/Microsoft.Insights/activityLogAlerts/ops-alert?api-version=2020-10-01`,
    );
    assert.equal(getAfterDelete.status, 404);
    assert.equal(getAfterDelete.body.error.code, 'ResourceNotFound');
  });
});

test('virtual network create with inline subnets materializes child subnet resources', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-vnet?api-version=2021-04-01`, { location: 'eastus' });

    const create = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-vnet/providers/Microsoft.Network/virtualNetworks/vnet-inline?api-version=2023-09-01`,
      {
        location: 'eastus',
        properties: {
          addressSpace: {
            addressPrefixes: ['10.44.0.0/16'],
          },
          subnets: [
            {
              name: 'snet-east',
              properties: {
                addressPrefix: '10.44.1.0/24',
              },
            },
            {
              name: 'snet-west',
              properties: {
                addressPrefix: '10.44.2.0/24',
              },
            },
          ],
        },
      },
    );
    assert.equal(create.status, 201);

    const subnetGet = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-vnet/providers/Microsoft.Network/virtualNetworks/vnet-inline/subnets/snet-east?api-version=2023-09-01`,
    );
    assert.equal(subnetGet.status, 200);
    assert.equal(subnetGet.body.type, 'Microsoft.Network/virtualNetworks/subnets');
    assert.equal(subnetGet.body.name, 'snet-east');
    assert.equal(subnetGet.body.properties.addressPrefix, '10.44.1.0/24');

    const subnetList = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-vnet/providers/Microsoft.Network/virtualNetworks/vnet-inline/subnets?api-version=2023-09-01`,
    );
    assert.equal(subnetList.status, 200);
    assert.equal(subnetList.body.value.length, 2);
  });
});

test('application gateway accepts provider-style top-level v2 payloads', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-appgw?api-version=2021-04-01`, { location: 'eastus' });

    const gateway = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-appgw/providers/Microsoft.Network/applicationGateways/agw-life?api-version=2023-09-01`,
      {
        location: 'eastus',
        sku: { name: 'Standard_v2', tier: 'Standard_v2', capacity: 1 },
        gatewayIPConfigurations: [{
          name: 'appGatewayIpConfig',
          subnet: {
            id: `${subscriptionPath}/resourceGroups/rg-appgw/providers/Microsoft.Network/virtualNetworks/vnet-life/subnets/agw-snet`,
          },
        }],
        frontendIPConfigurations: [{
          name: 'internalFrontend',
          subnet: {
            id: `${subscriptionPath}/resourceGroups/rg-appgw/providers/Microsoft.Network/virtualNetworks/vnet-life/subnets/agw-snet`,
          },
          privateIPAddress: '10.10.1.10',
          privateIPAllocationMethod: 'Static',
        }],
        frontendPorts: [{ name: 'httpPort', port: 80 }],
        backendAddressPools: [{ name: 'backend' }],
        backendHttpSettingsCollection: [{
          name: 'httpSettings',
          port: 80,
          protocol: 'Http',
          cookieBasedAffinity: 'Disabled',
        }],
        httpListeners: [{
          name: 'httpListener',
          frontendIPConfiguration: {
            id: `${subscriptionPath}/resourceGroups/rg-appgw/providers/Microsoft.Network/applicationGateways/agw-life/frontendIPConfigurations/internalFrontend`,
          },
          frontendPort: {
            id: `${subscriptionPath}/resourceGroups/rg-appgw/providers/Microsoft.Network/applicationGateways/agw-life/frontendPorts/httpPort`,
          },
          protocol: 'Http',
        }],
        requestRoutingRules: [{
          name: 'defaultRule',
          ruleType: 'Basic',
          httpListener: {
            id: `${subscriptionPath}/resourceGroups/rg-appgw/providers/Microsoft.Network/applicationGateways/agw-life/httpListeners/httpListener`,
          },
          backendAddressPool: {
            id: `${subscriptionPath}/resourceGroups/rg-appgw/providers/Microsoft.Network/applicationGateways/agw-life/backendAddressPools/backend`,
          },
          backendHttpSettings: {
            id: `${subscriptionPath}/resourceGroups/rg-appgw/providers/Microsoft.Network/applicationGateways/agw-life/backendHttpSettingsCollection/httpSettings`,
          },
        }],
      },
    );
    assert.equal(gateway.status, 201);
    assert.equal(gateway.body.sku.name, 'Standard_v2');
    assert.equal(gateway.body.properties.frontendIPConfigurations.length, 1);

    const get = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-appgw/providers/Microsoft.Network/applicationGateways/agw-life?api-version=2023-09-01`,
    );
    assert.equal(get.status, 200);
    assert.equal(get.body.properties.operationalState, 'Running');
    assert.equal(get.body.properties.requestRoutingRules.length, 1);
  });
});

test('public IP lifecycle supports dns label metadata and application gateway references', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-pip?api-version=2021-04-01`, { location: 'eastus' });

    const publicIp = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-pip/providers/Microsoft.Network/publicIPAddresses/pip-life?api-version=2023-09-01`,
      {
        location: 'eastus',
        sku: { name: 'Standard' },
        properties: {
          publicIPAllocationMethod: 'Static',
          publicIPAddressVersion: 'IPv4',
          dnsSettings: {
            domainNameLabel: 'pip-life',
          },
        },
      },
    );
    assert.equal(publicIp.status, 201);
    assert.equal(publicIp.body.type, 'Microsoft.Network/publicIPAddresses');
    assert.equal(publicIp.body.name, 'pip-life');
    assert.match(publicIp.body.properties.ipAddress, /^20\./);
    assert.equal(publicIp.body.properties.dnsSettings.fqdn, 'pip-life.eastus.cloudapp.azure.com');

    const get = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-pip/providers/Microsoft.Network/publicIPAddresses/pip-life?api-version=2023-09-01`,
    );
    assert.equal(get.status, 200);
    assert.equal(get.body.properties.publicIPAllocationMethod, 'Static');

    const gateway = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-pip/providers/Microsoft.Network/applicationGateways/agw-public-life?api-version=2023-09-01`,
      {
        location: 'eastus',
        sku: { name: 'Standard_v2', tier: 'Standard_v2', capacity: 1 },
        gatewayIPConfigurations: [{
          name: 'appGatewayIpConfig',
          subnet: {
            id: `${subscriptionPath}/resourceGroups/rg-pip/providers/Microsoft.Network/virtualNetworks/vnet-life/subnets/agw-snet`,
          },
        }],
        frontendIPConfigurations: [{
          name: 'publicFrontend',
          publicIPAddress: {
            id: `${subscriptionPath}/resourceGroups/rg-pip/providers/Microsoft.Network/publicIPAddresses/pip-life`,
          },
        }],
        frontendPorts: [{ name: 'httpPort', port: 80 }],
        backendAddressPools: [{ name: 'backend' }],
        backendHttpSettingsCollection: [{
          name: 'httpSettings',
          port: 80,
          protocol: 'Http',
          cookieBasedAffinity: 'Disabled',
        }],
        httpListeners: [{
          name: 'httpListener',
          frontendIPConfiguration: {
            id: `${subscriptionPath}/resourceGroups/rg-pip/providers/Microsoft.Network/applicationGateways/agw-public-life/frontendIPConfigurations/publicFrontend`,
          },
          frontendPort: {
            id: `${subscriptionPath}/resourceGroups/rg-pip/providers/Microsoft.Network/applicationGateways/agw-public-life/frontendPorts/httpPort`,
          },
          protocol: 'Http',
        }],
        requestRoutingRules: [{
          name: 'defaultRule',
          ruleType: 'Basic',
          httpListener: {
            id: `${subscriptionPath}/resourceGroups/rg-pip/providers/Microsoft.Network/applicationGateways/agw-public-life/httpListeners/httpListener`,
          },
          backendAddressPool: {
            id: `${subscriptionPath}/resourceGroups/rg-pip/providers/Microsoft.Network/applicationGateways/agw-public-life/backendAddressPools/backend`,
          },
          backendHttpSettings: {
            id: `${subscriptionPath}/resourceGroups/rg-pip/providers/Microsoft.Network/applicationGateways/agw-public-life/backendHttpSettingsCollection/httpSettings`,
          },
        }],
      },
    );
    assert.equal(gateway.status, 201);
    assert.equal(gateway.body.properties.frontendIPConfigurations[0].publicIPAddress.id, `${subscriptionPath}/resourceGroups/rg-pip/providers/Microsoft.Network/publicIPAddresses/pip-life`);
  });
});

test('scoped diagnostic settings PUT persists scope without server error', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-diag?api-version=2021-04-01`, { location: 'eastus' });

    const topic = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-diag/providers/Microsoft.EventGrid/topics/lifetopic?api-version=2022-06-15`,
      { location: 'eastus', properties: { inputSchema: 'EventGridSchema' } },
    );
    assert.equal(topic.status, 201);

    const put = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-diag/providers/Microsoft.EventGrid/topics/lifetopic/providers/Microsoft.Insights/diagnosticSettings/default?api-version=2021-05-01-preview`,
      {
        properties: {
          workspaceId: '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-diag/providers/Microsoft.OperationalInsights/workspaces/law-diag',
          logs: [{ category: 'AllLogs', enabled: true }],
          metrics: [{ category: 'AllMetrics', enabled: true }],
        },
      },
    );
    assert.equal(put.status, 200);
    assert.equal(
      put.body.properties.scope,
      '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-diag/providers/Microsoft.EventGrid/topics/lifetopic',
    );

    const get = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-diag/providers/Microsoft.EventGrid/topics/lifetopic/providers/Microsoft.Insights/diagnosticSettings/default?api-version=2021-05-01-preview`,
    );
    assert.equal(get.status, 200);
    assert.equal(get.body.properties.logs[0].category, 'AllLogs');
  });
});

test('scoped diagnostic settings allow the same name on different resource scopes', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-diag-names?api-version=2021-04-01`, { location: 'eastus' });

    for (const topicName of ['topic-a', 'topic-b']) {
      const topic = await httpJson(
        port,
        'PUT',
        `${subscriptionPath}/resourceGroups/rg-diag-names/providers/Microsoft.EventGrid/topics/${topicName}?api-version=2022-06-15`,
        { location: 'eastus', properties: { inputSchema: 'EventGridSchema' } },
      );
      assert.equal(topic.status, 201);
    }

    for (const topicName of ['topic-a', 'topic-b']) {
      const put = await httpJson(
        port,
        'PUT',
        `${subscriptionPath}/resourceGroups/rg-diag-names/providers/Microsoft.EventGrid/topics/${topicName}/providers/Microsoft.Insights/diagnosticSettings/toLogAnalytics?api-version=2021-05-01-preview`,
        {
          properties: {
            workspaceId: '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-diag-names/providers/Microsoft.OperationalInsights/workspaces/law-diag',
            logs: [{ category: 'AllLogs', enabled: true }],
          },
        },
      );
      assert.equal(put.status, 200);
      assert.equal(
        put.body.properties.scope,
        `/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-diag-names/providers/Microsoft.EventGrid/topics/${topicName}`,
      );
    }

    const getTopicB = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-diag-names/providers/Microsoft.EventGrid/topics/topic-b/providers/Microsoft.Insights/diagnosticSettings/toLogAnalytics?api-version=2021-05-01-preview`,
    );
    assert.equal(getTopicB.status, 200);
    assert.equal(
      getTopicB.body.id,
      '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-diag-names/providers/Microsoft.EventGrid/topics/topic-b/providers/Microsoft.Insights/diagnosticSettings/toLogAnalytics',
    );
  });
});

test('storage account ListServiceSas returns an Azure-shaped token', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-sas?api-version=2021-04-01`, { location: 'eastus' });
    const storage = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-sas/providers/Microsoft.Storage/storageAccounts/lifesas?api-version=2023-01-01`,
      { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2' },
    );
    assert.equal(storage.status, 202);
    const sas = await httpJson(
      port,
      'POST',
      `${subscriptionPath}/resourceGroups/rg-sas/providers/Microsoft.Storage/storageAccounts/lifesas/ListServiceSas?api-version=2023-01-01`,
      {
        signedProtocol: 'https',
        signedStart: '2024-01-01T00:00:00Z',
        signedExpiry: '2099-01-01T00:00:00Z',
        signedResource: 'b',
        signedPermission: 'r',
        canonicalizedResource: '/blob/lifesas/deployments/functionapp.zip',
        rsct: 'application/zip',
      },
    );
    assert.equal(sas.status, 200);
    assert.match(sas.body.serviceSasToken, /(?:^|&)sig=/);
    assert.match(sas.body.serviceSasToken, /(?:^|&)sp=r(?:&|$)/);
    assert.match(sas.body.serviceSasToken, /(?:^|&)sr=b(?:&|$)/);
  });
});

test('system-assigned identities materialize principalId and tenantId on resource reads', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-identity?api-version=2021-04-01`, { location: 'eastus' });
    const apim = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-identity/providers/Microsoft.ApiManagement/service/apim-identity?api-version=2022-08-01`,
      {
        location: 'eastus',
        sku: { name: 'Developer', capacity: 1 },
        identity: { type: 'SystemAssigned' },
        properties: {
          publisherEmail: 'admin@example.com',
          publisherName: 'Identity Test',
        },
      },
    );
    assert.equal(apim.status, 201);
    assert.equal(apim.body.identity.type, 'SystemAssigned');
    assert.match(apim.body.identity.principalId, /^[0-9a-f-]{36}$/);
    assert.equal(apim.body.identity.tenantId, '00000000-0000-0000-0000-000000000000');
  });
});

test('deleted API services survive reload until purge or recreation', async () => {
  const store = new ResourceStore(), replay = createReplayTransport({ store });
  const call = (method, id, body) => replay(method, id + '?api-version=2022-08-01', body);
  store.putResourceGroup(store.subscriptionId, 'demo', { location: 'eastus' });
  const id = subscriptionPath + '/resourceGroups/demo/providers/Microsoft.ApiManagement/service/orders';
  const deleted = subscriptionPath + '/providers/Microsoft.ApiManagement/locations/eastus/deletedServices/orders';
  const create = () => call('PUT', id, { location: 'eastus', sku: { name: 'Developer', capacity: 1 },
    properties: { publisherName: 'Orders', publisherEmail: 'orders@example.com' } });
  await create();
  assert.equal((await call('DELETE', id)).status, 200);
  restoreState(store, serializeState(store));
  const record = (await call('GET', deleted)).body;
  assert.equal(record.name, 'orders');
  assert.equal(record.properties.location, 'eastus');
  assert.equal(record.properties.serviceId, id);
  assert.equal(Date.parse(record.properties.scheduledPurgeDate) - Date.parse(record.properties.deletionDate), 48 * 3600000);
  const purge = await call('DELETE', deleted);
  assert.equal(purge.status, 202);
  assert.equal(purge.headers['retry-after'], '0');
  const poll = await replay('GET', operationPath(purge.headers.location));
  assert.equal(poll.status, 200);
  assert.equal(poll.body.status, 'Succeeded');
  assert.equal((await call('GET', deleted)).status, 404);
  await create();
  await call('DELETE', id);
  assert.equal((await call('GET', deleted)).status, 200);
  assert.equal((await create()).status, 201);
  assert.equal((await call('GET', deleted)).status, 404);
  assert.equal((await call('DELETE', subscriptionPath + '/resourceGroups/demo')).status, 202);
  assert.equal((await call('GET', deleted)).body.properties.serviceId, id);
  assert.equal((await call('DELETE', deleted)).status, 202);
  assert.equal((await call('GET', deleted)).status, 404);
});

test('api management product api route returns association type with linked api details', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-apim-contract?api-version=2021-04-01`, { location: 'eastus' });

    const service = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-apim-contract/providers/Microsoft.ApiManagement/service/apim-contract?api-version=2022-08-01`,
      {
        location: 'eastus',
        sku: { name: 'Developer', capacity: 1 },
        properties: {
          publisherEmail: 'admin@example.com',
          publisherName: 'Contract Test',
        },
      },
    );
    assert.equal(service.status, 201);

    const api = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-apim-contract/providers/Microsoft.ApiManagement/service/apim-contract/apis/partner-api?api-version=2022-08-01`,
      {
        properties: {
          displayName: 'Partner API',
          path: 'partner',
          protocols: ['https'],
          serviceUrl: 'https://example.internal/api',
          subscriptionRequired: false,
        },
      },
    );
    assert.equal(api.status, 201);
    const path = api.body.id + '?api-version=2022-08-01';
    const current = (await httpJson(port, 'GET', path)).body.properties;
    assert.equal(current.apiRevision, '1');
    assert.equal(current.isCurrent, true);
    const other = path.replace('partner-api', 'other-api');
    await httpJson(port, 'PUT', other, { properties: { path: 'other', displayName: 'Other', apiRevision: '2', isCurrent: false } });
    const revision = (await httpJson(port, 'GET', other)).body.properties;
    assert.equal(revision.apiRevision, '2');
    assert.equal(revision.isCurrent, false);

    const product = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-apim-contract/providers/Microsoft.ApiManagement/service/apim-contract/products/partner-product?api-version=2022-08-01`,
      {
        properties: {
          displayName: 'Partner Product',
          subscriptionRequired: false,
          state: 'published',
        },
      },
    );
    assert.equal(product.status, 201);

    const productApi = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-apim-contract/providers/Microsoft.ApiManagement/service/apim-contract/products/partner-product/apis/partner-api?api-version=2022-08-01`,
      {},
    );
    assert.equal(productApi.status, 201);
    assert.equal(
      productApi.body.id,
      `${subscriptionPath}/resourceGroups/rg-apim-contract/providers/Microsoft.ApiManagement/service/apim-contract/apis/partner-api`,
    );
    assert.equal(productApi.body.type, 'Microsoft.ApiManagement/service/apis');
    assert.equal(productApi.body.name, 'partner-api');
    assert.equal(productApi.body.apiRevision, '1');
    assert.equal(productApi.body.displayName, 'Partner API');
    assert.equal(productApi.body.path, 'partner');
    assert.equal(productApi.body.isCurrent, true);
    assert.equal(productApi.body.properties.displayName, 'Partner API');
    assert.equal(productApi.body.properties.path, 'partner');

    const get = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-apim-contract/providers/Microsoft.ApiManagement/service/apim-contract/products/partner-product/apis/partner-api?api-version=2022-08-01`,
    );
    assert.equal(get.status, 200);
    assert.equal(
      get.body.id,
      `${subscriptionPath}/resourceGroups/rg-apim-contract/providers/Microsoft.ApiManagement/service/apim-contract/apis/partner-api`,
    );
    assert.equal(get.body.type, 'Microsoft.ApiManagement/service/apis');
    assert.equal(get.body.name, 'partner-api');
    assert.equal(get.body.apiRevision, '1');
    assert.equal(get.body.displayName, 'Partner API');
    assert.equal(get.body.path, 'partner');
    assert.equal(get.body.isCurrent, true);
    assert.equal(get.body.properties.displayName, 'Partner API');
    assert.equal(get.body.properties.path, 'partner');

    const head = await httpJson(
      port,
      'HEAD',
      `${subscriptionPath}/resourceGroups/rg-apim-contract/providers/Microsoft.ApiManagement/service/apim-contract/products/partner-product/apis/partner-api?api-version=2022-08-01`,
    );
    assert.equal(head.status, 204);
    assert.equal(head.headers['content-length'], '0');

    const missingHead = await httpJson(
      port,
      'HEAD',
      `${subscriptionPath}/resourceGroups/rg-apim-contract/providers/Microsoft.ApiManagement/service/apim-contract/products/partner-product/apis/missing-api?api-version=2022-08-01`,
    );
    assert.equal(missingHead.status, 404);
    assert.equal(missingHead.headers['content-length'], '0');
    assert.equal(missingHead.body, null);
  });
});

test('scoped Event Grid event subscriptions can be created under a topic resource', async () => {
  await withServer(async (port) => {
    await httpJson(port, 'PUT', `${subscriptionPath}/resourceGroups/rg-egsub?api-version=2021-04-01`, { location: 'eastus' });
    const topic = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-egsub/providers/Microsoft.EventGrid/topics/lifetopic?api-version=2022-06-15`,
      { location: 'eastus', properties: { inputSchema: 'EventGridSchema' } },
    );
    assert.equal(topic.status, 201);

    const put = await httpJson(
      port,
      'PUT',
      `${subscriptionPath}/resourceGroups/rg-egsub/providers/Microsoft.EventGrid/topics/lifetopic/providers/Microsoft.EventGrid/eventSubscriptions/sub-audit?api-version=2022-06-15`,
      {
        properties: {
          destination: {
            endpointType: 'WebHook',
            properties: {
              endpointUrl: 'http://localhost:4770/example-webhook',
            },
          },
          eventDeliverySchema: 'EventGridSchema',
        },
      },
    );
    assert.equal(put.status, 201);
    assert.equal(put.body.properties.scope, '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-egsub/providers/Microsoft.EventGrid/topics/lifetopic');

    const get = await httpJson(
      port,
      'GET',
      `${subscriptionPath}/resourceGroups/rg-egsub/providers/Microsoft.EventGrid/topics/lifetopic/providers/Microsoft.EventGrid/eventSubscriptions/sub-audit?api-version=2022-06-15`,
    );
    assert.equal(get.status, 200);
    assert.equal(get.body.type, 'Microsoft.EventGrid/eventSubscriptions');
    assert.equal(get.body.name, 'sub-audit');
  });
});

test('deployment history deletion preserves resources and provides scoped completion polling', async () => {
  const store = new ResourceStore();
  const subscriptionId = subscriptionPath.split('/').at(-1);
  store.putResourceGroup(subscriptionId, 'kept-group', { location: 'eastus' });
  const root = `${subscriptionPath}/providers/Microsoft.Resources/deployments/history`;
  const scoped = `${subscriptionPath}/resourceGroups/kept-group/providers/Microsoft.Resources/deployments/history`;
  const query = '?api-version=2022-09-01';
  for (const resourceGroupName of [null, 'kept-group']) store.putDeployment({ subscriptionId, resourceGroupName, deploymentName: 'history', body: { properties: { provisioningState: 'Succeeded' } } });
  store.putDeployment({ subscriptionId, deploymentName: 'active', body: { properties: { provisioningState: 'Running' } } });
  await withServer(async port => {
    assert.equal((await httpJson(port, 'DELETE', `${root}/operations/unknown${query}`)).status, 501);
    assert.equal((await httpJson(port, 'GET', root + query)).status, 200);
    assert.equal((await httpJson(port, 'DELETE', root.replace('/history', '/active') + query)).status, 409);
    for (const path of [root, scoped]) {
      const deleted = await httpJson(port, 'DELETE', path + query);
      assert.equal(deleted.status, 202); assert.equal(deleted.body, null);
      const poll = new URL(deleted.headers.location);
      assert.equal((await httpJson(port, 'GET', poll.pathname + poll.search)).status, 204);
      assert.equal((await httpJson(port, 'GET', path + query)).status, 404);
      assert.equal((await httpJson(port, 'DELETE', path + query)).status, 204);
      assert.equal((await httpJson(port, 'GET', `${subscriptionPath}/resourceGroups/kept-group${query}`)).status, 200);
    }
    assert.equal((await httpJson(port, 'GET', `${subscriptionPath}/providers/Microsoft.Resources/operationResults/unknown${query}`)).status, 404);
  }, { store });
});

test('resource-group existence and inventory reflect actual scoped resources', async () => {
  await withServer(async port => {
    const group = `${subscriptionPath}/resourceGroups/inventory-primary`;
    const other = `${subscriptionPath}/resourceGroups/inventory-other`;
    const query = '?api-version=2021-04-01';
    assert.equal((await httpJson(port, 'HEAD', group + query)).status, 404);
    assert.equal((await httpJson(port, 'GET', `${group}/resources${query}`)).status, 404);
    for (const path of [group, other]) await httpJson(port, 'PUT', path + query, { location: 'eastus' });
    const exists = await httpJson(port, 'HEAD', group + query);
    assert.equal(exists.status, 204); assert.equal(exists.body, null);
    assert.deepEqual((await httpJson(port, 'GET', `${group}/resources${query}`)).body, { value: [] });
    const resource = `${group}/providers/Microsoft.Storage/storageAccounts/inventoryprimary`;
    await httpJson(port, 'PUT', `${resource}?api-version=2023-01-01`, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } });
    await httpJson(port, 'PUT', `${other}/providers/Microsoft.Storage/storageAccounts/inventoryother?api-version=2023-01-01`, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } });
    const listed = await httpJson(port, 'GET', `${group}/resources${query}`);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.value.map(item => item.id.toLowerCase()), [resource.toLowerCase()]);
    assert.equal('globalstack' in listed.body.value[0], false);
    assert.equal((await httpJson(port, 'GET', `${group}/resources${query}&$top=1`)).body.value.length, 1);
    assert.equal((await httpJson(port, 'GET', `${group}/resources${query}&$filter=${encodeURIComponent("name eq 'no-such-resource'")}`)).body.value.length, 0);
    assert.equal((await httpJson(port, 'GET', `${group}/resources${query}&$filter=${encodeURIComponent("tagName eq 'env'")}`)).status, 501);
    await httpJson(port, 'DELETE', group + query);
    assert.equal((await httpJson(port, 'HEAD', group + query)).status, 404);
    assert.equal((await httpJson(port, 'HEAD', other + query)).status, 204);
  });
});

test('resource-group fixes apply across names and configured subscriptions without cross-group changes', async t => {
  const originalSubscription = process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID;
  t.after(() => {
    if (originalSubscription === undefined) delete process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID;
    else process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID = originalSubscription;
  });
  await withServer(async port => {
    const subscriptions = [subscriptionPath, '/subscriptions/11111111-1111-1111-1111-111111111111'];
    const groups = [
      { subscription: subscriptions[0], name: 'accounting-production', location: 'eastus', tags: { owner: 'finance', obsolete: 'remove' } },
      { subscription: subscriptions[0], name: 'research-sandbox', location: 'westus2', tags: { owner: 'research' } },
      { subscription: subscriptions[1], name: 'accounting-production', location: 'canadacentral', tags: { owner: 'other-project' } },
    ];
    const url = group => `${group.subscription}/resourceGroups/${group.name}?api-version=2021-04-01`;
    const requestAs = (group, method, body) => {
      // Select the supported local subscription context; retain normal authentication.
      process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID = group.subscription.split('/').at(-1);
      return httpJson(port, method, url(group), body);
    };
    for (const group of groups) {
      const created = await requestAs(group, 'PUT', { location: group.location, tags: group.tags });
      assert.equal(created.status, 201);
      assert.equal('globalstack' in created.body, false);
    }
    assert.equal((await httpJson(port, 'PATCH', url(groups[0]), { tags: { owner: 'unauthorized' } })).status, 403);
    const patched = await requestAs(groups[0], 'PATCH', { tags: { owner: 'treasury' } });
    assert.equal(patched.status, 200);
    assert.deepEqual(patched.body.tags, { owner: 'treasury' });
    assert.equal('globalstack' in patched.body, false);
    assert.deepEqual((await requestAs(groups[0], 'PATCH', {})).body.tags, patched.body.tags);
    for (const [index, group] of groups.entries()) {
      const fetched = await requestAs(group, 'GET');
      assert.equal(fetched.body.location, group.location);
      assert.deepEqual(fetched.body.tags, index === 0 ? { owner: 'treasury' } : group.tags);
      assert.equal('globalstack' in fetched.body, false);
    }
    for (const subscription of subscriptions) {
      process.env.GLOBALSTACK_AZURE_SUBSCRIPTION_ID = subscription.split('/').at(-1);
      const listed = await httpJson(port, 'GET', `${subscription}/resourceGroups?api-version=2021-04-01`);
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.body.value.map(group => group.name).sort(), groups.filter(group => group.subscription === subscription).map(group => group.name).sort());
      assert.ok(listed.body.value.every(group => !('globalstack' in group)));
    }
  });
});

test('resource-group PATCH preserves omitted fields and exposes only Azure resource data', async () => {
  await withServer(async port => {
    const path = `${subscriptionPath}/resourceGroups/rg-patch-contract?api-version=2021-04-01`;
    const missing = await httpJson(port, 'PATCH', path, { tags: { revision: 'one' } });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'ResourceGroupNotFound');
    const created = await httpJson(port, 'PUT', path, { location: 'eastus', tags: { revision: 'one', retained: 'yes' } });
    assert.equal(created.status, 201); assert.equal('globalstack' in created.body, false);
    const changed = await httpJson(port, 'PATCH', path, { tags: { revision: 'external' } });
    assert.equal(changed.status, 200); assert.equal(changed.body.location, 'eastus');
    assert.deepEqual(changed.body.tags, { revision: 'external' });
    const unchanged = await httpJson(port, 'PATCH', path, {});
    assert.deepEqual(unchanged.body.tags, changed.body.tags);
    const fetched = await httpJson(port, 'GET', path);
    assert.equal(fetched.body.tags.revision, 'external'); assert.equal('globalstack' in fetched.body, false);
    const listed = await httpJson(port, 'GET', `${subscriptionPath}/resourceGroups?api-version=2021-04-01`);
    assert.equal(listed.body.value.find(group => group.name === 'rg-patch-contract').globalstack, undefined);
    await httpJson(port, 'DELETE', path);
    assert.equal((await httpJson(port, 'GET', path)).status, 404);
  });
});

test('Azure Monitor action group short names preserve the last valid value after rejected updates', async () => {
  await withServer(async port => {
    const group = `${subscriptionPath}/resourceGroups/rg-monitor`;
    await httpJson(port, 'PUT', group + '?api-version=2021-04-01', { location: 'eastus' });
    const path = group + '/providers/Microsoft.Insights/actionGroups/ops?api-version=2023-01-01';
    const put = groupShortName => httpJson(port, 'PUT', path, {
      location: 'global', properties: { enabled: false, groupShortName },
    });
    const read = async () => (await httpJson(port, 'GET', path)).body.properties.groupShortName;
    assert.equal((await put('abcdefghijkl')).status, 201);
    for (const [name, code] of [
      ['', 'GroupShortNameIsNullOrEmpty'],
      ['   ', 'GroupShortNameIsNullOrEmpty'],
      [null, 'BadRequest'],
      [undefined, 'BadRequest'],
      [[], 'BadRequest'],
      [{}, 'BadRequest'],
      [1234567890123, 'GroupShortNameIsTooLong'],
      ['abcdefghijklm', 'GroupShortNameIsTooLong'],
    ]) {
      const rejected = await put(name);
      assert.equal(rejected.status, 400);
      assert.equal(rejected.body.code, code);
      assert.equal(await read(), 'abcdefghijkl');
    }
    for (const [name, stored] of [[12, '12'], [false, 'false'], [1.25, '1.25'], [' a ', ' a ']]) {
      const updated = await put(name);
      assert.equal(updated.status, 200);
      assert.equal(updated.body.properties.groupShortName, stored);
      assert.equal(await read(), stored);
    }
  });
});

test('Azure Monitor action group short name validation handles lowercase paths and older API versions', async () => {
  await withServer(async port => {
    const group = `${subscriptionPath}/resourceGroups/rg-monitor-casing`;
    await httpJson(port, 'PUT', group + '?api-version=2021-04-01', { location: 'eastus' });
    const lower = group + '/providers/microsoft.insights/actiongroups/ops?api-version=2023-01-01';
    const created = await httpJson(port, 'PUT', lower, { location: 'global', properties: { enabled: false, groupShortName: 42 } });
    assert.equal(created.status, 201);
    assert.equal(created.body.properties.groupShortName, '42');
    const blank = await httpJson(port, 'PUT', lower, { location: 'global', properties: { enabled: false, groupShortName: '' } });
    assert.equal(blank.status, 400);
    assert.equal(blank.body.code, 'GroupShortNameIsNullOrEmpty');
    const older = group + '/providers/Microsoft.Insights/actionGroups/ops-old?api-version=2022-06-01';
    const olderBlank = await httpJson(port, 'PUT', older, { location: 'global', properties: { enabled: false, groupShortName: '' } });
    assert.equal(olderBlank.status, 400);
    assert.equal(olderBlank.body.code, 'BadRequest');
  });
});

test('Redis and managed cluster creates return provisioning resources and polling headers', async () => {
  const call = createReplayTransport(), group = `${subscriptionPath}/resourceGroups/rg-cache`;
  await call('PUT', group + '?api-version=2021-04-01', { location: 'eastus' });
  const path = group + '/providers/Microsoft.Cache/redis/orders?api-version=2023-08-01';
  const created = await call('PUT', path, { location: 'eastus', properties: {
    sku: { name: 'Premium', family: 'P', capacity: 1 },
  } });
  assert.equal(created.status, 201);
  assert.ok(created.headers['azure-asyncoperation']);
  assert.equal(created.body.properties.provisioningState, 'Creating');
  const url = group + '/providers/Microsoft.ContainerService/managedClusters/orders?api-version=2024-02-01';
  const properties = {
    dnsPrefix: 'orders',
    agentPoolProfiles: [{ name: 'systempool', mode: 'System', count: 2, vmSize: 'Standard_DS2_v2', osType: 'Linux' }],
  };
  const identity = { type: 'SystemAssigned' };
  const cluster = await call('PUT', url, { location: 'eastus', identity, properties, tags: { old: 'tag' } });
  assert.equal(cluster.status, 201);
  assert.ok(cluster.headers['azure-asyncoperation']);
  assert.equal(cluster.body.properties.provisioningState, 'Creating');
  const poll = new URL(cluster.headers['azure-asyncoperation']);
  await call('GET', poll.pathname + poll.search);
  function resource(body) {
    delete body.globalstack?.lifecycleState?.readCount;
    return body;
  }
  const before = resource((await call('GET', url)).body);
  const tags = { env: 'dev' };
  assert.equal((await call('PATCH', url, { tags, properties: {} })).status, 501);
  assert.deepEqual(resource((await call('GET', url)).body), before);
  const patched = await call('PATCH', url, { tags });
  assert.equal(patched.status, 200);
  assert.deepEqual(resource(patched.body), { ...before, tags });
  assert.deepEqual(resource((await call('GET', url)).body), patched.body);
  const update = await call('PUT', url, { location: 'eastus', identity, properties: { ...properties, networkProfile: { networkPlugin: 'invalid' } } });
  assert.equal(update.status, 202);
  assert.equal(update.body.properties.provisioningState, 'Updating');
  assert.ok(update.headers['azure-asyncoperation']);
  const deleted = await call('DELETE', url);
  assert.equal(deleted.status, 202);
  assert.equal(deleted.body, null);
});

test('managed cluster responses and deployment references omit stored credentials', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store });
  const group = subscriptionPath + '/resourceGroups/rg-principal';
  await call('PUT', group + '?api-version=2021-04-01', { location: 'eastus' });
  const url = group + '/providers/Microsoft.ContainerService/managedClusters/orders?api-version=2024-02-01';
  const httpProxyConfig = { httpProxy: 'http://user:synthetic-password@proxy.example:8080',
    httpsProxy: 'https://user:synthetic-password@proxy.example:8443', noProxy: ['internal'] };
  const created = await call('PUT', url, { location: 'eastus', properties: {
    dnsPrefix: 'orders', httpProxyConfig, servicePrincipalProfile: { clientId: 'orders', secret: 'synthetic' },
    windowsProfile: { adminUsername: 'orders', adminPassword: 'synthetic-password' },
    aadProfile: { serverAppId: 'orders', serverAppSecret: 'synthetic-secret' },
    agentPoolProfiles: [{ name: 'systempool', mode: 'System', count: 2, vmSize: 'Standard_DS2_v2', osType: 'Linux' }],
  } });
  await call('GET', operationPath(created.headers['azure-asyncoperation']));
  const patched = await call('PATCH', url, { tags: { env: 'dev' } });
  assert.equal(patched.status, 200);
  const id = created.body.id, key = id.toLowerCase();
  const replies = [created.body, patched.body, (await call('GET', url)).body];
  for (const scope of [group, subscriptionPath]) {
    for (const path of ['/providers/Microsoft.ContainerService/managedClusters?api-version=2024-02-01', '/resources?api-version=2021-04-01']) {
      const list = await call('GET', scope + path);
      assert.equal(list.status, 200);
      const item = list.body.value.find(item => item.id === id);
      if (scope === subscriptionPath && path.startsWith('/resources?')) assert.equal(item.properties, undefined);
      else replies.push(item);
    }
  }
  const deployment = await call('PUT', group + '/providers/Microsoft.Resources/deployments/read?api-version=2022-09-01',
    { properties: { mode: 'Incremental', template: { resources: [], outputs: {
      cluster: { type: 'object', value: `[reference('${id}', '2024-02-01')]` },
      proxy: { type: 'string', value: `[reference('${id}', '2024-02-01', 'Full').properties.httpProxyConfig.httpProxy]` },
    } } } });
  const outputs = deployment.body.properties.outputs;
  assert.equal(outputs.proxy.value, 'http://proxy.example:8080');
  replies.push({ properties: outputs.cluster.value });
  for (const body of replies) {
    assert.doesNotMatch(JSON.stringify(body), /synthetic/);
    assert.deepEqual(body.properties.servicePrincipalProfile, { clientId: 'orders' });
    assert.deepEqual(body.properties.httpProxyConfig, {
      httpProxy: 'http://proxy.example:8080', httpsProxy: 'https://proxy.example:8443', noProxy: ['internal'],
    });
  }
  const type = 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion = '2023-01-31';
  const target = name => call('GET', group + '/providers/' + type + '/' + name + '?api-version=' + apiVersion);
  const deploy = name => call('PUT', group + '/providers/Microsoft.Resources/deployments/' + name + '?api-version=2022-09-01',
    { properties: { mode: 'Incremental', template: { resources: [{ type, apiVersion, name, location: 'eastus',
      tags: { principal: `[reference('${id}', '2024-02-01').servicePrincipalProfile.${name}]` } }] } } });
  assert.ok((await deploy('clientId')).status < 300);
  assert.equal((await target('clientId')).body.tags.principal, 'orders');
  const failed = await deploy('secret');
  assert.equal(failed.status, 400);
  assert.equal(failed.body.error.code, 'InvalidTemplate');
  assert.equal((await target('secret')).status, 404);
  const restored = new ResourceStore();
  restoreState(restored, JSON.stringify(serializeState(store)));
  const stored = restored.resources.get(key).properties;
  assert.deepEqual(stored.httpProxyConfig, httpProxyConfig);
  assert.equal(stored.servicePrincipalProfile.secret, 'synthetic');
  assert.equal(stored.windowsProfile.adminPassword, 'synthetic-password');
  assert.equal(stored.aadProfile.serverAppSecret, 'synthetic-secret');
  const send = createReplayTransport({ store: restored });
  const post = (action, body) => send('POST', id + '/' + action + '?api-version=2024-02-01', body);
  const reset = await post('resetServicePrincipalProfile', { clientId: 'new', secret: 'synthetic-new' });
  assert.equal(reset.status, 202);
  assert.deepEqual(reset.body.properties.servicePrincipalProfile, { clientId: 'new' });
  assert.equal(restored.resources.get(key).properties.servicePrincipalProfile.secret, 'synthetic-new');
  assert.ok((await post('listClusterUserCredential')).body.kubeconfigs[0].value);
});

test('managed cluster tag PATCH triggers deployIfNotExists', async () => {
  const call = createReplayTransport(), group = subscriptionPath + '/resourceGroups/rg-policy';
  await call('PUT', group + '?api-version=2021-04-01', { location: 'eastus' });
  const url = group + '/providers/Microsoft.ContainerService/managedClusters/orders?api-version=2024-02-01';
  const created = await call('PUT', url, { location: 'eastus', properties: { dnsPrefix: 'orders',
    servicePrincipalProfile: { clientId: 'orders', secret: 'synthetic' }, httpProxyConfig: { httpProxy: 'http://user:pass@proxy.example' },
    agentPoolProfiles: [{ name: 'systempool', mode: 'System', count: 2, vmSize: 'Standard_DS2_v2', osType: 'Linux' }] } });
  await call('GET', operationPath(created.headers['azure-asyncoperation']));
  const auth = subscriptionPath + '/providers/Microsoft.Authorization', policyDefinitionId = auth + '/policyDefinitions/dev';
  const type = 'Microsoft.ManagedIdentity/userAssignedIdentities', name = 'dev', apiVersion = '2023-01-31';
  await call('PUT', policyDefinitionId + '?api-version=2023-04-01', { properties: { mode: 'All', policyRule: {
    if: { allOf: [{ field: 'type', equals: created.body.type }, { field: 'tags[env]', equals: 'dev' },
      { field: `${created.body.type}/servicePrincipalProfile.secret`, exists: false },
      { field: `${created.body.type}/httpProxyConfig.httpProxy`, equals: 'http://proxy.example' }] },
    then: { effect: 'deployIfNotExists', details: { type, name, roleDefinitionIds: ['/x'],
      deployment: { properties: { mode: 'incremental', template: { resources: [{ type, name, apiVersion, location: 'eastus' }] } } } } },
  } } });
  await call('PUT', auth + '/policyAssignments/dev?api-version=2023-04-01', {
    location: 'eastus', identity: { type: 'SystemAssigned' }, properties: { policyDefinitionId } });
  assert.equal((await call('PATCH', url, { tags: { env: 'dev' } })).status, 200);
  assert.equal((await call('GET', group + '/providers/' + type + '/dev?api-version=' + apiVersion)).status, 200);
  assert.ok((await call('GET', '/_globalstack/policy/events')).body.value.some(event => event.kind === 'deployIfNotExists'));
  const states = await call('POST', group + '/providers/Microsoft.PolicyInsights/policyStates/latest/queryResults?api-version=2019-10-01');
  assert.deepEqual(states.body.value.map(row => [row.resourceId, row.complianceState]), [[created.body.id.toLowerCase(), 'Compliant']]);
});

test('resource reads omit inactive MySQL identities and supply workflow parameters and cache state', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store });
  const group = `${subscriptionPath}/resourceGroups/rg-reads`, location = 'eastus';
  await call('PUT', group + '?api-version=2021-04-01', { location });
  async function read(path, body) {
    const url = group + '/providers/' + path;
    const put = await call('PUT', url, { location, ...body });
    assert.ok(put.status < 300, JSON.stringify(put.body));
    const get = await call('GET', url);
    assert.equal(get.status, 200);
    return get.body;
  }
  for (const identity of [null, {}, { type: 'None' }, { type: 'UserAssigned' }, { type: 'Unknown' }, { type: 'SystemAssigned' }, null]) {
    const server = await read('Microsoft.DBforMySQL/flexibleServers/orders?api-version=2023-12-30', {
      identity, sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: { administratorLogin: 'pilot', administratorLoginPassword: 'Synthetic-4827!' },
    });
    if (!identity?.type || identity.type === 'None') assert.ok(!Object.hasOwn(server, 'identity'));
    else assert.deepEqual(server.identity, store.resources.get(server.id.toLowerCase()).identity);
  }
  const sample = { id: group + '/providers/Microsoft.DBforMySQL/flexibleServers/orders', type: 'Microsoft.DBforMySQL/flexibleServers', identity: null };
  const actions = { compose: { type: 'Compose', inputs: { value: [sample] } } };
  const workflow = await read('Microsoft.Logic/workflows/orders?api-version=2019-05-01', {
    properties: { parameters: null, definition: { actions, triggers: {}, parameters: null } },
  });
  assert.deepEqual(workflow.properties.definition.actions, actions);
  assert.deepEqual(workflow.properties.parameters, {});
  assert.deepEqual(workflow.properties.definition.parameters, {});
  for (const child of ['', '/databases/default']) {
    const cache = await read('Microsoft.Cache/redisEnterprise/orders' + child + '?api-version=2024-10-01',
      child ? { properties: {} } : { sku: { name: 'Enterprise_E10', capacity: 2 }, properties: {} });
    assert.equal(cache.properties.resourceState, 'Running');
    store.holdProvisioning({ subscriptionId: store.subscriptionId, resourceGroupName: 'rg-reads',
      providerNamespace: 'Microsoft.Cache', typePath: 'redisEnterprise/orders' + child },
      { state: 'Updating', until: Date.now() + 60000 });
    const held = await call('GET', cache.id + '?api-version=2024-10-01');
    assert.equal(held.body.properties.resourceState, 'Updating');
  }
});

test('service keys survive a saved state and stay out of resource reads', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store });
  const group = subscriptionPath + '/resourceGroups/keys', location = 'eastus';
  await call('PUT', group + '?api-version=2021-04-01', { location });
  const policy = { keyName: 'custom', primaryKey: 'YWJj', secondaryKey: 'ZGVm', rights: 'DeviceConnect' };
  for (const [type, api, body] of [
    ['Microsoft.Cache/redis/keycache', '2023-08-01', { properties: { sku: { name: 'Basic', family: 'C', capacity: 0 } } }],
    ['Microsoft.AppConfiguration/configurationStores/keystore', '2023-03-01', { sku: { name: 'Standard' }, properties: {} }],
    ['Microsoft.Devices/IotHubs/keyhub', '2021-07-02', { sku: { name: 'S1', capacity: 1 }, properties: {} }],
  ]) {
    const path = group + '/providers/' + type, version = '?api-version=' + api;
    const action = path + (type.includes('IotHubs') ? '/listkeys' : '/listKeys') + version;
    assert.equal((await call('POST', action)).status, 404);
    assert.ok((await call('PUT', path + version, { location, ...body })).status < 300);
    const keys = (await call('POST', action)).body;
    assert.deepEqual((await call('POST', action)).body, keys);
    const restored = new ResourceStore();
    restoreState(restored, JSON.stringify(serializeState(store)));
    assert.deepEqual((await createReplayTransport({ store: restored })('POST', action)).body, keys);
    if (type.includes('configurationStores')) {
      const get = async () => (await call('GET', path + version)).body;
      assert.equal((await get()).properties.publicNetworkAccess, null);
      const ready = await get();
      assert.equal(ready.properties.provisioningState, 'Succeeded');
      assert.equal(ready.properties.encryption.keyVaultProperties, null);
      const patch = body => call('PATCH', path + version, body);
      assert.equal((await patch({ properties: { encryption: { keyVaultProperties: {} } }, tags: { team: 'core' } })).status, 200);
      const updated = await get();
      assert.equal(updated.tags.team, 'core');
      assert.equal(updated.properties.encryption.keyVaultProperties, null);
      assert.deepEqual((await call('POST', action)).body, keys);
      assert.equal((await patch({ tags: {}, properties: { publicNetworkAccess: 'Other' } })).status, 400);
      const unchanged = await get();
      assert.deepEqual(unchanged.tags, updated.tags);
      assert.deepEqual(unchanged.properties, updated.properties);
      const sku = { name: 'standard', tier: 'Standard' };
      assert.equal((await patch({ sku })).status, 200);
      assert.deepEqual((await get()).sku, sku);
      const properties = { publicNetworkAccess: 'Enabled', authenticationMethods: { local: false }, encryption: { keyVaultProperties: { keyIdentifier: crypto.randomUUID() } } };
      assert.equal((await patch({ sku: { name: 'Free' }, identity: { type: 'SystemAssigned' }, properties })).status, 200);
      const saved = await get();
      assert.equal(saved.sku.name, 'Free');
      assert.equal(saved.identity.type, 'SystemAssigned');
      assert.equal(saved.properties.publicNetworkAccess, 'Enabled');
      assert.deepEqual(saved.properties.authenticationMethods, properties.authenticationMethods);
      assert.deepEqual(saved.properties.encryption, properties.encryption);
      assert.equal((await patch({ properties: { encryption: { keyVaultProperties: {} } }, tags: { team: 'core' } })).status, 200);
      assert.deepEqual((await get()).properties.encryption, properties.encryption);
      for (const key of ['sku', 'identity', 'tags']) assert.equal((await patch({ [key]: null })).status, 400);
      const cleared = await patch({ properties: {
        authenticationMethods: null, encryption: { keyVaultProperties: null },
      } });
      assert.equal(cleared.status, 200);
      assert.deepEqual(cleared.body.sku, saved.sku);
      assert.deepEqual(cleared.body.identity, saved.identity);
      const stored = await get();
      assert.equal(stored.properties.authenticationMethods, null);
      assert.equal(stored.properties.encryption.keyVaultProperties, null);
      assert.equal((await patch({ properties })).status, 200);
      const put = properties => call('PUT', path + version, { location, sku: saved.sku, properties });
      assert.equal((await put({})).status, 200);
      assert.deepEqual((await get()).properties.encryption, properties.encryption);
      assert.equal((await put({ encryption: null })).status, 200);
      assert.equal((await get()).properties.encryption.keyVaultProperties, null);
      const replicas = path + '/replicas';
      assert.equal((await call('GET', replicas.replace('keystore', 'missing') + version)).status, 404);
      assert.equal((await call('PUT', replicas + '/west' + version, { location })).status, 501);
      assert.deepEqual((await call('GET', replicas + version)).body, { value: [] });
      assert.deepEqual(keys.value.map(k => [k.name, k.readOnly]), [['Primary', false], ['Secondary', false], ['Primary', true], ['Secondary', true]]);
      for (const k of keys.value) {
        assert.ok(k.id && k.value && Date.parse(k.lastModified));
        assert.equal(k.connectionString, `Endpoint=https://keystore.azconfig.io;Id=${k.id};Secret=${k.value}`);
      }
    } else {
      for (const k of keys.value ?? [keys]) assert.ok(k.primaryKey && k.secondaryKey && k.primaryKey !== k.secondaryKey);
    }
    if (type.includes('IotHubs')) {
      assert.deepEqual(keys.value.map(k => k.keyName).sort(), ['device', 'iothubowner', 'registryRead', 'registryReadWrite', 'service']);
      const put = authorizationPolicies => call('PUT', path + version, { location, ...body, properties: { authorizationPolicies } });
      await put([policy]);
      assert.ok(!JSON.stringify((await call('GET', path + version)).body).includes(policy.primaryKey));
      assert.equal((await put([null])).status, 400);
      assert.deepEqual((await call('POST', action)).body.value, [policy]);
      const custom = { keyName: policy.keyName, rights: policy.rights };
      assert.equal((await put([custom, custom])).status, 400);
      assert.deepEqual((await call('POST', action)).body.value, [policy]);
      assert.equal((await put(null)).status, 200);
      const defaults = (await call('POST', action)).body;
      assert.deepEqual(defaults.value.map(p => p.keyName), keys.value.map(p => p.keyName));
      for (let i = 0; i < 2; i++) {
        assert.equal((await put([])).status, 200);
        assert.deepEqual((await call('POST', action)).body, defaults);
      }
      continue;
    }
    const secret = keys.primaryKey ?? keys.value[0].value;
    assert.ok(!JSON.stringify((await call('GET', path + version)).body).includes(secret));
  }
});

test('Redis PATCH validates the merged settings before replacing tags', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), group = subscriptionPath + '/resourceGroups/cache', location = 'northeurope';
  const path = group + '/providers/Microsoft.Cache/redis/sw-redis-q7redis?api-version=2024-11-01';
  const sku = { capacity: 0, family: 'C', name: 'Basic' }, tags = { team: 'core' };
  await call('PUT', group + '?api-version=2021-04-01', { location });
  const redisConfiguration = { 'rdb-storage-connection-string': crypto.randomUUID() };
  const created = await call('PUT', path, { location, properties: { sku, redisConfiguration, enableNonSslPort: true } });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.properties.redisConfiguration, {});
  const raw = () => store.resources.get(path.split('?')[0].toLowerCase());
  const before = structuredClone(raw());
  assert.equal((await call('PATCH', path, { properties: { redisConfiguration: { 'rdb-storage-connection-string': 1 } } })).status, 400);
  assert.deepEqual(raw(), before);
  for (let i = 0; i < 3; i++) await call('GET', path);
  const tagged = await call('PATCH', path, { properties: {}, tags });
  assert.equal(tagged.status, 200);
  assert.doesNotMatch(JSON.stringify(tagged.body), /storage-connection-string|AccountKey/);
  const properties = { disableAccessKeyAuthentication: false, enableNonSslPort: false, minimumTlsVersion: '1.2', sku };
  const updated = await call('PATCH', path, { properties, tags });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.tags, tags);
  assert.equal(updated.body.properties.enableNonSslPort, false);
  assert.equal((await call('PATCH', path, { properties: { enableNonSslPort: 1 }, tags: {} })).status, 400);
  const replacement = { 'rdb-storage-connection-string': crypto.randomUUID() };
  const patched = await call('PATCH', path, { properties: { redisConfiguration: replacement } });
  assert.equal(patched.status, 200);
  assert.doesNotMatch(JSON.stringify(patched.body), /storage-connection-string|AccountKey/);
  const retained = (await call('GET', path)).body;
  assert.deepEqual(retained.tags, tags);
  assert.deepEqual(retained.properties, { ...updated.body.properties, redisConfiguration: {} });
  assert.equal((await call('PUT', path, retained)).status, 200);
  assert.deepEqual(store.resources.get(retained.id.toLowerCase()).properties.redisConfiguration, replacement);
  assert.equal((await call('PATCH', path, { properties: { redisConfiguration: null } })).status, 200);
  assert.deepEqual(store.resources.get(retained.id.toLowerCase()).properties.redisConfiguration, replacement);
  // A value an older version stored does not block another change.
  store.change(raw(), { properties: { ...raw().properties, redisConfiguration: { 'rdb-storage-connection-string': 1 } } });
  assert.equal((await call('PATCH', path, { properties: { redisConfiguration: { 'maxmemory-policy': 'allkeys-lru' } } })).status, 200);
  assert.equal(raw().properties.redisConfiguration['maxmemory-policy'], 'allkeys-lru');
});

test('policy sees the credentials that a null field and an omitted Redis configuration keep', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), group = subscriptionPath + '/resourceGroups/kept', location = 'eastus';
  await call('PUT', group + '?api-version=2021-04-01', { location });
  const scope = subscriptionPath + '/providers/Microsoft.Authorization/', version = '?api-version=2023-04-01';
  const cases = [['Microsoft.Cache/redis', '2024-11-01', 'redisConfiguration', { 'rdb-storage-connection-string': crypto.randomUUID() }, { properties: { sku: { name: 'Premium', family: 'P', capacity: 1 } } }],
    ['Microsoft.ApiManagement/service', '2022-08-01', 'certificates', [{ storeName: 'Root', certificatePassword: crypto.randomUUID(), encodedCertificate: btoa(crypto.randomUUID()) }],
      { sku: { name: 'Developer', capacity: 1 }, properties: { publisherName: 'Core', publisherEmail: 'core@example.org' } }]];
  for (const [index, [type, apiVersion, field, value, body]] of cases.entries()) {
    const id = `${group}/providers/${type}/kept${index}`, path = `${id}?api-version=${apiVersion}`;
    const write = change => call('PUT', path, { location, ...body, properties: { ...body.properties, [field]: change } });
    const made = await write(value);
    assert.ok(made.status < 300, JSON.stringify(made.body));
    const stored = structuredClone(store.resources.get(id.toLowerCase()).properties[field]);
    assert.ok((await write(null)).status < 300);
    assert.deepEqual(store.resources.get(id.toLowerCase()).properties[field], stored);
    await call('PUT', `${scope}policyDefinitions/kept${index}${version}`, { properties: { mode: 'All', policyRule: {
      if: { field: `${type}/${field}`, exists: true }, then: { effect: 'deny' } } } });
    await call('PUT', `${scope}policyAssignments/kept${index}${version}`, { properties: { policyDefinitionId: `${scope}policyDefinitions/kept${index}` } });
    assert.equal((await write(null)).status, 403);
    if (type !== 'Microsoft.Cache/redis') {
      assert.ok((await write(undefined)).status < 300, 'Only a cache is evaluated with what the request leaves out.');
      continue;
    }
    assert.equal((await write(undefined)).status, 403);
    const secret = value['rdb-storage-connection-string'], connection = `${type}/redisConfiguration.rdb-storage-connection-string`, current = () => store.resources.get(id.toLowerCase()).properties[field];
    const define = (condition, then) => call('PUT', `${scope}policyDefinitions/kept${index}${version}`, { properties: { mode: 'All', policyRule: { if: condition, then } } });
    const deployment = `${group}/providers/Microsoft.Resources/deployments/kept?api-version=2022-09-01`, template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      contentVersion: '1.0.0.0', resources: [{ type, apiVersion, name: `kept${index}`, location, ...body }] };
    // The secret is compared as it is, and hidden where it is copied to.
    await call('PUT', `${scope}policyDefinitions/copy${version}`, { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: type },
      then: { effect: 'append', details: [{ field: 'tags.copy', value: `[field('${connection}')]` }] } } } });
    await call('PUT', `${scope}policyAssignments/copy${version}`, { properties: { policyDefinitionId: `${scope}policyDefinitions/copy` } });
    await define({ allOf: [{ field: connection, equals: secret }, { field: 'tags.copy', exists: true }] }, { effect: 'deny' });
    const denied = await write(undefined), refused = await call('PUT', deployment, { properties: { mode: 'Incremental', template } });
    assert.equal(denied.status, 403);
    assert.equal(refused.body.error?.code, 'InvalidTemplateDeployment');
    assert.ok(!JSON.stringify([denied.body, refused.body, (await call('GET', '/_globalstack/policy/events')).body]).includes(secret));
    const moved = await write({ ...value, 'aof-storage-connection-string-0': secret });
    assert.equal(moved.status, 403);
    await call('PUT', `${scope}policyDefinitions/copy${version}`, { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: type },
      then: { effect: 'append', details: [{ field: 'tags.copy', value: `[field('${type}/redisConfiguration.aof-storage-connection-string-0')]` }] } } } });
    assert.ok(!JSON.stringify((await write({ ...value, 'aof-storage-connection-string-0': secret })).body).includes(secret));
    await call('DELETE', `${scope}policyAssignments/copy${version}`);
    assert.deepEqual(current(), stored);
    await define({ field: connection, equals: secret }, { effect: 'append', details: [{ field: `${type}/redisConfiguration.maxmemory-policy`, value: 'allkeys-lru' }] });
    assert.ok((await write(undefined)).status < 300);
    assert.deepEqual(current(), { ...stored, 'maxmemory-policy': 'allkeys-lru' });
    const changed = structuredClone(current());
    await define({ field: connection, equals: secret }, { effect: 'modify', details: { roleDefinitionIds: [`/providers/Microsoft.Authorization/roleDefinitions/${crypto.randomUUID()}`],
      operations: [{ operation: 'addOrReplace', field: connection, value: 42 }] } });
    assert.equal((await write(undefined)).status, 400);
    // A policy that matches a kept field cannot complete a request whose properties are null.
    await define({ field: `${type}/redisConfiguration.maxmemory-policy`, exists: true }, { effect: 'modify', details: { roleDefinitionIds: [`/providers/Microsoft.Authorization/roleDefinitions/${crypto.randomUUID()}`],
      operations: [{ operation: 'addOrReplace', field: `${type}/.sku`, value: body.properties.sku }, { operation: 'addOrReplace', field: `${type}/redisConfiguration.maxmemory-policy`, value: 'noeviction' }] } });
    assert.equal((await call('PUT', path, { location, properties: null })).status, 400);
    assert.deepEqual(current(), changed);
    await define({ field: 'type', equals: type }, { effect: 'append', details: [
      { field: `${type}/redisConfiguration.storage-subscription-id`, value: 'other' },
    ] });
    assert.equal((await write(undefined)).status, 400);
    assert.deepEqual(current(), changed);
    // One that an earlier version stored that way stays.
    const cache = store.resources.get(id.toLowerCase()), older = { ...changed, 'aof-storage-connection-string-0': { old: 1 } };
    store.change(cache, { properties: { ...cache.properties, [field]: older } });
    await define({ field: 'type', equals: type }, { effect: 'modify', details: { roleDefinitionIds: [`/providers/Microsoft.Authorization/roleDefinitions/${crypto.randomUUID()}`],
      operations: [{ operation: 'addOrReplace', field: `${type}/redisConfiguration.maxmemory-policy`, value: 'volatile-lru' }] } });
    assert.ok((await write(undefined)).status < 300);
    assert.deepEqual(current(), { ...older, 'maxmemory-policy': 'volatile-lru' });
    store.change(store.resources.get(id.toLowerCase()), { properties: { ...cache.properties, [field]: changed } });
    await define({ field: 'type', equals: type }, { effect: 'modify', details: { roleDefinitionIds: [`/providers/Microsoft.Authorization/roleDefinitions/${crypto.randomUUID()}`],
      operations: [{ operation: 'remove', field: `${type}/redisConfiguration` }] } });
    for (const left of [undefined, null]) assert.equal((await write(left)).body.error?.code, 'GlobalStackPolicyEffectNotSupported');
    assert.deepEqual(current(), changed);
    await call('DELETE', `${scope}policyAssignments/kept${index}${version}`);
    assert.ok((await write({ 'maxmemory-policy': 'noeviction' })).status < 300);
    assert.deepEqual(current(), { ...stored, 'maxmemory-policy': 'noeviction' });
  }
});

test('API Management PUT retains credentials only for matching entries after a GET', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), group = subscriptionPath + '/resourceGroups/service';
  const path = group + '/providers/Microsoft.ApiManagement/service/coreapp?api-version=2022-08-01';
  const location = 'eastus', sku = { name: 'Developer', capacity: 1 };
  await call('PUT', group + '?api-version=2021-04-01', { location });
  const credentials = () => ({ certificatePassword: crypto.randomUUID(), encodedCertificate: btoa(crypto.randomUUID()) });
  const certificates = [credentials(), ...['one', 'two'].map(subject => ({ storeName: 'Root', certificate: { subject }, ...credentials() })),
    { storeName: 'Root', certificate: { thumbprint: crypto.randomUUID(), subject: 'three' }, ...credentials() }];
  const hostnameConfigurations = ['one.example.org', 'two.example.org'].map(hostName => ({ hostName, ...credentials() }));
  const properties = { publisherName: 'Core', publisherEmail: 'core@example.org', certificates, hostnameConfigurations };
  assert.ok((await call('PUT', path, { location, sku, properties })).status < 300);
  const { body } = await call('GET', path);
  assert.doesNotMatch(JSON.stringify(body), /certificatePassword|encodedCertificate/);
  assert.ok((await call('PUT', path, body)).status < 300);
  const stored = () => store.resources.get(body.id.toLowerCase()).properties;
  assert.deepEqual(stored().certificates, certificates);
  assert.deepEqual(stored().hostnameConfigurations, hostnameConfigurations);
  const update = (await call('GET', path)).body;
  update.properties.certificates.splice(1, 1);
  update.properties.hostnameConfigurations.reverse();
  update.properties.hostnameConfigurations[1] = { hostName: 'new.example.org' };
  assert.ok((await call('PUT', path, update)).status < 300);
  assert.deepEqual(stored().certificates, [certificates[0], certificates[2], certificates[3]]);
  assert.deepEqual(stored().hostnameConfigurations, [hostnameConfigurations[1], { hostName: 'new.example.org' }]);
  update.properties.certificates = [{ storeName: 'Root', certificate: { subject: 'three' } }];
  assert.ok((await call('PUT', path, update)).status < 300);
  assert.equal(stored().certificates[0].certificatePassword, certificates[3].certificatePassword);
  const service = () => store.resources.get(path.split('?')[0].toLowerCase()), valid = service().properties;
  for (const field of ['certificates', 'hostnameConfigurations']) {
    const old = credentials();
    store.change(service(), { properties: { ...valid, [field]: old } });
    const answer = await call('PUT', path, { ...update, properties: { ...update.properties, [field]: null } });
    assert.ok(answer.status < 300, JSON.stringify(answer.body));
    assert.ok(!JSON.stringify(answer.body).includes(old.certificatePassword));
    assert.deepEqual(stored()[field], old);
    store.change(service(), { properties: valid });
  }
  const host = { hostName: 'api.example.org', certificate: { thumbprint: crypto.randomUUID() }, ...credentials() };
  update.properties.hostnameConfigurations = [host];
  assert.ok((await call('PUT', path, update)).status < 300);
  const same = (await call('GET', path)).body;
  assert.ok((await call('PUT', path, same)).status < 300);
  assert.deepEqual(stored().hostnameConfigurations, [host]);
  same.properties.hostnameConfigurations[0].certificate.thumbprint = crypto.randomUUID();
  assert.ok((await call('PUT', path, same)).status < 300);
  assert.equal(stored().hostnameConfigurations[0].certificatePassword, undefined);
  const pair = ['Proxy', 'Portal'].map(type => ({ hostName: 'api.example.org', type, certificate: { thumbprint: crypto.randomUUID() }, ...credentials() }));
  update.properties.hostnameConfigurations = pair;
  assert.ok((await call('PUT', path, update)).status < 300);
  const turned = (await call('GET', path)).body;
  turned.properties.hostnameConfigurations.reverse();
  for (const item of turned.properties.hostnameConfigurations) item.defaultSslBinding = true;
  delete turned.properties.hostnameConfigurations[0].certificate.thumbprint;
  assert.ok((await call('PUT', path, turned)).status < 300);
  assert.deepEqual(stored().hostnameConfigurations.map(item => item.certificatePassword), [pair[1], pair[0]].map(item => item.certificatePassword));
  update.properties.hostnameConfigurations = [];
  const thumbprint = crypto.randomUUID();
  const twins = ['a', 'b'].map(() => ({ storeName: 'Root', certificate: { thumbprint }, ...credentials() }));
  update.properties.certificates = twins;
  assert.ok((await call('PUT', path, update)).status < 300);
  assert.ok((await call('PUT', path, (await call('GET', path)).body)).status < 300);
  assert.deepEqual(stored().certificates, twins);
  for (const order of [[undefined, crypto.randomUUID()], [crypto.randomUUID(), undefined]]) {
    const shared = order.map(thumbprint => ({ storeName: 'Root', certificate: { subject: 'shared', ...(thumbprint && { thumbprint }) }, ...credentials() }));
    update.properties.certificates = shared;
    assert.ok((await call('PUT', path, update)).status < 300);
    const remaining = (await call('GET', path)).body;
    remaining.properties.certificates.shift();
    remaining.properties.certificates = remaining.properties.certificates.map(item => Object.fromEntries(Object.entries(item).reverse()));
    assert.ok((await call('PUT', path, remaining)).status < 300);
    assert.deepEqual(stored().certificates, [shared[1]]);
  }
  const roots = ['x', 'y'].map(() => ({ storeName: 'Root', certificate: { subject: 'shared', thumbprint: crypto.randomUUID() }, ...credentials() }));
  update.properties.certificates = roots;
  assert.ok((await call('PUT', path, update)).status < 300);
  update.properties.certificates = [{ storeName: 'Root', certificate: { subject: 'shared' } }, { storeName: 'Root', certificate: { thumbprint: roots[0].certificate.thumbprint } }];
  assert.ok((await call('PUT', path, update)).status < 300);
  assert.deepEqual(stored().certificates.map(item => item.certificatePassword), [roots[1], roots[0]].map(item => item.certificatePassword));
  delete roots[0].certificate.thumbprint;
  update.properties.certificates = roots;
  assert.ok((await call('PUT', path, update)).status < 300);
  update.properties.certificates = [{ storeName: 'Root', certificate: { ...roots[1].certificate, expiry: '2030-01-01T00:00:00Z' } }];
  assert.ok((await call('PUT', path, update)).status < 300);
  assert.equal(stored().certificates[0].certificatePassword, roots[1].certificatePassword);
  const dated = ['2030', '2031'].map(year => ({ storeName: 'Root', certificate: { subject: 'shared', expiry: `${year}-01-01T00:00:00Z` }, ...credentials() }));
  update.properties.certificates = dated;
  assert.ok((await call('PUT', path, update)).status < 300);
  update.properties.certificates = [{ storeName: 'Root', certificate: { ...dated[1].certificate, thumbprint: null } }];
  assert.ok((await call('PUT', path, update)).status < 300);
  assert.equal(stored().certificates[0].certificatePassword, dated[1].certificatePassword);
  update.properties.certificates = [credentials()];
  const bare = update.properties.certificates[0].certificatePassword;
  assert.ok((await call('PUT', path, update)).status < 300);
  update.properties.certificates = [{ storeName: null }];
  assert.ok((await call('PUT', path, update)).status < 300);
  assert.equal(stored().certificates[0].certificatePassword, bare);
});

test('a slot of a missing app with an odd kind is not found', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), group = subscriptionPath + '/resourceGroups/slots', location = 'eastus';
  await call('PUT', group + '?api-version=2021-04-01', { location });
  const answer = await call('PUT', group + '/providers/Microsoft.Web/sites/absent/slots/blue?api-version=2023-12-01', { location, kind: { toString: null }, properties: { siteConfig: {} } });
  assert.equal(answer.status, 404, JSON.stringify(answer.body));
});

test('flexible server and API service PATCH retain omitted settings', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), group = subscriptionPath + '/resourceGroups/updates';
  const location = 'eastus', tags = { team: 'core' };
  await call('PUT', group + '?api-version=2021-04-01', { location });
  for (const [type, api, sku] of [
    ['Microsoft.DBforMySQL/flexibleServers', '2023-12-30', { name: 'Standard_B1ms', tier: 'Burstable' }],
    ['Microsoft.DBforPostgreSQL/flexibleServers', '2022-12-01', { name: 'Standard_B1ms', tier: 'Burstable' }],
    ['Microsoft.ApiManagement/service', '2022-08-01', { name: 'Developer', capacity: 1 }],
  ]) {
    const path = `${group}/providers/${type}/coreapp?api-version=${api}`;
    const service = type.endsWith('/service');
    const properties = service ? { publisherName: 'Core', publisherEmail: 'core@example.org' }
      : { administratorLogin: 'localadmin', administratorLoginPassword: 'LocalPass123!', replicationRole: 'Replica' };
    if (service) properties.certificates = [{ certificatePassword: crypto.randomUUID(), encodedCertificate: btoa(crypto.randomUUID()) }];
    const postgres = type.includes('PostgreSQL');
    const initial = postgres ? { version: '14', authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled' } } : properties;
    if (!service) {
      initial.availabilityZone = '1';
      initial.highAvailability = { mode: 'ZoneRedundant', standbyAvailabilityZone: '2' };
    }
    const created = await call('PUT', path, { location, sku, properties: initial });
    assert.ok(created.status < 300);
    if (service) assert.deepEqual(created.body.properties.certificates, [{}]);
    for (let i = 0; i < 3; i++) await call('GET', path);
    if (postgres) {
      const patch = { properties: { ...properties, authConfig: { passwordAuth: 'Enabled' } } };
      assert.equal((await call('PATCH', path, patch)).status, 202);
      assert.equal((await call('PATCH', path, patch)).status, 202);
      assert.deepEqual((await call('GET', path)).body.properties.authConfig, { activeDirectoryAuth: 'Enabled', passwordAuth: 'Enabled' });
      const replica = { promoteMode: 'Standalone', promoteOption: 'Planned' };
      assert.equal((await call('PATCH', path, { properties: { replica } })).status, 202);
      assert.deepEqual((await call('GET', path)).body.properties.replica, replica);
    }
    if (!service) {
      assert.equal((await call('PATCH', path, { properties: { administratorLogin: 'other' } })).status, 501);
      assert.equal((await call('GET', path)).body.properties.administratorLogin, properties.administratorLogin);
    }
    const tagged = await call('PATCH', path, { properties: {}, tags });
    assert.equal(tagged.status, postgres ? 202 : 200);
    if (postgres) {
      const poll = new URL(tagged.headers['azure-asyncoperation']);
      assert.equal((await call('GET', poll.pathname + poll.search)).body.status, 'Succeeded');
      assert.equal(tagged.headers.location, poll.origin + path);
    }
    assert.deepEqual(tagged.body.tags, tags);
    if (service) {
      assert.doesNotMatch(JSON.stringify(tagged.body), /certificatePassword|encodedCertificate/);
      assert.deepEqual((await call('GET', path)).body.properties.certificates, [{}]);
      assert.equal((await call('PATCH', path, { properties: { certificates: [null] } })).status, 400);
      assert.deepEqual(store.resources.get(created.body.id.toLowerCase()).properties.certificates, properties.certificates);
      const record = store.resources.get(created.body.id.toLowerCase());
      store.change(record, { properties: { ...record.properties, certificates: [null] } });
      assert.equal((await call('PATCH', path, { tags })).status, 200);
      store.change(record, { properties: { ...record.properties, certificates: properties.certificates } });
      const certificates = [{ certificatePassword: crypto.randomUUID(), encodedCertificate: btoa(crypto.randomUUID()) }];
      for (const change of [{ developerPortalStatus: 'Disabled' }, { legacyPortalStatus: 'Disabled' }, { apiVersionConstraint: { minApiVersion: '2021-08-01' } }, { certificates },
        { hostnameConfigurations: certificates }, { certificates: [] }, { hostnameConfigurations: [] }]) {
        const patched = await call('PATCH', path, { properties: change });
        assert.equal(patched.status, 200);
        assert.doesNotMatch(JSON.stringify(patched.body), /certificatePassword|encodedCertificate/);
        const field = Object.keys(change)[0];
        assert.deepEqual((await call('GET', path)).body.properties[field], patched.body.properties[field]);
        assert.deepEqual(store.resources.get(created.body.id.toLowerCase()).properties[field], change[field]);
      }
    } else {
      const dataEncryption = { type: 'SystemManaged' };
      assert.equal((await call('PATCH', path, { properties: { dataEncryption, replicationRole: 'None' } })).status, postgres ? 202 : 200);
      const server = (await call('GET', path)).body.properties;
      assert.deepEqual(server.dataEncryption, dataEncryption);
      assert.equal(server.replicationRole, 'None');
      const highAvailability = { mode: 'ZoneRedundant', standbyAvailabilityZone: '1' };
      const swap = await call('PATCH', path, { properties: { availabilityZone: '2', highAvailability } });
      assert.equal(swap.status, postgres ? 202 : 200);
      if (postgres) {
        const poll = new URL(swap.headers['azure-asyncoperation']);
        assert.equal((await call('GET', poll.pathname + poll.search)).body.status, 'Succeeded');
        assert.equal(swap.headers.location, poll.origin + path);
      }
      const swapped = (await call('GET', path)).body.properties;
      assert.equal(swapped.availabilityZone, '2');
      assert.deepEqual(swapped.highAvailability, highAvailability);
    }
    const [field, value] = service ? ['publisherName', 'New'] : postgres ? ['version', '15'] : ['backup', { backupRetentionDays: 10 }];
    const change = { [field]: value };
    if (!service && !postgres) change.administratorLogin = properties.administratorLogin;
    const updated = await call('PATCH', path, { properties: change });
    assert.equal(updated.status, postgres ? 202 : 200);
    assert.deepEqual(updated.body.properties[field], value);
    const invalid = service ? { publisherName: '' } : { administratorLoginPassword: 'short' };
    if (service) for (const field of ['gatewayUrl', 'developerPortalUrl', 'provisioningState']) {
      const value = field === 'provisioningState' ? 'Failed' : 'https://changed.example.org';
      assert.equal((await call('PATCH', path, { properties: { [field]: value }, tags: {} })).status, 501);
    }
    assert.equal((await call('PATCH', path, { properties: invalid, tags: {} })).status, 400);
    const stored = (await call('GET', path)).body;
    assert.deepEqual(stored.tags, tags);
    assert.deepEqual(stored.properties, updated.body.properties);
  }
});

test('concurrent SQL setting writes preserve both changes', async () => {
  const call = createReplayTransport(), group = subscriptionPath + '/resourceGroups/settings';
  const server = group + '/providers/Microsoft.Sql/servers/sql1', version = '?api-version=2023-08-01';
  const body = { location: 'eastus', properties: {} };
  await call('PUT', group + '?api-version=2021-04-01', { location: body.location });
  await call('PUT', server + version, body);
  const db = server + '/databases/orders';
  await call('PUT', db + version, body);
  const settings = [['/geoBackupPolicies/Default', 'Disabled'], ['/securityAlertPolicies/default', 'Enabled']];
  const writes = await Promise.all(settings.map(([path, state]) => call('PUT', db + path + version, { properties: { state } })));
  for (const write of writes) assert.equal(write.status, 200);
  for (const [path, state] of settings) assert.equal((await call('GET', db + path + version)).body.properties.state, state);
});
