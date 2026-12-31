import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';
import { capturedProviderValidation } from '../../azure-control-plane/src/provider-validation.mjs';

function check(type, overrides, validationLevel = 'Provider') {
  const namespace = { type, apiVersion: '2024-01-01', name: 'orders01', location: 'westus2',
    sku: { name: 'Standard', tier: 'Standard' }, properties: {}, ...overrides };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [namespace] };
  return validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template, validationLevel } } });
}

for (const type of ['Microsoft.ServiceBus/namespaces', 'Microsoft.EventHub/namespaces']) {
  test(`${type} validates the identity type independently of resource casing`, () => {
    for (const identity of [{}, { type: null }, { type: 'Invalid' }]) {
      assert.equal(check(type.toLowerCase(), { identity }).body.error.code, 'InvalidTemplate');
    }
    assert.equal(check(type, { identity: { type: 9 } }).body.error.code, 'CannotSetResourceIdentity');
    for (const level of ['Template', 'ProviderNoRbac']) {
      assert.equal(check(type, { identity: { type: 'UserAssigned,Other' } }, level).body.error.code, 'InvalidTemplate');
    }
    const runtime = "[reference(resourceId('Microsoft.ServiceBus/namespaces', 'source'), '2024-01-01', 'Full').identity.type]";
    for (const identity of [null, { type: runtime }, { type: 3 }, { type: '4' }, { type: 'systemassigned' }, { type: 'UserAssigned, SystemAssigned' }]) {
      assert.equal(check(type, { identity }).status, 200);
    }
  });

  test(`${type} defers namespace naming rules until PUT`, () => {
    assert.equal(check(type, { name: '-bad' }).status, 200);
    const rejection = capturedProviderValidation({ method: 'PUT', resourceType: type,
      providerRoute: { typePath: 'namespaces/-bad' }, body: { location: 'westus2' } });
    assert.equal(rejection.status, 400);
    assert.equal(check(type, { name: '-bad', apiVersion: '2021-11-01' }).status, 400);
  });
}

test('Event Hubs preflight defers capacity and SKU validation until PUT', () => {
  const type = 'Microsoft.EventHub/namespaces';
  for (const sku of [{ name: 'Other' }, { name: 'Standard', capacity: 0 }]) {
    assert.equal(check(type, { sku }).status, 200);
    const rejection = capturedProviderValidation({ method: 'PUT', resourceType: type,
      providerRoute: { typePath: 'namespaces/orders01' }, body: { location: 'westus2', sku } });
    assert.equal(rejection.status, 400);
  }
});

test('messaging preflight rejects malformed locations and Template-level reserved identity flags', () => {
  for (const type of ['Microsoft.ServiceBus/namespaces', 'Microsoft.EventHub/namespaces']) {
    assert.equal(check(type, { location: 'westus2!' }).body.error.code, 'InvalidResourceLocation');
    assert.equal(check(type, { identity: { type: 8 } }, 'Template').body.error.code, 'CannotSetResourceIdentity');
  }
});

test('Service Bus rule preflight defers the filter type until PUT', () => {
  const resourceType = 'Microsoft.ServiceBus/namespaces/topics/subscriptions/rules';
  const name = 'orders01/events/red/copy';
  const filterType = `[reference(resourceId('${resourceType}', 'orders01', 'events', 'red', 'source'), '2024-01-01').filterType]`;
  const properties = { filterType, sqlFilter: { sqlExpression: '1=1' } };
  assert.equal(check(resourceType, { name, properties }).status, 200);
  const put = { method: 'PUT', resourceType, body: { properties: { ...properties, filterType: 'SqlFilter' } } };
  assert.equal(capturedProviderValidation(put).status, 400);
  const providerRoute = { typePath: 'namespaces/orders01/topics/events/subscriptions/red/rules/copy' };
  assert.equal(capturedProviderValidation({ ...put, providerRoute }), null);
  put.body.properties.filterType = 'Other';
  assert.equal(capturedProviderValidation({ ...put, providerRoute }).status, 400);
});
