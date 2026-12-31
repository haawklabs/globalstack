import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DnsRegistry } from '../../azure-data-plane/src/dns-registry.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';

const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg';
const network = group + '/providers/Microsoft.Network';
const zone = network + '/privateDnsZones/apps.internal';
const version = '?api-version=2018-09-01';
const address = { properties: { ttl: 300, aRecords: [{ ipv4Address: '10.20.1.10' }] } };
const alias = { properties: { ttl: 300, cnameRecord: { cname: 'backend.apps.internal.' } } };

async function fixture() {
  const store = new ResourceStore();
  const call = createReplayTransport({ store });
  const put = async (path, body) => {
    const result = await call('PUT', path, body);
    assert.ok(result.status < 300, JSON.stringify(result.body));
    return result;
  };
  await put(group + '?api-version=2022-09-01', { location: 'eastus' });
  await put(zone + version, { location: 'global' });
  return { call, put };
}

test('a private CNAME cannot share a name with an A record in the same zone', async () => {
  const { call, put } = await fixture();
  const a = zone + '/A/api' + version, cname = zone + '/CNAME/API' + version;
  assert.equal((await put(a, address)).status, 201);
  const before = (await call('GET', a)).body;
  const refused = await call('PUT', cname, alias);
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { code: 'Conflict', message: 'The CNAME record could not be created because another record with the same name already exists in this zone.' });
  const path = group + '/providers/Microsoft.Resources/deployments/alias?api-version=2022-09-01';
  await call('PUT', path,
    { properties: { mode: 'Incremental', template: { resources: [
      { type: 'Microsoft.Network/privateDnsZones/CNAME', name: 'apps.internal/api', apiVersion: '2018-09-01', ...alias },
    ] } } });
  const deployment = await call('GET', path);
  assert.equal(deployment.body.properties.provisioningState, 'Failed');
  assert.deepEqual(deployment.body.properties.error.details, [refused.body]);
  assert.equal((await call('GET', cname)).status, 404);
  assert.deepEqual((await call('GET', a)).body, before);
});

test('ALL lists the record sets of the requested private zone as single reads give them', async () => {
  const { call, put } = await fixture();
  const other = zone + '.other';
  assert.equal((await call('GET', other + '/ALL' + version)).status, 404);
  await put(other + version, { location: 'global' });
  await put(other + '/A/api' + version, address);
  await put(zone + '/A/api' + version, address);
  await put(zone + '/CNAME/www' + version, alias);
  const all = await call('GET', zone + '/ALL' + version);
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.value.map(item => item.id).sort(), [zone + '/A/api', zone + '/CNAME/www', zone + '/SOA/@']);
  for (const item of all.body.value) assert.deepEqual(item, (await call('GET', item.id + version)).body);
});

test('private record sets return an empty list for the first PUT and GET', async () => {
  const { call, put } = await fixture();
  const path = zone + '/A/api' + version;
  assert.deepEqual((await put(path, { properties: { ttl: 300 } })).body.properties.aRecords, []);
  const { properties } = (await call('GET', path)).body;
  assert.deepEqual(properties.aRecords, []);
  properties.aRecords.push({ ipv4Address: '10.20.1.10' });
  await put(path, { properties });
  const saved = (await call('GET', path)).body;
  assert.deepEqual(saved.properties.aRecords, address.properties.aRecords);
  const empty = { properties: { ttl: 300, aaaaRecords: [] } };
  assert.equal((await call('PUT', path, empty)).status, 400);
  assert.deepEqual((await call('GET', path)).body, saved);
  assert.deepEqual((await put(zone + '/AAAA/empty' + version, empty)).body.properties.aaaaRecords, []);
});

test('an empty ARecords list does not hide the first address in aRecords', async () => {
  const { call, put } = await fixture();
  const path = zone + '/A/api' + version;
  const { properties } = (await put(path, { properties: { ttl: 300, ARecords: [] } })).body;
  const before = (await call('GET', path)).body;
  properties.aRecords.push({ ipv4Address: 'bad' });
  assert.equal((await call('PUT', path, { properties })).status, 400);
  assert.deepEqual((await call('GET', path)).body, before);
  properties.aRecords[0].ipv4Address = '10.20.1.10';
  await put(path, { properties });
  const saved = (await call('GET', path)).body.properties;
  assert.deepEqual(saved.ARecords, []);
  assert.deepEqual(saved.aRecords, address.properties.aRecords);
  const dns = new DnsRegistry(), zoneName = 'apps.internal', vnetId = '/vnets/hub';
  dns.registerZone({ zoneName, privateZone: true });
  dns.registerVirtualNetworkLink({ zoneName, linkName: 'link', vnetId });
  dns.registerRecord({ zoneName, privateZone: true, recordType: 'A', recordName: 'api', properties: saved });
  assert.deepEqual(dns.resolvePrivateDns({ fqdn: 'api.apps.internal', vnetId }).values, ['10.20.1.10']);
});
