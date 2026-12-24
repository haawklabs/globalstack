import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';
import { capturedProviderValidation } from '../../azure-control-plane/src/provider-validation.mjs';

const pool = { name: 'system', mode: 'System', count: 1, vmSize: 'Standard_D2s_v5' };
const cluster = { type: 'Microsoft.ContainerService/managedClusters', apiVersion: '2024-10-01',
  name: 'orders', location: 'westus2', identity: { type: 'SystemAssigned' },
  properties: { dnsPrefix: 'orders', agentPoolProfiles: [pool] } };

function check(properties, overrides = {}, validationLevel = 'Provider') {
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [{ ...cluster, properties: { ...cluster.properties, ...properties }, ...overrides }] };
  const result = validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps', body: { properties: { template, validationLevel, mode: 'Incremental' } } });
  if (result.status === 200) return 'Succeeded';
  assert.equal(result.status, 400);
  const error = result.body.error;
  return error.code === 'InvalidTemplateDeployment' ? error.details[0].code : error.code;
}

test('AKS template identity syntax precedes provider checks', () => {
  assert.equal(check({}, { identity: { type: 'Invalid' } }, 'Template'), 'InvalidTemplate');
  assert.equal(check({}, { identity: { type: 8 } }), 'CannotSetResourceIdentity');
  assert.equal(check({}, { identity: undefined }), 'InvalidParameter');
  assert.equal(check({}, { location: 'unknownregion' }), 'LocationNotAvailableForResourceType');
});

test('AKS preflight errors distinguish invalid pool settings and missing system pools', () => {
  for (const patch of [{ name: 'bad-name' }, { count: 0 }, { count: 1001 }]) {
    assert.equal(check({ agentPoolProfiles: [{ ...pool, ...patch }] }), 'InvalidParameter');
  }
  assert.equal(check({ agentPoolProfiles: [{ ...pool, mode: 'User' }] }), 'MustDefineAtLeastOneSystemPool');
  assert.equal(check({ agentPoolProfiles: [] }), 'InvalidParameter');
  assert.equal(check({ dnsPrefix: '-bad' }, { type: cluster.type.toLowerCase() }), 'InvalidParameter');
  const direct = capturedProviderValidation({ method: 'PUT', resourceType: cluster.type, providerRoute: { typePath: 'managedClusters/orders' },
    body: { ...cluster, properties: { ...cluster.properties, dnsPrefix: '-bad' } } });
  assert.equal(direct.body.error.code, 'InvalidDnsPrefix');
});

test('AKS provider checks plugin and version without assuming subscription quota', () => {
  assert.equal(check({ networkProfile: { networkPlugin: 'other' } }), 'UnknownNetworkPlugin');
  assert.equal(check({ kubernetesVersion: '0.1.0' }), 'K8sVersionNotSupported');
  assert.equal(check({ kubernetesVersion: '1.100' }), 'BadRequest');
  assert.equal(check({ kubernetesVersion: '1.999.0' }), 'K8sVersionNotSupported');
  assert.equal(check({ kubernetesVersion: 'bad' }), 'BadRequest');
  assert.equal(check({ networkProfile: { networkPlugin: 'azure' } }), 'Succeeded');
  assert.equal(check({ networkProfile: { networkPlugin: 'other' } }, {}, 'Template'), 'Succeeded');
});

test('AKS preflight defers runtime networkPlugin expressions and accepts kubenet and none', () => {
  const runtime = "[reference(resourceId('Microsoft.ContainerService/managedClusters', 'source'), '2024-10-01').networkProfile.networkPlugin]";
  assert.equal(check({ networkProfile: { networkPlugin: runtime } }), 'Succeeded');
  assert.equal(check({ networkProfile: { networkPlugin: 'kubenet' } }), 'Succeeded');
  assert.equal(check({ networkProfile: { networkPlugin: 'none' } }), 'Succeeded');
});

test('AKS does not compare a deferred control plane version against a default version', () => {
  const runtime = "[reference(resourceId('Microsoft.ContainerService/managedClusters', 'source'), '2024-10-01').kubernetesVersion]";
  const agentPoolProfiles = [{ ...pool, orchestratorVersion: '1.34.1' }];
  assert.equal(check({ kubernetesVersion: runtime, agentPoolProfiles }), 'Succeeded');
  assert.equal(check({ kubernetesVersion: '1.33.0', agentPoolProfiles }), 'InvalidParameter');
  assert.equal(check({ kubernetesVersion: runtime, networkProfile: { networkPlugin: 'bad' } }), 'UnknownNetworkPlugin');
});
