import { readFileSync } from 'node:fs';

// API versions and regions per resource type, captured from Azure's provider metadata. See docs/CONFORMANCE-MODEL.md.
let catalog = null;

function load() {
  if (catalog) return catalog;
  const data = JSON.parse(readFileSync(new URL('./data/azure-providers.json', import.meta.url), 'utf8'));
  const regions = data.locations.map(name => name.toLowerCase().replaceAll(' ', ''));
  catalog = new Map();
  for (const [namespace, types] of Object.entries(data.providers)) {
    const entries = new Map();
    for (const [resourceType, [versions, locations]] of Object.entries(types)) {
      entries.set(resourceType.toLowerCase(), { namespace, resourceType, apiVersions: data.versionLists[versions], locations: data.locationLists[locations].map(index => regions[index]) });
    }
    catalog.set(namespace.toLowerCase(), entries);
  }
  return catalog;
}

export function azureResourceType(namespace, resourceType) {
  return load().get(String(namespace).toLowerCase())?.get(String(resourceType).toLowerCase()) ?? null;
}

// A version newer than every captured one is accepted, so a release after the capture date keeps working.
export function acceptsApiVersion(type, apiVersion) {
  const wanted = String(apiVersion).toLowerCase();
  if (type.apiVersions.some(version => version.toLowerCase() === wanted)) return true;
  const newest = type.apiVersions.map(version => version.slice(0, 10)).sort().at(-1) ?? '';
  return /^\d{4}-\d{2}-\d{2}(-[a-z0-9.]+)?$/.test(wanted) && wanted.slice(0, 10) > newest;
}

const error = (status, code, message) => ({ status, body: { error: { code, message } } });

function noRegisteredProvider(type, location, apiVersion) {
  return error(400, 'NoRegisteredProviderFound', `No registered resource provider found for location '${location}' and API version '${apiVersion}' for type '${type.resourceType}'. `
    + `The supported api-versions are '${type.apiVersions.join(', ')}'. The supported locations are '${type.locations.join(', ')}'.`);
}

// Returns the answer Azure gives before the resource provider sees the request, or null when the request passes.
export function validateAgainstProviderMetadata({ method, providerRoute, apiVersion, body = null, findResource }) {
  if (!['GET', 'PUT', 'PATCH', 'DELETE'].includes(method)) return null;
  const segments = providerRoute.typePath.split('/').filter(Boolean);
  const typeOf = parts => parts.filter((_, index) => index % 2 === 0).join('/');
  // Extension resources such as role assignments carry a second provider in the path and follow that provider's versions.
  if (segments.some(segment => segment.toLowerCase() === 'providers')) return null;
  // Azure checks a nested type it does not list against the nearest listed ancestor, and names that ancestor in the error.
  const typeSegments = typeOf(segments).split('/');
  let listed = typeSegments.length;
  while (listed > 0 && !azureResourceType(providerRoute.providerNamespace, typeSegments.slice(0, listed).join('/'))) listed -= 1;
  if (listed === 0) return null;
  const type = azureResourceType(providerRoute.providerNamespace, typeSegments.slice(0, listed).join('/'));
  const instance = segments.length % 2 === 0;
  const topLevel = segments.length <= 2;

  const location = body?.location;
  if (method === 'PUT' && instance && topLevel && type.locations.length > 0) {
    // Azure rejects a body it cannot read, a missing location and a malformed one before it looks at regions or versions.
    const readable = body && typeof body === 'object' && (body.tags == null || (typeof body.tags === 'object' && !Array.isArray(body.tags)));
    if (!readable || typeof location !== 'string' || !/^[A-Za-z0-9 (),]+$/.test(location)) return null;
  }
  if (method === 'PUT' && instance && topLevel && typeof location === 'string'
    && type.locations.length > 0 && !type.locations.includes(location.toLowerCase().replaceAll(' ', ''))) {
    return error(400, 'LocationNotAvailableForResourceType', `The provided location '${location}' is not available for resource type '${type.namespace}/${type.resourceType}'. `
      + `List of available regions for the resource type is '${type.locations.join(',')}'.`);
  }

  if (acceptsApiVersion(type, apiVersion)) return null;
  if (!instance && topLevel) {
    return error(404, 'InvalidResourceType', `The resource type '${type.resourceType}' could not be found in the namespace '${type.namespace}' for api version '${apiVersion}'. `
      + `The supported api-versions are '${type.apiVersions.join(',')}'.`);
  }
  const parent = findResource({ ...providerRoute, typePath: segments.slice(0, 2).join('/') });
  if (instance && topLevel) {
    if (method === 'PUT') return noRegisteredProvider(type, location ?? parent?.location ?? '', apiVersion);
    return parent ? noRegisteredProvider(type, parent.location ?? '', apiVersion) : null;
  }
  if (!parent) return null;
  const named = instance || listed < typeSegments.length ? type : azureResourceType(providerRoute.providerNamespace, typeSegments.slice(0, -1).join('/')) ?? type;
  return noRegisteredProvider(named, parent.location ?? '', apiVersion);
}
