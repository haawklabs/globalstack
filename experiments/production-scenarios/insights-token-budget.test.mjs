import assert from 'node:assert/strict';
import test from 'node:test';
import { tokenBudgetAdmitted } from './insights-checks.mjs';

test('tokenBudgetAdmitted allows a last admitted request to settle above budget', () => {
  assert.equal(tokenBudgetAdmitted([{ budget: 2400, used: 2731, reservations: 2, refusals: 3 }]), true);
  assert.equal(tokenBudgetAdmitted([
    { budget: 2400, used: 2731, reservations: 2, refusals: 3 },
    { budget: 2400, used: 2100, reservations: 2, refusals: 0 },
  ]), true);
});

test('tokenBudgetAdmitted rejects empty ledgers, wrong budgets, zero reservations, and multi-request overruns', () => {
  assert.equal(tokenBudgetAdmitted([]), false);
  assert.equal(tokenBudgetAdmitted([{ budget: 1200, used: 1000, reservations: 1, refusals: 1 }]), false);
  assert.equal(tokenBudgetAdmitted([{ budget: 2400, used: 0, reservations: 0, refusals: 1 }]), false);
  assert.equal(tokenBudgetAdmitted([{ budget: 2400, used: 4801, reservations: 3, refusals: 1 }]), false);
});
