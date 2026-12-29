import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

// The SOA record body was captured from Azure on 2026-12-09.
const subscriptionId = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${subscriptionId}/resourceGroups/network-check`;
const network = `${group}/providers/Microsoft.Network`;

async function fixture(t) {
  const store = new ResourceStore();
  store.putResourceGroup(subscriptionId, 'network-check', { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return async (method, path, body, version = '2025-01-01') => {
    const response = await fetch(`${origin}${path}?api-version=${version}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}

test('a private DNS zone is created with its SOA record set', async t => {
  const call = await fixture(t);
  const zone = `${network}/privateDnsZones/privatelink.example.test`;
  assert.equal((await call('GET', `${zone}/SOA/@`, undefined, '2024-06-01')).status, 404);
  assert.ok((await call('PUT', zone, { location: 'global' }, '2024-06-01')).status < 300);
  const soa = await call('GET', `${zone}/SOA/@`, undefined, '2024-06-01');
  assert.equal(soa.status, 200);
  assert.equal(soa.body.id, `${zone}/SOA/@`);
  assert.equal(soa.body.name, '@');
  assert.equal(soa.body.type, 'Microsoft.Network/privateDnsZones/SOA');
  const { fqdn, isAutoRegistered, ttl, soaRecord } = soa.body.properties;
  assert.deepEqual({ fqdn, isAutoRegistered, ttl, soaRecord }, { fqdn: 'privatelink.example.test.', isAutoRegistered: false, ttl: 3600,
    soaRecord: { email: 'azureprivatedns-host.microsoft.com', expireTime: 2419200, host: 'azureprivatedns.net',
      minimumTtl: 10, refreshTime: 3600, retryTime: 300, serialNumber: 1 } });
  const write = record => call('PUT', `${zone}/SOA/@`, { properties: { metadata: {}, soaRecord: record, ttl: 3600 } }, '2024-06-01');
  const record = { email: 'azureprivatedns-host.microsoft.com', expireTime: 2419200, minimumTtl: 10, refreshTime: 3600, retryTime: 300 };
  const prior = { host: 'custom.example.test', serialNumber: 42 };
  const SOARecord = { ...prior, ...record, minimumTTL: 50, minimumTtl: undefined };
  assert.ok((await call('PUT', `${zone}/SOA/@`, { properties: { TTL: 60, SOARecord } }, '2024-06-01')).status < 300);
  assert.ok((await write(record)).status < 300);
  assert.equal((await write({ ...record, retryTime: undefined, host: 'other.test' })).status, 400);
  const saved = (await call('GET', `${zone}/SOA/@`, undefined, '2024-06-01')).body.properties;
  assert.deepEqual(saved.soaRecord, { ...record, ...prior });
  assert.equal(saved.SOARecord, undefined);
  assert.equal(saved.TTL, undefined);
});

test('a subnet PUT that leaves out the security group detaches it', async t => {
  const call = await fixture(t);
  const securityGroup = `${network}/networkSecurityGroups/nsg-app`;
  const subnet = `${network}/virtualNetworks/vnet-local/subnets/snet-app`;
  assert.ok((await call('PUT', securityGroup, { location: 'eastus', properties: {} })).status < 300);
  assert.ok((await call('PUT', `${network}/virtualNetworks/vnet-local`, { location: 'eastus', properties: { addressSpace: { addressPrefixes: ['10.40.0.0/16'] } } })).status < 300);
  const attached = await call('PUT', subnet, { properties: { addressPrefix: '10.40.1.0/24', networkSecurityGroup: { id: securityGroup } } });
  assert.ok(attached.status < 300);
  assert.equal((await call('GET', subnet)).body.properties.networkSecurityGroup.id, securityGroup);
  const inUse = await call('DELETE', securityGroup);
  assert.equal(inUse.status, 400);
  assert.equal(inUse.body.error.code, 'InUseNetworkSecurityGroupCannotBeDeleted');

  assert.ok((await call('PUT', subnet, { properties: { addressPrefix: '10.40.1.0/24' } })).status < 300);
  const detached = (await call('GET', subnet)).body.properties;
  assert.equal(detached.networkSecurityGroup, undefined);
  assert.equal(detached.addressPrefix, '10.40.1.0/24');
  assert.ok((await call('DELETE', securityGroup)).status < 300);
});

test('an application gateway firewall policy clears omitted settings on PUT', async t => {
  const call = await fixture(t);
  const collection = `${network}/applicationGatewayWebApplicationFirewallPolicies`;
  const path = `${collection}/defaults`;
  const properties = { customRules: [], managedRules: { exclusions: [], managedRuleSets: [
    { ruleGroupOverrides: [], ruleSetType: 'OWASP', ruleSetVersion: '3.2' }] } };
  const put = policySettings => call('PUT', path, { location: 'northeurope', properties: { ...properties, policySettings }, tags: {} });
  assert.ok((await put()).status < 300);
  const policySettings = { state: 'Enabled', mode: 'Prevention' };
  assert.equal((await put(policySettings)).body.properties.policySettings.mode, 'Prevention');
  assert.equal((await call('PUT', path, { location: 'northeurope', properties, policySettings })).status, 200);
  assert.deepEqual((await call('GET', path)).body.properties.policySettings, policySettings);
  assert.equal((await put()).status, 200);
  assert.equal((await put(null)).status, 400);
  assert.equal((await call('GET', path)).body.properties.policySettings, undefined);
  assert.equal((await call('GET', collection)).body.value[0].properties.policySettings, undefined);
});
