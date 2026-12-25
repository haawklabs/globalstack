import assert from 'node:assert/strict';
import test from 'node:test';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { fixedClock, seededRandom, systemClock, systemRandom } from '../../core/src/world-sources.mjs';

const group = { subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'rg' };
const identity = { ...group, providerNamespace: 'Microsoft.ManagedIdentity', typePath: 'userAssignedIdentities/id1',
  apiVersion: '2023-01-31', body: { location: 'eastus' },
  capability: capabilityForResourceType('Microsoft.ManagedIdentity/userAssignedIdentities') };

function build(seed, startMs) {
  const clock = fixedClock(startMs);
  const store = new ResourceStore({ clock, random: seededRandom(seed) });
  store.putResourceGroup({ ...group, body: { location: 'eastus' } });
  const created = store.putResource(identity).resource;
  return { store, clock, created };
}

test('a seeded source repeats and a different seed differs', () => {
  const first = seededRandom('a'), second = seededRandom('a'), other = seededRandom('b');
  const values = [first.uuid(), first.uuid(), first.bytes(40).toString('hex')];
  assert.deepEqual([second.uuid(), second.uuid(), second.bytes(40).toString('hex')], values);
  assert.notEqual(other.uuid(), values[0]);
  assert.notEqual(values[0], values[1]);
  assert.match(values[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(first.bytes(40).length, 40);
});

test('a fixed clock moves only when advanced', () => {
  const clock = fixedClock(1000);
  assert.equal(clock.now(), 1000);
  assert.equal(clock.advance(500), 1500);
  assert.equal(clock.now(), 1500);
});

test('two stores with the same clock and seed hold identical resources', () => {
  const start = Date.UTC(2026, 0, 2, 3, 4, 5);
  const first = build('seed', start), second = build('seed', start), other = build('other', start);
  assert.deepEqual(first.created, second.created);
  assert.equal(first.created.properties.principalId, second.created.properties.principalId);
  assert.notEqual(first.created.properties.principalId, other.created.properties.principalId);
  assert.equal(first.store.nowIso(), '2026-01-02T03:04:05.000Z');
  first.clock.advance(60_000);
  assert.equal(first.store.nowIso(), '2026-01-02T03:05:05.000Z');
});

test('a store without sources uses the system ones', () => {
  const store = new ResourceStore();
  assert.equal(store.clock, systemClock);
  assert.equal(store.random, systemRandom);
  assert.ok(Math.abs(Date.parse(store.nowIso()) - Date.now()) < 5000);
});
