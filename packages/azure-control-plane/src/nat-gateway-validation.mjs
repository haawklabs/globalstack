const lower = value => String(value ?? '').toLowerCase();
const gap = message => ({ status: 501, body: { error: {
  code: 'GlobalStackNatConfigurationNotSupported', message,
} } });

export function validateNatReference(store, route, body) {
  const existing = store.getResource(route);
  if (existing && lower(existing.location) !== lower(body.location)) {
    return gap('Changing a NAT Gateway location is not supported.');
  }
  const id = body.properties?.publicIpAddresses?.[0]?.id;
  if (!id) return gap('A deployed public IP reference is required for SQL egress.');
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

export function validateEgressMutation(store, type, route, body) {
  if (type === 'Microsoft.Network/natGateways') return validateNatReference(store, route, body);
  const existing = store.getResource(route);
  const target = lower(existing?.id ?? `/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/${route.providerNamespace}/${route.typePath}`);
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
  for (const subnet of subnets) {
    const id = subnet.properties?.natGateway?.id;
    if (!id) continue;
    const nat = store.resources.get(lower(id));
    const networkLocation = body.location ?? store.resources.get(target.replace(/\/subnets\/[^/]+$/, ''))?.location;
    if (!nat || lower(nat.type) !== 'microsoft.network/natgateways'
      || lower(nat.id).split('/')[2] !== lower(route.subscriptionId)
      || lower(nat.location) !== lower(networkLocation)
      || nat.properties?.provisioningState !== 'Succeeded'
      || subnet.properties.routeTable || subnet.properties.networkSecurityGroup) {
      return gap('Subnet NAT association requires a ready same-region gateway without unsupported routes or security groups.');
    }
  }
  if (type === 'Microsoft.Network/virtualNetworks') {
    for (const item of store.resources.values()) {
      const subnetId = lower(item.properties?.vnetConfiguration?.infrastructureSubnetId);
      if (lower(item.type) === 'microsoft.app/managedenvironments' && subnetId.startsWith(`${target}/subnets/`)
        && !subnets.some(subnet => lower(subnet.name) === subnetId.split('/').at(-1))) {
        return gap('An attached Container Apps infrastructure subnet cannot be removed.');
      }
    }
  }
  return null;
}

// Azure conflict codes need live capture. Until then, never report a successful
// deletion that would leave this supported network graph dangling.
export function rejectAttachedEgressDeletion(store, resource) {
  if (!resource) return null;
  const type = lower(resource.type), id = lower(resource.id);
  for (const item of store.resources.values()) {
    if (type === 'microsoft.network/publicipaddresses'
      && lower(item.type) === 'microsoft.network/natgateways'
      && item.properties?.publicIpAddresses?.some(ref => lower(ref.id) === id)) {
      return gap('Detach the public IP from its NAT Gateway before deletion.');
    }
    if (type === 'microsoft.network/natgateways') {
      const subnets = lower(item.type) === 'microsoft.network/virtualnetworks'
        ? item.properties?.subnets ?? []
        : lower(item.type) === 'microsoft.network/virtualnetworks/subnets' ? [item] : [];
      if (subnets.some(subnet => lower(subnet.properties?.natGateway?.id) === id)) {
        return gap('Detach the NAT Gateway from its subnets before deletion.');
      }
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
  const outside = { resources: new Map([...store.resources].filter(([, item]) => !ids.has(lower(item.id)))) };
  for (const resource of removed) {
    const error = rejectAttachedEgressDeletion(outside, resource);
    if (error) return error;
  }
  return null;
}
