import assert from 'node:assert/strict';
import { isIP } from 'node:net';

const lower = value => String(value ?? '').toLowerCase();
const subscription = id => /^\/subscriptions\/([^/]+)\//i.exec(id ?? '')?.[1]?.toLowerCase();
const address = value => String(value ?? '').replace(/^::ffff:/i, '');

// This resolves SQL gateway admission, not general packet forwarding. Only the
// provisioner's socket binding can select a workload's declared network graph.
export function createContainerAppEgressResolver({ store, resourceId, boundSource }) {
  function get(id, type) {
    const resource = store.resources.get(lower(id));
    assert.ok(resource && lower(resource.type) === lower(type), `Egress resource is not deployed: ${type}`);
    assert.equal(lower(resource.id), lower(id), 'Egress resource ID does not match its reference');
    assert.equal(subscription(resource.id), subscription(resourceId), 'Cross-subscription egress is unsupported');
    assert.equal(lower(resource.properties?.provisioningState), 'succeeded', 'Egress resource is not ready');
    return resource;
  }
  return sourceIp => {
    const source = address(sourceIp), bound = address(boundSource());
    assert.ok(isIP(source) === 4 && source === bound, 'PostgreSQL source is not bound to this workload');
    const app = get(resourceId, 'Microsoft.App/containerApps');
    const environment = get(app.properties?.environmentId ?? app.properties?.managedEnvironmentId,
      'Microsoft.App/managedEnvironments');
    const subnetId = environment.properties?.vnetConfiguration?.infrastructureSubnetId;
    if (!subnetId) return source;
    const match = /^(.*\/virtualNetworks\/[^/]+)\/subnets\/([^/]+)$/i.exec(subnetId);
    assert.ok(match, 'Unsupported Container Apps infrastructure subnet');
    const network = get(match[1], 'Microsoft.Network/virtualNetworks');
    const standalone = store.resources.get(lower(subnetId));
    const subnet = standalone
      ? get(subnetId, 'Microsoft.Network/virtualNetworks/subnets')
      : network.properties?.subnets?.find(item => lower(item.name) === lower(match[2]));
    assert.ok(subnet, 'Container Apps infrastructure subnet is not deployed');
    if (subnet.properties?.provisioningState !== undefined) {
      assert.equal(lower(subnet.properties.provisioningState), 'succeeded', 'Egress subnet is not ready');
    }
    assert.ok(!subnet.properties?.networkSecurityGroup, 'Subnet network security groups are not supported for SQL egress');
    assert.ok(!subnet.properties?.routeTable, 'Subnet route tables are not supported for SQL egress');
    const natId = subnet.properties?.natGateway?.id;
    if (!natId) return source;
    assert.ok(Array.isArray(environment.properties?.workloadProfiles)
      && environment.properties.workloadProfiles.length > 0, 'NAT requires a workload-profile environment');
    const nat = get(natId, 'Microsoft.Network/natGateways');
    assert.equal(nat.sku?.name, 'Standard', 'Unsupported NAT Gateway SKU');
    assert.equal(nat.properties?.publicIpPrefixes?.length ?? 0, 0, 'NAT IP prefixes are not supported');
    assert.equal(nat.properties?.publicIpAddresses?.length, 1, 'Exactly one NAT public IP is supported');
    const ip = get(nat.properties.publicIpAddresses[0].id, 'Microsoft.Network/publicIPAddresses');
    for (const item of [network, nat, ip]) {
      assert.ok(environment.location && lower(item.location) === lower(environment.location),
        'Egress resources must share the environment location');
    }
    assert.equal(ip.sku?.name, 'Standard');
    assert.equal(ip.properties?.publicIPAllocationMethod, 'Static');
    assert.equal(isIP(ip.properties?.ipAddress ?? ''), 4, 'NAT public IPv4 address is unavailable');
    return ip.properties.ipAddress;
  };
}
