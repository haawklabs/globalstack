import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';
import { capturedProviderValidation } from '../../azure-control-plane/src/provider-validation.mjs';

const type = 'Microsoft.Network/loadBalancers';
function check(properties, overrides = {}, validationLevel = 'Provider') {
  const resource = { type, apiVersion: '2024-05-01', name: 'edge', location: 'westus2', properties, ...overrides };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [resource] };
  const result = validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template, validationLevel } } });
  if (result.status === 200) return 'Succeeded';
  assert.equal(result.status, 400);
  const { error } = result.body;
  return error.code === 'InvalidTemplateDeployment' ? error.details[0].code : error.code;
}

test('Load Balancer preflight validates names, SKU and region', () => {
  assert.equal(check({}, { type: type.toLowerCase(), name: '-edge' }), 'InvalidResourceName');
  assert.equal(check({}, { name: 'a'.repeat(80) }), 'Succeeded');
  assert.equal(check({}, { name: 'a'.repeat(81) }), 'InvalidResourceName');
  assert.equal(check({}, { name: 'edge.' }), 'InvalidResourceNameTrailingCharacters');
  assert.equal(check({}, { location: 'global' }), 'LocationNotAvailableForResourceType');
  assert.equal(check({}, { sku: { name: 'Gateway' } }), 'Succeeded');
  assert.equal(check({}, { sku: { name: 'Other' } }), 'InvalidJsonResourceType');
  assert.equal(check({}, { sku: { name: 'Other' } }, 'Template'), 'Succeeded');
});

test('Load Balancer preflight distinguishes missing frontend references from unresolved IDs', () => {
  const empty = [{ name: 'entry', properties: {} }];
  for (const field of ['inboundNatRules', 'loadBalancingRules']) {
    assert.equal(check({ [field]: empty }), 'FrontendIPConfigurationReferenceIsNotSet');
  }
  assert.equal(check({ frontendIPConfigurations: empty }), 'FrontendIPConfigurationHasNoSubnetOrPublicIPAddressOrPublicIPPrefix');
  const properties = { frontendIPConfigurations: [{ name: 'front', properties: { subnet: {} } }] };
  assert.equal(check(properties), 'Succeeded');
  const put = capturedProviderValidation({ method: 'PUT', resourceType: type, providerRoute: { typePath: 'loadBalancers/edge' },
    body: { location: 'westus2', properties } });
  assert.equal(put.body.error.code, 'LoadBalancerFrontendIpConfigurationInvalid');
});

test('Load Balancer probe boundaries return Azure preflight errors', () => {
  const probe = (port, protocol = 'Tcp') => check({ probes: [{ name: 'probe', properties: { protocol, port } }] });
  for (const port of [0, 65536]) assert.equal(probe(port), 'PortValueIsOutOfRange');
  for (const port of [1, 65535]) assert.equal(probe(port), 'Succeeded');
  assert.equal(probe(80, 'Udp'), 'InvalidProtocolForProbe');
  assert.equal(probe(80, 'Http'), 'ProbeRequestPathIsRequired');
});

test('Load Balancer validation distinguishes TCP and HTTP paths and defers runtime values', () => {
  const runtime = "[reference(resourceId('Microsoft.Network/loadBalancers', 'source'), '2024-05-01').protocol]";
  const probe = (protocol, requestPath) => check({ probes: [{ name: 'probe', properties: { protocol, requestPath, port: 80 } }] });
  assert.equal(probe('Tcp', ''), 'ProbeRequestPathIsNotNull');
  assert.equal(probe('Https', '/health'), 'Succeeded');
  assert.equal(probe(runtime, '/health'), 'Succeeded');
  assert.equal(check({}, { sku: { name: 'Other' }, apiVersion: '2023-09-01' }), 'InvalidRequestFormat');
});

test('ARM rejects trailing periods and spaces even at Template level', () => {
  for (const level of ['Template', 'ProviderNoRbac']) {
    for (const name of ['edge.', 'edge ']) {
      assert.equal(check({}, { name }, level), 'InvalidResourceNameTrailingCharacters');
    }
  }
  assert.equal(check({}, { name: '-edge' }, 'Template'), 'Succeeded');
});

test('Load Balancer preflight checks SKU tier, rule protocol, and deferred probe ports', () => {
  const runtimePort = "[reference(resourceId('Microsoft.Network/loadBalancers', 'source'), '2024-05-01').port]";
  assert.equal(check({}, { sku: { name: 'Standard', tier: 'Global' } }), 'Succeeded');
  assert.equal(check({}, { sku: { name: 'Standard', tier: 'Other' } }), 'InvalidJsonResourceType');
  assert.equal(check({ loadBalancingRules: [{ name: 'r1', properties: { protocol: 'Http', frontendIPConfiguration: {} } }] }), 'InvalidJsonResourceType');
  assert.equal(check({ probes: [{ name: 'p1', properties: { protocol: 'Tcp', port: runtimePort } }] }), 'Succeeded');
});
