// Azure publishes several thousand policy aliases (GET /providers?$expand=resourceTypes/aliases). That catalog is
// not bundled. An alias resolves by convention instead: {namespace}/{type}/{path} reads properties.{path} on a
// resource of that type, and the tables below cover aliases whose path differs from their name.

import { keysOf } from './arm-expression-meter.mjs';

const lower = value => String(value ?? '').toLowerCase();

// Top-level resource fields that aliases address without the properties envelope.
const rootFields = new Set(['sku', 'plan', 'zones', 'extendedlocation']);

const aliasOverrides = new Map(Object.entries({
  'microsoft.storage/storageaccounts/enableblobencryption': 'properties.encryption.services.blob.enabled',
  'microsoft.storage/storageaccounts/enablefileencryption': 'properties.encryption.services.file.enabled',
  'microsoft.compute/virtualmachines/imagepublisher': 'properties.storageProfile.imageReference.publisher',
  'microsoft.compute/virtualmachines/imageoffer': 'properties.storageProfile.imageReference.offer',
  'microsoft.compute/virtualmachines/imagesku': 'properties.storageProfile.imageReference.sku',
  'microsoft.compute/virtualmachines/imageversion': 'properties.storageProfile.imageReference.version',
  'microsoft.compute/virtualmachines/sku.name': 'properties.hardwareProfile.vmSize',
  'microsoft.keyvault/vaults/sku.name': 'properties.sku.name',
  'microsoft.keyvault/vaults/sku.family': 'properties.sku.family',
}));

// Collections of sub-resources: Azure's aliases skip the element's own properties envelope.
const subResourceCollections = new Map(Object.entries({
  'microsoft.network/networksecuritygroups/securityrules[*]': 'properties.securityRules[*]',
  'microsoft.network/networksecuritygroups/defaultsecurityrules[*]': 'properties.defaultSecurityRules[*]',
  'microsoft.network/virtualnetworks/subnets[*]': 'properties.subnets[*]',
  'microsoft.network/networkinterfaces/ipconfigurations[*]': 'properties.ipConfigurations[*]',
  'microsoft.network/loadbalancers/frontendipconfigurations[*]': 'properties.frontendIPConfigurations[*]',
}));
const elementRootFields = new Set(['name', 'id', 'type', 'etag']);

/** Whether a field name has the namespace/type/path shape of an alias. */
export function isAliasName(name) {
  return /^[A-Za-z0-9]+(\.[A-Za-z0-9]+)+\/[^/]+\/.+/.test(String(name ?? ''));
}

/** Property path that an alias reads on a resource of the given type, or null when the alias belongs to another type. */
export function aliasPath(alias, resourceType) {
  const name = lower(alias), type = lower(resourceType);
  if (aliasOverrides.has(name) && name.startsWith(`${type}/`) && !name.slice(type.length + 1).includes('/')) return aliasOverrides.get(name);
  if (!name.startsWith(`${type}/`)) return null;
  const rest = String(alias).slice(type.length + 1);
  if (!rest || rest.includes('/')) return null;
  for (const [prefix, path] of subResourceCollections) {
    if (name !== prefix && !name.startsWith(`${prefix}.`)) continue;
    const inner = String(alias).slice(prefix.length + 1);
    if (!inner) return path;
    return elementRootFields.has(lower(inner.split(/[.[]/)[0])) ? `${path}.${inner}` : `${path}.properties.${inner}`;
  }
  return rootFields.has(lower(rest.split(/[.[]/)[0])) ? rest : `properties.${rest}`;
}

/** Splits a path such as properties.networkAcls.ipRules[*].value into segments; [*] fans out over an array. */
export function parsePath(path) {
  const segments = [];
  for (const part of String(path ?? '').split('.').filter(Boolean)) {
    const match = /^([^[\]]*)((?:\[(?:\*|\d+)\])*)$/.exec(part);
    if (!match) { segments.push({ key: part }); continue; }
    if (match[1]) segments.push({ key: match[1] });
    for (const accessor of match[2].match(/\[(\*|\d+)\]/g) ?? []) {
      const inner = accessor.slice(1, -1);
      if (inner === '*') segments.push({ all: true });
      else segments.push({ index: Number(inner) });
    }
  }
  return segments;
}

/** Case-insensitive own-property lookup. */
export function propertyOf(value, key) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (Object.hasOwn(value, key)) return value[key];
  const wanted = lower(key), found = keysOf(value).find(name => lower(name) === wanted);
  return found === undefined ? undefined : value[found];
}

/**
 * Values at a path. fanned is true when the path crosses [*]; missing is true when a [*] segment met a value
 * that was not an array.
 */
export function readPath(root, segments) {
  let current = [root], fanned = false, missing = false;
  for (const segment of segments) {
    const next = [];
    for (const value of current) {
      if (segment.all) {
        fanned = true;
        if (Array.isArray(value)) next.push(...value);
        else missing = true;
      } else if (segment.index !== undefined) next.push(Array.isArray(value) ? value[segment.index] : undefined);
      else next.push(propertyOf(value, segment.key));
    }
    current = next;
  }
  return { values: current, fanned, missing };
}

/**
 * Applies update(container, key) at a path, creating objects on the way when create is set; [*] applies to every
 * element. Returns whether anything changed.
 */
export function writePath(root, segments, update, create = true) {
  if (!segments.length) return false;
  const [segment, ...rest] = segments;
  if (segment.all) return Array.isArray(root) ? root.map((_, i) => writeChild(root, i, rest, update, create)).some(Boolean) : false;
  if (segment.index !== undefined) return Array.isArray(root) && segment.index < root.length ? writeChild(root, segment.index, rest, update, create) : false;
  if (!root || typeof root !== 'object' || Array.isArray(root)) return false;
  const key = Object.keys(root).find(name => lower(name) === lower(segment.key)) ?? segment.key;
  return writeChild(root, key, rest, update, create);
}

function writeChild(container, key, rest, update, create) {
  if (!rest.length) return update(container, key);
  if (container[key] === undefined || container[key] === null) {
    if (!create || rest[0].all || rest[0].index !== undefined) return false;
    container[key] = {};
  }
  return writePath(container[key], rest, update, create);
}
