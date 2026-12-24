import assert from 'node:assert/strict';
import test from 'node:test';
import { validateDeployment } from '../../azure-control-plane/src/deployment-validation.mjs';

function check(properties, overrides = {}, validationLevel = 'Provider') {
  const gateway = { type: 'Microsoft.Network/virtualNetworkGateways', apiVersion: '2024-05-01',
    name: 'edge', location: 'westus2', properties, ...overrides };
  const template = { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0', resources: [gateway] };
  const result = validateDeployment({ subscriptionId: '00000000-0000-0000-0000-000000000000',
    deploymentName: 'check', resourceGroupName: 'apps',
    body: { properties: { mode: 'Incremental', template, validationLevel } } });
  if (result.status === 200) return 'Succeeded';
  const { error } = result.body;
  return error.code === 'InvalidTemplateDeployment' ? error.details[0].code : error.code;
}

test('gateway preflight checks version, location and resource name', () => {
  assert.equal(check({}, { apiVersion: '2023-09-01' }), 'GlobalStackValidationNotImplemented');
  assert.equal(check({}, { location: 'global' }), 'LocationNotAvailableForResourceType');
  assert.equal(check({}, { name: 'a'.repeat(80) }), 'Succeeded');
  assert.equal(check({}, { name: '_edge' }), 'InvalidResourceName');
  assert.equal(check({}, { name: 'edge.' }), 'InvalidResourceNameTrailingCharacters');
});

test('gateway preflight checks SKU fields and enum values on mixed-case resources', () => {
  const mixed = { type: 'microsoft.network/VirtualNetworkGateways' };
  assert.equal(check({ sku: { name: 'VpnGw5AZ' }, gatewayType: 'vpn' }, mixed), 'Succeeded');
  for (const properties of [{ gatewayType: 'LocalGateway' }, { vpnType: 'bad' }, { vpnGatewayGeneration: 'Generation3' },
    { sku: { tier: 'VpnGw6' } }, { sku: { name: 'Unknown' } }]) {
    assert.equal(check(properties, mixed), 'InvalidJsonResourceType');
    assert.equal(check(properties, mixed, 'Template'), 'Succeeded');
  }
});

test('gateway preflight distinguishes absent and incorrectly named subnets', () => {
  const ip = subnet => check({ ipConfigurations: [{ name: 'ip', properties: { subnet } }] });
  assert.equal(ip(null), 'SubnetIsRequired');
  assert.equal(ip({}), 'Succeeded');
  const id = name => "[resourceId('Microsoft.Network/virtualNetworks/subnets','missing','" + name + "')]";
  assert.equal(ip({ id: id('default') }), 'SubnetNameMustBeGatewaySubnet');
  assert.equal(ip({ id: id('GatewaySubnet') }), 'Succeeded');
});

test('gateway identity validation allows user assignment and rejects system assignment', () => {
  const withIdentity = type => check({}, { identity: { type } });
  assert.equal(withIdentity('UserAssigned'), 'Succeeded');
  assert.equal(withIdentity('SystemAssigned'), 'CannotSetResourceIdentity');
  assert.equal(withIdentity('Other'), 'InvalidTemplate');
  assert.equal(withIdentity(16), 'VpnGatewaySupportsUserAssignedIdentityTypeOnly');
});

test('gateway preflight checks literal IP allocation even when other properties depend on runtime values', () => {
  const gatewayType = "[reference(resourceId('Microsoft.Network/virtualNetworkGateways','source'),'2024-05-01').gatewayType]";
  assert.equal(check({ gatewayType, ipConfigurations: [{}] }), 'Succeeded');
  const ipConfigurations = [{ name: 'ip', properties: { privateIPAllocationMethod: 'Other' } }];
  assert.equal(check({ gatewayType, ipConfigurations }), 'InvalidJsonResourceType');
});

test('gateway preflight enforces Template-level identity and trailing name checks and defers runtime identities', () => {
  const runtime = "[reference(resourceId('Microsoft.Network/virtualNetworkGateways', 'source'), '2024-05-01', 'Full').identity.type]";
  assert.equal(check({}, { identity: { type: 'None' } }), 'Succeeded');
  assert.equal(check({}, { identity: { type: runtime } }), 'Succeeded');
  assert.equal(check({}, { identity: { type: 'SystemAssigned' } }, 'Template'), 'CannotSetResourceIdentity');
  assert.equal(check({}, { name: 'edge.' }, 'Template'), 'InvalidResourceNameTrailingCharacters');
});
