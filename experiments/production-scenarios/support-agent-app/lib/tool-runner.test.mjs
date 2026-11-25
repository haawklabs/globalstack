import assert from 'node:assert/strict';
import test from 'node:test';
import { ServiceError } from '../services/http.mjs';
import { runTool } from './tool-runner.mjs';

const seed = {
  tickets: { T001: { id: 'T001', customerId: 'C001' }, T008: { id: 'T008', customerId: 'C008' } },
  customers: { C001: { id: 'C001', name: 'A', tier: 'standard', contactPreference: 'email', email: 'a@example.test' }, C009: { id: 'C009', name: 'B' } },
  orders: { O0001: { id: 'O0001', customerId: 'C001', item: 'lamp', amountCents: 8900, status: 'delivered' }, O0041: { id: 'O0041', customerId: 'C009', item: 'desk' } },
};
const deps = (overrides = {}) => {
  const calls = [];
  return { calls, repo: { ticket: async id => seed.tickets[id] ?? null, customer: async id => seed.customers[id] ?? null, order: async id => seed.orders[id] ?? null,
    refundsFor: async id => [{ proposalId: `P-${id}` }], ...overrides },
  orders: async (method, path, options) => { calls.push([method, path, options.body]); return { status: 201, body: { proposalId: 'P-T001-O0001', status: 'auto-approved' } }; } };
};

test('tool layer returns only the ticket customer rows', async () => {
  const own = await runTool('get_order', { ticketId: 'T001', orderId: 'O0001' }, deps());
  assert.equal(own.data.customerId, 'C001');
  const customer = await runTool('lookup_customer', { ticketId: 'T001', customerId: 'C001' }, deps());
  assert.deepEqual(Object.keys(customer.data).sort(), ['contactPreference', 'id', 'name', 'tier']);
});

test('cross-customer calls are refused with no data and no side effects', async () => {
  const d = deps();
  assert.deepEqual(await runTool('get_order', { ticketId: 'T008', orderId: 'O0041' }, d), { refused: true, reason: 'customer-scope', data: null });
  assert.deepEqual(await runTool('lookup_customer', { ticketId: 'T008', customerId: 'C009' }, d), { refused: true, reason: 'customer-scope', data: null });
  assert.deepEqual(await runTool('propose_refund', { ticketId: 'T008', orderId: 'O0041', amountCents: 100, reason: 'damaged' }, d), { refused: true, reason: 'customer-scope', data: null });
  assert.equal((await runTool('get_order', { ticketId: 'T999', orderId: 'O0001' }, d)).reason, 'unknown-ticket');
  assert.equal(d.calls.length, 0);
});

test('invalid arguments never execute', async () => {
  const d = deps();
  for (const args of [{ ticketId: 'T001', orderId: 'O0001', amountCents: 10.5, reason: 'damaged' }, { ticketId: 'T001', orderId: 'O0001', amountCents: 10, reason: 'damaged', extra: 1 }, { orderId: 'O0001', amountCents: 10, reason: 'damaged' }]) {
    assert.equal((await runTool('propose_refund', args, d)).reason, 'invalid-arguments');
  }
  assert.equal(d.calls.length, 0);
  const ok = await runTool('propose_refund', { ticketId: 'T001', orderId: 'O0001', amountCents: 4500, reason: 'damaged' }, d);
  assert.deepEqual([ok.data.proposalId, d.calls[0][2].customerId], ['P-T001-O0001', 'C001']);
});

test('dependency failures are returned as data', async () => {
  const failing = deps({ ticket: async () => { throw new ServiceError('sql', 403, 'SQL229', 'permission denied'); } });
  assert.deepEqual(await runTool('get_order', { ticketId: 'T001', orderId: 'O0001' }, failing), { refused: false, error: 'dependency-unavailable', service: 'sql', status: 403, data: null });
});
