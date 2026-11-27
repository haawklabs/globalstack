import assert from 'node:assert/strict';
import test from 'node:test';
import { backendUnreachable } from '../../azure-data-plane/src/postgres-wire-gateway.mjs';

test('the PostgreSQL gateway tells an unreachable server from a rejected login', () => {
  for (const error of [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), new Error('timeout expired'),
    new Error('Connection terminated unexpectedly'), Object.assign(new Error('the database system is shutting down'), { code: '57P03' })]) {
    assert.equal(backendUnreachable(error), true, error.message);
  }
  assert.equal(backendUnreachable(Object.assign(new Error('password authentication failed'), { code: '28P01' })), false);
  assert.equal(backendUnreachable(new Error('Unexpected audience')), false);
});
