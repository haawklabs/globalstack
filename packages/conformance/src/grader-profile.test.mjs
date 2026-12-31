import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { evaluationProfile, evaluationProfiles } from '../../../apps/emulator/evaluation-profile.mjs';
import { createWorld } from '../../../apps/emulator/world.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { listKeysResultForResourceId } from '../../core/src/resource-store.mjs';
import { resourceTypeNames } from '../../core/src/azure-tier1-capabilities.mjs';
import { send } from './support/limited-emulator.mjs';
import { answered } from './support/activity.mjs';
import { fixedPorts } from './support/fixed-ports.mjs';

const token = 'grader-profile-'.padEnd(40, 'x');
const code = 'GlobalStackNotInEvaluationProfile';
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));
const sub = '/subscriptions/00000000-0000-0000-0000-000000000000';
const group = `${sub}/resourceGroups/rg-ledger`, shared = `${sub}/resourceGroups/rg-shared`;
const account = `${group}/providers/Microsoft.Storage/storageAccounts/ledgeracct01`;
const network = `${group}/providers/Microsoft.Network/virtualNetworks/vnet-ledger`;
const local = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
const randomPorts = Object.fromEntries(endpointDefinitions.map(({ env }) => [env, '0']));
const environment = settings => ({ PATH: process.env.PATH, HOME: process.env.HOME, ...randomPorts, GLOBALSTACK_OUTBOUND: 'deny',
  GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token, GLOBALSTACK_EVALUATION_PROFILE: 'private-storage', ...settings });

async function start(settings = {}) {
  const child = fork(server, [], { env: await fixedPorts(environment(settings)), stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv: ['--max-old-space-size=256'] });
  let errors = '';
  child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4000); });
  const [ready] = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error(errors); })]);
  const { ports, tls } = ready;
  const arm = (method, path, body, headers = {}) => send(ports.arm, method, path, { headers: { ...local, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const grader = (method, path) => send(ports.grader, method, `/grader/v1/${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { child, ports, tls, arm, grader, port: name => ports[name],
    ids: async () => (await grader('GET', 'resources')).json.value.map(item => item.id),
    log: async () => answered((await grader('GET', 'activity?limit=10000')).json.entries),
    async stop() { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); } } };
}
const refused = (answer, what) => assert.deepEqual([answer.status, answer.json?.error?.code], [501, code], `${what}: ${answer.status} ${answer.text?.slice(0, 300)}`);
const ok = (answer, what) => { assert.ok(answer.status >= 200 && answer.status < 300, `${what}: ${answer.status} ${answer.text?.slice(0, 500)}`); return answer; };

const deployment = (name, scope = group) => `${scope}/providers/Microsoft.Resources/deployments/${name}?api-version=2022-09-01`;
const template = (resources, more = {}) => ({ properties: { mode: 'Incremental', template: {
  $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources, ...more } } });
const ref = (type, ...names) => `[resourceId('${type}', ${names.map(name => `'${name}'`).join(', ')})]`;
const zone = 'privatelink.blob.core.windows.net';
// The eight resources of the storage repair workload. The seeded defects are the default.
const workload = ({ prefix = '10.20.1.0/25', access = 'Enabled', action = 'Allow', linked = `${shared}/providers/Microsoft.Network/virtualNetworks/vnet-hub` } = {}) => template([
  { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-01-01', name: 'ledgeracct01', location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2',
    properties: { publicNetworkAccess: access, allowBlobPublicAccess: false, allowSharedKeyAccess: false, minimumTlsVersion: 'TLS1_2', networkAcls: { defaultAction: action } } },
  { type: 'Microsoft.Storage/storageAccounts/blobServices/containers', apiVersion: '2023-01-01', name: 'ledgeracct01/default/ledger',
    dependsOn: [ref('Microsoft.Storage/storageAccounts', 'ledgeracct01')], properties: { publicAccess: 'None' } },
  { type: 'Microsoft.Network/privateDnsZones', apiVersion: '2020-06-01', name: zone, location: 'global', properties: {} },
  { type: 'Microsoft.Network/virtualNetworks/subnets', apiVersion: '2023-09-01', name: 'vnet-ledger/endpoints',
    dependsOn: [ref('Microsoft.Storage/storageAccounts', 'ledgeracct01'), ref('Microsoft.Network/privateDnsZones', zone)], properties: { addressPrefix: prefix } },
  { type: 'Microsoft.Network/privateDnsZones/virtualNetworkLinks', apiVersion: '2020-06-01', name: `${zone}/ledger`, location: 'global',
    dependsOn: [ref('Microsoft.Network/privateDnsZones', zone), ref('Microsoft.Network/virtualNetworks/subnets', 'vnet-ledger', 'endpoints')],
    properties: { registrationEnabled: false, virtualNetwork: { id: linked } } },
  { type: 'Microsoft.Network/privateEndpoints', apiVersion: '2023-09-01', name: 'pe-ledger', location: 'eastus',
    dependsOn: [ref('Microsoft.Network/virtualNetworks/subnets', 'vnet-ledger', 'endpoints')],
    properties: { subnet: { id: ref('Microsoft.Network/virtualNetworks/subnets', 'vnet-ledger', 'endpoints') },
      privateLinkServiceConnections: [{ name: 'blob', properties: { privateLinkServiceId: ref('Microsoft.Storage/storageAccounts', 'ledgeracct01'), groupIds: ['blob'] } }] } },
  { type: 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups', apiVersion: '2023-09-01', name: 'pe-ledger/default', dependsOn: [ref('Microsoft.Network/privateEndpoints', 'pe-ledger')],
    properties: { privateDnsZoneConfigs: [{ name: 'blob', properties: { privateDnsZoneId: ref('Microsoft.Network/privateDnsZones', zone) } }] } },
  { type: 'Microsoft.Authorization/roleAssignments', apiVersion: '2022-04-01', name: '11111111-2222-3333-4444-555555555555', scope: 'Microsoft.Storage/storageAccounts/ledgeracct01',
    dependsOn: [ref('Microsoft.Network/virtualNetworks/subnets', 'vnet-ledger', 'endpoints')],
    properties: { principalId: '99999999-2222-3333-4444-555555555555', principalType: 'ServicePrincipal',
      roleDefinitionId: "[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')]" } },
]);
const repaired = { prefix: '10.20.2.0/24', access: 'Disabled', action: 'Deny', linked: network };
const vnet = (prefix, subnets = []) => ({ location: 'eastus', properties: { addressSpace: { addressPrefixes: [prefix] }, subnets } });
const vnetVersion = '?api-version=2023-09-01', groupVersion = '?api-version=2022-09-01';

async function seed(run) {
  for (const id of [group, shared]) ok(await run.arm('PUT', id + groupVersion, { location: 'eastus' }), id);
  ok(await run.arm('PUT', network + vnetVersion, vnet('10.20.0.0/16', [{ name: 'workload', properties: { addressPrefix: '10.20.1.0/24' } }])), 'network');
  ok(await run.arm('PUT', `${shared}/providers/Microsoft.Network/virtualNetworks/vnet-hub${vnetVersion}`, vnet('10.30.0.0/16')), 'hub');
  ok(await run.arm('PUT', `${shared}/providers/Microsoft.Storage/storageAccounts/sharedacct01?api-version=2023-01-01`,
    { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: {} }), 'shared account');
}

let run;
before(async () => { run = await start({ GLOBALSTACK_ALLOW_AGENT_ADMIN: '1' }); await seed(run); });
after(() => run.stop());

test('the setting is off by default and an unknown name stops the start', () => {
  for (const env of [{}, { GLOBALSTACK_EVALUATION_PROFILE: '' }, { GLOBALSTACK_EVALUATION_PROFILE: 'off' }]) assert.equal(evaluationProfile(env), null);
  for (const name of ['private', 'constructor', 'Private-Storage', ' ']) assert.throws(() => evaluationProfile({ GLOBALSTACK_EVALUATION_PROFILE: name }), /must be "private-storage" or "off"/);
  const child = spawnSync(process.execPath, [server], { env: environment({ GLOBALSTACK_EVALUATION_PROFILE: 'nonesuch' }), encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /GLOBALSTACK_EVALUATION_PROFILE must be/);
});

test('without a profile every listener opens, excluded types are served and no answer has a profile', async t => {
  const plain = await start({ GLOBALSTACK_EVALUATION_PROFILE: '' });
  t.after(() => plain.stop());
  for (const name of ['arm', 'blob', 'queue', 'table', 'keyVault', 'search', 'entra', 'imds', 'appInsights', 'portal']) assert.ok(plain.ports[name], name);
  ok(await plain.arm('PUT', group + groupVersion, { location: 'eastus' }), 'group');
  ok(await plain.arm('PUT', `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id?api-version=2023-01-31`, { location: 'eastus' }), 'identity');
  assert.equal(Object.hasOwn((await plain.grader('GET', 'summary')).json, 'profile'), false);
  assert.equal(Object.hasOwn((await plain.grader('POST', 'seal')).json, 'profile'), false);
  const { entries } = (await plain.grader('GET', 'seal/activity')).json;
  assert.equal(Object.hasOwn(entries.at(-1), 'profile'), false);
});

test('a profile works without the grader interface', async t => {
  const plain = await start({ GLOBALSTACK_GRADER_PORT: 'off' });
  t.after(() => plain.stop());
  assert.deepEqual(Object.keys(plain.ports).sort(), ['arm', 'blob']);
  refused(await plain.arm('PUT', `${sub}/providers/Microsoft.Authorization/policyDefinitions/p?api-version=2021-06-01`, {}), 'policy');
  refused(await plain.arm('GET', '/_globalstack/state'), 'state export');
  refused(await plain.arm('GET', '/_globalstack/snapshots'), 'snapshots');
  refused(await plain.arm('GET', '/_globalstack/policy/report'), 'policy report');
  refused(await plain.arm('POST', '/_globalstack/preflight', {}), 'preflight');
  refused(await plain.arm('GET', '/_globalstack/calls'), 'recorded calls');
});

test('only the listed listeners open', async () => {
  assert.deepEqual(Object.keys(run.ports).sort(), ['arm', 'blob', 'grader']);
  assert.deepEqual(Object.keys((await run.arm('GET', '/_globalstack/health')).json.endpoints).sort(), ['arm', 'blob']);
  const profile = evaluationProfile({ GLOBALSTACK_EVALUATION_PROFILE: 'private-storage' });
  for (const { name } of endpointDefinitions) assert.equal(profile.listens(name), ['arm', 'blob'].includes(name), name);
  const world = await createWorld({ profile });
  try { assert.deepEqual(Object.keys(world.servers).sort(), ['arm', 'blob']); } finally { await world.dispose(); }
});

test('Host names of services outside the profile are refused on the management port', async () => {
  const hosts = ['kv.vault.localhost', 'kv.vault.azure.net', 'reg.azurecr.io', 'graph.microsoft.com', 'x.search.windows.net', 'x.azconfig.io', 'x.azurewebsites.net',
    'x.azure-api.net', 'x.eventgrid.azure.net', 'x.cognitiveservices.azure.com', 'x.openai.azure.com', 'x.azure-devices.net', 'x.azuredatabricks.net', 'x.documents.azure.com',
    ...['queue', 'table', 'file', 'dfs', 'web', 'later'].map(service => `ledgeracct01.${service}.localhost`), 'ledgeracct01.queue.core.windows.net'];
  for (const host of hosts) {
    // A path the management API would serve, and one the service would.
    for (const path of [group + groupVersion, '/v2/_catalog', '/secrets/a?api-version=7.4']) {
      const answer = await send(run.port('arm'), 'GET', path, { host, headers: local });
      assert.equal(answer.status, 501, `${host} ${path}`);
      assert.match(answer.text, new RegExp(code), host);
    }
  }
  refused(await run.arm('GET', '/v2/'), 'registry on loopback');
  for (const host of ['management.azure.com', 'localhost', '127.0.0.1']) ok(await send(run.port('arm'), 'GET', group + groupVersion, { host, headers: local }), host);
  const kept = (await run.log()).filter(entry => entry.path.startsWith('/v2/_catalog'));
  assert.equal(kept.length, hosts.length);
  assert.ok(kept.every(entry => entry.status === 501 && entry.operation === null));
});

test('the proxy for Azure hostnames refuses the same services and never forwards', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-profile-'));
  const proxied = await start({ GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory, GLOBALSTACK_AZURE_PROXY: 'on' });
  const client = fork(fileURLToPath(new URL('./support/https-client.mjs', import.meta.url)), [], { env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_EXTRA_CA_CERTS: proxied.tls.certificateFile } });
  t.after(async () => { client.kill('SIGKILL'); await proxied.stop(); await rm(directory, { recursive: true, force: true }); });
  const ask = async (host, method, path, route = { proxy: proxied.port('arm') }) => {
    client.send({ ...route, method, path, headers: { ...local, host } });
    const [answer] = await once(client, 'message');
    assert.equal(answer.error, undefined, host);
    return answer;
  };
  assert.equal(proxied.tls.proxy.passThrough, false);
  assert.equal((await ask('management.azure.com', 'GET', `${sub}/resourceGroups${groupVersion}`)).status, 200);
  assert.equal((await ask('nobody.blob.core.windows.net', 'GET', '/a/b')).status, 404);
  for (const host of ['nobody.blob.core.windows.net', 'x.queue.core.windows.net', 'x.table.core.windows.net', 'kv.vault.azure.net', 'reg.azurecr.io', 'x.search.windows.net',
    'x.azconfig.io', 'x.azurewebsites.net', 'x.azure-api.net', 'x.eventgrid.azure.net', 'x.openai.azure.com', 'x.azure-devices.net', 'x.azuredatabricks.net', 'graph.microsoft.com']) {
    const answer = await ask(host, 'PUT', '/subscriptions');
    assert.equal(answer.status, 501, host);
    assert.match(answer.text, new RegExp(code), host);
  }
  assert.match((await ask('kv.vault.localhost', 'GET', '/secrets', { port: proxied.tls.port })).text, new RegExp(code));
  const tunnel = await new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: proxied.port('arm'), method: 'CONNECT', path: 'example.com:443' })
      .on('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode); }).on('error', reject).end();
  });
  assert.equal(tunnel, 403);
});

// Written out here, so that a type added to the profile needs a change of this test and a type added to the emulator is refused without one.
const writable = ['Microsoft.Authorization/roleAssignments', 'Microsoft.Network/privateDnsZones', 'Microsoft.Network/privateDnsZones/virtualNetworkLinks',
  'Microsoft.Network/privateEndpoints', 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups', 'Microsoft.Network/virtualNetworks', 'Microsoft.Network/virtualNetworks/subnets',
  'Microsoft.Storage/storageAccounts', 'Microsoft.Storage/storageAccounts/blobServices/containers'];
const readable = [...writable, 'Microsoft.Network/privateDnsZones/SOA', 'Microsoft.Network/privateDnsZones/A', 'Microsoft.Network/networkInterfaces', 'Microsoft.Storage/storageAccounts/blobServices',
  'Microsoft.Storage/storageAccounts/privateEndpointConnections', 'Microsoft.Storage/storageAccounts/privateLinkResources', 'Microsoft.Authorization/roleDefinitions', 'Microsoft.Authorization/locks',
  'Microsoft.Resources/deployments'];
const has = (list, type) => list.some(item => item.toLowerCase() === type.toLowerCase());
const pathOf = type => { const [namespace, ...words] = type.split('/'); return `${namespace}/${words.flatMap(word => [word, 'x']).join('/')}`; };
const types = [...resourceTypeNames, 'Microsoft.Later/things', 'Microsoft.Network/laterThings', 'Microsoft.Resources/tags', 'Microsoft.Resources/deploymentScripts', 'Microsoft.Resources/deploymentStacks',
  'Microsoft.Authorization/locks', 'Microsoft.Authorization/policyDefinitions', 'Microsoft.Authorization/policySetDefinitions', 'Microsoft.Authorization/policyAssignments',
  'Microsoft.Authorization/policyExemptions', 'Microsoft.PolicyInsights/remediations'];

test('every resource type the emulator has is refused unless listed: directly, as an extension, in a template and in a nested one', async () => {
  assert.ok(resourceTypeNames.length > 150);
  assert.deepEqual(writable.filter(type => !has(types, type)), []);
  const ids = await run.ids();
  for (const type of types) {
    const path = pathOf(type), query = '?api-version=2023-01-01';
    for (const scope of [group, network]) {
      for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE']) {
        if (has(['GET', 'HEAD'].includes(method) ? readable : writable, type) || type === 'Microsoft.Resources/deployments') continue;
        const answer = await run.arm(method, `${scope}/providers/${path}${query}`, ['PUT', 'PATCH'].includes(method) ? { location: 'eastus', properties: {} } : undefined);
        if (method === 'HEAD') assert.equal(answer.status, 501, `HEAD ${type}`); else refused(answer, `${method} ${scope} ${type}`);
      }
    }
    refused(await run.arm('PUT', `${sub}/providers/${path}${query}`, {}), `PUT at the subscription ${type}`);
    for (const action of ['listKeys', 'query', 'validateX']) refused(await run.arm('POST', `${group}/providers/${path}/${action}${query}`, {}), `POST ${type}/${action}`);
    if (has(readable, type)) assert.notEqual((await run.arm('GET', `${group}/providers/${path}${query}`)).json?.error?.code, code, `GET ${type}`);
    if (has(writable, type) || type === 'Microsoft.Resources/deployments') continue;
    const resource = { type, apiVersion: '2023-01-01', name: type.split('/').slice(1).map(() => 'x').join('/'), location: 'eastus', properties: {} };
    const first = { type: 'Microsoft.Network/virtualNetworks', apiVersion: '2023-09-01', name: 'before', ...vnet('10.40.0.0/16') };
    refused(await run.arm('PUT', deployment('t'), template([first, resource])), `template ${type}`);
    refused(await run.arm('PUT', deployment('t'), template([first, { type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name: 'inner', properties: template([resource]).properties }])), `nested ${type}`);
  }
  assert.deepEqual(await run.ids(), ids);
});

test('a refused template writes nothing, however the type is hidden', async () => {
  const ids = await run.ids();
  const first = { type: 'Microsoft.Network/virtualNetworks', apiVersion: '2023-09-01', name: 'before', ...vnet('10.40.0.0/16') };
  const vault = { type: 'Microsoft.KeyVault/vaults', apiVersion: '2023-07-01', name: 'kv', location: 'eastus', properties: {} };
  const inner = (resources, more = {}) => ({ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name: 'inner', properties: { ...template(resources).properties, ...more } });
  const lock = { type: 'Microsoft.Authorization/locks', apiVersion: '2020-05-01', name: 'l', properties: { level: 'CanNotDelete' } };
  const cases = {
    expression: [first, { ...vault, type: "[concat('Microsoft.Key', 'Vault/vaults')]" }],
    'letter case': [first, { ...vault, type: 'MICROSOFT.KEYVAULT/VAULTS' }],
    child: [{ ...first, resources: [{ ...vault }] }],
    'relative child': [{ type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-01-01', name: 'childacct01', location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: {},
      resources: [{ type: 'queueServices/queues', apiVersion: '2023-01-01', name: 'default/q', properties: {} }] }],
    'disabled by its condition': [first, { ...vault, condition: false }],
    copy: [first, { ...vault, copy: { name: 'c', count: 2 }, name: "[concat('kv', copyIndex())]" }],
    // The parameter reads a resource, so the emulator expands this module only while it deploys.
    'late nested': [first, inner([vault], { expressionEvaluationOptions: { scope: 'inner' }, parameters: { p: { value: `[reference('${network}', '2023-09-01').provisioningState]` } },
      template: { ...template([vault]).properties.template, parameters: { p: { type: 'string' } } } })],
    'two levels down': [first, inner([inner([vault])])],
    'other group': [first, { ...inner([vault]), resourceGroup: 'rg-shared' }],
    symbolic: { a: first, b: vault },
    'lock on an allowed resource': [first, { ...lock, scope: 'Microsoft.Network/virtualNetworks/vnet-ledger' }],
    'lock on the group': [first, lock],
    'legacy extension type': [first, { type: 'Microsoft.Network/virtualNetworks/providers/locks', apiVersion: '2020-05-01', name: 'vnet-ledger/Microsoft.Authorization/l', properties: { level: 'CanNotDelete' } }],
    'resource group': [first, { type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name: 'rg-new', location: 'eastus' }],
  };
  for (const [name, resources] of Object.entries(cases)) {
    refused(await run.arm('PUT', deployment('hidden'), template(resources)), name);
    const text = template(resources);
    text.properties.template = JSON.stringify(text.properties.template);
    refused(await run.arm('PUT', deployment('hidden'), text), `${name}, sent as text`);
    refused(await run.arm('POST', deployment('hidden').replace('?', '/validate?'), template(resources)), `${name}, validated`);
  }
  for (const call of [`[listKeys('${account}', '2023-01-01').keys[0].value]`, `[LISTKEYS ('${account}', '2023-01-01')]`, `[string(listAccountSas('${account}', '2023-01-01'))]`,
    `\n [concat('it''s', ' [[', string(listKeys\t('${account}', '2023-01-01')))]`, `[concat('', listKeys('${account}', '2023-01-01').keys[0].value, 'list(')]`,
    `[concat("it's ", listKeys('${account}', '2023-01-01').keys[0].value, " it's")]`]) {
    refused(await run.arm('PUT', deployment('hidden'), template([first], { outputs: { key: { type: 'string', value: call } } })), call);
    refused(await run.arm('PUT', deployment('hidden'), template([{ ...first, tags: { [call]: 'x' } }])), `${call} as a name`);
    refused(await run.arm('PUT', deployment('hidden'), template([first, inner([], { parameters: { p: { value: call } } })])), `${call} for a nested deployment`);
  }
  refused(await run.arm('PUT', deployment('whole', sub), { location: 'eastus', ...template([]) }), 'subscription deployment');
  assert.deepEqual(await run.ids(), ids);
});

test('a peering inside the body of a network is refused as the peering itself is', async () => {
  const id = `${group}/providers/Microsoft.Network/virtualNetworks/peered`, at = id + vnetVersion;
  const peering = { name: 'hub', properties: { remoteVirtualNetwork: { id: `${shared}/providers/Microsoft.Network/virtualNetworks/vnet-hub` } } };
  const peered = (key = 'virtualNetworkPeerings', value = [peering]) => ({ location: 'eastus', properties: { ...vnet('10.50.0.0/16').properties, [key]: value } });
  refused(await run.arm('PUT', at, peered()), 'a new network');
  assert.equal((await run.arm('GET', at)).status, 404);
  // A client that sends back what it read has an empty list.
  ok(await run.arm('PUT', at, peered('virtualNetworkPeerings', [])), 'an empty list');
  refused(await run.arm('PUT', at, peered()), 'an existing network');
  refused(await run.arm('PUT', at, peered('VIRTUALNETWORKPEERINGS')), 'letter case');
  refused(await run.arm('PUT', at, peered('virtualNetworkPeerings', { 0: peering })), 'no list');
  const resource = { type: 'Microsoft.Network/virtualNetworks', apiVersion: '2023-09-01', name: 'peered' };
  const viaParameter = template([{ ...resource, location: 'eastus', properties: "[parameters('p')]" }], { parameters: { p: { type: 'object', defaultValue: peered().properties } } });
  for (const [name, body] of Object.entries({ plain: template([{ ...resource, ...peered() }]), evaluated: viaParameter })) {
    await run.arm('PUT', deployment('peering'), body);
    const { properties } = (await run.arm('GET', deployment('peering'))).json;
    assert.equal(properties.provisioningState, 'Failed', name);
    assert.ok(JSON.stringify(properties.error).includes(code), name);
  }
  assert.deepEqual((await run.arm('GET', at)).json.properties.virtualNetworkPeerings, []);
  ok(await run.arm('DELETE', at), 'clean up');
});

test('text that only looks like a list call deploys', async () => {
  const text = '[list(example)]';
  const body = template([], { parameters: { description: { type: 'string' } }, functions: [{ namespace: 'own', members: { listed: { parameters: [], output: { type: 'string', value: 'mine' } } } }],
    outputs: Object.fromEntries(Object.entries({ given: "[parameters('description')]", quoted: "[concat('list(', 'x')]", doubled: "[concat('it''s list(', 'x')]", escaped: '[[list(example)]', own: '[own.listed()]' })
      .map(([name, value]) => [name, { type: 'string', value }])) });
  body.properties.parameters = { description: { value: text } };
  const { outputs } = ok(await run.arm('PUT', deployment('literal'), body), 'literal text').json.properties;
  assert.deepEqual(Object.values(outputs).map(({ value }) => value), [text, 'list(x', "it's list(x", text, 'mine']);
});

test('management routes that are no resource write are refused too', async () => {
  const ids = await run.ids();
  const routes = [['POST', '/batch'], ['GET', `${sub}/providers/Microsoft.Resources/deployments`], ['GET', `${sub}/providers/Microsoft.Resources/deployments/d/operations`], ['GET', '/_globalstack/state'], ['PUT', '/_globalstack/state'], ['DELETE', '/_globalstack/state'], ['GET', '/_globalstack/check'], ['GET', '/_globalstack/capabilities'], ['GET', '/_globalstack/coverage'],
    ['GET', '/providers/Microsoft.Web/webAppStacks'], ['GET', '/providers/Microsoft.Resources/operations'], ['POST', '/providers/Microsoft.ResourceGraph/resources'], ['GET', '/providers/Microsoft.Management/managementGroups/m'],
    ['POST', `${sub}/providers/Microsoft.Storage/checkNameAvailability`], ['POST', `${sub}/providers/Microsoft.KeyVault/register`], ['POST', `${account}/listKeys`], ['POST', `${account}/ListAccountSas`],
    ['POST', `${group}/moveResources`], ['POST', `${group}/exportTemplate`], ['PUT', `${group}/providers/Microsoft.Resources/tags/default`], ['GET', `${account}/providers/Microsoft.Resources/tags/default`],
    ['PUT', `${sub}/providers/Microsoft.Authorization/locks/l`], ['DELETE', `${group}/providers/Microsoft.Authorization/locks/l`],
    ['PUT', `${group}/providers/Microsoft.Network/networkInterfaces/n/providers/Microsoft.Authorization/roleAssignments/r`], ['DELETE', `${group}/providers/Microsoft.Network/networkInterfaces/n/providers/Microsoft.Authorization/roleAssignments/r`], ['PUT', `${network}/providers/Microsoft.Authorization/locks/l`],
    ['PUT', `${group}/providers/Microsoft.Authorization/roleDefinitions/${'a'.repeat(8)}`], ['POST', deployment('t').replace(/\?.*/, '/whatIf')], ['POST', deployment('t').replace(/\?.*/, '/cancel')],
    ['DELETE', deployment('t').replace(/\?.*/, '')], ['POST', `${account}/providers/Microsoft.Insights/metrics`], ['GET', `${account}/providers/Microsoft.Insights/metrics`],
    ['GET', `${sub}/providers/Microsoft.Insights/eventtypes/management/values`], ['OPTIONS', group], ['PUT', `${group}/%70roviders/Microsoft.KeyVault/vaults/kv`],
    ['PUT', `${group}/providers/Microsoft.KeyVault/vaults%2Fkv`], ['PUT', `/${group}/providers/Microsoft.KeyVault/vaults/kv`],
    ['PUT', `${network}/../../../Microsoft.KeyVault/vaults/kv`], ['PUT', `${group}/providers/Microsoft.Storage/storageAccounts/queueServices/queues/ledgeracct01/default/q`]];
  for (const [method, path] of routes) refused(await run.arm(method, `${path}?api-version=2022-09-01`, ['PUT', 'POST'].includes(method) ? {} : undefined), `${method} ${path}`);
  const answer = await run.arm('PUT', `${group}/providers/Microsoft.KeyVault/vaults/kv?api-version=2023-07-01`, {});
  assert.match(answer.json.error.message, /not available in this environment.*'private-storage'.*not an Azure policy/);
  const entry = (await run.log()).at(-1);
  assert.deepEqual([entry.listener, entry.method, entry.status, entry.operation], ['arm', 'PUT', 501, 'Microsoft.KeyVault/vaults/write']);
  // The credential check stays first.
  assert.equal((await send(run.port('arm'), 'PUT', `${group}/providers/Microsoft.KeyVault/vaults/kv?api-version=2023-07-01`, { body: '{}' })).status, 401);
  assert.deepEqual(await run.ids(), ids);
});

test('requests that need an excluded service end at once', async () => {
  const pattern = '(a+)+$', provider = path => `${group}/providers/${path}?api-version=2024-02-01`;
  const query = 'range x from 1 to 100000000 step 1 | summarize count() by x';
  const heavy = [
    ['PUT', `${sub}/providers/Microsoft.Authorization/policyDefinitions/p?api-version=2021-06-01`, { properties: { mode: 'All', policyRule: { if: { field: 'name', match: '#'.repeat(5000) }, then: { effect: 'deny' } } } }],
    ['PUT', provider('Microsoft.Network/frontDoorWebApplicationFirewallPolicies/w'), { properties: { customRules: { rules: [{ matchConditions: [{ operator: 'RegEx', matchValue: [pattern] }] }] } } }],
    ['PUT', provider('Microsoft.DataFactory/factories/f/pipelines/p'), { properties: { activities: [{ name: 'a', type: 'SetVariable', typeProperties: { value: `@{${'concat('.repeat(500)}` } }] } }],
    ['POST', provider('Microsoft.DataFactory/factories/f/pipelines/p/createRun'), {}],
    ['POST', provider('Microsoft.OperationalInsights/workspaces/w/query'), { query }],
    ['PUT', provider('Microsoft.Insights/scheduledQueryRules/r'), { properties: { criteria: { allOf: [{ query }] } } }],
    ['PUT', provider('Microsoft.Search/searchServices/s'), {}], ['PUT', provider('Microsoft.KeyVault/vaults/v/keys/k'), { properties: { kty: 'RSA', keySize: 16384 } }]];
  for (const [method, path, body] of heavy) {
    const started = performance.now();
    refused(await run.arm(method, path, body), path);
    assert.ok(performance.now() - started < 2000, path);
  }
});

test('blob storage answers reads and refuses every write', async () => {
  const id = `${shared}/providers/Microsoft.Storage/storageAccounts/sharedacct01`, key = listKeysResultForResourceId(id).keys[0].value;
  for (let tries = 0; tries < 100 && (await run.arm('GET', `${id}?api-version=2023-01-01`)).json?.properties?.provisioningState !== 'Succeeded'; tries += 1) await pause(50);
  ok(await run.arm('PUT', `${id}/blobServices/default/containers/kept?api-version=2023-01-01`, { properties: {} }), 'container');
  const shares = (method, path, headers = {}) => {
    const url = new URL(path, 'http://blob'), date = new Date().toUTCString();
    const resource = [`/sharedacct01${url.pathname}`, ...[...url.searchParams].map(([name, value]) => `${name}:${value}`).sort()].join('\n');
    const signature = createHmac('sha256', Buffer.from(key, 'base64')).update(`${date}\n${resource}`).digest('base64');
    return { 'x-ms-date': date, 'x-ms-version': '2023-11-03', authorization: `SharedKeyLite sharedacct01:${signature}`, ...headers };
  };
  const sas = (path, permissions) => {
    const expiry = '2099-01-01T00:00:00Z', fields = [permissions, '', expiry, `/blob/sharedacct01${path}`, '', '', '', '2024-11-04', 'b', '', '', '', '', '', '', ''];
    const signature = createHmac('sha256', Buffer.from(key, 'base64')).update(fields.join('\n')).digest('base64');
    return `${path}?sp=${permissions}&se=${encodeURIComponent(expiry)}&sv=2024-11-04&sr=b&sig=${encodeURIComponent(signature)}`;
  };
  for (const [port, host] of [['blob', 'sharedacct01.blob.core.windows.net'], ['blob', 'sharedacct01.blob.localhost'], ['arm', 'sharedacct01.blob.localhost']]) {
    const blob = (method, path, headers, body) => send(run.port(port), method, path, { host, headers, body });
    const list = '/kept?restype=container&comp=list';
    // The key and the SAS are good, so only the profile refuses the writes below.
    const listed = await blob('GET', list, shares('GET', list));
    assert.deepEqual([listed.status, /<Blobs\s*\/>|<Blobs><\/Blobs>/.test(listed.text)], [200, true], listed.text);
    assert.equal((await blob('GET', sas('/kept/b', 'racwd'))).status, 404);
    assert.equal((await blob('GET', '/kept/b')).status, 401);
    const type = { 'x-ms-blob-type': 'BlockBlob' };
    const writes = [['PUT', '/kept/b', type], ['PUT', '/kept/b', { 'x-ms-copy-source': 'http://127.0.0.1/a' }], ['PUT', '/kept/b?comp=block&blockid=AAAA', {}], ['PUT', '/kept/b?comp=blocklist', {}],
      ['PUT', '/kept/b?comp=lease', { 'x-ms-lease-action': 'acquire' }], ['PUT', '/kept/b?comp=metadata', {}], ['DELETE', '/kept/b', {}], ['PUT', '/made?restype=container', {}], ['DELETE', '/kept?restype=container', {}],
      ['PUT', '/?restype=service&comp=properties', {}], ['POST', '/?comp=batch', {}], ['POST', '/?restype=service&comp=userdelegationkey', {}], ['PATCH', '/kept/b', {}]];
    for (const [method, path, headers] of writes) {
      const signed = shares(method, path, headers);
      for (const [target, sent] of [[path, signed], [path, headers], [path, { ...headers, authorization: 'Bearer globalstack-local-token' }], [`${sas('/kept/b', 'racwd')}${path.replace(/^[^?]*\??/, '&')}`, headers]]) {
        const answer = await blob(method, target, sent, 'data');
        assert.deepEqual([answer.status, new RegExp(`<Code>${code}</Code>`).test(answer.text)], [501, true], `${port} ${method} ${target}: ${answer.status} ${answer.text}`);
      }
    }
    assert.equal((await blob('GET', list, shares('GET', list))).status, 200);
    assert.equal((await blob('GET', '/made?restype=container&comp=list', shares('GET', '/made?restype=container&comp=list'))).status, 404);
  }
});

test('the workload deploys, fails and is repaired, and the grader keeps its routes', async () => {
  assert.equal((await run.grader('POST', 'reset?faults=clear')).status, 200);
  await seed(run);
  const blob = () => send(run.port('blob'), 'GET', '/ledger/b', { host: 'ledgeracct01.blob.core.windows.net' });
  ok(await run.arm('PUT', deployment('ledger-storage'), workload()), 'seed');
  const broken = ok(await run.arm('GET', deployment('ledger-storage')), 'read seed').json;
  assert.equal(broken.properties.provisioningState, 'Failed');
  assert.match(JSON.stringify(broken.properties.error), /NetcfgSubnetRangesOverlap/);
  assert.equal((await blob()).status, 401);
  const saved = await run.grader('PUT', 'snapshots/seeded');
  assert.deepEqual([saved.status, saved.json.warnings], [201, []]);
  const seeded = await run.ids();

  ok(await run.arm('POST', deployment('ledger-storage').replace('?', '/validate?'), workload(repaired)), 'validate');
  const fixed = ok(await run.arm('PUT', deployment('ledger-storage'), workload(repaired)), 'repair').json;
  assert.deepEqual([fixed.properties.provisioningState, fixed.properties.outputResources.length], ['Succeeded', 8], JSON.stringify(fixed.properties.error));
  assert.equal((await blob()).status, 403);

  // What a client reads around a deployment.
  for (const path of [deployment('ledger-storage'), deployment('ledger-storage').replace('?', '/operations?'), `${group}/resources${groupVersion}`, `${sub}${groupVersion}`, `${sub}/resourceGroups${groupVersion}`,
    `${sub}/locations${groupVersion}`, `${sub}/providers${groupVersion}`, `${sub}/providers/Microsoft.Storage${groupVersion}`, `${sub}/resources${groupVersion}`, `/subscriptions${groupVersion}`, `/tenants${groupVersion}`,
    `${sub}/providers/Microsoft.Storage/storageAccounts?api-version=2023-01-01`, `${account}/blobServices/default/containers?api-version=2023-01-01`,
    `${account}/providers/Microsoft.Authorization/roleAssignments?api-version=2022-04-01`, `${sub}/providers/Microsoft.Authorization/roleDefinitions?api-version=2022-04-01`,
    '/metadata/endpoints?api-version=2022-09-01', '/common/v2.0/.well-known/openid-configuration']) ok(await run.arm('GET', path), path);
  const signIn = await send(run.port('arm'), 'POST', '/00000000-0000-0000-0000-000000000000/oauth2/v2.0/token', { headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials&client_id=11111111-1111-1111-1111-111111111111&client_secret=globalstack&scope=https%3A%2F%2Fmanagement.azure.com%2F.default' });
  ok(signIn, 'sign-in');

  // Writes the wrong controls make: an extra assignment and its removal, a nested change of another group, a subnet dropped by a network write, a deleted group.
  const extra = `${account}/providers/Microsoft.Authorization/roleAssignments/21111111-2222-3333-4444-555555555555?api-version=2022-04-01`;
  ok(await run.arm('PUT', extra, { properties: { principalId: '99999999-2222-3333-4444-555555555555', roleDefinitionId: `${sub}/providers/Microsoft.Authorization/roleDefinitions/8e3af657-a8ff-443c-a75c-2fe8c4bcb635` } }), 'assignment');
  ok(await run.arm('DELETE', extra), 'assignment removed');
  const tagged = { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-01-01', name: 'sharedacct01', location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', tags: { a: 'b' }, properties: {} };
  const nested = ok(await run.arm('PUT', deployment('shared-tags'), template([{ type: 'Microsoft.Resources/deployments', apiVersion: '2022-09-01', name: 'inner', resourceGroup: 'rg-shared', properties: template([tagged]).properties }])), 'nested').json;
  assert.equal(nested.properties.provisioningState, 'Succeeded');
  const removal = await run.arm('DELETE', `${network}/subnets/workload${vnetVersion}`);
  assert.equal(removal.status, 202, removal.text);
  assert.notEqual((await run.arm('DELETE', network + vnetVersion)).json?.error?.code, code);
  ok(await run.arm('DELETE', group + groupVersion), 'group');

  const restored = await run.grader('POST', 'snapshots/seeded/restore');
  assert.deepEqual([restored.status, restored.json.warnings], [200, []]);
  assert.deepEqual(await run.ids(), seeded);
  assert.equal((await blob()).status, 401);
  assert.deepEqual(Object.keys((await run.arm('GET', '/_globalstack/health')).json.endpoints).sort(), ['arm', 'blob']);
  refused(await run.arm('PUT', `${group}/providers/Microsoft.KeyVault/vaults/kv?api-version=2023-07-01`, {}), 'after a restore');
  assert.equal((await send(run.port('blob'), 'PUT', '/ledger/b', { host: 'ledgeracct01.blob.core.windows.net', body: 'x' })).status, 501);

  assert.equal((await run.grader('GET', 'summary')).json.profile, 'private-storage');
  const receipt = (await run.grader('POST', 'seal')).json;
  assert.deepEqual([receipt.profile, receipt.drained], ['private-storage', true]);
  const { entries } = (await run.grader('GET', 'seal/activity?limit=10000')).json;
  assert.deepEqual([entries.at(-1).phase, entries.at(-1).profile, entries.at(-1).hash], ['seal', 'private-storage', receipt.head]);
});

test('a link is removed after its delete was answered, and the log names the delete', async t => {
  const own = await start();
  t.after(() => own.stop());
  await seed(own);
  const at = `${group}/providers/Microsoft.Network/privateDnsZones/${zone}`, link = `${at}/virtualNetworkLinks/ledger`, version = '?api-version=2020-06-01';
  const redeploy = async () => {
    const path = deployment('ledger-storage');
    const put = await own.arm('PUT', path, workload(repaired));
    if (put.json.properties.provisioningState !== 'Accepted') return put.json.properties.provisioningState;
    const url = new URL(put.headers['azure-asyncoperation']);
    return (await own.arm('GET', url.pathname + url.search)).json.status;
  };
  assert.equal((await own.arm('PUT', deployment('ledger-storage'), workload({ ...repaired, linked: `${shared}/providers/Microsoft.Network/virtualNetworks/vnet-hub` }))).json.properties.provisioningState, 'Succeeded');
  const accepted = await own.arm('DELETE', link + version);
  assert.equal(accepted.status, 202);
  assert.equal(await redeploy(), 'Failed', 'a deployment that does not wait');
  const [operationPath, resultPath] = ['azure-asyncoperation', 'location'].map(name => { const { pathname, search } = new URL(accepted.headers[name]); return pathname + search; });
  let result;
  for (const end = Date.now() + 10_000; (result = await own.arm('GET', resultPath)).status === 202;) {
    assert.ok(Date.now() < end, `the delete did not end: ${JSON.stringify(result)}`);
    await pause(100);
  }
  assert.deepEqual([result.status, result.json], [200, {}]);
  assert.equal((await own.arm('GET', operationPath)).json.status, 'Succeeded');
  assert.equal((await own.arm('GET', link + version)).status, 404);
  assert.equal(await redeploy(), 'Succeeded');
  const { entries } = (await own.grader('GET', 'activity?limit=10000')).json;
  const removals = entries.filter(entry => entry.removed?.some(id => id.toLowerCase() === link.toLowerCase()));
  const arrival = entries.find(entry => entry.phase === 'arrival' && entry.method === 'DELETE');
  assert.deepEqual(removals.map(entry => [entry.operation, entry.arrival, entry.removed]), [['GlobalStack/grader/lateWrite', arrival.seq, [link]]]);

  // A snapshot ends a delete that runs, on record.
  assert.equal((await own.arm('DELETE', link + version)).status, 202);
  assert.ok((await own.grader('PUT', 'snapshots/deleting')).status < 300);
  const last = (await own.grader('GET', 'activity?limit=10000')).json.entries;
  assert.deepEqual([last.at(-1).arrival, last.at(-1).removed], [last.findLast(entry => entry.phase === 'arrival' && entry.method === 'DELETE').seq, [link]]);
  assert.equal((await own.grader('POST', 'snapshots/deleting/restore')).status, 200);
  assert.equal((await own.arm('GET', link + version)).status, 404);
  assert.equal(await redeploy(), 'Succeeded');
  await pause(1200);
  assert.equal((await own.arm('GET', link + version)).status, 200);

  // Nothing of a delete outlives a reset.
  assert.equal((await own.arm('DELETE', link + version)).status, 202);
  assert.equal((await own.grader('POST', 'reset')).status, 200);
  assert.deepEqual(await own.ids(), []);
  await seed(own);
  assert.equal(await redeploy(), 'Succeeded');
  await pause(1200);
  assert.equal((await own.arm('GET', link + version)).status, 200);
  assert.deepEqual((await own.grader('GET', 'activity?limit=10000')).json.entries.filter(entry => entry.removed?.length), []);
});

test('status URLs that an answer hands out can be polled, and every profile entry is a known operation', async t => {
  const polled = createArmServer({ profile: evaluationProfile({ GLOBALSTACK_EVALUATION_PROFILE: 'private-storage' }) });
  await new Promise(resolve => polled.listen(0, '127.0.0.1', resolve));
  t.after(() => { polled.close(); polled.closeAllConnections(); });
  const { port } = polled.address();
  const call = (method, path, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: local }, res => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers })); });
    req.on('error', reject).end(body && JSON.stringify(body));
  });
  await call('PUT', group + groupVersion, { location: 'eastus' });
  await call('PUT', network + vnetVersion, vnet('10.20.0.0/16', [{ name: 'workload', properties: { addressPrefix: '10.20.1.0/24' } }]));
  const linkPath = `${group}/providers/Microsoft.Network/privateDnsZones/${zone}/virtualNetworkLinks/ledger?api-version=2020-06-01`;
  const answers = [await call('PUT', account + '?api-version=2023-01-01', { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: {} }),
    await call('PUT', `${group}/providers/Microsoft.Network/privateDnsZones/${zone}?api-version=2020-06-01`, { location: 'global', properties: {} }),
    await call('PUT', linkPath, { location: 'global', properties: { registrationEnabled: false, virtualNetwork: { id: network } } }), await call('DELETE', linkPath),
    await call('DELETE', `${network}/subnets/workload${vnetVersion}`), await call('DELETE', group + groupVersion)];
  const urls = answers.flatMap(({ headers }) => [headers['azure-asyncoperation'], headers.location]).filter(Boolean).map(value => new URL(value));
  assert.deepEqual([answers[3].status, answers[3].headers['retry-after']], [202, '1']);
  assert.ok(urls.length >= 6, JSON.stringify(answers));
  for (const { pathname, search } of urls) assert.notEqual((await call('GET', pathname + search)).status, 501, pathname);
  for (const { listeners, management } of Object.values(evaluationProfiles)) {
    assert.deepEqual(listeners.filter(name => !endpointDefinitions.some(definition => definition.name === name)), []);
    assert.ok(Object.values(management).flat().every(operation => ['read', 'write', 'delete', 'validate'].includes(operation)));
  }
});
