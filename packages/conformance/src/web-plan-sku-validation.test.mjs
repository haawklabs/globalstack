import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';
import { validateWebPlan } from '../../azure-control-plane/src/web-plan-validation.mjs';

const plan = { type: 'Microsoft.Web/serverfarms', apiVersion: '2023-12-01', name: 'hosting',
  kind: 'linux', location: 'westus2', properties: { reserved: true } };
function check(name, overrides = {}) {
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [{ ...plan, sku: { name }, ...overrides }] };
  return validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    resourceGroupName: 'apps', deploymentName: 'check', body: { properties: { mode: 'Incremental', template } } });
}

test('plan preflight checks SKU families without promising that a size can be provisioned', () => {
  for (const name of ['B91', 'b4', 'S18', 'F2', 'P17', 'I99', 'Y9', 'FC9']) {
    assert.equal(check(name).status, 200, name);
    assert.equal(validateWebPlan({ ...plan, sku: { name } }).status, 400, name);
  }
  assert.equal(check('B91', { properties: { reserved: true, zoneRedundant: true } }).status, 501);
  assert.equal(check('B91', { apiVersion: '2024-11-01' }).status, 501);
});

test('Azure distinguishes unknown SKUs, missing detail codes and shared Linux plans', () => {
  for (const name of [['B1'], 1]) assert.equal(check(name).status, 400);
  for (const name of ['FakePlan', 'X1', 'B1x', 'Invalid', 'Ibad', 'EP9', 'WS9', 'D1']) {
    const result = check(name);
    assert.equal(result.status, 400, name);
    assert.equal(result.body.error.code, 'InvalidTemplateDeployment');
    const [detail] = result.body.error.details;
    if (name === 'D1') {
      assert.equal(detail.code, 'ValidationForResourceFailed');
      assert.equal(detail.details[0].code, 'InvalidSkusForLinux');
    } else if (['Invalid', 'Ibad', 'EP9', 'WS9'].includes(name)) {
      assert.equal(Object.hasOwn(detail, 'code'), false);
      assert.ok(detail.message);
    } else {
      assert.equal(detail.code, 'BadRequest');
    }
  }
});

test('preflight accepts memory-optimized Isolated v2 and defers missing location for simple numeric SKUs', () => {
  for (const name of ['I1mV2', 'I2mv2', 'I6mV2', 'I7mV2']) assert.equal(check(name).status, 200, name);
  for (const location of [undefined, '']) assert.equal(check('B91', { location }).status, 200);
});
