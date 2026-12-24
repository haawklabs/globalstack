import { hasDeferredExpression } from './server-support.mjs';
import { templateIdentityFlags } from './template-identity.mjs';

export function isGatewayPreflight(type, version) {
  return version === '2024-05-01' && type.toLowerCase() === 'microsoft.network/virtualnetworkgateways';
}

const sku = /^(Basic|Standard|HighPerformance|UltraPerformance|ErGw[1-3]AZ|ErGwScale|VpnGw[1-5](AZ)?)$/i;
const deferred = value => typeof value === 'string' && hasDeferredExpression(value);
const invalidEnum = field => ({ code: 'InvalidJsonResourceType', message: 'Invalid gateway ' + field + '.' });

export function gatewayPreflight({ providerRoute, body }) {
  const name = providerRoute.typePath.split('/').at(-1);
  if (!/^[a-z0-9](?:[a-z0-9_.-]{0,78}[a-z0-9_])?$/i.test(name)) {
    return { code: 'InvalidResourceName', message: 'Invalid virtual network gateway name.' };
  }
  if (!deferred(body.identity) && !deferred(body.identity?.type)) {
    const flags = templateIdentityFlags(body.identity);
    if (flags !== undefined && ![0, 2, 4].includes(flags)) {
      return { code: 'VpnGatewaySupportsUserAssignedIdentityTypeOnly', message: 'VPN gateways support only user-assigned identities.' };
    }
  }
  const p = body.properties ?? {};
  // Azure preflight rejected LocalGateway even though the 2024-05-01 schema lists it.
  for (const [field, value, pattern] of [
    ['gatewayType', p.gatewayType, /^(Vpn|ExpressRoute)$/i],
    ['vpnType', p.vpnType, /^(PolicyBased|RouteBased)$/i],
    ['vpnGatewayGeneration', p.vpnGatewayGeneration, /^(None|Generation[12])$/i],
    ['sku.name', p.sku?.name, sku], ['sku.tier', p.sku?.tier, sku],
  ]) {
    if (invalidValue(value, pattern)) return invalidEnum(field);
  }
  for (const item of Array.isArray(p.ipConfigurations) ? p.ipConfigurations : []) {
    const properties = item?.properties;
    if (invalidValue(properties?.privateIPAllocationMethod, /^(Static|Dynamic)$/i)) {
      return invalidEnum('privateIPAllocationMethod');
    }
    if (item?.name == null || deferred(properties)) continue;
    if (properties?.subnet == null) return { code: 'SubnetIsRequired', message: 'The gateway IP configuration requires a subnet.' };
    const id = properties.subnet.id;
    const match = typeof id === 'string' && /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Network\/virtualNetworks\/[^/]+\/subnets\/([^/]+)$/i.exec(id);
    if (match && match[1].toLowerCase() !== 'gatewaysubnet') {
      return { code: 'SubnetNameMustBeGatewaySubnet', message: 'The gateway subnet must be named GatewaySubnet.' };
    }
  }
  return null;
}

// Numeric enum values and unresolved expressions can reach the write phase.
function invalidValue(value, pattern) {
  return typeof value === 'string' && !deferred(value) && !/^[+-]?\d+$/.test(value) && !pattern.test(value);
}
