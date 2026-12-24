import assert from 'node:assert/strict';
import test from 'node:test';
import { tokenBudgetAdmitted } from './insights-checks.mjs';

const window = { budget: 2400, used: 2731, reservations: 2, refusals: 3, peak_admitted: 2400, largest_overrun: 331 };

test('one measured settlement overrun is allowed across multiple windows', () => {
  assert.equal(tokenBudgetAdmitted([window, { ...window, used: 2100, largest_overrun: 0, refusals: 0 }]), true);
});

test('an over-budget admission cannot be hidden by a lower final charge', () => {
  assert.equal(tokenBudgetAdmitted([{ ...window, used: 2100, peak_admitted: 2401 }]), false);
});

test('invalid ledgers and excess beyond a single settlement fail', () => {
  assert.equal(tokenBudgetAdmitted([]), false);
  for (const change of [{ budget: 1200 }, { reservations: 0 }, { peak_admitted: undefined },
    { used: -1 }, { largest_overrun: null }, { used: 2732 }]) {
    assert.equal(tokenBudgetAdmitted([window, { ...window, ...change }]), false);
  }
});
