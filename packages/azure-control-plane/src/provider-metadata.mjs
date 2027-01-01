import { readFileSync } from 'node:fs';

// API versions and regions per resource type, captured from Azure's provider metadata. See docs/CONFORMANCE-MODEL.md.
let catalog = null;
// ARM's version diagnostics may list regions absent from the subscription's
// provider catalogue, and order the versions differently on collection GET.
// These lists only affect wording. They never authorize a version or a region.
const diagnostics = JSON.parse(readFileSync(new URL('./data/azure-version-diagnostics.json', import.meta.url), 'utf8'));
function diagnosticType(type, collection = false) {
  const info = diagnostics[`${type.namespace}/${type.resourceType}`.toLowerCase()];
  if (type.historical || !info) return type;
  if (collection) return info.collectionVersions ? { ...type, namespace: info.namespace, apiVersions: info.collectionVersions } : type;
  return info.apiVersions ? { ...type, ...info } : type;
}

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

// A date alone is not evidence of an API contract.
export function acceptsApiVersion(type, apiVersion) {
  const wanted = String(apiVersion).toLowerCase();
  return type.apiVersions.some(version => version.toLowerCase() === wanted);
}

const error = (status, code, message) => ({ status, body: { error: { code, message } } });

export function unsupportedResourceTypeVersion(type, apiVersion) {
  const listed = diagnosticType(type, true);
  return error(404, 'InvalidResourceType', `The resource type '${listed.resourceType}' could not be found in the namespace '${listed.namespace}' for api version '${apiVersion}'. `
    + `The supported api-versions are '${listed.apiVersions.join(',')}'.`);
}

function noRegisteredProvider(input, location, apiVersion) {
  const type = diagnosticType(input);
  return error(400, 'NoRegisteredProviderFound', `No registered resource provider found for location '${location}' and API version '${apiVersion}' for type '${type.resourceType}'. `
    + `The supported api-versions are '${type.apiVersions.join(', ')}'. The supported locations are '${type.locations.join(', ')}'.`);
}

/** Azure's answer to a region that a type does not have, or null. */
export function unavailableLocation(type, location) {
  if (!type?.locations.length || type.locations.includes(location.toLowerCase().replaceAll(' ', ''))) return null;
  const supplied = `${type.namespace}/${type.resourceType}`.toLowerCase() === 'microsoft.insights/privatelinkscopes' ? '' : ` '${location}'`;
  return error(400, 'LocationNotAvailableForResourceType', `The provided location${supplied} is not available for resource type '${type.namespace}/${type.resourceType}'. `
    + `List of available regions for the resource type is '${type.locations.join(',')}'.`);
}

// Returns the answer Azure gives before the resource provider sees the request, or null when the request passes.
export function validateAgainstProviderMetadata({ method, providerRoute, apiVersion, body = null, findResource, providerCatalog = null, groupLocation = null }) {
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
  const lookup = name => {
    const base = azureResourceType(providerRoute.providerNamespace, name);
    const overlay = providerCatalog?.[`${providerRoute.providerNamespace}/${name}`.toLowerCase()];
    return overlay ? { ...base, ...overlay, historical: true } : base;
  };
  const type = lookup(typeSegments.slice(0, listed).join('/'));
  const instance = segments.length % 2 === 0;
  const topLevel = segments.length <= 2;

  const location = body?.location;
  if (method === 'PUT' && instance && topLevel && type.locations.length > 0) {
    // Azure rejects a body it cannot read, a missing location and a malformed one before it looks at regions or versions.
    const readable = body && typeof body === 'object' && (body.tags == null || (typeof body.tags === 'object' && !Array.isArray(body.tags)));
    if (!readable || typeof location !== 'string' || !/^[A-Za-z0-9 (),]+$/.test(location)) return null;
  }
  const unavailable = method === 'PUT' && instance && topLevel && typeof location === 'string' && unavailableLocation(type, location);
  // An earlier version may have stored a region that is refused now.
  if (unavailable && findResource?.(providerRoute)?.location !== location) return unavailable;

  if (acceptsApiVersion(type, apiVersion)) return null;
  // The recorded group-level PUTs for these extension types fail at type lookup.
  const extensionPut = method === 'PUT' && ['microsoft.insights/diagnosticsettings', 'microsoft.eventgrid/eventsubscriptions',
    'microsoft.authorization/roleassignments']
    .includes(`${type.namespace}/${type.resourceType}`.toLowerCase());
  const roleDefinition = type.namespace === 'Microsoft.Authorization' && type.resourceType.toLowerCase() === 'roledefinitions';
  if (topLevel && (!instance || extensionPut || roleDefinition)) {
    return unsupportedResourceTypeVersion(type, apiVersion);
  }
  const parent = findResource({ ...providerRoute, typePath: segments.slice(0, 2).join('/') });
  if (instance && topLevel) {
    if (method === 'PUT') return noRegisteredProvider(type, location ?? parent?.location ?? '', apiVersion);
    return parent ? noRegisteredProvider(type, parent.location ?? '', apiVersion) : null;
  }
  // A missing storage account masks version negotiation. For other listed children
  // the group can supply the region even before the parent has been provisioned.
  const child = `${providerRoute.providerNamespace}/${typeSegments.join('/')}`.toLowerCase();
  const globalLink = child === 'microsoft.network/privatednszones/virtualnetworklinks';
  const versionFirst = globalLink || ['microsoft.datamigration/services/projects', 'microsoft.cdn/profiles/afdendpoints',
    'microsoft.cdn/profiles/endpoints', 'microsoft.synapse/workspaces/sqlpools'].includes(child);
  if (!parent && !(versionFirst && method === 'PUT' && groupLocation)) return null;
  const storageChild = child.startsWith('microsoft.storage/storageaccounts/') && typeSegments.length === 3;
  const named = listed < typeSegments.length || (instance && !storageChild)
    ? type : lookup(typeSegments.slice(0, -1).join('/')) ?? type;
  return noRegisteredProvider(named, globalLink ? 'global' : parent?.location ?? groupLocation ?? '', apiVersion);
}
