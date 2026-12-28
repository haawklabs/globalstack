import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';
import { capturedProviderValidation } from '../../azure-control-plane/src/provider-validation.mjs';

const subscriptionId = '00000000-0000-0000-0000-000000000000';
const planId = "[resourceId('Microsoft.Web/serverfarms', 'hosting')]";
const plan = { type: 'Microsoft.Web/serverfarms', apiVersion: '2023-12-01', name: 'hosting', location: 'westus2',
  kind: 'linux', sku: { name: 'B1' }, properties: { reserved: true } };

function check(...resources) {
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources };
  return validateDeployment({ subscriptionId, deploymentName: 'check', resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template } } });
}

test('a site without kind requires a valid identity and location on a default Windows plan', () => {
  const hosting = { type: plan.type, apiVersion: plan.apiVersion, name: 'hosting', location: 'northeurope',
    sku: { name: 'B1', tier: 'Basic', capacity: 1 } };
  const site = { type: 'Microsoft.Web/sites', apiVersion: plan.apiVersion, name: 'orders', properties: { serverFarmId: planId } };
  assert.equal(check(hosting, site).body.error.code, 'InvalidTemplate');
  assert.equal(check(hosting, { ...site, location: hosting.location, identity: { type: 'Other' } }).body.error.code, 'InvalidTemplate');
  assert.equal(check(site, { ...hosting, sku: { name: { toString: 1 } } }).status, 400);
});

for (const kind of ['app,linux', 'functionapp,linux']) {
  test(`${kind} preflight checks dependencies independently of plan provisioning`, () => {
    const site = { type: 'Microsoft.Web/sites', apiVersion: '2023-12-01', name: 'orders', location: 'westus2',
      kind, properties: { serverFarmId: planId } };
    assert.equal(check(site).status, 200);
    assert.equal(check({ ...site, properties: {} }).status, 200);
    assert.equal(check({ ...site, dependsOn: [planId] }).body.error.code, 'InvalidTemplate');
    assert.equal(check({ ...site, identity: { type: 'Other' } }).body.error.code, 'InvalidTemplate');
    assert.equal(check({ ...plan, sku: { name: 'Y1' } }, site).status, 200);
    assert.equal(check({ ...plan, properties: { reserved: false } }, site).status, 200);
    const put = capturedProviderValidation({ method: 'PUT', resourceType: site.type,
      providerRoute: { typePath: 'sites/orders' }, body: { kind, location: 'westus2', properties: {
        serverFarmId: `/subscriptions/${subscriptionId}/resourceGroups/apps/providers/Microsoft.Web/serverfarms/hosting`,
      } }, referencesExistingServerFarm: false });
    assert.equal(put.status, 404, JSON.stringify(put.body));
  });
}

test('web site and hosting plan preflight match resource types case-insensitively and defer runtime site identity', () => {
  const runtime = "[reference(resourceId('Microsoft.Web/sites', 'source'), '2023-12-01', 'Full').identity.type]";
  const template = {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0',
    resources: [
      { type: 'microsoft.web/serverfarms', apiVersion: '2023-12-01', name: 'plan01', location: 'westus2', sku: { name: 'B1', tier: 'Basic' }, properties: {} },
      { type: 'microsoft.web/sites', apiVersion: '2023-12-01', name: 'app01', location: 'westus2', kind: 'app,linux',
        identity: { type: runtime }, properties: { serverFarmId: "[resourceId('microsoft.web/serverfarms', 'plan01')]" } },
    ],
  };
  const result = validateDeployment({
    subscriptionId: '00000000-0000-0000-0000-000000000000',
    resourceGroupName: 'apps',
    deploymentName: 'check',
    body: { properties: { mode: 'Incremental', template } },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
});

test('mixed-case sites and plans retain provider checks outside the preflight API version', () => {
  const site = { type: 'Microsoft.Web/sites', name: 'orders', apiVersion: '2022-09-01',
    location: 'westus2', kind: 'functionapp', properties: {} };
  for (const resource of [site, { ...plan, apiVersion: '2022-09-01', sku: { name: 'Other' } }]) {
    const canonical = check(resource);
    assert.ok(canonical.status >= 400);
    const mixed = check({ ...resource, type: resource.type.toUpperCase() });
    assert.equal(mixed.status, canonical.status);
    assert.equal(mixed.body.error.code, canonical.body.error.code);
  }
});
