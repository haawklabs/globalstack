import assert from 'node:assert/strict';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
const lower = value => String(value ?? '').toLowerCase();
const address = value => String(value ?? '').replace(/^::ffff:/i, '');
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const configuration = site => createHash('sha256').update(JSON.stringify(canonical({ identity: site.identity,
  siteConfig: site.properties?.siteConfig, serverFarmId: site.properties?.serverFarmId }))).digest('hex');

// Bind one actual provisioned worker socket to the site's declared SQL egress
// identity. This does not provide general packet forwarding or Docker SNAT.
export function createFunctionsEgressResolver({ store, resourceId, boundSource }) {
  const generation = store.webResourceGeneration(resourceId);
  assert.ok(generation, 'Functions site generation is unavailable');
  const original = store.resources.get(lower(resourceId));
  const planId = original?.properties?.serverFarmId, fingerprint = configuration(original);
  const planGeneration = store.webResourceGeneration(planId);
  assert.ok(planGeneration, 'Functions hosting plan generation is unavailable');
  return sourceIp => {
    const source = address(sourceIp), bound = address(boundSource());
    assert.ok(isIP(source) === 4 && source === bound, 'PostgreSQL source is not bound to this Functions worker');
    const site = store.resources.get(lower(resourceId));
    assert.ok(site && lower(site.type) === 'microsoft.web/sites', 'Functions site is not deployed');
    assert.equal(store.webResourceGeneration(resourceId), generation, 'Functions site generation changed');
    assert.equal(configuration(site), fingerprint, 'Functions worker configuration changed');
    assert.equal(lower(site.properties?.provisioningState), 'succeeded', 'Functions site is not ready');
    assert.equal(lower(site.properties?.serverFarmId), lower(planId), 'Functions hosting plan changed');
    assert.match(site.kind ?? '', /(?:^|,)functionapp(?:,|$)/i);
    assert.ok(!site.properties?.virtualNetworkSubnetId && !site.properties?.siteConfig?.virtualNetworkSubnetId
      && !site.properties?.vnetRouteAllEnabled && !site.properties?.siteConfig?.vnetRouteAllEnabled,
    'Functions VNet routing is outside the supported SQL egress mode');
    const plan = store.resources.get(lower(planId));
    assert.ok(plan && lower(plan.type) === 'microsoft.web/serverfarms', 'Functions hosting plan is not deployed');
    assert.equal(store.webResourceGeneration(planId), planGeneration, 'Functions hosting plan generation changed');
    assert.ok(/^\/subscriptions\/([^/]+)\//i.exec(plan.id)?.[1]?.toLowerCase()
      === /^\/subscriptions\/([^/]+)\//i.exec(site.id)?.[1]?.toLowerCase(), 'Functions plan must share its subscription');
    assert.equal(lower(plan.location), lower(site.location));
    assert.equal(plan.sku?.name, 'EP1', 'Functions SQL egress currently supports the measured EP1 mode');
    assert.equal(plan.properties?.reserved, true);
    assert.equal(lower(plan.properties?.provisioningState), 'succeeded', 'Functions hosting plan is not ready');
    const ips = String(site.properties?.outboundIpAddresses ?? '').split(',');
    assert.equal(ips.length, 1); assert.equal(isIP(ips[0]), 4, 'Functions outbound identity is unavailable');
    return ips[0];
  };
}
