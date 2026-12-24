import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DnsRegistry } from '../../azure-data-plane/src/dns-registry.mjs';

const fqdn = 'a.b.corp.example';
const zones = [
  { zoneName: 'corp.example', recordName: 'a.b', vnetId: '/vnets/hub', address: '10.1.0.4' },
  { zoneName: 'b.corp.example', recordName: 'a', vnetId: '/vnets/spoke', address: '10.2.0.4' },
];

function registry(order) {
  const dns = new DnsRegistry();
  for (const { zoneName, recordName, vnetId, address } of order) {
    dns.registerZone({ zoneName, privateZone: true });
    dns.registerVirtualNetworkLink({ zoneName, linkName: 'link', vnetId });
    dns.registerRecord({ zoneName, privateZone: true, recordType: 'A', recordName, properties: { ttl: 30, aRecords: [{ ipv4Address: address }] } });
  }
  return dns;
}

const refused = reason => ({ status: 'NXDOMAIN', fqdn, values: [], reason });

for (const [label, order] of [['parent zone registered first', zones], ['child zone registered first', [...zones].reverse()]]) {
  test(`overlapping private zones resolve from the zone linked to the caller (${label})`, () => {
    const dns = registry(order);
    for (const { zoneName, vnetId, address } of zones) {
      const answer = dns.resolvePrivateDns({ fqdn, vnetId });
      assert.deepEqual([answer.status, answer.zoneName, answer.values], ['NOERROR', zoneName, [address]], vnetId);
    }
  });
}

test('a caller linked to the child zone resolves when the parent zone has no links', () => {
  const dns = registry(zones);
  dns.unregisterVirtualNetworkLink({ zoneName: 'corp.example', linkName: 'link' });
  assert.deepEqual(dns.resolvePrivateDns({ fqdn, vnetId: '/vnets/spoke' }).values, ['10.2.0.4']);
});

test('callers linked to neither zone keep their NXDOMAIN reasons', () => {
  const dns = registry(zones);
  assert.deepEqual(dns.resolvePrivateDns({ fqdn, vnetId: '/vnets/unlinked' }), refused('VNET_NOT_LINKED'));
  assert.deepEqual(dns.resolvePrivateDns({ fqdn }), refused('VNET_ID_REQUIRED'));
  assert.deepEqual(dns.resolvePrivateDns({ fqdn: 'missing.corp.example', vnetId: '/vnets/hub' }),
    { status: 'NXDOMAIN', fqdn: 'missing.corp.example', values: [], reason: 'RECORD_NOT_FOUND' });
  dns.unregisterVirtualNetworkLink({ zoneName: 'corp.example', linkName: 'link' });
  assert.deepEqual(dns.resolvePrivateDns({ fqdn, vnetId: '/vnets/unlinked' }), refused('ZONE_NOT_LINKED'));
  assert.deepEqual(dns.resolvePrivateDns({ fqdn }), refused('ZONE_NOT_LINKED'));
});
