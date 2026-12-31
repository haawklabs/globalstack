import { addressConflict, validateGateway } from './vpn-preflight.mjs';
import { usesApplicationGroup, sameLocation, missingNetworkReference, missingPrivateLinkReference } from './network-security-arm.mjs';
import { envelopedError } from './provider-validation-support.mjs';

const lower = value => String(value ?? '').toLowerCase();
const gap = message => ({ status: 501, body: { error: {
  code: 'GlobalStackNatConfigurationNotSupported', message,
} } });

export function validateNatReference(store, route, body) {
  const existing = store.getResource(route);
  if (existing && lower(existing.location) !== lower(body.location)) {
    return gap('Changing a NAT Gateway location is not supported.');
  }
  const prefixId = body.properties?.publicIpPrefixes?.[0]?.id;
  if (prefixId) return validateNatPrefixReference(store, route, body, prefixId);
  const addresses = body.properties?.publicIpAddresses;
  if (!addresses?.length && body.properties && !existing?.properties?.publicIpPrefixes?.length) {
    // SQL egress reads this reference from the stored gateway on each request.
    if (existing?.properties?.publicIpAddresses?.length) body.properties.publicIpAddresses = [];
    return null;
  }
  if (!existing && body.properties === null && body.sku?.name === 'Standard') return null;
  if (!addresses?.length) return gap('A deployed public IP reference is required for SQL egress.');
  for (const { id } of addresses) {
    const error = validateNatAddressReference(store, route, body, id);
    if (error) return error;
  }
  return null;
}

function validateNatAddressReference(store, route, body, id) {
  const missing = missingNetworkReference(store, id, 'publicIPAddresses');
  if (missing) return missing;
  const ip = store.resources.get(lower(id));
  const subscription = /^\/subscriptions\/([^/]+)\//i.exec(id)?.[1];
  if (!ip || lower(ip.type) !== 'microsoft.network/publicipaddresses'
    || lower(subscription) !== lower(route.subscriptionId)
    || lower(ip.location) !== lower(body.location)
    || ip.sku?.name !== 'Standard'
    || ip.properties?.publicIPAllocationMethod !== 'Static'
    || ip.properties?.publicIPAddressVersion !== 'IPv4'
    || ip.properties?.provisioningState !== 'Succeeded') {
    return gap('SQL egress requires a ready Standard static IPv4 public IP in the same subscription and location.');
  }
  const target = lower(`/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/${route.providerNamespace}/${route.typePath}`);
  if (ip.properties?.ipConfiguration?.id || [...store.resources.values()].some(item =>
    lower(item.type) === 'microsoft.network/natgateways' && lower(item.id) !== target
    && item.properties?.publicIpAddresses?.some(ref => lower(ref.id) === lower(id)))) {
    return gap('The public IP is already attached to another resource.');
  }
  return null;
}

// A prefix-only NAT gateway is metadata: SQL egress admission still needs a single public IP address.
function validateNatPrefixReference(store, route, body, id) {
  const missing = missingNetworkReference(store, id, 'publicIPPrefixes');
  if (missing) return missing;
  const prefix = store.resources.get(lower(id));
  if (lower(id).split('/')[2] !== lower(route.subscriptionId) || lower(prefix.location) !== lower(body.location)) {
    return gap('A NAT Gateway public IP prefix must be in the same subscription and location.');
  }
  const target = lower(`/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/${route.providerNamespace}/${route.typePath}`);
  if ([...store.resources.values()].some(item => lower(item.type) === 'microsoft.network/natgateways' && lower(item.id) !== target
    && item.properties?.publicIpPrefixes?.some(ref => lower(ref.id) === lower(id)))) {
    return gap('The public IP prefix is already attached to another NAT Gateway.');
  }
  return null;
}

// Subnet IDs that reference the gateway, as Azure lists them in properties.subnets.
export function natGatewaySubnets(store, id) {
  return [...store.resources.values()]
    .filter(item => lower(item.type) === 'microsoft.network/virtualnetworks/subnets' && lower(item.properties?.natGateway?.id) === lower(id))
    .map(item => item.id);
}

export function withNatGatewaySubnets(store, resource) {
  if (lower(resource?.type) !== 'microsoft.network/natgateways') return resource;
  const subnets = natGatewaySubnets(store, resource.id);
  return subnets.length ? { ...resource, properties: { ...resource.properties, subnets: subnets.map(id => ({ id })) } } : resource;
}

export function validateEgressMutation(store, type, route, body) {
  const referrer = `/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/${route.providerNamespace}/${route.typePath}`;
  if (type === 'Microsoft.Network/virtualNetworkGateways') return validateGateway(store, route, body, referrer);
  if (['Microsoft.Network/natGateways', 'Microsoft.Network/loadBalancers', 'Microsoft.Network/applicationGateways'].includes(type)) {
    const conflict = addressConflict(store, type === 'Microsoft.Network/natGateways' ? body.properties?.publicIpAddresses
      : body.properties?.frontendIPConfigurations ?? body.frontendIPConfigurations, referrer);
    if (conflict) return conflict;
  }
  if (type === 'Microsoft.Network/natGateways') return validateNatReference(store, route, body);
  // Check removals before getResource advances the network lifecycle.
  const inline = body.properties?.subnets ?? body.subnets;
  const retained = type === 'Microsoft.Network/virtualNetworks' && Array.isArray(inline) && new Set(inline.map(subnet => lower(subnet?.name ?? subnet?.subnetName).trim()));
  if (retained && store.resources.has(lower(referrer))) {
    const removed = id => lower(id).startsWith(`${lower(referrer)}/subnets/`) && !retained.has(lower(id).split('/').at(-1));
    const config = interfaceIn(store, removed);
    if (config) return subnetInUse(store.resources.get(lower(config.properties.subnet.id))?.id ?? config.properties.subnet.id, config.id);
  }
  const existing = store.getResource(route);
  const target = lower(existing?.id ?? referrer);
  const missingPrivate = missingPrivateLinkReference(store, type, referrer, body);
  if (missingPrivate) return missingPrivate;
  if (type === 'Microsoft.Network/loadBalancers') {
    const frontends = body.properties?.frontendIPConfigurations ?? [];
    if (!Array.isArray(frontends)) return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
    for (const frontend of frontends) {
      const id = frontend?.properties?.publicIPAddress?.id;
      if (!id) continue;
      const missing = missingNetworkReference(store, id, 'publicIPAddresses', referrer);
      if (missing) return missing;
    }
  }
  if (type === 'Microsoft.Network/publicIPAddresses') {
    const attached = [...store.resources.values()].some(item => lower(item.type) === 'microsoft.network/natgateways'
      && item.properties?.publicIpAddresses?.some(ref => lower(ref.id) === target));
    if (attached && (body.sku?.name !== 'Standard'
      || body.properties?.publicIPAllocationMethod !== 'Static'
      || (body.properties?.publicIPAddressVersion ?? 'IPv4') !== 'IPv4'
      || lower(body.location) !== lower(existing.location))) return gap('An attached NAT public IP must remain Standard static IPv4 in its existing location.');
  }
  if (type === 'Microsoft.App/managedEnvironments'
    && existing?.properties?.vnetConfiguration?.infrastructureSubnetId
    && Object.hasOwn(body.properties ?? {}, 'vnetConfiguration')
    && lower(body.properties.vnetConfiguration?.infrastructureSubnetId)
      !== lower(existing.properties.vnetConfiguration.infrastructureSubnetId)) {
    return gap('Removing or replacing an existing environment infrastructure subnet is not supported.');
  }
  if (type === 'Microsoft.App/managedEnvironments' && body.properties?.vnetConfiguration?.infrastructureSubnetId) {
    const subnetId = lower(body.properties.vnetConfiguration.infrastructureSubnetId);
    const subnet = store.resources.get(subnetId);
    const network = store.resources.get(subnetId.replace(/\/subnets\/[^/]+$/, ''));
    if (!subnet || lower(subnet.type) !== 'microsoft.network/virtualnetworks/subnets'
      || !network || lower(network.location) !== lower(body.location)
      || subnetId.split('/')[2] !== lower(route.subscriptionId)
      || subnet.properties?.provisioningState !== 'Succeeded'
      || !subnet.properties?.delegations?.some(item => item.properties?.serviceName === 'Microsoft.App/environments')
      || !Array.isArray(body.properties.workloadProfiles) || !body.properties.workloadProfiles.length) {
      return gap('A workload-profile environment requires a ready, same-region delegated infrastructure subnet.');
    }
    if (existing?.properties?.vnetConfiguration?.infrastructureSubnetId
      && lower(existing.properties.vnetConfiguration.infrastructureSubnetId) !== subnetId) {
      return gap('Changing an existing environment infrastructure subnet is not supported.');
    }
  }
  const subnets = type === 'Microsoft.Network/virtualNetworks' ? body.properties?.subnets ?? []
    : type === 'Microsoft.Network/virtualNetworks/subnets' ? [body] : [];
  let routeSubnets = type === 'Microsoft.Network/virtualNetworks' && body.properties?.subnets == null
    && Array.isArray(body.subnets) ? body.subnets : subnets;
  const parentLocation = store.resources.get(target.replace(/\/subnets\/[^/]+$/, ''))?.location;
  const region = type === 'Microsoft.Network/virtualNetworks' ? body.location ?? parentLocation : parentLocation;
  if (type === 'Microsoft.Network/virtualNetworks' && existing && !sameLocation(existing.location, region)
    && !Array.isArray(body.properties?.subnets ?? body.subnets)) {
    routeSubnets = store.resources.ofType('Microsoft.Network/virtualNetworks/subnets')
      .filter(subnet => lower(subnet.id).startsWith(`${target}/subnets/`))
      .map(({ properties }) => ({ serviceEndpointPolicies: properties.serviceEndpointPolicies }));
  }
  for (const subnet of routeSubnets) {
    const { routeTable: table, serviceEndpointPolicies = [] } = subnet?.properties ?? subnet ?? {};
    if (!Array.isArray(serviceEndpointPolicies)) return envelopedError(400, 'InvalidRequestFormat', 'Expected a list of policies.');
    for (const ref of serviceEndpointPolicies) {
      const policy = typeof ref?.id === 'string' && store.resources.get(lower(ref.id));
      if (policy?.type !== 'Microsoft.Network/serviceEndpointPolicies' || !sameLocation(policy.location, region)) {
        return envelopedError(400, 'InvalidResourceReference', 'A subnet requires an existing policy in the network region.');
      }
    }
    if (table != null) {
      const error = missingNetworkReference(store, table.id, 'routeTables', referrer);
      if (error) return error;
    }
  }
  const networkLocation = body.location ?? parentLocation;
  for (const subnet of subnets) {
    const securityGroup = subnet.properties?.networkSecurityGroup;
    if (securityGroup) {
      const missing = missingNetworkReference(store, securityGroup.id, 'networkSecurityGroups', referrer);
      if (missing) return missing;
      if (lower(securityGroup.id).split('/')[2] !== lower(route.subscriptionId)
        || lower(store.resources.get(lower(securityGroup.id)).location) !== lower(networkLocation)) {
        return gap('A subnet network security group must be in the same subscription and location as the virtual network.');
      }
    }
    const id = subnet.properties?.natGateway?.id;
    if (!id) continue;
    const nat = store.resources.get(lower(id));
    if (!nat || lower(nat.type) !== 'microsoft.network/natgateways'
      || lower(nat.id).split('/')[2] !== lower(route.subscriptionId)
      || lower(nat.location) !== lower(networkLocation)
      || nat.properties?.provisioningState !== 'Succeeded'
      || subnet.properties.routeTable) {
      return gap('Subnet NAT association requires a ready same-region gateway without unsupported routes.');
    }
  }
  if (retained) {
    for (const item of store.resources.values()) {
      const subnetId = lower(item.properties?.vnetConfiguration?.infrastructureSubnetId);
      if (lower(item.type) === 'microsoft.app/managedenvironments' && subnetId.startsWith(`${target}/subnets/`)
        && !retained.has(subnetId.split('/').at(-1))) {
        return gap('An attached Container Apps infrastructure subnet cannot be removed.');
      }
    }
  }
  return null;
}

function interfaceIn(store, inUse) {
  for (const { type, properties } of store.resources.values()) {
    const config = ['microsoft.network/networkinterfaces', 'microsoft.network/virtualnetworkgateways'].includes(lower(type)) && properties?.ipConfigurations?.find(item => inUse(item.properties?.subnet?.id));
    if (config) return config;
  }
  return null;
}
const subnetInUse = (subnetId, configId) => envelopedError(400, 'InUseSubnetCannotBeDeleted',
  `Subnet ${subnetId.split('/').at(-1)} is in use by ${configId} and cannot be deleted. In order to delete the subnet, delete all the resources within the subnet. See aka.ms/deletesubnet.`);

function gatewayInUse({ type, properties }, ids) {
  if (type !== 'Microsoft.Network/virtualNetworkGateways') return null;
  for (const { id, properties: { publicIPAddress, subnet } } of properties.ipConfigurations) {
    if (ids.has(lower(publicIPAddress.id))) return envelopedError(400, 'PublicIPAddressCannotBeDeleted',
      `Public IP address ${publicIPAddress.id} can not be deleted since it is still allocated to resource ${id}. In order to delete the public IP, disassociate/detach the Public IP address from the resource.  To learn how to do this, see aka.ms/deletepublicip.`);
    if (ids.has(lower(subnet.id).replace(/\/subnets\/[^/]+$/, ''))) return subnetInUse(subnet.id, id);
  }
  return null;
}

// Azure conflict codes need live capture. Until then, never report a successful
// deletion that would leave this supported network graph dangling.
export function rejectAttachedEgressDeletion(store, resource) {
  if (!resource) return null;
  const type = lower(resource.type), id = lower(resource.id);
  const count = type === 'microsoft.network/natgateways' ? natGatewaySubnets(store, id).length : 0;
  if (count) {
    return { status: 400, body: { error: { code: 'CannotDeleteNatGatewayAssociatedToSubnet', details: [],
      message: `NAT Gateway ${resource.id} is still configured on ${count} subnets. Remove NAT Gateway from all referenced subnets and then delete NAT Gateway.` } } };
  }
  const config = type === 'microsoft.network/virtualnetworks/subnets' && interfaceIn(store, subnetId => lower(subnetId) === id);
  if (config) return subnetInUse(resource.id, config.id);
  const ids = new Set([id]);
  for (const item of store.resources.values()) {
    const used = gatewayInUse(item, ids);
    if (used) return used;
    if (type === 'microsoft.network/publicipaddresses'
      && lower(item.type) === 'microsoft.network/natgateways'
      && item.properties?.publicIpAddresses?.some(ref => lower(ref.id) === id)) {
      return gap('Detach the public IP from its NAT Gateway before deletion.');
    }
    if (type === 'microsoft.network/publicipprefixes' && lower(item.type) === 'microsoft.network/natgateways'
      && item.properties?.publicIpPrefixes?.some(ref => lower(ref.id) === id)) {
      return gap('Detach the public IP prefix from its NAT Gateway before deletion.');
    }
    if (type === 'microsoft.network/networksecuritygroups' && lower(item.type) === 'microsoft.network/virtualnetworks/subnets'
      && lower(item.properties?.networkSecurityGroup?.id) === id) {
      return gap('Detach the network security group from its subnets before deletion.');
    }
    if (['microsoft.network/virtualnetworks', 'microsoft.network/virtualnetworks/subnets'].includes(type)
      && lower(item.type) === 'microsoft.app/managedenvironments'
      && (lower(item.properties?.vnetConfiguration?.infrastructureSubnetId) === id
        || lower(item.properties?.vnetConfiguration?.infrastructureSubnetId).startsWith(`${id}/subnets/`))) {
      return gap('Delete the attached Container Apps environment before its infrastructure network.');
    }
  }
  return null;
}

export function rejectExternalEgressReferences(store, removed) {
  const ids = new Set(removed.map(item => lower(item.id)));
  for (const item of store.resources.values()) {
    if (ids.has(lower(item.id))) continue;
    const used = gatewayInUse(item, ids);
    if (used) return used;
    const type = lower(item.type);
    if (type === 'microsoft.network/virtualnetworks/subnets' && item.properties.serviceEndpointPolicies?.some(ref => ids.has(lower(ref?.id)))) {
      return gap('Detach external subnets before deleting the service endpoint policy resource group.');
    }
    if (type === 'microsoft.network/virtualnetworks/subnets' && ids.has(lower(item.properties?.routeTable?.id))) {
      return gap('Detach external subnets before deleting the route table resource group.');
    }
    if (['microsoft.network/networkinterfaces', 'microsoft.network/networksecuritygroups'].includes(type) && usesApplicationGroup(item, ids)) {
      return gap('Detach external interfaces and rules before deleting the application security group resource group.');
    }
  }
  // The interface check applies only to direct subnet deletion.
  const outside = { resources: new Map([...store.resources].filter(([, item]) =>
    !ids.has(lower(item.id)) && !['microsoft.network/networkinterfaces', 'microsoft.network/virtualnetworkgateways'].includes(lower(item.type)))) };
  for (const resource of removed) {
    const error = rejectAttachedEgressDeletion(outside, resource);
    if (error?.status === 501) return error;
    if (error) return gap('Detach the NAT Gateway from subnets in other resource groups before deleting its resource group.');
  }
  return null;
}
