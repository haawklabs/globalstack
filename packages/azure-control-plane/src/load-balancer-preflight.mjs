import { hasDeferredExpression } from './server-support.mjs';

const deferred = value => typeof value === 'string' && hasDeferredExpression(value);
const invalidEnum = value => ({ code: 'InvalidJsonResourceType', message: 'Invalid Load Balancer ' + value + '.' });
const entries = value => Array.isArray(value) ? value : [];

function probeError({ protocol, port, requestPath }) {
  if (!deferred(protocol)) {
    if (protocol != null && !/^(tcp|http|https|udp|all)$/i.test(protocol)) return invalidEnum('probe protocol');
    if (/^(udp|all)$/i.test(protocol)) {
      return { code: 'InvalidProtocolForProbe', message: 'Use TCP, HTTP or HTTPS for a probe.' };
    }
    if (/^https?$/i.test(protocol) && !requestPath) {
      return { code: 'ProbeRequestPathIsRequired', message: 'HTTP and HTTPS probes require a request path.' };
    }
    if (/^tcp$/i.test(protocol) && requestPath != null && !deferred(requestPath)) {
      return { code: 'ProbeRequestPathIsNotNull', message: 'TCP probes cannot specify a request path.' };
    }
  }
  // ARM checks the range of numeric ports here. Other strings can reach PUT.
  const number = typeof port === 'string' ? Number(port) : port;
  if (number == null || number < 1 || number > 65535) {
    return { code: 'PortValueIsOutOfRange', message: 'Probe port must be between 1 and 65535.' };
  }
  return null;
}

export function loadBalancerPreflight({ providerRoute, body }) {
  const name = providerRoute.typePath.split('/').at(-1);
  if (!/^[a-z0-9](?:[a-z0-9_.-]{0,78}[a-z0-9_])?$/i.test(name)) {
    return { code: 'InvalidResourceName', message: 'Invalid Load Balancer name.' };
  }
  const sku = body.sku;
  if (sku?.name != null && !deferred(sku.name) && !/^(basic|standard|gateway)$/i.test(sku.name)) return invalidEnum('SKU');
  if (sku?.tier != null && !deferred(sku.tier) && !/^(regional|global)$/i.test(sku.tier)) return invalidEnum('tier');
  const properties = body.properties ?? {};
  for (const front of entries(properties.frontendIPConfigurations)) {
    if (deferred(front) || deferred(front?.properties)) continue;
    const { subnet, publicIPAddress, publicIPPrefix } = front?.properties ?? {};
    if (subnet == null && publicIPAddress == null && publicIPPrefix == null) {
      return { code: 'FrontendIPConfigurationHasNoSubnetOrPublicIPAddressOrPublicIPPrefix',
        message: 'Specify a subnet, public IP address or public IP prefix for the frontend.' };
    }
  }
  for (const probe of entries(properties.probes)) {
    if (deferred(probe) || deferred(probe?.properties)) continue;
    const error = probeError(probe?.properties ?? {});
    if (error) return error;
  }
  for (const field of ['loadBalancingRules', 'inboundNatRules']) {
    for (const rule of entries(properties[field])) {
      if (deferred(rule) || deferred(rule?.properties)) continue;
      const { protocol, frontendIPConfiguration } = rule?.properties ?? {};
      if (protocol != null && !deferred(protocol) && !/^(tcp|udp|all)$/i.test(protocol)) return invalidEnum('rule protocol');
      if (frontendIPConfiguration == null) {
        return { code: 'FrontendIPConfigurationReferenceIsNotSet', message: 'The rule requires a frontend IP configuration reference.' };
      }
    }
  }
  return null;
}
