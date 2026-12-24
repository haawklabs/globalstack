import assert from 'node:assert/strict';
import { test } from 'node:test';
import { leaseState, operateLease } from '../../azure-data-plane/src/storage-lease.mjs';

const outcome = result => ({ status: result.status, code: result.code });
const invalid = { status: 400, code: 'InvalidHeaderValue' };

test('lease acquire rejects a duration that is not written as a whole number', () => {
  for (const value of ['', '0x1e', '2e1', '20.0', ' 20 ', 'Infinity', '20s']) {
    const resource = {};
    assert.deepEqual(outcome(operateLease(resource, { 'x-ms-lease-action': 'acquire', 'x-ms-lease-duration': value }, 'Blob')), invalid, JSON.stringify(value));
    assert.equal(resource.lease, undefined);
  }
  for (const value of ['15', '60', '-1']) {
    assert.equal(operateLease({}, { 'x-ms-lease-action': 'acquire', 'x-ms-lease-duration': value }, 'Blob').status, 201, value);
  }
});

test('lease break rejects a break period that is not written as a whole number and keeps the lease', () => {
  const leased = () => {
    const resource = {};
    assert.equal(operateLease(resource, { 'x-ms-lease-action': 'acquire', 'x-ms-lease-duration': '60' }, 'Blob', 0).status, 201);
    return resource;
  };
  for (const value of ['', '0x5', '1e1', '5.0', ' 5 ', '-1', '61']) {
    const resource = leased();
    assert.deepEqual(outcome(operateLease(resource, { 'x-ms-lease-action': 'break', 'x-ms-lease-break-period': value }, 'Blob', 1000)), invalid, JSON.stringify(value));
    assert.equal(leaseState(resource, 1000), 'leased');
  }
  for (const value of ['0', '5']) {
    const broken = operateLease(leased(), { 'x-ms-lease-action': 'break', 'x-ms-lease-break-period': value }, 'Blob', 1000);
    assert.equal(broken.status, 202);
    assert.equal(broken.headers['x-ms-lease-time'], value);
  }
});
