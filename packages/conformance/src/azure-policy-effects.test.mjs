import { createReplayTransport } from './arm-replay-transport.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedLocations, identityPath, policyFixture, subscriptionScope } from './azure-policy-fixture.mjs';

const definitionId = name => `${subscriptionScope}/providers/Microsoft.Authorization/policyDefinitions/${name}`;
const identityApi = '2023-01-31';
const storageApi = '2023-05-01';
const contributor = '/providers/Microsoft.Authorization/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c';
const managedIdentity = { location: 'westus2', identity: { type: 'SystemAssigned' } };
const storageBody = (extra = {}) => ({ location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {}, ...extra });

async function waitForStorage(f, path) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const read = await f.call('GET', path, undefined, storageApi);
    if (read.body?.properties?.provisioningState === 'Succeeded') return read;
  }
  throw new Error(`${path} did not finish provisioning`);
}

async function locationsAssigned(f, scope = subscriptionScope, extra = {}) {
  assert.equal((await f.definition('allowed-locations', allowedLocations)).status, 201);
  const assignment = await f.assign(scope, 'locations', { displayName: 'Only West US 2', policyDefinitionId: definitionId('allowed-locations'),
    parameters: { listOfAllowedLocations: { value: ['westus2'] } }, ...extra });
  assert.equal(assignment.status, 201, JSON.stringify(assignment.body));
  return assignment.body;
}

test('deny rejects a resource PUT with 403 RequestDisallowedByPolicy and the policy identifiers', async t => {
  const f = await policyFixture(t);
  const assignment = await locationsAssigned(f);
  const group = f.group('policy-rg');
  const denied = await f.call('PUT', identityPath(group, 'east'), { location: 'eastus' }, identityApi);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, 'RequestDisallowedByPolicy');
  assert.equal(denied.body.error.target, 'east');
  assert.match(denied.body.error.message, /^Resource 'east' was disallowed by policy\. Policy identifiers: '\[\{"policyAssignment":\{"name":"Only West US 2"/);
  const info = denied.body.error.additionalInfo[0];
  assert.equal(info.type, 'PolicyViolation');
  assert.equal(info.info.policyDefinitionId, definitionId('allowed-locations'));
  assert.equal(info.info.policyAssignmentId, assignment.id);
  assert.equal(info.info.policyDefinitionEffect, 'deny');
  assert.deepEqual(info.info.policyAssignmentParameters, { listOfAllowedLocations: { value: ['westus2'] } });
  assert.deepEqual(info.info.evaluationDetails.evaluatedExpressions[0], { result: 'True', expressionKind: 'Field', expression: 'location', path: 'location',
    expressionValue: 'eastus', targetValue: ['westus2'], operator: 'NotIn' });
  assert.equal((await f.call('GET', identityPath(group, 'east'), undefined, identityApi)).status, 404, 'nothing was written');
  assert.ok((await f.call('PUT', identityPath(group, 'west'), { location: 'westus2' }, identityApi)).status < 300);

  const message = await f.assign(subscriptionScope, 'locations', { ...assignment.properties, nonComplianceMessages: [{ message: 'Use West US 2.' }] });
  assert.equal(message.status, 201);
  const reasons = await f.call('PUT', identityPath(group, 'east'), { location: 'eastus' }, identityApi);
  assert.equal(reasons.body.error.message, "Resource 'east' was disallowed by policy. Reasons: 'Use West US 2.'. See error details for policy resource IDs.");

  const groupDenied = await f.call('PUT', f.group('east-rg'), { location: 'eastus' }, '2021-04-01');
  assert.ok(groupDenied.status < 300, 'Indexed mode does not evaluate resource groups');
});

test('deny in a template deployment fails preflight with InvalidTemplateDeployment and writes nothing', async t => {
  const f = await policyFixture(t);
  await locationsAssigned(f);
  const group = f.group('policy-rg');
  const template = location => ({ properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    parameters: { location: { type: 'string', defaultValue: location } },
    resources: [
      { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: identityApi, name: 'first', location: 'westus2' },
      { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: identityApi, name: 'second', location: "[parameters('location')]" },
    ] } } });
  const denied = await f.call('PUT', `${group}/providers/Microsoft.Resources/deployments/blocked`, template('eastus'), '2021-04-01');
  assert.equal(denied.status, 400);
  assert.equal(denied.body.error.code, 'InvalidTemplateDeployment');
  assert.equal(denied.body.error.message, "The template deployment 'blocked' failed because of policy violation. Please see details for more information.");
  assert.equal(denied.body.error.details[0].code, 'RequestDisallowedByPolicy');
  assert.equal(denied.body.error.details[0].target, 'second');
  assert.equal(denied.body.error.details[0].additionalInfo[0].info.policyDefinitionId, definitionId('allowed-locations'));
  assert.equal((await f.call('GET', identityPath(group, 'first'), undefined, identityApi)).status, 404, 'preflight runs before any resource is written');

  const allowed = await f.call('PUT', `${group}/providers/Microsoft.Resources/deployments/allowed`, template('westus2'), '2021-04-01');
  assert.equal(allowed.status, 201);
  assert.equal(allowed.body.properties.provisioningState, 'Succeeded');
});

test('policies see the zones that a network write keeps', async t => {
  const f = await policyFixture(t), group = f.group('policy-rg'), networkApi = '2024-05-01';
  const defined = await f.definition('needs-zones', { mode: 'All', policyRule: { if: { allOf: [{ field: 'type', equals: 'Microsoft.Network/publicIPAddresses' },
    { field: 'Microsoft.Network/publicIPAddresses/zones', exists: false }] }, then: { effect: 'deny' } } });
  assert.equal(defined.status, 201, JSON.stringify(defined.body));
  assert.equal((await f.assign(group, 'zones', { policyDefinitionId: definitionId('needs-zones') })).status, 201);
  const address = `${group}/providers/Microsoft.Network/publicIPAddresses/web`;
  const body = { location: 'westus2', sku: { name: 'Standard' }, properties: { publicIPAllocationMethod: 'Static' } };
  assert.equal((await f.call('PUT', address, body, networkApi)).status, 403);
  assert.equal((await f.call('PUT', address, { ...body, zones: ['1'] }, networkApi)).status, 201);
  assert.equal((await f.call('PUT', address, body, networkApi)).status, 200);
  const deployed = await f.call('PUT', `${group}/providers/Microsoft.Resources/deployments/again`, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Network/publicIPAddresses', apiVersion: networkApi, name: 'web', ...body }] } } }, '2021-04-01');
  assert.equal(deployed.body.properties?.provisioningState, 'Succeeded', JSON.stringify(deployed.body));
  assert.deepEqual((await f.call('GET', address, undefined, networkApi)).body.zones, ['1']);
});

test('DoNotEnforce, notScopes and exemptions stop a deny', async t => {
  const f = await policyFixture(t, ['policy-rg', 'excluded-rg', 'exempt-rg']);
  const assignment = await locationsAssigned(f, subscriptionScope, { notScopes: [f.group('excluded-rg')] });
  assert.equal((await f.call('PUT', identityPath(f.group('policy-rg'), 'east'), { location: 'eastus' }, identityApi)).status, 403);
  assert.ok((await f.call('PUT', identityPath(f.group('excluded-rg'), 'east'), { location: 'eastus' }, identityApi)).status < 300, 'notScopes are not evaluated');
  const exemption = await f.call('PUT', `${f.group('exempt-rg')}/providers/Microsoft.Authorization/policyExemptions/waived`,
    { properties: { policyAssignmentId: assignment.id, exemptionCategory: 'Waiver' } }, '2022-07-01-preview');
  assert.equal(exemption.status, 201);
  assert.ok((await f.call('PUT', identityPath(f.group('exempt-rg'), 'east'), { location: 'eastus' }, identityApi)).status < 300, 'an exempt resource is not denied');
  const expired = await f.call('PUT', `${f.group('exempt-rg')}/providers/Microsoft.Authorization/policyExemptions/waived`,
    { properties: { policyAssignmentId: assignment.id, exemptionCategory: 'Waiver', expiresOn: '2020-01-01T00:00:00Z' } }, '2022-07-01-preview');
  assert.equal(expired.status, 200);
  assert.equal((await f.call('PUT', identityPath(f.group('exempt-rg'), 'east2'), { location: 'eastus' }, identityApi)).status, 403, 'an expired exemption no longer applies');

  const relaxed = await f.assign(subscriptionScope, 'locations', { ...assignment.properties, enforcementMode: 'DoNotEnforce' });
  assert.equal(relaxed.body.properties.enforcementMode, 'DoNotEnforce');
  assert.ok((await f.call('PUT', identityPath(f.group('policy-rg'), 'east'), { location: 'eastus' }, identityApi)).status < 300, 'DoNotEnforce does not deny');
});

test('SQL connection policies keep tags added by modify', async t => {
  const f = await policyFixture(t);
  const server = `${f.group('policy-rg')}/providers/Microsoft.Sql/servers/sql1`;
  const path = server + '/connectionPolicies/default';
  const api = '2023-08-01';
  assert.equal((await f.call('PUT', server, { location: 'westus2', properties: {} }, api)).status, 201);
  assert.equal((await f.definition('tag', { mode: 'All', policyRule: {
    if: { field: 'type', equals: 'Microsoft.Sql/servers/connectionPolicies' },
    then: { effect: 'modify', details: { roleDefinitionIds: [contributor], operations: [
      { operation: 'add', field: "tags['env']", value: 'dev' },
    ] } },
  } })).status, 201);
  assert.equal((await f.assign(subscriptionScope, 'tag', { policyDefinitionId: definitionId('tag') }, managedIdentity)).status, 201);
  assert.equal((await f.call('PUT', path, { properties: { connectionType: 'Default' } }, api)).status, 200);
  assert.deepEqual((await f.call('GET', path, undefined, api)).body.tags, { env: 'dev' });
});

test('a managed cluster PUT evaluates submitted credentials and records the denial', async t => {
  const f = await policyFixture(t);
  const type = 'Microsoft.ContainerService/managedClusters', path = `${f.group('policy-rg')}/providers/${type}/orders`;
  const marker = crypto.randomUUID();
  const properties = { servicePrincipalProfile: { clientId: 'orders', secret: marker },
    windowsProfile: { adminPassword: marker }, aadProfile: { serverAppSecret: marker },
    httpProxyConfig: { httpProxy: `http://user:${marker}@proxy.example`, httpsProxy: `https://user:${marker}@proxy.example` } };
  const fields = ['servicePrincipalProfile.secret', 'windowsProfile.adminPassword', 'aadProfile.serverAppSecret',
    'httpProxyConfig.httpProxy', 'httpProxyConfig.httpsProxy'];
  const allOf = fields.map(field => ({ field: `${type}/${field}`, exists: true }));
  await f.definition('credentials', { mode: 'All', policyRule: { if: { allOf }, then: { effect: 'deny' } } });
  const assignment = await f.assign(subscriptionScope, 'credentials', { policyDefinitionId: definitionId('credentials') });
  const denied = await f.call('PUT', path, { location: 'eastus', properties }, '2024-02-01');
  assert.equal(denied.status, 403);
  const { evaluatedExpressions } = denied.body.error.additionalInfo[0].info.evaluationDetails;
  assert.deepEqual(evaluatedExpressions.map(item => item.expressionValue), fields.map(() => '********'));
  assert.ok(!JSON.stringify(denied.body).includes(marker));
  const [event] = (await f.call('GET', '/_globalstack/policy/events')).body.value;
  assert.deepEqual([event.kind, event.resourceId, event.policyAssignmentId], ['deny', path, assignment.body.id]);
});

test('a managed cluster tag PATCH refuses a policy change outside the tags', async t => {
  const f = await policyFixture(t);
  const type = 'Microsoft.ContainerService/managedClusters', api = '2024-02-01';
  const path = `${f.group('policy-rg')}/providers/${type}/orders`;
  assert.equal((await f.call('PUT', path, { location: 'westus2', identity: { type: 'SystemAssigned' }, properties: { dnsPrefix: 'orders', disableLocalAccounts: false,
    ServicePrincipalProfile: { clientId: 'orders', Secret: 'synthetic' },
    httpProxyConfig: { httpProxy: '//orders:synthetic@proxy.example:8080', httpsProxy: 'socks5://orders:synthetic@proxy.example:8080/path@x' },
    agentPoolProfiles: [{ name: 'systempool', mode: 'System', count: 1, vmSize: 'Standard_DS2_v2', osType: 'Linux' }] } }, api)).status, 201);
  for (let reads = 0; reads < 3; reads += 1) await f.call('GET', path, undefined, api);
  const modify = async (name, field, value) => {
    assert.equal((await f.definition(name, { mode: 'All', policyRule: { if: { field: 'type', equals: type },
      then: { effect: 'modify', details: { roleDefinitionIds: [contributor], operations: [{ operation: 'addOrReplace', field, value }] } } } })).status, 201);
    assert.equal((await f.assign(subscriptionScope, name, { policyDefinitionId: definitionId(name) }, managedIdentity)).status, 201);
  };
  await modify('owner', "tags['owner']", 'platform');
  const tagged = await f.call('PATCH', path, { tags: { env: 'dev' } }, api);
  assert.equal(tagged.status, 200);
  assert.deepEqual(tagged.body.tags, { env: 'dev', owner: 'platform' });
  assert.ok(!JSON.stringify(tagged.body).includes('synthetic'));
  assert.equal((await f.definition('secret', { mode: 'All', policyRule: { if: { allOf: [
    { field: 'type', equals: type }, { field: "tags['env']", equals: 'secret' },
    { field: `${type}/servicePrincipalProfile.secret`, exists: false },
    { field: `${type}/httpProxyConfig.httpProxy`, equals: '//proxy.example:8080' },
    { field: `${type}/httpProxyConfig.httpsProxy`, equals: 'socks5://proxy.example:8080/path@x' }] }, then: { effect: 'deny' } } })).status, 201);
  assert.equal((await f.assign(subscriptionScope, 'secret', { policyDefinitionId: definitionId('secret') })).status, 201);
  const denied = await f.call('PATCH', path, { tags: { env: 'secret' } }, api);
  assert.equal(denied.status, 403);
  assert.ok(!JSON.stringify(denied.body).includes('synthetic'));
  await modify('accounts', `${type}/disableLocalAccounts`, true);
  const events = async () => (await f.call('GET', '/_globalstack/policy/events')).body.value.length;
  const before = await events();
  const refused = await f.call('PATCH', path, { tags: { env: 'test' } }, api);
  assert.equal(await events(), before);
  assert.equal(refused.status, 501);
  assert.equal(refused.body.error.code, 'GlobalStackPolicyEffectNotSupported');
  const stored = (await f.call('GET', path, undefined, api)).body;
  assert.deepEqual([stored.tags, stored.properties.disableLocalAccounts], [{ env: 'dev', owner: 'platform' }, false]);
  assert.equal((await f.definition('range', { mode: 'All', policyRule: { if: { allOf: [{ field: 'type', equals: type },
    { value: "[ipRangeContains('2001:db8::/32', '2001:db8::1')]", equals: true }] }, then: { effect: 'audit' } } })).status, 201);
  assert.equal((await f.assign(subscriptionScope, 'range', { policyDefinitionId: definitionId('range') })).status, 201);
  const count = await events();
  assert.equal((await f.call('PATCH', path, { tags: { env: 'test' } }, api)).status, 501);
  assert.equal(await events(), count);
});

test('modify adds, replaces and removes tags and aliases before the write', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('tags-and-tls', { mode: 'Indexed', parameters: { tagValue: { type: 'String' } },
    policyRule: { if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts' }, then: { effect: 'modify', details: {
      roleDefinitionIds: [contributor], conflictEffect: 'audit', operations: [
        { operation: 'addOrReplace', field: "tags['costCenter']", value: "[parameters('tagValue')]" },
        { operation: 'add', field: "tags['env']", value: 'dev' },
        { operation: 'remove', field: "tags['temporary']" },
        { operation: 'addOrReplace', field: 'Microsoft.Storage/storageAccounts/minimumTlsVersion', value: 'TLS1_2' },
        { operation: 'addOrReplace', field: 'Microsoft.Storage/storageAccounts/allowBlobPublicAccess', value: false, condition: "[equals(field('kind'), 'StorageV2')]" },
      ] } } } })).status, 201);
  const assignment = await f.assign(subscriptionScope, 'tags-and-tls', { policyDefinitionId: definitionId('tags-and-tls'), parameters: { tagValue: { value: 'cc-42' } } }, managedIdentity);
  assert.equal(assignment.status, 201, JSON.stringify(assignment.body));
  const path = `${f.group('policy-rg')}/providers/Microsoft.Storage/storageAccounts/modified01`;
  const put = await f.call('PUT', path, storageBody({ tags: { env: 'prod', temporary: 'yes', CostCenter: 'old' }, properties: { minimumTlsVersion: 'TLS1_0' } }), storageApi);
  assert.ok(put.status < 300, JSON.stringify(put.body));
  const account = await waitForStorage(f, path);
  assert.deepEqual(account.body.tags, { env: 'prod', costCenter: 'cc-42' }, 'add keeps an existing tag; addOrReplace replaces it case-insensitively; remove deletes');
  assert.equal(account.body.properties.minimumTlsVersion, 'TLS1_2');
  assert.equal(account.body.properties.allowBlobPublicAccess, false);
  const events = await f.call('GET', '/_globalstack/policy/events');
  assert.ok(events.body.value.some(event => event.kind === 'modify' && event.policyAssignmentId === assignment.body.id));
});

test('append adds fields and turns a conflicting value into a deny', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('append-rule', { mode: 'Indexed', policyRule: { if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts' }, then: { effect: 'append', details: [
    { field: "tags['managedBy']", value: 'platform' },
    { field: 'Microsoft.Storage/storageAccounts/networkAcls.ipRules[*]', value: { value: '10.0.0.0/8', action: 'Allow' } },
  ] } } })).status, 201);
  assert.equal((await f.assign(subscriptionScope, 'append-rule', { policyDefinitionId: definitionId('append-rule') })).status, 201);
  const group = f.group('policy-rg');
  const path = `${group}/providers/Microsoft.Storage/storageAccounts/appended01`;
  const put = await f.call('PUT', path, storageBody({ properties: { networkAcls: { defaultAction: 'Deny', ipRules: [{ value: '192.168.0.0/16', action: 'Allow' }] } } }), storageApi);
  assert.ok(put.status < 300, JSON.stringify(put.body));
  const account = await waitForStorage(f, path);
  assert.equal(account.body.tags.managedBy, 'platform');
  assert.deepEqual(account.body.properties.networkAcls.ipRules.map(rule => rule.value), ['192.168.0.0/16', '10.0.0.0/8']);
  const conflict = await f.call('PUT', `${group}/providers/Microsoft.Storage/storageAccounts/appended02`, storageBody({ tags: { managedBy: 'someone' } }), storageApi);
  assert.equal(conflict.status, 403);
  assert.equal(conflict.body.error.code, 'RequestDisallowedByPolicy');
  assert.equal(conflict.body.error.additionalInfo[0].info.policyDefinitionEffect, 'append');
});

test('count with where denies storage accounts that allow every address', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('no-open-rules', { mode: 'Indexed', policyRule: { if: { allOf: [
    { field: 'type', equals: 'Microsoft.Storage/storageAccounts' },
    { count: { field: 'Microsoft.Storage/storageAccounts/networkAcls.ipRules[*]', where: { field: 'Microsoft.Storage/storageAccounts/networkAcls.ipRules[*].value', in: ['0.0.0.0/0', '*'] } }, greater: 0 },
  ] }, then: { effect: 'deny' } } })).status, 201);
  assert.equal((await f.assign(f.group('policy-rg'), 'no-open-rules', { policyDefinitionId: definitionId('no-open-rules') })).status, 201);
  const account = (name, rules) => f.call('PUT', `${f.group('policy-rg')}/providers/Microsoft.Storage/storageAccounts/${name}`,
    storageBody({ properties: { networkAcls: { defaultAction: 'Deny', ipRules: rules.map(value => ({ value, action: 'Allow' })) } } }), storageApi);
  assert.equal((await account('open01', ['10.0.0.0/8', '0.0.0.0/0'])).status, 403);
  assert.ok((await account('closed01', ['10.0.0.0/8'])).status < 300);
  assert.ok((await account('empty01', [])).status < 300);
});

test('deployIfNotExists deploys the embedded template when the existence condition fails', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('group-identity', { mode: 'All', policyRule: {
    if: { field: 'type', equals: 'Microsoft.Resources/subscriptions/resourceGroups' },
    then: { effect: 'deployIfNotExists', details: {
      type: 'Microsoft.ManagedIdentity/userAssignedIdentities', name: 'policy-identity', roleDefinitionIds: [contributor],
      existenceCondition: { field: 'location', equals: "[field('location')]" },
      deployment: { properties: { mode: 'incremental', parameters: { location: { value: "[field('location')]" }, owner: { value: "[field('name')]" } }, template: {
        $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
        parameters: { location: { type: 'string' }, owner: { type: 'string' } },
        resources: [{ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: identityApi, name: 'policy-identity', location: "[parameters('location')]", tags: { owner: "[parameters('owner')]" } }],
      } } },
    } } } })).status, 201);
  const assignment = await f.assign(subscriptionScope, 'group-identity', { policyDefinitionId: definitionId('group-identity') }, managedIdentity);
  assert.equal(assignment.status, 201);
  assert.equal((await f.call('GET', identityPath(f.group('policy-rg'), 'policy-identity'), undefined, identityApi)).status, 404, 'existing resources are not remediated by an assignment');

  assert.ok((await f.call('PUT', f.group('dine-rg'), { location: 'westus2' }, '2021-04-01')).status < 300);
  const deployed = await f.call('GET', identityPath(f.group('dine-rg'), 'policy-identity'), undefined, identityApi);
  assert.equal(deployed.status, 200);
  assert.equal(deployed.body.tags.owner, 'dine-rg');
  const events = (await f.call('GET', '/_globalstack/policy/events')).body.value.filter(event => event.kind === 'deployIfNotExists');
  assert.equal(events.length, 1);
  assert.equal(events[0].provisioningState, 'Succeeded');
  assert.match(events[0].deploymentId, /\/resourceGroups\/dine-rg\/providers\/Microsoft\.Resources\/deployments\/PolicyDeployment_\d+$/);
  const deployment = await f.call('GET', events[0].deploymentId, undefined, '2021-04-01');
  assert.equal(deployment.body.properties.provisioningState, 'Succeeded');

  assert.ok((await f.call('PUT', f.group('dine-rg'), { location: 'westus2', tags: { touched: 'yes' } }, '2021-04-01')).status < 300);
  assert.equal((await f.call('GET', '/_globalstack/policy/events')).body.value.filter(event => event.kind === 'deployIfNotExists').length, 1, 'a compliant update deploys nothing');
});

test('deployIfNotExists waits for the resource to finish provisioning', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('audit-container', { mode: 'Indexed', policyRule: {
    if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts' },
    then: { effect: 'deployIfNotExists', details: {
      type: 'Microsoft.Storage/storageAccounts/blobServices/containers', name: 'audit', roleDefinitionIds: [contributor],
      deployment: { properties: { mode: 'incremental', parameters: { account: { value: "[field('name')]" } }, template: {
        $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
        parameters: { account: { type: 'string' } },
        resources: [{ type: 'Microsoft.Storage/storageAccounts/blobServices/containers', apiVersion: storageApi, name: "[concat(parameters('account'), '/default/audit')]", properties: {} }],
      } } },
    } } } })).status, 201);
  assert.equal((await f.assign(subscriptionScope, 'audit-container', { policyDefinitionId: definitionId('audit-container') }, managedIdentity)).status, 201);
  const path = `${f.group('policy-rg')}/providers/Microsoft.Storage/storageAccounts/remediated01`;
  assert.ok((await f.call('PUT', path, storageBody(), storageApi)).status < 300);
  await waitForStorage(f, path);
  const container = await f.call('GET', `${path}/blobServices/default/containers/audit`, undefined, storageApi);
  assert.equal(container.status, 200, JSON.stringify(container.body));
});

test('a PATCH is evaluated on the resulting resource, not only the fields it sends', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('tls12', { mode: 'Indexed', policyRule: { if: { allOf: [
    { field: 'type', equals: 'Microsoft.Storage/storageAccounts' },
    { field: 'Microsoft.Storage/storageAccounts/minimumTlsVersion', notEquals: 'TLS1_2' },
  ] }, then: { effect: 'deny' } } })).status, 201);
  assert.equal((await f.assign(subscriptionScope, 'tls12', { policyDefinitionId: definitionId('tls12') })).status, 201);
  const path = `${f.group('policy-rg')}/providers/Microsoft.Storage/storageAccounts/patched01`;
  assert.equal((await f.call('PUT', path, storageBody(), storageApi)).status, 403, 'a missing minimumTlsVersion is not TLS1_2');
  assert.ok((await f.call('PUT', path, storageBody({ properties: { minimumTlsVersion: 'TLS1_2' } }), storageApi)).status < 300);
  await waitForStorage(f, path);
  const tagged = await f.call('PATCH', path, { tags: { env: 'dev' } }, storageApi);
  assert.equal(tagged.status, 200, JSON.stringify(tagged.body));
  const downgraded = await f.call('PATCH', path, { properties: { minimumTlsVersion: 'TLS1_0' } }, storageApi);
  assert.equal(downgraded.status, 403);
  assert.equal((await f.call('GET', path, undefined, storageApi)).body.properties.minimumTlsVersion, 'TLS1_2');
});

test('denied SQL setting writes preserve stored properties', async t => {
  const f = await policyFixture(t);
  const group = f.group('policy-rg');
  const server = group + '/providers/Microsoft.Sql/servers/sql1';
  const db = server + '/databases/orders';
  const sql = (method, path, properties) => f.call(method, path, properties && { properties }, '2023-08-01');
  for (const path of [server, db]) assert.ok((await f.call('PUT', path, { location: 'westus2', properties: {} }, '2023-08-01')).status < 300);
  const geo = db + '/geoBackupPolicies/Default';
  const short = db + '/backupShortTermRetentionPolicies/default';
  assert.equal((await sql('PUT', geo, { state: 'Disabled' })).status, 200);
  const type = 'Microsoft.Sql/servers/databases/geoBackupPolicies';
  assert.equal((await f.definition('remove-state', { mode: 'All', policyRule: {
    if: { field: 'type', equals: type }, then: { effect: 'modify', details: {
      roleDefinitionIds: [contributor], operations: [{ operation: 'remove', field: type + '/state' }],
    } },
  } })).status, 201);
  const removal = await f.assign(group, 'remove-state', { policyDefinitionId: definitionId('remove-state') }, managedIdentity);
  assert.equal(removal.status, 201);
  assert.equal((await sql('PUT', geo, { state: 'Enabled' })).status, 400);
  assert.deepEqual((await sql('GET', geo)).body.properties, { state: 'Disabled' });
  assert.ok((await f.call('DELETE', removal.body.id)).status < 300);
  const alerts = 'Microsoft.Sql/servers/databases/securityAlertPolicies';
  assert.equal((await f.definition('missing-key', { mode: 'All', policyRule: {
    if: { allOf: [{ field: 'type', equals: alerts }, { field: alerts + '/storageAccountAccessKey', exists: 'false' },
      { field: alerts + '/retentionDays', equals: 7 }] },
    then: { effect: 'deny' },
  } })).status, 201);
  assert.equal((await f.assign(group, 'missing-key', { policyDefinitionId: definitionId('missing-key') })).status, 201);
  const alert = { type: alerts, name: 'sql1/orders/default', apiVersion: '2023-08-01', properties: {
    state: 'Enabled', StorageAccountAccessKey: 'ignored-key', retentionDays: `[reference('${short}', '2023-08-01').retentionDays]`,
  } };
  const deploy = resources => f.call('PUT', group + '/providers/Microsoft.Resources/deployments/alerts', {
    properties: { mode: 'Incremental', template: { resources } },
  }, '2022-09-01');
  const denied = await deploy([
    { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: identityApi, name: 'first', location: 'westus2' },
    { ...alert, properties: { ...alert.properties, retentionDays: 7 } },
  ]);
  assert.equal(denied.body.error.code, 'InvalidTemplateDeployment');
  assert.equal(denied.body.error.details[0].code, 'RequestDisallowedByPolicy');
  assert.doesNotMatch(JSON.stringify(denied.body.error), /ignored-key/);
  assert.equal((await f.call('GET', identityPath(group, 'first'), undefined, identityApi)).status, 404);
  const applied = await deploy([
    { type: 'Microsoft.Sql/servers/databases/backupShortTermRetentionPolicies', name: alert.name, apiVersion: alert.apiVersion, properties: { retentionDays: 14 } },
    { ...alert, dependsOn: [short] },
  ]);
  assert.equal(applied.body.properties.provisioningState, 'Succeeded');
  assert.equal((await sql('GET', db + '/securityAlertPolicies/default')).body.properties.retentionDays, 14);
  assert.equal((await f.definition('deny-sql', { mode: 'All', policyRule: {
    if: { field: 'type', like: 'Microsoft.Sql/servers/*' }, then: { effect: 'deny' },
  } })).status, 201);
  assert.equal((await f.assign(group, 'deny-sql', { policyDefinitionId: definitionId('deny-sql') })).status, 201);
  for (const [method, path, change] of [['PUT', geo, { state: 'Enabled' }], ['PATCH', short, { retentionDays: 7 }]]) {
    const denied = await sql(method, path, change);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.code, 'RequestDisallowedByPolicy');
  }
  assert.deepEqual((await sql('GET', geo)).body.properties, { state: 'Disabled' });
  assert.deepEqual((await sql('GET', short)).body.properties, { retentionDays: 14 });
});

for (const database of [false, true]) test(`policies and references omit the SQL ${database ? 'database' : 'server'} audit key`, async t => {
  const f = await policyFixture(t), group = f.group('policy-rg'), api = '2023-08-01';
  const server = group + '/providers/Microsoft.Sql/servers/sql1';
  const parent = database ? server + '/databases/orders' : server;
  const id = parent + '/auditingSettings/default';
  const type = database ? 'Microsoft.Sql/servers/databases/auditingSettings' : 'Microsoft.Sql/servers/auditingSettings';
  await f.call('PUT', server, { location: 'westus2', properties: {} }, api);
  if (database) await f.call('PUT', parent, { location: 'westus2', properties: {} }, api);
  assert.equal((await f.call('PUT', id, { properties: { state: 'Enabled', storageAccountAccessKey: 'private' } }, api)).status, 200);
  await f.definition('key', { mode: 'All', policyRule: {
    if: { allOf: [{ field: 'type', equals: type }, { field: type + '/storageAccountAccessKey', exists: 'true' }] }, then: { effect: 'audit' } } });
  await f.assign(group, 'key', { policyDefinitionId: definitionId('key') });
  assert.equal((await f.states(id)).body.value.find(row => row.policyDefinitionName === 'key').complianceState, 'Compliant');
  const deployment = await f.call('PUT', group + '/providers/Microsoft.Resources/deployments/read', { properties: { mode: 'Incremental',
    template: { resources: [], outputs: { audit: { type: 'object', value: `[reference('${id}', '${api}')]` } } } } }, '2022-09-01');
  assert.equal(deployment.body.properties.outputs.audit.value.state, 'Enabled');
  assert.doesNotMatch(JSON.stringify(deployment.body), /private/);
  assert.equal(f.store.resources.get(id.toLowerCase()).properties.storageAccountAccessKey, 'private');
});

test('a policy can not make a storage account update to a refused SKU', async t => {
  const f = await policyFixture(t), group = f.group('policy-rg'), api = '2023-05-01';
  const account = group + '/providers/Microsoft.Storage/storageAccounts/policysku', sku = 'Microsoft.Storage/storageAccounts/sku.name';
  await f.call('PUT', account, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} }, api);
  for (let i = 0; i < 4; i++) await f.call('GET', account, undefined, api);
  await f.definition('premium', { mode: 'All', policyRule: { if: { field: sku, equals: 'Standard_GRS' }, then: { effect: 'modify',
    details: { roleDefinitionIds: [contributor], operations: [{ operation: 'addOrReplace', field: sku, value: 'Premium_LRS' }] } } } });
  await f.assign(group, 'premium', { policyDefinitionId: definitionId('premium') }, managedIdentity);
  assert.equal((await f.call('PATCH', account, { sku: { name: 'Standard_GRS' } }, api)).status, 501);
  assert.deepEqual((await f.call('GET', account, undefined, api)).body.sku, { name: 'Standard_LRS', tier: 'Standard' });
  await f.definition('tier', { mode: 'All', policyRule: { if: { field: 'Microsoft.Storage/storageAccounts/sku.tier', notEquals: 'Standard' }, then: { effect: 'deny' } } });
  await f.assign(group, 'tier', { policyDefinitionId: definitionId('tier') });
  delete f.store.resources.get(account.toLowerCase()).sku.tier;
  assert.equal((await f.call('PATCH', account, { sku: { name: 'Standard_RAGRS' } }, api)).status, 200);
});

test('policy denial masks sensitive aliases while retaining ordinary evaluation details', async () => {
  const send = createReplayTransport();
  const group = subscriptionScope + '/resourceGroups/policy-rg';
  await send('PUT', group + '?api-version=2021-04-01', { location: 'westus2' });
  const marker = crypto.randomUUID();
  const fields = ['adminPassword', 'clientSecret', 'accessKey', 'connectionString', 'sasUrl', 'token', 'certificateData', 'appSettings'];
  const allOf = fields.map(name => ({ field: 'Microsoft.Storage/storageAccounts/' + name, like: marker.slice(0, 5) + '*' }));
  allOf.push({ value: "[field('Microsoft.Storage/storageAccounts/clientSecret')]", equals: marker },
    { field: 'location', equals: 'westus2' }, { field: 'tags[key]', equals: 'public' },
    { field: 'Microsoft.Storage/storageAccounts/sku.name', equals: 'Standard_LRS' },
    { field: 'Microsoft.Storage/storageAccounts/clientSecretSettingName', equals: 'LOGIN' },
    { count: { value: ['one'], where: { field: 'Microsoft.Storage/storageAccounts/clientSecret', exists: true } }, equals: 1 },
    { field: 'tags', exists: true }, { field: 'location', notEquals: "[concat('key', 'west')]" },
    { value: "[field('tags').key]", equals: 'public' }, { value: "[field('tags')]", exists: true },
    { value: { toString: 'ok' }, exists: true }, { value: 'other', notIn: ["[field('Microsoft.Storage/storageAccounts/clientSecret')]"] },
    { value: "[field('tags')['key']]", equals: 'public' }, { field: 'location', notEquals: "[field('Microsoft.KeyVault/vaults/secrets/contentType')]" },
    { field: 'location', notEquals: "['secret']" }, { field: 'location', notEquals: "[[field('password')]" },
    { value: "[if(true(), field('tags'), field('tags'))]", exists: true },
    { field: 'Microsoft.Storage/storageAccounts/disablePasswordAuthentication', equals: true });
  const definition = definitionId('sensitive');
  const policyRule = { if: { allOf }, then: { effect: 'deny' } };
  assert.equal((await send('PUT', definition + '?api-version=2023-04-01', { properties: { mode: 'All', policyRule } })).status, 201);
  assert.equal((await send('PUT', subscriptionScope + '/providers/Microsoft.Authorization/policyAssignments/check?api-version=2023-04-01',
    { properties: { policyDefinitionId: definition } })).status, 201);
  const denied = await send('PUT', group + '/providers/Microsoft.Storage/storageAccounts/policycheck?api-version=' + storageApi,
    storageBody({ tags: { key: 'public' }, properties: { ...Object.fromEntries(fields.map(name => [name, marker])), clientSecretSettingName: 'LOGIN', disablePasswordAuthentication: true } }));
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  const expressions = denied.body.error.additionalInfo[0].info.evaluationDetails.evaluatedExpressions;
  assert.deepEqual(expressions.map(item => item.expressionValue), [...fields.map(() => '********'), '********', 'westus2', 'public', 'Standard_LRS', 'LOGIN', 1, { key: 'public' }, 'westus2', 'public', { key: 'public' }, { toString: 'ok' }, '********', 'public', 'westus2', 'westus2', 'westus2', { key: 'public' }, true]);
  assert.equal(expressions.at(-11).targetValue, 'keywest');
  const events = await send('GET', '/_globalstack/policy/events');
  assert.equal(events.body.value.at(-1).kind, 'deny');
  assert.ok(!JSON.stringify([denied.body, events.body]).includes(marker));
});

test('masking follows what a policy added or removed', async () => {
  const send = createReplayTransport(), type = 'Microsoft.Storage/storageAccounts', marker = crypto.randomUUID();
  const group = subscriptionScope + '/resourceGroups/policy-rg';
  await send('PUT', group + '?api-version=2021-04-01', { location: 'westus2' });
  const rule = async (name, then, allOf) => {
    const definition = await send('PUT', definitionId(name) + '?api-version=2023-04-01', { properties: { mode: 'All', policyRule: { if: { allOf }, then } } });
    assert.equal(definition.status, 201, JSON.stringify(definition.body));
    assert.equal((await send('PUT', subscriptionScope + `/providers/Microsoft.Authorization/policyAssignments/${name}?api-version=2023-04-01`, { properties: { policyDefinitionId: definitionId(name) } })).status, 201);
  };
  const profile = { field: type + '/profile', exists: true };
  await rule('adds', { effect: 'append', details: [{ field: type + '/profile.password', value: marker }] }, [profile, { field: type + '/profile.password', exists: false }]);
  await rule('denies', { effect: 'deny' }, [profile]);
  const denied = await send('PUT', group + `/providers/${type}/policycheck?api-version=` + storageApi, storageBody({ properties: { profile: { city: 'Oslo' } } }));
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  const [, , ...rest] = JSON.stringify(denied.body.error.additionalInfo.map(item => item.info.evaluationDetails)).split(marker);
  assert.equal(rest.length, 0);
  assert.ok(!JSON.stringify(denied.body.error.additionalInfo.map(item => item.info.evaluationDetails)).includes(marker));
});

test('many policies on one large body stay within the evaluation limit', async () => {
  const send = createReplayTransport();
  const group = subscriptionScope + '/resourceGroups/policy-rg';
  await send('PUT', group + '?api-version=2021-04-01', { location: 'westus2' });
  const policyRule = { if: { field: 'Microsoft.Storage/storageAccounts/items', exists: false }, then: { effect: 'audit' } };
  await send('PUT', definitionId('large') + '?api-version=2023-04-01', { properties: { mode: 'All', policyRule } });
  await Promise.all(Array.from({ length: 28 }, (_, index) => send('PUT', subscriptionScope + `/providers/Microsoft.Authorization/policyAssignments/large${index}?api-version=2023-04-01`,
    { properties: { policyDefinitionId: definitionId('large') } })));
  const written = await send('PUT', group + '/providers/Microsoft.Storage/storageAccounts/policycheck?api-version=' + storageApi,
    storageBody({ properties: { items: Array(40_000).fill(0) } }));
  assert.ok(written.status < 300, JSON.stringify(written.body));
});
