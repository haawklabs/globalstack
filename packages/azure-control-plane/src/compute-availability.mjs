function capacity(value, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new TypeError('Invalid compute vCPU capacity');
  return value;
}

function entries(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new TypeError('Expected a compute capacity map');
  return Object.entries(record);
}

function add(map, key, value) {
  if (!key.trim() || map.has(key)) throw new TypeError('Empty or duplicate compute capacity key');
  map.set(key, value);
}

const regionKey = value => value.toLowerCase().replaceAll(' ', '');

// Compile trusted handler settings once. Keep counters local to a single validation.
export function computeAvailabilityCheck(snapshot) {
  if (snapshot == null) return null;
  const regions = new Map();
  for (const [name, region] of entries(snapshot)) {
    const families = new Map();
    for (const [family, count] of entries(region.families ?? {})) add(families, family.toLowerCase(), capacity(count));
    const sizes = new Map();
    for (const [sku, size] of entries(region.sizes)) {
      if (typeof size.family !== 'string' || !size.family.trim() || (size.unavailable !== undefined && typeof size.unavailable !== 'boolean')) {
        throw new TypeError('Invalid compute size settings');
      }
      add(sizes, sku.toLowerCase(), { family: size.family.toLowerCase(), vcpus: capacity(size.vcpus, 1), unavailable: size.unavailable });
    }
    add(regions, regionKey(name), { remaining: capacity(region.remainingVcpus), families, sizes });
  }
  return operations => {
    const usage = new Map();
    for (const { providerRoute, apiVersion, body } of operations) {
      if (!providerRoute || typeof body?.location !== 'string') continue;
      const region = regions.get(regionKey(body.location));
      if (!region) continue;
      const type = (providerRoute.providerNamespace + '/' + providerRoute.typePath).toLowerCase();
      const cluster = apiVersion === '2024-10-01' && /^microsoft\.containerservice\/managedclusters\/[^/]+$/.test(type);
      const vm = apiVersion === '2024-03-01' && /^microsoft\.compute\/virtualmachines\/[^/]+$/.test(type);
      if (!vm && !cluster) continue;
      // Azure can accept preflight without evaluating capacity for unrecognized VM enums.
      if (vm) {
        const disk = body.properties?.storageProfile?.osDisk;
        const security = body.properties?.securityProfile;
        if (disk && disk.createOption?.toLowerCase?.() !== 'fromimage') continue;
        if (security && security.securityType?.toLowerCase?.() !== 'standard') continue;
      }
      const pools = cluster ? body.properties?.agentPoolProfiles : [{ vmSize: body.properties?.hardwareProfile?.vmSize, count: 1 }];
      if (!Array.isArray(pools)) continue;
      if (!usage.has(region)) usage.set(region, { total: 0, families: new Map() });
      const used = usage.get(region);
      for (const pool of pools) {
        if (typeof pool?.vmSize !== 'string' || !Number.isSafeInteger(pool.count) || pool.count <= 0) continue;
        const size = region.sizes.get(pool.vmSize.toLowerCase());
        if (!size) continue;
        if (vm && size.unavailable) return { code: 'SkuNotAvailable', message: 'The requested VM size is unavailable in this region.' };
        const { family, vcpus } = size;
        const count = pool.count * vcpus;
        const familyTotal = (used.families.get(family) ?? 0) + count;
        if (used.total + count > region.remaining || familyTotal > (region.families.get(family) ?? Infinity)) {
          return { code: cluster ? 'ErrCode_InsufficientVCPUQuota' : 'QuotaExceeded',
            message: 'The requested compute capacity exceeds the available vCPU quota.' };
        }
        used.total += count;
        used.families.set(family, familyTotal);
      }
    }
    return null;
  };
}
