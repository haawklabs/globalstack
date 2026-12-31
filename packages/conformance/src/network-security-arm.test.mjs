import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { test } from 'node:test';
import { capabilityById } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';

const captures = JSON.parse(readFileSync(new URL('../../../fixtures/azure-scenario-captures/network-security-and-prefix.json', import.meta.url), 'utf8'));
const sub = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${sub}/resourceGroups/network-probe`;
const network = `${group}/providers/Microsoft.Network`;
const errorCode = result => result.body?.error?.code;

async function fixture(t, { location = captures.location } = {}) {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
  async function call(method, path, body, apiVersion = captures.apiVersion) {
    const url = path.startsWith('http') ? path : `${origin}${path}?api-version=${apiVersion}`;
    const response = await fetch(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  }
  assert.equal((await call('PUT', group, { location }, '2022-09-01')).status, 201);
  return { store, origin, call };
}

// Replaces the values Azure generates with the placeholders used in the sanitized captures.
const normalized = body => body === null ? null : JSON.parse(JSON.stringify(body)
  .replace(/W\/\\"[0-9a-f-]{36}\\"/g, 'W/\\"<etag>\\"')
  .replace(/"resourceGuid":"[0-9a-f-]{36}"/g, '"resourceGuid":"<guid>"')
  .replace(/"ipPrefix":"\d+\.\d+\.\d+\.\d+\//g, '"ipPrefix":"<ipv4>/'));

// NAT gateways, virtual networks and subnets keep their existing local shapes; only the references are compared.
const referenceOnly = /^(nat-(put-with-prefix|put-prefix-idle|get)|vnet-(put-subnet|get|delete)|subnet-(get|put-child-with-nsg|child-(get|put)|web-get|pe-get|list)|nat-delete$)/;
const references = properties => Object.fromEntries(['networkSecurityGroup', 'natGateway', 'publicIpPrefixes', 'idleTimeoutInMinutes', 'subnets']
  .filter(key => properties?.[key] != null && typeof properties[key]?.[0]?.name !== 'string').map(key => [key, properties[key]]));

function assertStep(result, step) {
  if (referenceOnly.test(step.label)) {
    assert.ok(result.status < 300, `${step.label}: ${result.status} ${JSON.stringify(result.body)}`);
    if (step.method !== 'DELETE' && !step.response.value) assert.deepEqual(references(result.body.properties), references(step.response.properties), step.label);
    return;
  }
  assert.equal(result.status, step.status, `${step.label}: ${JSON.stringify(result.body)}`);
  assert.deepEqual(normalized(result.body), step.response, step.label);
  for (const name of ['azure-asyncoperation', 'location']) {
    const expected = step.headers[name];
    assert.equal(result.headers.has(name), Boolean(expected), `${step.label}: ${name} header`);
    if (!expected) continue;
    const local = new URL(result.headers.get(name));
    assert.equal(local.pathname.replace(/[^/]+$/, '<operation>'), decodeURI(new URL(expected).pathname), step.label);
    assert.equal(local.searchParams.get('api-version'), captures.apiVersion);
  }
  assert.equal(result.headers.get('retry-after'), step.headers['retry-after'] ?? null, `${step.label}: retry-after`);
  if (step.headers.etag) assert.match(result.headers.get('etag'), /^W\/"[0-9a-f-]{36}"$/, step.label);
}

const staleEtag = 'W/"11111111-1111-1111-1111-111111111111"';
const otherGuid = '22222222-2222-2222-2222-222222222222';
const rule = { protocol: 'Tcp', sourcePortRange: '*', destinationPortRange: '443', sourceAddressPrefix: '*', destinationAddressPrefix: '*',
  access: 'Allow', priority: 100, direction: 'Inbound' };
// How each echo step altered the GET response before sending it back.
const echoChanges = {
  'nsg-echo-stale-top-etag': body => { body.etag = staleEtag; },
  'nsg-echo-stale-rule-etag': body => { body.properties.securityRules[0].etag = staleEtag; },
  'nsg-echo-tampered-read-only': body => Object.assign(body.properties, { resourceGuid: otherGuid, provisioningState: 'Failed', defaultSecurityRules: [], subnets: [] }),
  'nsg-echo-wrong-id-and-type': body => Object.assign(body, { id: `${body.id}x`, name: 'other', type: 'Microsoft.Network/other' }),
  'nsg-echo-wrong-rule-id': body => { const first = body.properties.securityRules[0]; first.id += 'x'; first.type = 'x'; first.properties.provisioningState = 'Failed'; },
  'nsg-echo-add-rule': body => { body.properties.securityRules.push({ name: 'deny-out', properties: { ...rule, access: 'Deny', direction: 'Outbound', priority: 200 } }); },
  'nsg-echo-both-port-forms': body => { body.properties.securityRules[0].properties.destinationPortRanges = ['80']; },
  'rule-echo-stale-etag': body => { body.etag = staleEtag; },
  'nsg-echo-with-tags': body => { body.tags = { stage: 'probe' }; },
  'nsg-put-without-tags': body => { delete body.tags; },
  'nsg-put-empty-tags': body => { body.tags = {}; },
  'prefix-echo-stale-etag': body => { body.etag = staleEtag; },
  'prefix-echo-tampered-read-only': body => { delete body.properties.natGateway; Object.assign(body.properties, { ipPrefix: '203.0.113.0/31', resourceGuid: otherGuid, provisioningState: 'Failed' }); },
  'prefix-echo-other-nat': body => { body.properties.natGateway.id += 'x'; },
  'prefix-echo-with-tags': body => { body.tags = { stage: 'probe' }; },
};

test('network security groups and public IP prefixes are registered as metadata-only capabilities', () => {
  const groups = capabilityById('network-security-groups');
  assert.deepEqual(groups.resourceTypes, ['Microsoft.Network/networkSecurityGroups', 'Microsoft.Network/networkSecurityGroups/securityRules']);
  assert.ok(groups.knownGaps.some(gap => gap.includes('no traffic is filtered')));
  const prefixes = capabilityById('public-ip-prefixes');
  assert.deepEqual(prefixes.resourceTypes, ['Microsoft.Network/publicIPPrefixes']);
  assert.ok(prefixes.knownGaps.some(gap => gap.includes('metadata only')));
  for (const capability of [groups, prefixes]) assert.equal(capability.cloudValidated, false);
});

test('the captured Azure sequence replays against the local control plane', async t => {
  const f = await fixture(t);
  for (const step of captures.steps) assertStep(await f.call(step.method, step.path, step.body), step);
});

test('subnets with a NAT gateway and a security group, and GET-modify-PUT, replay as captured', async t => {
  const f = await fixture(t);
  for (const step of captures.referenceAndEchoSteps) {
    let body = step.body;
    if (step.echo) {
      body = (await f.call('GET', step.path)).body;
      echoChanges[step.label]?.(body);
    }
    const result = await f.call(step.method, step.path, body);
    assertStep(result, step);
    if (step.label === 'nat-put-prefix-idle-30') await finishNat(f, result);
  }
});

test('operation URLs report the completed state Azure reaches for these types', async t => {
  const f = await fixture(t);
  const created = await f.call('PUT', `${network}/networkSecurityGroups/web`, { location: 'westus2' });
  assert.deepEqual((await f.call('GET', created.headers.get('azure-asyncoperation'))).body, captures.operationPolls['nsg-put-two-rules-asyncop-final'].response);
  const deleted = await f.call('DELETE', `${network}/networkSecurityGroups/web`);
  assert.equal((await f.call('GET', deleted.headers.get('azure-asyncoperation'))).body.status, 'Succeeded');
  assert.equal((await f.call('GET', deleted.headers.get('location'))).status, captures.operationPolls['nsg-delete-location-final'].status);
  const unknown = created.headers.get('azure-asyncoperation').replace(/operations\/[^?]+/, 'operations/unknown');
  const stranger = await f.call('GET', unknown);
  assert.deepEqual([stranger.status, stranger.body.error.code], [401, 'AuthorizationFailed']);
});

async function finishNat(f, result) {
  assert.equal(result.status, 201);
  assert.equal(result.body.properties.provisioningState, 'Updating');
  const url = new URL(result.headers.get('azure-asyncoperation'));
  assert.equal(url.origin, f.origin);
  const poll = await f.call('GET', url.href);
  assert.equal(poll.status, 200);
  assert.equal(poll.body.status, 'Succeeded');
}

test('subnet and NAT gateway references are stored and block deletion as in Azure', async t => {
  const f = await fixture(t);
  const step = label => captures.steps.find(item => item.label === label);
  const nsgId = `${network}/networkSecurityGroups/nsg-probe`;
  const prefixId = `${network}/publicIPPrefixes/prefix-probe`;
  for (const label of ['nsg-put-two-rules', 'prefix-put', 'nat-put-with-prefix', 'vnet-put-subnet-with-nsg', 'subnet-put-child-with-nsg']) {
    const result = await f.call('PUT', step(label).path, step(label).body);
    assert.ok(result.status < 300, `${label}: ${JSON.stringify(result.body)}`);
    if (label === 'nat-put-with-prefix') await finishNat(f, result);
  }
  const tags = { team: 'core' };
  const missing = `${network}/publicIPPrefixes/absent`;
  assert.equal((await f.call('PATCH', missing, { tags })).status, 404);
  assert.equal((await f.call('GET', missing)).status, 404);
  const patched = await f.call('PATCH', prefixId, { tags });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.body.tags, tags);
  assert.equal((await f.call('PATCH', prefixId, { tags: {}, properties: { prefixLength: 29 } })).status, 400);
  assert.deepEqual((await f.call('GET', prefixId)).body, patched.body);
  const nat = await f.call('GET', step('nat-get').path);
  assert.deepEqual(nat.body.properties.publicIpPrefixes, step('nat-get').response.properties.publicIpPrefixes);
  assert.equal(nat.body.properties.provisioningState, 'Succeeded');
  const vnet = await f.call('GET', step('vnet-get').path);
  assert.deepEqual(vnet.body.properties.subnets[0].properties.networkSecurityGroup, { id: nsgId });
  for (const label of ['subnet-get', 'subnet-child-get']) {
    assert.deepEqual((await f.call('GET', step(label).path)).body.properties.networkSecurityGroup, step(label).response.properties.networkSecurityGroup);
  }
  assert.deepEqual((await f.call('GET', nsgId)).body.properties.subnets, step('nsg-get-after-subnet').response.properties.subnets);
  assert.deepEqual((await f.call('GET', prefixId)).body.properties.natGateway, step('prefix-get-after-nat').response.properties.natGateway);
  assert.deepEqual((await f.call('DELETE', nsgId)).body, step('nsg-delete-while-attached').response);
  assert.deepEqual((await f.call('DELETE', prefixId)).body, step('prefix-delete-while-attached').response);

  // Deleting only the group that holds the referenced resources would leave the other group dangling.
  const other = `/subscriptions/${sub}/resourceGroups/consumers`;
  await f.call('PUT', other, { location: 'westus2' }, '2022-09-01');
  const consumer = await f.call('PUT', `${other}/providers/Microsoft.Network/virtualNetworks/consumer`, { location: 'westus2', properties: {
    addressSpace: { addressPrefixes: ['10.30.0.0/16'] },
    subnets: [{ name: 'app', properties: { addressPrefix: '10.30.1.0/24', networkSecurityGroup: { id: nsgId } } }] } });
  assert.ok(consumer.status < 300, JSON.stringify(consumer.body));
  assert.equal((await f.call('DELETE', group, undefined, '2022-09-01')).status, 501);
  assert.equal((await f.call('GET', nsgId)).status, 200);
});

test('subnet deletion returns pollable network operations and preserves a replacement', async t => {
  const { call } = await fixture(t);
  const networkPath = network + '/virtualNetworks/operations';
  const child = networkPath + '/subnets/app';
  const create = () => call('PUT', child, { properties: { addressPrefix: '10.25.1.0/24' } }, '2023-09-01');
  const parent = await call('PUT', networkPath, { location: 'westus2', properties: {
    addressSpace: { addressPrefixes: ['10.25.0.0/16'] },
  } }, '2023-09-01');
  assert.equal(parent.status, 201);
  assert.equal((await create()).status, 201);
  const deleted = await call('DELETE', child, undefined, '2023-09-01');
  assert.equal(deleted.status, 202);
  assert.equal(deleted.body, null);
  const missing = await call('GET', child);
  assert.equal(missing.status, 404);
  assert.equal(errorCode(missing), 'NotFound');
  assert.equal((await call('DELETE', child)).status, 204);
  assert.equal((await create()).status, 201);
  const status = deleted.headers.get('azure-asyncoperation');
  assert.ok(new URL(status).pathname.includes('/locations/westus2/operations/'));
  assert.equal((await call('GET', status)).body.status, 'Succeeded');
  assert.equal((await call('GET', deleted.headers.get('location'))).status, 204);
  assert.equal((await call('GET', child)).status, 200);
});

test('security rules preserve protocol spelling and compare canonical directions', async t => {
  const { call } = await fixture(t);
  const path = network + '/networkSecurityGroups/spelling';
  const child = path + '/securityRules/first';
  const properties = { ...rule, protocol: 'tcp', access: 'deny', direction: 'inbound' };
  assert.equal((await call('PUT', path, { location: 'westus2' })).status, 201);
  assert.equal((await call('PUT', child, { properties })).status, 201);
  const read = (await call('GET', child)).body.properties;
  assert.deepEqual([read.protocol, read.access, read.direction], ['tcp', 'Deny', 'Inbound']);
  const mixed = { ...rule, access: 'aLLoW', direction: 'OutBound', protocol: 'UDP' };
  const second = await call('PUT', path + '/securityRules/second', { properties: mixed });
  assert.equal(second.status, 201);
  const stored = second.body.properties;
  assert.deepEqual([stored.protocol, stored.access, stored.direction], ['UDP', 'Allow', 'Outbound']);
  const conflict = await call('PUT', path + '/securityRules/other', { properties: rule });
  assert.equal(errorCode(conflict), 'SecurityRuleConflict');
  for (const sourceAddressPrefix of ['10.42.0.1/24', '255.255.255.255/0']) {
    const rejected = await call('PUT', child, { properties: { ...rule, sourceAddressPrefix } });
    assert.equal(errorCode(rejected), 'SecurityRuleInvalidAddressPrefix');
    assert.equal((await call('GET', child)).body.properties.sourceAddressPrefix, '*');
  }
  for (const sourceAddressPrefix of ['0.0.0.0/0', '10.42.0.0/24', '10.42.0.1/32', '10.42.0.1']) {
    assert.equal((await call('PUT', child, { properties: { ...rule, sourceAddressPrefix } })).status, 200);
  }
});

test('request shapes outside the Azure captures fail closed', async t => {
  const f = await fixture(t);
  const nsg = `${network}/networkSecurityGroups/web`;
  const putRules = (...rules) => f.call('PUT', nsg, { location: 'westus2', properties: { securityRules: rules.map((properties, index) => ({ name: `r${index}`, properties })) } });
  const gapCode = 'GlobalStackNetworkShapeNotCaptured';
  for (const [label, properties] of Object.entries({
    'application security group with address prefix': { ...rule, sourceApplicationSecurityGroups: [{ id: `${network}/applicationSecurityGroups/asg` }] },
    'service tag in list': { ...rule, sourceAddressPrefix: undefined, sourceAddressPrefixes: ['Storage'] },
    'IPv6 prefix': { ...rule, sourceAddressPrefix: '2001:db8::/32' },
    'AlwaysAllow access': { ...rule, access: 'AlwaysAllow' },
    'unsupported direction': { ...rule, direction: 'Both' },
    'single and list address forms': { ...rule, sourceAddressPrefixes: ['10.0.0.0/24'] },
    'numeric port': { ...rule, destinationPortRange: 443 },
  })) {
    const result = await putRules(properties);
    assert.equal(result.status, 501, label);
    assert.equal(errorCode(result), gapCode, label);
  }
  assert.equal(errorCode(await f.call('PUT', nsg, { location: 'westus2', properties: { flushConnection: true } })), gapCode);
  assert.equal(errorCode(await f.call('PUT', nsg, { location: 'westus2', properties: { networkInterfaces: [] } })), gapCode);
  assert.equal(errorCode(await f.call('PUT', nsg, { location: 'westus2', id: `${nsg}x` })), gapCode);
  assert.equal((await f.call('GET', nsg)).status, 404);

  assert.equal((await putRules(rule)).status, 201);
  const mixed = await f.call('PATCH', nsg, { tags: {}, properties: {} });
  assert.deepEqual([mixed.status, mixed.body.error.code], [400, 'OnlyTagsSupportedForPatch']);
  assert.equal((await f.call('PATCH', nsg, { tags: { old: 'yes' } })).status, 200);
  const cleared = await f.call('PATCH', nsg, { tags: null });
  assert.deepEqual([cleared.status, cleared.body.tags ?? {}], [200, {}]);
  const patched = await f.call('PATCH', nsg, { tags: { a: 'b' } });
  assert.equal(patched.status, 200);
  assert.deepEqual(patched.body.tags, { a: 'b' });
  assert.equal(patched.body.properties.securityRules.length, 1);
  assert.equal((await f.call('GET', `${nsg}/defaultSecurityRules/DenyAllInBound`)).status, 501);
  assert.equal((await f.call('PUT', `${nsg}/defaultSecurityRules/DenyAllInBound`, { properties: rule })).status, 501);
  assert.equal((await f.call('DELETE', `${network}/networkSecurityGroups/absent/securityRules/r0`)).status, 501);

  const prefix = `${network}/publicIPPrefixes/egress`;
  const prefixBody = (properties, extra = {}) => ({ location: 'westus2', sku: { name: 'Standard' }, properties: { prefixLength: 31, ...properties }, ...extra });
  for (const body of [prefixBody({ publicIPAddressVersion: 'IPv6' }), prefixBody({ ipTags: [{ ipTagType: 'RoutingPreference', tag: 'Internet' }] }),
    prefixBody({ ipTags: [] }, { zones: ['1'] }), prefixBody({ customIPPrefix: { id: 'x' } }), prefixBody({}, { sku: { name: 'Standard', tier: 'Global' } })]) {
    const result = await f.call('PUT', prefix, body);
    assert.equal(result.status, 501, JSON.stringify(body));
    assert.equal(errorCode(result), gapCode);
  }
  assert.equal((await f.call('GET', prefix)).status, 404);
  assert.equal((await f.call('PUT', prefix, prefixBody({}))).status, 201);

  // References that Azure was not asked about stay rejected.
  const nat = (properties, location = 'westus2') => f.call('PUT', `${network}/natGateways/egress`, { location, sku: { name: 'Standard' }, properties });
  await f.call('PUT', `${network}/publicIPAddresses/ip`, { location: 'westus2', sku: { name: 'Standard' }, properties: { publicIPAllocationMethod: 'Static' } });
  assert.equal((await nat({ publicIpPrefixes: [{ id: prefix }], publicIpAddresses: [{ id: `${network}/publicIPAddresses/ip` }] })).status, 501);
  assert.equal((await nat({ publicIpPrefixes: [{ id: prefix }, { id: `${network}/publicIPPrefixes/second` }] })).status, 501);
  assert.equal((await nat({ publicIpPrefixes: [{ id: prefix }] }, 'eastus')).status, 501);
  assert.equal((await nat({ publicIpPrefixes: [{ id: prefix }] })).status, 201);
  const vnet = subnet => f.call('PUT', `${network}/virtualNetworks/vnet`, { location: 'westus2', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] },
    subnets: [{ name: 'app', properties: { addressPrefix: '10.0.1.0/24', ...subnet } }] } });
  assert.equal((await f.call('PUT', `${network}/routeTables/rt`, { location: 'westus2' })).status, 201);
  assert.equal((await vnet({ networkSecurityGroup: { id: nsg }, natGateway: { id: `${network}/natGateways/egress` }, routeTable: { id: `${network}/routeTables/rt` } })).status, 501);
  assert.equal((await vnet({ networkSecurityGroup: { id: `${network}/publicIPPrefixes/egress` } })).status, 501);
  await f.call('PUT', `${network}/networkSecurityGroups/east`, { location: 'eastus' });
  assert.equal((await vnet({ networkSecurityGroup: { id: `${network}/networkSecurityGroups/east` } })).status, 501);
});

test('ARM template deployments create security groups, rules, prefixes and references', async t => {
  const f = await fixture(t);
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources: [
    { type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01', name: 'web', location: 'westus2', properties: { securityRules: [] } },
    { type: 'Microsoft.Network/networkSecurityGroups/securityRules', apiVersion: '2023-09-01', name: 'web/https',
      dependsOn: ["[resourceId('Microsoft.Network/networkSecurityGroups', 'web')]"],
      properties: { protocol: 'Tcp', sourcePortRange: '*', destinationPortRange: '443', sourceAddressPrefix: '*', destinationAddressPrefix: '*', access: 'Allow', priority: 100, direction: 'Inbound' } },
    { type: 'Microsoft.Network/publicIPPrefixes', apiVersion: '2023-09-01', name: 'egress', location: 'westus2', sku: { name: 'Standard' }, properties: { prefixLength: 30 } },
    { type: 'Microsoft.Network/virtualNetworks', apiVersion: '2023-09-01', name: 'vnet', location: 'westus2',
      dependsOn: ["[resourceId('Microsoft.Network/networkSecurityGroups', 'web')]"],
      properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] }, subnets: [{ name: 'app', properties: { addressPrefix: '10.0.1.0/24',
        networkSecurityGroup: { id: "[resourceId('Microsoft.Network/networkSecurityGroups', 'web')]" } } }] } },
  ] };
  const deployed = await f.call('PUT', `${group}/providers/Microsoft.Resources/deployments/network`, { properties: { mode: 'Incremental', template } }, '2022-09-01');
  assert.ok(deployed.status < 300, JSON.stringify(deployed.body));
  const web = await f.call('GET', `${network}/networkSecurityGroups/web`);
  assert.deepEqual(web.body.properties.securityRules.map(rule => rule.name), ['https']);
  assert.equal(web.body.properties.subnets.length, 1);
  assert.match((await f.call('GET', `${network}/publicIPPrefixes/egress`)).body.properties.ipPrefix, /^20\.\d+\.\d+\.\d+\/30$/);
});

test('inline and child rules preserve single service tags', async t => {
  const { call } = await fixture(t);
  const id = network + '/networkSecurityGroups/tags';
  const child = id + '/securityRules/test';
  const properties = { ...rule, sourceAddressPrefix: 'azurecloud', destinationAddressPrefix: 'Storage.NorthEurope' };
  const group = await call('PUT', id, { location: 'westus2', properties: { securityRules: [{ name: 'test', properties }] } });
  assert.equal(group.status, 201);
  const saved = (await call('GET', child)).body.properties;
  assert.equal(saved.sourceAddressPrefix, 'azurecloud');
  assert.equal(saved.destinationAddressPrefix, 'Storage.NorthEurope');
  for (const tag of ['Storage.NorthEurope', 'Storage', 'AzureActiveDirectory', 'Sql', 'AzureMonitor', 'Storage.EastUS2']) {
    const result = await call('PUT', child, { properties: { ...rule, sourceAddressPrefix: tag, destinationAddressPrefix: tag } });
    assert.equal(result.status, 200);
    assert.equal(result.body.properties.sourceAddressPrefix, tag);
    assert.equal((await call('GET', child)).body.properties.destinationAddressPrefix, tag);
  }
  const before = (await call('GET', child)).body;
  const refused = await call('PUT', child, { properties: { ...rule, destinationAddressPrefix: undefined, destinationAddressPrefixes: ['Sql'] } });
  assert.equal(refused.status, 501);
  assert.deepEqual((await call('GET', child)).body, before);
});

test('reject unknown families and malformed suffixes', async t => {
  const f = await fixture(t);
  const id = network + '/networkSecurityGroups/prefixes';
  for (const key of ['sourceAddressPrefix', 'destinationAddressPrefix']) {
    for (const [name, status] of [['NotAnAzureTag', 400], ['Storage.East.US', 501], ['Storage.East-US', 501], ['Storage.', 501], ['Internet', 201]]) {
      const properties = { ...rule, [key]: name };
      const path = id + key;
      const result = await f.call('PUT', path, {
        location: 'westus2', properties: { securityRules: [{ name: 'test', properties }] }
      });
      assert.equal(result.status, status, name);
      if (status === 400) assert.equal(errorCode(result), 'SecurityRuleInvalidAddressPrefix');
      if (status !== 201) assert.equal((await f.call('GET', path)).status, 404);
    }
  }
});

test('subnet updates replace the previous prefix representation on an IPv4 network', async t => {
  const { call } = await fixture(t);
  const path = network + '/virtualNetworks/prefixes';
  const child = path + '/subnets/app';
  const write = properties => call('PUT', child, { properties }, '2023-09-01');
  const read = async () => (await call('GET', child)).body.properties;
  const parent = await call('PUT', path, { location: 'westus2', properties: {
    addressSpace: { addressPrefixes: ['10.42.0.0/16'] },
  } }, '2023-09-01');
  assert.equal(parent.status, 201);
  const addressPrefix = '10.42.5.0/24';
  const addressPrefixes = ['10.42.6.0/24', '10.42.7.0/24'];
  assert.equal((await write({ addressPrefix, addressPrefixes })).status, 201);
  assert.equal((await read()).addressPrefix, addressPrefix);
  assert.equal((await read()).addressPrefixes, undefined);
  assert.ok((await write({ addressPrefixes })).status < 300);
  assert.equal((await read()).addressPrefix, undefined);
  assert.deepEqual((await read()).addressPrefixes, addressPrefixes);
  assert.equal(errorCode(await write({ addressPrefix: 'fd00:1234::/64' })), 'NetcfgSubnetRangeOutsideVnet');
  assert.equal(errorCode(await write({ addressPrefix: 'fd00:1234::/129' })), 'InvalidAddressPrefixFormat');
  assert.deepEqual((await read()).addressPrefixes, addressPrefixes);
  assert.ok((await write({ addressPrefix })).status < 300);
  assert.equal((await read()).addressPrefixes, undefined);
});

test('overlap checks use the proposed network and exclude the child being replaced', async t => {
  const { call } = await fixture(t);
  const path = network + '/virtualNetworks/siblings';
  const child = (name, addressPrefix) => ({ name, properties: { addressPrefix } });
  const put = subnets => call('PUT', path, { location: 'eastus', properties: {
    addressSpace: { addressPrefixes: ['10.42.0.0/16'] }, subnets,
  } }, '2023-09-01');
  const one = child('one', '10.42.0.0/25');
  const two = child('two', '10.42.0.128/25');
  assert.equal(errorCode(await put([one, child('two', '10.42.0.0/26')])), 'NetcfgSubnetRangesOverlap');
  assert.equal((await call('GET', path)).status, 404);
  assert.equal((await put([one, two])).status, 201);
  const update = properties => call('PUT', path + '/subnets/two', { properties }, '2023-09-01');
  const invalid = await update({ addressPrefixes: ['10.42.1.0/24', '10.42.0.0/24'] });
  assert.equal(errorCode(invalid), 'NetcfgSubnetRangesOverlap');
  assert.equal((await call('GET', path + '/subnets/two')).body.properties.addressPrefix, '10.42.0.128/25');
  assert.ok((await update({ addressPrefix: '10.42.0.128/26' })).status < 300);
  assert.ok((await put([child('replacement', '10.42.0.0/24')])).status < 300);
});

test('subnets must fit within one virtual network address prefix', async t => {
  const { call } = await fixture(t);
  const path = network + '/virtualNetworks/bounds';
  const addressSpace = { addressPrefixes: ['10.1.0.0/16', '192.168.0.0/17'] };
  const put = properties => call('PUT', path, { location: 'eastus', properties: {
    addressSpace, subnets: [{ name: 'one', properties }]
  } }, '2023-09-01');
  for (const addressPrefix of ['10.2.0.0/24', '192.168.128.0/24', '192.168.0.0/16']) {
    const result = await put({ addressPrefix });
    assert.equal(result.status, 400);
    assert.equal(errorCode(result), 'NetcfgSubnetRangeOutsideVnet');
    assert.equal((await call('GET', path)).status, 404);
  }
  assert.equal((await put({ addressPrefix: '192.168.127.0/24' })).status, 201);
  const child = path + '/subnets/two';
  const invalid = await call('PUT', child, { properties: { addressPrefixes: ['10.1.1.0/24', '10.2.1.0/24'] } }, '2023-09-01');
  assert.equal(errorCode(invalid), 'NetcfgSubnetRangeOutsideVnet');
  assert.equal((await call('GET', child)).status, 404);
});

test('IPv4 subnet writes require an aligned block of at least eight addresses', async t => {
  const { call } = await fixture(t);
  const path = network + '/virtualNetworks/alignment';
  const addressSpace = { addressPrefixes: ['10.42.0.0/16'] };
  const parent = subnets => call('PUT', path, { location: 'eastus', properties: { addressSpace, subnets } }, '2023-09-01');
  const invalid = [
    [{ addressPrefix: '10.42.2.4/24' }, 'InvalidCIDRNotation'],
    [{ addressPrefixes: ['10.42.0.0/24', '10.42.3.0/30'] }, 'NetcfgInvalidIPAddressPrefix'],
    [{ addressPrefixes: ['10.42.1.0/24', null] }, 'InvalidAddressPrefixFormat'],
    [{ addressPrefix: '10.42.1.0/24', addressPrefixes: 'bad' }, 'InvalidRequestFormat'],
    [{ addressPrefix: '10.42.1.0/24', delegations: {} }, 'InvalidRequestFormat'],
    [{ addressPrefix: false, addressPrefixes: ['10.42.1.0/24'] }, 'InvalidAddressPrefixFormat'],
    [{ addressPrefix: '10.42.1.0/24', delegations: [null] }, 'InvalidRequestFormat'],
    [{ addressPrefix: '10.42.1.0/24', delegations: [{ properties: null, serviceName: 'Microsoft.App/environments' }] }, 'InvalidRequestFormat'],
    [{ addressPrefix: '10.42.1.0/24', delegations: [{ name: 42, properties: { serviceName: 'Microsoft.App/environments' } }] }, 'InvalidRequestFormat'],
    [{ addressPrefix: '10.42.1.0/24', serviceEndpoints: [{ service: 'Microsoft.Sql', locations: 42 }] }, 'InvalidRequestFormat'],
    ...[{ serviceEndpoints: [{ service: 'Microsoft.Sql', locations: [42] }] }, { privateEndpointNetworkPolicies: 42 }, { defaultOutboundAccess: 'no' }, { ipAllocations: [1] }]
      .map(fields => [{ addressPrefix: '10.42.1.0/24', ...fields }, 'InvalidRequestFormat']),
    [{}, 'NoAddressPrefixOrPoolProvided'],
  ];
  for (const [properties, code] of invalid) {
    const result = await parent([{ name: 'child', properties }]);
    assert.equal(result.status, 400);
    assert.equal(errorCode(result), code);
    assert.equal((await call('GET', path)).status, 404);
  }
  assert.equal((await parent([])).status, 201);
  assert.equal((await parent([{ name: 'first', properties: { addressPrefix: '10.42.9.0/24' } }])).status, 200);
  for (let i = 0; i < 2; i++) assert.equal((await parent(null)).status, 200);
  const child = path + '/subnets/child';
  for (const [properties, code] of invalid) {
    const result = await call('PUT', child, { properties }, '2023-09-01');
    assert.equal(result.status, 400);
    assert.equal(errorCode(result), code);
    assert.equal((await call('GET', child)).status, 404);
  }
  assert.equal((await call('PUT', child, { properties: { addressPrefix: '10.42.4.8/29' } }, '2023-09-01')).status, 201);
});

test('security rules omit empty prefixes and port ranges supplied alongside lists', async () => {
  const call = createReplayTransport(), location = captures.location;
  const nsg = network + '/networkSecurityGroups/db', version = '?api-version=' + captures.apiVersion;
  await call('PUT', group + '?api-version=2022-09-01', { location });
  await call('PUT', nsg + version, { location, properties: {} });
  const name = 'allow-postgresql', path = nsg + '/securityRules/' + name + version;
  const properties = { access: 'Allow', destinationAddressPrefix: '10.46.10.0/24', destinationPortRange: '5432',
    direction: 'Inbound', priority: 110, protocol: 'Tcp', sourceAddressPrefix: '', sourceAddressPrefixes: ['10.46.1.0/24'], sourcePortRange: '*' };
  assert.equal((await call('PUT', path, { name, properties })).status, 201);
  const first = (await call('GET', path)).body.properties;
  assert.deepEqual(first.sourceAddressPrefixes, properties.sourceAddressPrefixes);
  assert.equal(first.sourceAddressPrefix, undefined);
  properties.destinationAddressPrefixes = [properties.destinationAddressPrefix];
  properties.destinationAddressPrefix = '';
  assert.equal((await call('PUT', path, { name, properties })).status, 200);
  const before = (await call('GET', path)).body;
  assert.equal(before.properties.destinationAddressPrefix, undefined);
  assert.deepEqual(before.properties.destinationAddressPrefixes, properties.destinationAddressPrefixes);
  properties.sourceAddressPrefix = '*';
  assert.equal((await call('PUT', path, { name, properties })).status, 501);
  assert.deepEqual((await call('GET', path)).body, before);
  Object.assign(properties, { sourceAddressPrefix: '', sourcePortRange: '', sourcePortRanges: ['1234'],
    destinationPortRange: '', destinationPortRanges: ['6380', '6379'] });
  assert.equal((await call('PUT', path, { name, properties })).status, 200);
  const saved = (await call('GET', path)).body;
  for (const side of ['source', 'destination']) {
    assert.equal(saved.properties[side + 'PortRange'], undefined);
    assert.deepEqual(saved.properties[side + 'PortRanges'], properties[side + 'PortRanges']);
  }
  delete properties.destinationPortRanges;
  assert.equal((await call('PUT', path, { name, properties })).status, 400);
  assert.deepEqual((await call('GET', path)).body, saved);
});

test('a rule can use a group opposite a prefix in either direction', async () => {
  const call = createReplayTransport(), location = captures.location, version = '?api-version=' + captures.apiVersion;
  const id = network + '/applicationSecurityGroups/servers', nsg = network + '/networkSecurityGroups/intranet';
  const path = nsg + '/securityRules/clients' + version;
  await call('PUT', group + '?api-version=2022-09-01', { location });
  for (const resource of [id, nsg]) await call('PUT', resource + version, { location });
  for (const [side, opposite] of [['destination', 'source'], ['source', 'destination']]) {
    const properties = { protocol: 'Tcp', access: 'Allow', priority: 230, direction: 'Inbound', sourcePortRange: '*',
      [side + 'AddressPrefix']: '', [side + 'ApplicationSecurityGroups']: [{ id }], [opposite + 'AddressPrefix']: '10.53.0.0/16' };
    for (const destinationPortRange of ['80', '443']) {
      const result = await call('PUT', path, { properties: { ...properties, destinationPortRange } });
      assert.equal(result.body.properties.destinationPortRange, destinationPortRange);
    }
    const saved = (await call('GET', path)).body;
    assert.deepEqual(saved.properties[side + 'ApplicationSecurityGroups'], [{ id }]);
    assert.equal(saved.properties[opposite + 'AddressPrefix'], '10.53.0.0/16');
    assert.equal((await call('PUT', path, { properties: { ...properties, destinationPortRange: '80', [side + 'AddressPrefix']: '*' } })).status, 501);
    assert.deepEqual((await call('GET', path)).body, saved);
  }
});

test('dual stack subnets validate each family and preserve prefix text', async t => {
  const { call, store } = await fixture(t);
  const path = network + '/virtualNetworks/dual';
  const put = (addressPrefixes, subnets = []) => call('PUT', path, { location: 'eastus',
    properties: { addressSpace: { addressPrefixes }, subnets } }, '2023-09-01');
  const spaces = ['10.20.0.0/16', 'fd12:3456:789a::/48'];
  const prefixes = ['10.20.1.0/24', 'fd12:3456:789a:1::/64'];
  assert.equal((await put(spaces.slice(1))).status, 201);
  assert.equal((await put([spaces[0]])).status, 200);
  assert.deepEqual((await put(spaces)).body.properties.addressSpace.addressPrefixes, spaces);
  const v6 = path + '/subnets/data';
  const writeV6 = addressPrefix => call('PUT', v6, { properties: { addressPrefix } });
  const prefix = 'fd12:3456:789a:5::/64';
  assert.equal((await writeV6(prefix)).status, 201);
  const badLength = await writeV6('fd12:3456:789a:4::/63');
  assert.equal(badLength.status, 400);
  assert.equal(errorCode(badLength), 'InvalidIPv6AddressSpacePrefixLength');
  assert.equal(badLength.body.error.message, `Invalid address prefix length 63 specified for subnet ${v6}. Prefix length can only be 64 in case of IPv6 address prefixes in subnets.`);
  assert.equal((await call('GET', v6)).body.properties.addressPrefix, prefix);
  const child = path + '/subnets/app';
  const write = addressPrefixes => call('PUT', child, { properties: { addressPrefixes } }, '2023-09-01');
  assert.equal((await write(prefixes)).status, 201);
  const mixed = { addressPrefix: prefixes[1], addressPrefixes: [prefixes[0]] };
  assert.equal((await call('PUT', child, { properties: mixed }, '2023-09-01')).status, 501);
  assert.equal((await put(spaces, [{ name: 'app', properties: mixed }])).status, 501);
  for (const bad of ['fd12:3456:789a::/63', 'fd12:3456:789a::1/64', 'fd12:3456:789b::/64']) {
    assert.equal((await write([prefixes[0], bad])).status, 400);
  }
  assert.deepEqual((await call('GET', child)).body.properties.addressPrefixes, prefixes);
  const app = { name: 'app', properties: { addressPrefixes: [prefixes[1], prefixes[0]] } };
  assert.ok((await put(spaces, [app])).status < 300);
  const saved = structuredClone([...store.resources]);
  assert.equal((await put([[spaces[0]]])).status, 400);
  assert.deepEqual([...store.resources], saved);
  for (const addressPrefixes of [[spaces[0]], [spaces[1]]]) {
    const inline = await put(addressPrefixes, [app]);
    const retained = await call('PUT', path, { location: 'eastus', properties: { addressSpace: { addressPrefixes } } }, '2023-11-01');
    assert.equal(retained.status, 400);
    assert.equal(errorCode(retained), 'NetcfgSubnetRangeOutsideVnet');
    assert.equal(retained.body.error.message, inline.body.error.message);
    assert.deepEqual([...store.resources], saved);
  }
  const other = { name: 'other', properties: { addressPrefixes: ['10.20.2.0/24', 'FD12:3456:789A:0001::/64'] } };
  assert.equal(errorCode(await put(spaces, [app, other])), 'NetcfgSubnetRangesOverlap');
  assert.deepEqual((await call('GET', child)).body.properties.addressPrefixes, app.properties.addressPrefixes);
  const nicPath = network + '/networkInterfaces/dual';
  const putNic = () => call('PUT', nicPath, { location: 'eastus', properties: {
    ipConfigurations: [{ name: 'ip', properties: { subnet: { id: child } } }],
  } }, '2023-09-01');
  const nic = await putNic();
  assert.equal(nic.body.properties.ipConfigurations[0].properties.privateIPAddress, '10.20.1.4');
  assert.ok((await write([prefixes[1]])).status < 300);
  assert.equal((await putNic()).status, 400);
  assert.deepEqual((await call('GET', nicPath)).body.properties, nic.body.properties);
});

test('a tag PATCH of a route table does not let a policy change its routes', async () => {
  const store = new ResourceStore(), call = createReplayTransport({ store }), subscription = `/subscriptions/${sub}`;
  const scope = subscription + '/providers/Microsoft.Authorization/', policyVersion = '?api-version=2023-04-01';
  await call('PUT', subscription + '/resourceGroups/routes?api-version=2021-04-01', { location: 'eastus' });
  const table = subscription + '/resourceGroups/routes/providers/Microsoft.Network/routeTables/main?api-version=2023-09-01';
  const made = await call('PUT', table, { location: 'eastus', properties: { routes: [] } });
  assert.ok(made.status < 300, JSON.stringify(made.body));
  await call('PUT', scope + 'policyDefinitions/routes' + policyVersion, { properties: { mode: 'All', policyRule: {
    if: { field: 'type', equals: 'Microsoft.Network/routeTables' }, then: { effect: 'append', details: [{ field: 'Microsoft.Network/routeTables/routes[*]',
      value: { name: 'added', properties: { addressPrefix: '10.0.0.0/8', nextHopType: 'None' } } }] } } } });
  await call('PUT', scope + 'policyAssignments/routes' + policyVersion, { properties: { policyDefinitionId: scope + 'policyDefinitions/routes' } });
  for (const tags of [null, { team: 'ops' }]) {
    assert.equal((await call('PATCH', table, { tags })).status, 501);
    assert.deepEqual((await call('GET', table)).body.properties.routes, []);
  }
  // Policy sees the subnets of a security group, which are not stored with it.
  const parent = table.split('/routeTables/')[0], suffix = '?api-version=2023-09-01', nsg = parent + '/networkSecurityGroups/guard';
  await call('PUT', nsg + suffix, { location: 'eastus' });
  const vnet = await call('PUT', parent + '/virtualNetworks/net' + suffix, { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/16'] },
    subnets: [{ name: 'one', properties: { addressPrefix: '10.0.0.0/24', networkSecurityGroup: { id: nsg } } }] } });
  assert.ok(vnet.status < 300, JSON.stringify(vnet.body));
  assert.equal((await call('PATCH', nsg + suffix, { tags: { team: 'a' } })).status, 200);
  await call('PUT', scope + 'policyDefinitions/groups' + policyVersion, { properties: { mode: 'All', policyRule: {
    if: { count: { field: 'Microsoft.Network/networkSecurityGroups/subnets[*]' }, greater: 0 }, then: { effect: 'deny' } } } });
  await call('PUT', scope + 'policyAssignments/groups' + policyVersion, { properties: { policyDefinitionId: scope + 'policyDefinitions/groups' } });
  assert.equal((await call('PATCH', nsg + suffix, { tags: { team: 'b' } })).status, 403);
  assert.deepEqual((await call('GET', nsg + suffix)).body.tags, { team: 'a' });
  await call('DELETE', scope + 'policyAssignments/groups' + policyVersion);
  const named = (await call('GET', nsg + suffix)).body;
  assert.equal((await call('PATCH', nsg.replace('/guard', '/GUARD') + suffix, { tags: { team: 'c' } })).status, 200);
  const renamed = (await call('GET', nsg + suffix)).body;
  assert.deepEqual([renamed.name, renamed.id, renamed.properties.defaultSecurityRules[0].id], [named.name, named.id, named.properties.defaultSecurityRules[0].id]);
  await call('PUT', scope + 'policyDefinitions/names' + policyVersion, { properties: { mode: 'All', policyRule: { if: { field: 'name', match: 'net' }, then: { effect: 'deny' } } } });
  await call('PUT', scope + 'policyAssignments/names' + policyVersion, { properties: { policyDefinitionId: scope + 'policyDefinitions/names' } });
  for (const name of ['net', 'NET']) assert.equal((await call('PATCH', parent + '/virtualNetworks/' + name + suffix, { tags: { team: 'a' } })).status, 403);
  await call('DELETE', scope + 'policyAssignments/names' + policyVersion);
  await call('PUT', subscription + '/resourceGroups/providers?api-version=2021-04-01', { location: 'eastus' });
  const odd = subscription + '/resourceGroups/providers/providers/Microsoft.Network/networkSecurityGroups/odd' + suffix;
  assert.ok((await call('PUT', odd, { location: 'eastus' })).status < 300);
  const times = { createdTime: '2026-01-01T00:00:00.000Z', changedTime: '2026-01-01T00:00:00.000Z' }, oddKey = odd.split('?')[0].toLowerCase();
  store.resourceTimes.set(oddKey, times);
  assert.equal((await call('PATCH', odd, { tags: { team: 'a' } })).status, 200);
  assert.equal(store.resourceTimestamps(oddKey).createdTime, times.createdTime);
  assert.ok(store.resourceTimestamps(oddKey).changedTime > times.changedTime);
  // A tag update leaves the provisioning of a network where it is.
  const fresh = parent + '/virtualNetworks/fresh';
  await call('PUT', fresh + suffix, { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.9.0.0/16'] } } });
  const state = () => store.resources.get(fresh.toLowerCase()).properties.provisioningState, started = state();
  assert.equal((await call('PATCH', fresh + suffix, { tags: { team: 'a' } })).body.properties.provisioningState, started);
  assert.equal(state(), started);
  // An address space change does not check again what an earlier version stored.
  const one = store.resources.get((parent + '/virtualNetworks/net/subnets/one').toLowerCase()), before = one.properties;
  store.change(one, { properties: { ...before, addressPrefix: false, addressPrefixes: ['10.0.0.0/24'] } });
  const spaced = await call('PUT', parent + '/virtualNetworks/net?api-version=2024-05-01', { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.0.0.0/15'] } } });
  assert.equal(spaced.status, 200, JSON.stringify(spaced.body));
  store.change(store.resources.get(one.id.toLowerCase()), { properties: before });
  const nat = parent + '/natGateways/out', egress = parent + '/virtualNetworks/net/subnets/two' + suffix;
  await call('PUT', parent + '/publicIPAddresses/out' + suffix, { location: 'eastus', sku: { name: 'Standard' }, properties: { publicIPAllocationMethod: 'Static' } });
  for (let read = 0; read < 4; read += 1) await call('GET', parent + '/publicIPAddresses/out' + suffix);
  const gateway = await call('PUT', nat + suffix, { location: 'eastus', sku: { name: 'Standard' }, properties: { publicIpAddresses: [{ id: parent + '/publicIPAddresses/out' }] } });
  assert.ok(gateway.status < 300, JSON.stringify(gateway.body));
  for (let read = 0; read < 4; read += 1) for (const id of [nat, parent + '/virtualNetworks/net']) await call('GET', id + suffix);
  const attached = await call('PUT', egress, { properties: { addressPrefix: '10.0.1.0/24', natGateway: { id: nat } } });
  assert.ok(attached.status < 300, JSON.stringify(attached.body));
  await call('GET', nat + suffix);
  assert.equal((await call('PATCH', nat + suffix, { tags: { team: 'a' } })).status, 200);
  assert.equal(store.resources.get(nat.toLowerCase()).properties.subnets, undefined);
  await call('PUT', scope + 'policyDefinitions/groups' + policyVersion, { properties: { mode: 'All', policyRule: {
    if: { count: { field: 'Microsoft.Network/natGateways/subnets[*]' }, greater: 0 }, then: { effect: 'deny' } } } });
  await call('PUT', scope + 'policyAssignments/groups' + policyVersion, { properties: { policyDefinitionId: scope + 'policyDefinitions/groups' } });
  assert.equal((await call('PATCH', nat + suffix, { tags: { team: 'b' } })).status, 403);
});

test('public addresses and NAT gateways keep their zones, also from a template', async () => {
  const call = createReplayTransport(), location = 'westus2', zones = ['1', '2', '3'], api = '?api-version=2023-09-01';
  await call('PUT', group + '?api-version=2022-09-01', { location });
  const resources = [];
  for (const [type, properties] of [['publicIPAddresses', { publicIPAllocationMethod: 'Static' }], ['natGateways', {}]]) {
    const path = network + '/' + type + '/', body = { location, sku: { name: 'Standard' }, properties, zones };
    const created = await call('PUT', path + 'out' + api, body);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(created.body.zones, zones);
    for (const invalid of ['1', [1], [null]]) {
      assert.equal((await call('PUT', path + 'out' + api, { ...body, zones: invalid })).status, 400);
    }
    assert.deepEqual((await call('PUT', path + 'out' + api, { ...body, zones: null })).body.zones, zones);
    assert.deepEqual((await call('PATCH', path + 'out' + api, { tags: { env: 'test' } })).body.zones, zones);
    assert.equal((await call('PUT', path + 'plain' + api, { ...body, zones: undefined })).body.zones, undefined);
    resources.push({ ...body, type: 'Microsoft.Network/' + type, apiVersion: '2023-09-01', name: 'template',
      zones: "[reference(resourceId('Microsoft.Network/publicIPAddresses','out'),'2023-09-01','Full').zones]" });
  }
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources };
  const deployment = group + '/providers/Microsoft.Resources/deployments/network?api-version=2022-09-01';
  await call('PUT', deployment, { properties: { mode: 'Incremental', template } });
  const { error } = (await call('GET', deployment)).body.properties;
  assert.equal(error, undefined, JSON.stringify(error));
  for (const type of ['publicIPAddresses', 'natGateways']) {
    assert.deepEqual((await call('GET', network + '/' + type + '/template' + api)).body.zones, zones);
  }
});
