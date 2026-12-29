import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { serializeState, restoreState } from '../../core/src/state-format.mjs';

async function fixture(t) {
  const store = new ResourceStore();
  for (const group of ['east', 'west']) store.putResourceGroup(store.subscriptionId, group, { location: 'eastus' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/subscriptions/' + store.subscriptionId;
  async function call(method, path, body, group = 'east') {
    const url = base + '/resourceGroups/' + group + '/providers/Microsoft.Network/dnsZones/demo.invalid' + path;
    const response = await fetch(url + '?api-version=2018-05-01', { method, body: JSON.stringify(body),
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' } });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text && JSON.parse(text) };
  }
  return { store, call, base };
}

const zone = { location: 'global', properties: { zoneType: 'Public' } };
const address = ipv4Address => ({ properties: { TTL: 120, ARecords: [{ ipv4Address }] } });

test('public DNS lists apex and user records once per zone across updates and restore', async t => {
  const { store, call } = await fixture(t);
  const created = await call('PUT', '', zone);
  assert.equal(created.status, 201);
  await call('PUT', '', zone, 'west');
  const apex = (await call('GET', '/recordsets')).body.value;
  assert.equal(apex.length, 2);
  const ns = (await call('GET', '/NS/@')).body;
  assert.deepEqual(ns.properties.NSRecords.map(r => r.nsdname), created.body.properties.nameServers);
  assert.equal(ns.properties.TTL, 172800);
  assert.equal((await call('GET', '/SOA')).body.value[0].properties.SOARecord.minimumTTL, 300);
  assert.equal((await call('PUT', '/A/web', address('bad'))).body.error.code, 'BadRequest');
  assert.equal((await call('GET', '/A/web')).body.error.code, 'NotFound');
  for (const ip of ['192.0.2.1', '192.0.2.2']) {
    await call('PUT', '/A/web', address(ip));
    assert.equal((await call('GET', '')).body.properties.numberOfRecordSets, 3);
    assert.equal((await call('GET', '/recordsets')).body.value.length, 3);
  }
  assert.equal((await call('GET', '/recordsets', undefined, 'west')).body.value.length, 2);
  const state = serializeState(store);
  await call('DELETE', '/A/web');
  assert.equal((await call('GET', '')).body.properties.numberOfRecordSets, 2);
  restoreState(store, state);
  assert.equal((await call('GET', '/A/web')).body.properties.ARecords[0].ipv4Address, '192.0.2.2');
  const deleted = await call('DELETE', '');
  assert.equal(deleted.status, 202);
  assert.equal((await call('GET', '')).body.error.code, 'NotFound');
  assert.equal((await call('DELETE', '')).status, 204);
});

test('public DNS protects apex records and distinguishes invalid addresses from empty record sets', async t => {
  const { call } = await fixture(t);
  assert.equal((await call('GET', '/A/web')).body.error.code, 'ParentResourceNotFound');
  await call('PUT', '', zone);
  for (const kind of ['NS', 'SOA']) {
    const removed = await call('DELETE', '/' + kind + '/@');
    assert.equal(removed.status, 400);
    assert.equal(removed.body.error.code, 'BadRequest');
    assert.equal((await call('GET', '/' + kind + '/@')).status, 200);
  }
  const invalid = { properties: { TTL: 120, AAAARecords: [{ ipv6Address: '192.0.2.1' }] } };
  assert.equal((await call('PUT', '/AAAA/web', invalid)).body.error.code, 'BadRequest');
  assert.equal((await call('PUT', '/A/empty', { properties: { TTL: 120, ARecords: [] } })).status, 201);
  assert.deepEqual((await call('GET', '/A')).body.value.map(record => record.name), ['empty']);
});

test('zone deletion can be polled and does not leak records into a recreated zone', async t => {
  const { call, base } = await fixture(t);
  await call('PUT', '', zone);
  await call('PUT', '/A/web', address('192.0.2.1'));
  const deleted = await call('DELETE', '');
  assert.equal((await call('GET', '/A/web')).body.error.code, 'NotFound');
  assert.equal((await call('GET', '/A/web', undefined, 'west')).body.error.code, 'ParentResourceNotFound');
  for (const header of ['azure-asyncoperation', 'location']) {
    const url = new URL(deleted.headers.get(header));
    assert.equal(url.origin, new URL(base).origin);
    const poll = await fetch(url, { headers: { authorization: 'Bearer globalstack-local-token' }, redirect: 'error' });
    if (header === 'location') assert.equal(poll.status, 204);
    else assert.equal((await poll.json()).status, 'Succeeded');
  }
  assert.equal((await call('PUT', '', zone)).status, 201);
  assert.equal((await call('GET', '/recordsets')).body.value.length, 2);
  assert.equal((await call('GET', '/A/web')).body.error.code, 'NotFound');
});

test('public DNS reports missing resource groups and handles case-insensitive record reads', async t => {
  const { call } = await fixture(t);
  assert.equal((await call('GET', '/recordsets', undefined, 'absent')).body.error.code, 'ResourceGroupNotFound');
  await call('PUT', '', zone);
  assert.equal((await call('GET', '/ns/@')).status, 200);
  assert.equal((await call('GET', '/RECORDSETS')).body.value.length, 2);
});

test('public SOA updates retain the implicit host and last serial number', async t => {
  const { call } = await fixture(t);
  await call('PUT', '', zone);
  const read = async () => (await call('GET', '/SOA/@')).body.properties.SOARecord;
  const { host, serialNumber, ...record } = await read();
  const write = SOARecord => call('PUT', '/SOA/@', { properties: { TTL: 3600, SOARecord } });
  await write({ ...record, serialNumber: serialNumber + 1 });
  await write({ ...record, minimumTTL: 10 });
  assert.deepEqual(await read(), { ...record, host, serialNumber: serialNumber + 1, minimumTTL: 10 });
});
