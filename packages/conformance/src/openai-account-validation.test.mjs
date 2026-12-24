import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';

function check(fields, validationLevel = 'Provider') {
  const account = { type: 'Microsoft.CognitiveServices/accounts', apiVersion: '2024-10-01',
    name: 'testaccount', kind: 'OpenAI', location: 'westus2', sku: { name: 'S0' }, properties: {}, ...fields };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [account] };
  return validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'apps',
    deploymentName: 'check', body: { properties: { mode: 'Incremental', template, validationLevel } } });
}

function rejects(fields, expected) {
  const result = check(fields);
  assert.equal(result.status, 400);
  assert.equal(result.body.error.code, 'InvalidTemplateDeployment');
  assert.equal(result.body.error.details[0].code, expected);
}

test('OpenAI preflight distinguishes absent and unsupported SKU names', () => {
  rejects({ sku: undefined }, 'BadRequest');
  rejects({ sku: { name: '' } }, 'BadRequest');
  // Azure preflight accepts an empty object or null name, unlike an empty string.
  for (const sku of [{}, { name: null }]) assert.equal(check({ sku }).status, 200);
  rejects({ type: 'microsoft.cognitiveservices/accounts', sku: { name: 'F0' } }, 'InvalidSkuId');
  for (const name of ['S1', 'F0', 'Other']) rejects({ sku: { name } }, 'InvalidSkuId');
  assert.equal(check({ sku: { name: 's0' } }).status, 200);
  assert.equal(check({ kind: 'ContentSafety', sku: { name: 'F0' } }).status, 200);
  assert.equal(check({ sku: { name: 'F0' } }, 'Template').status, 200);
});

test('OpenAI preflight checks network enums and reports identity errors at template level', () => {
  rejects({ properties: { publicNetworkAccess: 'invalid' } }, 'InvalidResourceProperties');
  for (const defaultAction of ['invalid', '', null]) {
    rejects({ properties: { networkAcls: { defaultAction } } }, 'InvalidResourceProperties');
  }
  assert.equal(check({ identity: { type: 'Bad' } }).body.error.code, 'InvalidTemplate');
  for (const publicNetworkAccess of ['ENABLED', 'Disabled', 'SecuredByPerimeter']) {
    assert.equal(check({ identity: { type: 'SystemAssigned' },
      properties: { publicNetworkAccess, networkAcls: { defaultAction: 'deny' } } }).status, 200);
  }
});
