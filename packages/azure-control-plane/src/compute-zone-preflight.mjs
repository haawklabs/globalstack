import { readFileSync } from 'node:fs';
import { hasDeferredExpression, isDeferredArmReference } from './server-support.mjs';

let zoneCounts;
function zoneCount(location) {
  if (!zoneCounts) {
    const catalog = JSON.parse(readFileSync(new URL('./data/locations.json', import.meta.url), 'utf8'));
    zoneCounts = new Map(catalog.map(region => [region.name, region.zones ?? 0]));
  }
  return zoneCounts.get(location.toLowerCase().replaceAll(' ', ''));
}

export function computeZoneError(type, version, location, zones) {
  if (version !== '2024-03-01' || zones == null || !/^Microsoft\.Compute\/(virtualMachines|virtualMachineScaleSets)$/i.test(type)) return null;
  if (isDeferredArmReference(zones) || (typeof zones === 'string' && hasDeferredExpression(zones))) return null;
  if (!Array.isArray(zones)) return { code: 'InvalidRequestContent', message: 'Availability zones must be an array.' };
  if (!zones.length || typeof location !== 'string' || hasDeferredExpression(location)) return null;
  const count = zoneCount(location);
  if (count === undefined) return null;
  if (count === 0) {
    return { code: 'LocationNotSupportAvailabilityZones', message: 'The selected region does not support availability zones.' };
  }
  const selected = new Set();
  let duplicate = false;
  for (const zone of zones) {
    if (isDeferredArmReference(zone) || hasDeferredExpression(zone)) continue;
    const value = typeof zone === 'number' ? String(zone) : zone;
    if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || Number(value) > count) {
      return { code: 'InvalidAvailabilityZone', message: 'An availability zone is invalid for the selected location.' };
    }
    if (selected.has(value)) duplicate = true;
    selected.add(value);
  }
  if (zones.length > 1 && /virtualMachines$/i.test(type)) {
    return { code: 'ResourceTypeNotSupportMultiZones', message: 'A virtual machine cannot span multiple availability zones.' };
  }
  if (duplicate) return { code: 'DuplicateAvailabilityZones', message: 'A scale set cannot specify the same zone twice.' };
  return null;
}
