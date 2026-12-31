import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { normalizeProviderRoute } from '../../azure-control-plane/src/server-support.mjs';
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
    const response = await fetch(`${base}${path}${path.includes('api-version=') ? '' : `${path.includes('?') ? '&' : '?'}api-version=2023-01-01`}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    if (method === 'PUT' && path.includes('/deployments/') && response.headers.has('azure-asyncoperation')) {
      return { status: response.status, body: (await call('GET', path)).body };
    }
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

test('a resource named like a type word keeps its name and its place', () => {
  const cases = [
    ['microsoft.servicebus', 'namespaces/Queues/topics/MyTopic', 'namespaces/Queues/topics/MyTopic'],
    ['Microsoft.ServiceBus', 'namespaces/topics/queues/Q1', 'namespaces/topics/queues/Q1'],
    ['Microsoft.ServiceBus', 'NAMESPACES/QUEUES/ns/q', 'namespaces/ns/queues/q'],
    ['Microsoft.ServiceBus', 'namespaces/ns/topics/ns/Subscriptions', 'namespaces/ns/topics/Subscriptions'],
    ['Microsoft.ServiceBus', 'namespaces/ns/topics/T/subscriptions/Subscriptions/rules', 'namespaces/ns/topics/T/subscriptions/Subscriptions/rules'],
    ['Microsoft.ServiceBus', 'namespaces/ns/topics/ns/T/SUBSCRIPTIONS/s', 'namespaces/ns/topics/T/subscriptions/s'],
    ['Microsoft.ServiceBus', 'namespaces/ns/topics/ns/subscriptions/subscriptions/s', 'namespaces/ns/topics/subscriptions/subscriptions/s'],
    ['Microsoft.ServiceBus', 'namespaces/ns/topics/ns/Subscriptions/subscriptions/s', 'namespaces/ns/topics/Subscriptions/subscriptions/s'],
    ['Microsoft.EventHub', 'namespaces/EventHubs/eventhubs/hub', 'namespaces/EventHubs/eventhubs/hub'],
    ['Microsoft.EventHub', 'NAMESPACES/EVENTHUBS/ns/hub', 'namespaces/ns/eventhubs/hub'],
    ['Microsoft.EventHub', 'namespaces/EventHubs/schemagroups/g', 'namespaces/EventHubs/schemagroups/g'],
    ['Microsoft.ServiceBus', 'namespaces/Topics/privateEndpointConnections/c', 'namespaces/Topics/privateEndpointConnections/c'],
    ['Microsoft.Cdn', 'profiles/P/afdEndpoints/E/ROUTES/E/R', 'profiles/P/afdEndpoints/E/routes/R'],
    ['Microsoft.Cdn', 'profiles/P/afdEndpoints/routes/routes/r1', 'profiles/P/afdEndpoints/routes/routes/r1'],
    ['Microsoft.Cdn', 'profiles/P/afdEndpoints/P/Routes/routes/R', 'profiles/P/afdEndpoints/Routes/routes/R'],
    ['Microsoft.Cdn', 'profiles/P/afdEndpoints/P/routes', 'profiles/P/afdEndpoints/P/routes'],
    ['Microsoft.Cdn', 'profiles/routes/afdEndpoints/routes/routes/routes/routes/r', 'profiles/routes/afdEndpoints/routes/routes/r'],
    ['Microsoft.Cdn', 'profiles/P/originGroups/P/Origins/origins/R', 'profiles/P/originGroups/Origins/origins/R'],
    ['Microsoft.Cdn', 'profiles/Routes/afdEndpoints/Routes/routes/Routes/R', 'profiles/Routes/afdEndpoints/Routes/routes/R'],
    ['Microsoft.Cdn', 'profiles/Origins/originGroups/Origins/origins/Origins/O', 'profiles/Origins/originGroups/Origins/origins/O'],
    ['Microsoft.DocumentDB', 'databaseAccounts/Containers/sqlDatabases/Containers/containers/Containers/C', 'databaseAccounts/Containers/sqlDatabases/Containers/containers/C'],
    ['Microsoft.EventHub', 'NAMESPACES/EventHubs/schemagroups/g', 'namespaces/schemagroups/eventhubs/g'],
    ['Microsoft.Cdn', 'profiles/Routes/afdEndpoints/Routes/routes/Routes/routes/a', 'profiles/Routes/afdEndpoints/routes/routes/a'],
    ['Microsoft.Cdn', 'profiles/Origins/originGroups/Origins/origins/Origins/origins/a', 'profiles/Origins/originGroups/origins/origins/a'],
    ['Microsoft.DocumentDB', 'databaseAccounts/Containers/sqlDatabases/Containers/containers/Containers/containers/a', 'databaseAccounts/Containers/sqlDatabases/containers/containers/a'],
    ['Microsoft.DocumentDB', 'databaseAccounts/a/sqlDatabases/a/Containers/containers/c', 'databaseAccounts/a/sqlDatabases/Containers/containers/c'],
    ['Microsoft.DocumentDB', 'databaseAccounts/sqldatabases/SQLDATABASES/db/CONTAINERS/c', 'databaseAccounts/sqldatabases/sqlDatabases/db/containers/c'],
    ['Microsoft.DocumentDB', 'databaseAccounts/a/sqlDatabases/containers/containers/c', 'databaseAccounts/a/sqlDatabases/containers/containers/c'],
    ['Microsoft.DocumentDB', 'databaseAccounts/a/sqlDatabases/a/db/containers/a/db/c', 'databaseAccounts/a/sqlDatabases/db/containers/c'],
    ['Microsoft.DocumentDB', 'databaseAccounts/acct/sqlDatabases/storedProcedures/containers/acct/storedProcedures/items', 'databaseAccounts/acct/sqlDatabases/storedProcedures/containers/acct/storedProcedures/items'],
    ['Microsoft.DocumentDB', 'databaseAccounts/acct/sqlDatabases/userDefinedFunctions/containers/acct/userDefinedFunctions/items', 'databaseAccounts/acct/sqlDatabases/userDefinedFunctions/containers/acct/userDefinedFunctions/items'],
    ['Microsoft.DocumentDB', 'databaseAccounts/acct/sqlDatabases/triggers/containers/acct/triggers/items', 'databaseAccounts/acct/sqlDatabases/triggers/containers/acct/triggers/items'],
    ['Microsoft.DocumentDB', 'databaseAccounts/a/sqlDatabases/app/containers/app/storedProcedures', 'databaseAccounts/a/sqlDatabases/app/containers/app/storedProcedures'],
    ['Microsoft.DocumentDB', 'databaseAccounts/a/sqlDatabases/app/containers/app/storedProcedures/readSettings', 'databaseAccounts/a/sqlDatabases/app/containers/app/storedProcedures/readSettings'],
    ['Microsoft.Storage', 'storageAccounts/blobservices/blobServices/default/containers/c', 'storageAccounts/blobservices/blobServices/default/containers/c'],
    ['microsoft.web', 'SITES/Sites/SLOTS/Slots', 'sites/Sites/slots/Slots'],
  ];
  for (const [providerNamespace, typePath, expected] of cases) {
    const once = normalizeProviderRoute({ providerNamespace, typePath });
    assert.equal(once.typePath, expected, typePath);
    assert.deepEqual(normalizeProviderRoute(once), once, `${typePath} twice`);
  }
  assert.equal(normalizeProviderRoute(null), null);
  assert.equal(normalizeProviderRoute({ providerNamespace: 'microsoft.web/sites', typePath: 'slots/s' }), null);
});

test('bodies the listed spelling refuses are refused in any case, by request and by template', async t => {
  const role = '11111111-2222-4333-8444-555555555555';
  const refused = [
    { name: 'a vault name that is too short', version: '2023-07-01', type: 'Microsoft.KeyVault/vaults', odd: 'microsoft.keyvault/VAULTS', resource: 'x',
      body: { location: 'eastus', properties: { tenantId: '00000000-0000-0000-0000-000000000000', sku: { family: 'A', name: 'standard' }, accessPolicies: [] } } },
    { name: 'a role with a wildcard and notActions', version: '2022-04-01', type: 'Microsoft.Authorization/roleDefinitions', odd: 'microsoft.authorization/ROLEDEFINITIONS', resource: role,
      body: { properties: { roleName: 'wide', type: 'CustomRole', assignableScopes: [`/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/${group}`],
        permissions: [{ actions: ['*'], notActions: ['Microsoft.Authorization/*/write'] }] } } },
  ];
  for (const item of refused) {
    for (const sent of [item.type, item.odd]) {
      const direct = await world(t);
      const answer = await direct.call('PUT', `/resourceGroups/${group}/providers/${sent}/${item.resource}?api-version=${item.version}`, item.body);
      assert.ok(answer.status >= 400, `${item.name}, ${sent}: ${answer.status}`);
      assert.deepEqual(direct.store.listSubscriptionResources(direct.store.subscriptionId), [], `${item.name}, ${sent}`);

      const deployed = await world(t);
      const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
        resources: [{ type: sent, apiVersion: item.version, name: item.resource, ...item.body }] };
      const deployment = await deployed.call('PUT', `/resourceGroups/${group}/providers/Microsoft.Resources/deployments/d?api-version=2022-09-01`, { properties: { mode: 'Incremental', template } });
      assert.ok(deployment.status >= 400 || deployment.body.properties.provisioningState === 'Failed', `${item.name}, template ${sent}: ${JSON.stringify(deployment.body).slice(0, 300)}`);
      assert.deepEqual(deployed.store.listSubscriptionResources(deployed.store.subscriptionId).filter(resource => !/deployments$/i.test(resource.type)), [], `${item.name}, template ${sent}`);
    }
  }
});

test('a nested template child may repeat its parent type in another case', async t => {
  const { store, call } = await world(t);
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Network/dnszones', apiVersion: '2018-05-01', name: 'case.example', location: 'global', properties: {},
      resources: [{ type: 'Microsoft.Network/dnszones/A', apiVersion: '2018-05-01', name: 'www', properties: { TTL: 300, ARecords: [{ ipv4Address: '10.0.0.1' }] } }] }] };
  const deployment = await call('PUT', `/resourceGroups/${group}/providers/Microsoft.Resources/deployments/d?api-version=2022-09-01`, { properties: { mode: 'Incremental', template } });
  assert.equal(deployment.body.properties?.provisioningState, 'Succeeded', JSON.stringify(deployment.body).slice(0, 400));
  const record = [...store.resources.values()].find(resource => resource.name === 'www' || resource.name === 'case.example/www');
  assert.equal(record?.type.toLowerCase(), 'microsoft.network/dnszones/a');
});

test('a Service Bus rule and the rule created with the namespace share one spelling', async t => {
  const { store, call } = await world(t);
  const namespace = `/resourceGroups/${group}/providers/Microsoft.ServiceBus/namespaces/case-spelling`;
  assert.ok((await call('PUT', `${namespace}?api-version=2021-11-01`, { location: 'eastus', sku: { name: 'Standard', tier: 'Standard' } })).status < 300);
  assert.ok((await call('PUT', `${namespace}/authorizationrules/r1?api-version=2021-11-01`, { properties: { rights: ['Listen'] } })).status < 300);
  const rules = [...store.resources.values()].filter(resource => /authorizationrules$/i.test(resource.type));
  assert.equal(rules.length, 2);
  assert.deepEqual([...new Set(rules.map(resource => resource.type))], ['Microsoft.ServiceBus/namespaces/AuthorizationRules']);
});

test('the consumer group created with an event hub has the listed type', async t => {
  const { store, call } = await world(t);
  const namespace = `/resourceGroups/${group}/providers/Microsoft.EventHub/namespaces/case-spelling`;
  assert.ok((await call('PUT', `${namespace}?api-version=2024-01-01`, { location: 'eastus', sku: { name: 'Standard', tier: 'Standard' } })).status < 300);
  assert.ok((await call('PUT', `${namespace}/eventhubs/hub?api-version=2024-01-01`, { properties: { partitionCount: 1 } })).status < 300);
  const groups = [...store.resources.values()].filter(resource => /consumergroups$/i.test(resource.type));
  assert.deepEqual(groups.map(resource => resource.type), ['Microsoft.EventHub/namespaces/eventhubs/consumergroups']);
});

test('children list under a parent that shares its name with the account or profile', async t => {
  const { call } = await world(t);
  const put = async (path, version, body) => assert.ok((await call('PUT', `/resourceGroups/${group}/providers/${path}?api-version=${version}`, body)).status < 300, path);
  const listed = async (path, version) => {
    const answer = await call('GET', `/resourceGroups/${group}/providers/${path}?api-version=${version}`);
    assert.equal(answer.status, 200, path);
    return answer.body.value.map(item => item.name.split('/').at(-1));
  };
  const profile = 'Microsoft.Cdn/profiles/shop';
  await put(profile, '2024-02-01', { location: 'global', sku: { name: 'Standard_AzureFrontDoor' }, properties: {} });
  await put(`${profile}/originGroups/shop`, '2024-02-01', { properties: { loadBalancingSettings: { sampleSize: 4, successfulSamplesRequired: 3 } } });
  await put(`${profile}/originGroups/shop/origins/o1`, '2024-02-01', { properties: { hostName: 'a.example.com' } });
  assert.deepEqual(await listed(`${profile}/originGroups/shop/origins`, '2024-02-01'), ['o1']);
  await put(`${profile}/afdEndpoints/shop`, '2024-02-01', { location: 'global', properties: {} });
  assert.deepEqual(await listed(`${profile}/afdEndpoints/shop/routes`, '2024-02-01'), []);

  const account = 'Microsoft.DocumentDB/databaseAccounts/shop';
  await put(account, '2024-05-15', { location: 'eastus', kind: 'GlobalDocumentDB', properties: { databaseAccountOfferType: 'Standard', locations: [{ locationName: 'eastus', failoverPriority: 0 }] } });
  for (let poll = 0; poll < 8; poll += 1) await call('GET', `/resourceGroups/${group}/providers/${account}?api-version=2024-05-15`);
  await put(`${account}/sqlDatabases/shop`, '2024-05-15', { properties: { resource: { id: 'shop' } } });
  await put(`${account}/sqlDatabases/shop/containers/c1`, '2024-05-15', { properties: { resource: { id: 'c1', partitionKey: { paths: ['/p'], kind: 'Hash' } } } });
  assert.deepEqual(await listed(`${account}/sqlDatabases/shop/containers`, '2024-05-15'), ['c1']);
});

test('an extension resource is read and stored in the listed spelling, whatever case its own type and its parent\'s are sent in', async t => {
  const { store, call } = await world(t);
  const groupId = `/subscriptions/${store.subscriptionId}/resourceGroups/${group}`;
  const accountId = `${groupId}/providers/Microsoft.Storage/storageAccounts/extcase01`;
  assert.ok((await call('PUT', `/resourceGroups/${group}/providers/Microsoft.Storage/storageAccounts/extcase01?api-version=2023-05-01`,
    { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} })).status < 300);
  for (let poll = 0; poll < 6; poll += 1) await call('GET', `/resourceGroups/${group}/providers/Microsoft.Storage/storageAccounts/extcase01?api-version=2023-05-01`);
  const parent = odd => `/resourceGroups/${group}/providers/${odd ? 'microsoft.storage/STORAGEACCOUNTS' : 'Microsoft.Storage/storageAccounts'}/extcase01`;
  const role = `/subscriptions/${store.subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/acdd72a7-3385-48ef-bd42-f606fba81ae7`;
  const kinds = [
    { status: 200, type: 'Microsoft.Insights/diagnosticSettings', version: '2021-05-01-preview', name: index => `d${index}`,
      body: { properties: { logs: [], metrics: [{ category: 'Transaction', enabled: true }], storageAccountId: accountId } } },
    { type: 'Microsoft.Authorization/locks', version: '2020-05-01', name: index => `l${index}`, body: { properties: { level: 'CanNotDelete' } } },
    { type: 'Microsoft.Authorization/roleAssignments', version: '2022-04-01', name: index => `11111111-2222-4333-8444-55555555555${index}`,
      body: { properties: { roleDefinitionId: role, principalId: '99999999-2222-4333-8444-555555555555', principalType: 'ServicePrincipal' } } },
    { type: 'Microsoft.EventGrid/eventSubscriptions', version: '2022-06-15', name: index => `e${index}`,
      body: { properties: { destination: { endpointType: 'WebHook', properties: { endpointUrl: 'https://example.invalid/hook' } } } } },
  ];
  for (const kind of kinds) {
    let index = 0;
    for (const oddParent of [false, true]) {
      for (const sentType of spellings(kind.type)) {
        const name = kind.name(index++);
        const path = `${parent(oddParent)}/providers/${sentType}/${name}?api-version=${kind.version}`;
        const label = `${sentType} under ${oddParent ? 'an odd-case' : 'the listed'} parent`;
        const created = await call('PUT', path, kind.body);
        assert.equal(created.status, kind.status ?? 201, `${label}: ${JSON.stringify(created.body).slice(0, 200)}`);
        assert.equal(created.body.id, `${accountId}/providers/${kind.type}/${name}`, label);
        assert.equal(created.body.type, kind.type, label);
        assert.equal((await call('GET', path)).body.id, created.body.id, label);
      }
    }
  }
});

test('a template scope in another case deploys an extension resource under the listed spelling', async t => {
  const { store, call } = await world(t);
  const accountId = `/subscriptions/${store.subscriptionId}/resourceGroups/${group}/providers/Microsoft.Storage/storageAccounts/extcase02`;
  assert.ok((await call('PUT', `/resourceGroups/${group}/providers/Microsoft.Storage/storageAccounts/extcase02?api-version=2023-05-01`,
    { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} })).status < 300);
  for (let poll = 0; poll < 6; poll += 1) await call('GET', `/resourceGroups/${group}/providers/Microsoft.Storage/storageAccounts/extcase02?api-version=2023-05-01`);
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'microsoft.authorization/LOCKS', apiVersion: '2020-05-01', name: 'keep', scope: 'microsoft.storage/STORAGEACCOUNTS/extcase02', properties: { level: 'CanNotDelete' } }] };
  const deployment = await call('PUT', `/resourceGroups/${group}/providers/Microsoft.Resources/deployments/d?api-version=2022-09-01`, { properties: { mode: 'Incremental', template } });
  assert.equal(deployment.body.properties?.provisioningState, 'Succeeded', JSON.stringify(deployment.body).slice(0, 400));
  assert.deepEqual([...store.managementLocks.values()].map(lock => lock.id), [`${accountId}/providers/Microsoft.Authorization/locks/keep`]);
});

test('a policy assignment and exemption sent under an odd-case parent are stored under the listed spelling', async t => {
  const { store, call } = await world(t);
  const subscription = `/subscriptions/${store.subscriptionId}`;
  const accountId = `${subscription}/resourceGroups/${group}/providers/Microsoft.Storage/storageAccounts/extcase03`;
  const listed = `/resourceGroups/${group}/providers/Microsoft.Storage/storageAccounts/extcase03`;
  const odd = `/resourceGroups/${group}/providers/microsoft.storage/STORAGEACCOUNTS/extcase03`;
  assert.ok((await call('PUT', `${listed}?api-version=2023-05-01`, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} })).status < 300);
  for (let poll = 0; poll < 6; poll += 1) await call('GET', `${listed}?api-version=2023-05-01`);
  const definition = `${subscription}/providers/Microsoft.Authorization/policyDefinitions/audit-accounts`;
  assert.ok((await call('PUT', '/providers/Microsoft.Authorization/policyDefinitions/audit-accounts?api-version=2023-04-01',
    { properties: { mode: 'All', policyRule: { if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts' }, then: { effect: 'audit' } } } })).status < 300);

  const assignment = await call('PUT', `${odd}/providers/microsoft.authorization/POLICYASSIGNMENTS/watch?api-version=2023-04-01`, { properties: { policyDefinitionId: definition } });
  assert.equal(assignment.status, 201, JSON.stringify(assignment.body).slice(0, 300));
  assert.equal(assignment.body.id, `${accountId}/providers/Microsoft.Authorization/policyAssignments/watch`);
  assert.equal(assignment.body.properties.scope, accountId);

  const exemption = await call('PUT', `${odd}/providers/microsoft.authorization/POLICYEXEMPTIONS/waive?api-version=2022-07-01-preview`,
    { properties: { policyAssignmentId: assignment.body.id, exemptionCategory: 'Waiver' } });
  assert.equal(exemption.status, 201, JSON.stringify(exemption.body).slice(0, 300));
  assert.equal(exemption.body.id, `${accountId}/providers/Microsoft.Authorization/policyExemptions/waive`);
});
