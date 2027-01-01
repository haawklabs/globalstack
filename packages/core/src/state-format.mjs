import { roleDefinitionProblem } from '../../azure-control-plane/src/provider-validation.mjs';
import { guid, roleGuid } from '../../azure-control-plane/src/role-permissions.mjs';
import { appSecretMetadata } from './resource-store.mjs';
import { storeOwnedResource } from './group-inventory.mjs';
import { canonicalResourceId, canonicalResourceType } from './resource-type-names.mjs';
import { withoutLinkedProperties } from './linked-properties.mjs';
/** Name and version of the on-disk state document. Bump the version on any change an older reader cannot ignore. */
export const stateFormat = 'globalstack-state';
export const stateFormatVersion = 1;

// Load appSecrets before resources so older inline values can be moved into the same map.
const sections = ['resourceGroups', 'appSecrets', 'serviceKeys', 'resources', 'deployments', 'deploymentOperations', 'searchKeys', 'daprSecrets', 'registryWebhooks', 'registryWebhookEvents', 'deletedVaults', 'deletedServices', 'resourceTimes', 'storageDeletions', 'pendingTableCors', 'managementLocks'];
// Sections whose values are records the store and the runtime read fields from.
const recordSections = new Set(['resourceGroups', 'resources', 'deployments', 'registryWebhooks']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const withoutNullEntries = value => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null));

/** Error raised for a state document this version cannot load. `code` says why. */
export class StateFormatError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StateFormatError';
    this.code = code;
  }
}

/**
 * Builds the state document for a resource store. `dataPlanes` adds the contents of the local data planes.
 * Running operations and request history are not part of it.
 */
export function serializeState(store, { savedAt = new Date().toISOString(), generator = null, dataPlanes = null } = {}) {
  store.expireDeleted(store.deletedVaults);
  const document = { format: stateFormat, version: stateFormatVersion, savedAt, ...(generator ? { generator } : {}), subscriptionId: store.subscriptionId };
  for (const section of sections) document[section] = [...store[section].entries()].map(([key, value]) => ({ key, value }));
  // A deletion that still runs is saved as finished: a loaded state has nothing that would end it.
  document.resources = document.resources.filter(({ key }) => !store.isDeleting(key));
  // Times of resources that no longer exist are not worth keeping.
  document.resourceTimes = document.resourceTimes.filter(({ key }) => store.resources.has(key) && !store.isDeleting(key));
  const now = Date.now();
  document.storageDeletions = document.storageDeletions.filter(({ value }) => value > now);
  if (!document.storageDeletions.length) delete document.storageDeletions;
  document.pendingTableCors = document.pendingTableCors.filter(({ key, value }) => store.resources.has(key) && value.until > now);
  if (!document.pendingTableCors.length) delete document.pendingTableCors;
  document.appSecrets = document.appSecrets.filter(({ key }) => !store.isDeleting(key));
  if (!document.appSecrets.length) delete document.appSecrets;
  if (!document.deletedServices.length) delete document.deletedServices;
  if (!document.serviceKeys.length) delete document.serviceKeys;
  if (!document.daprSecrets.length) delete document.daprSecrets;
  if (!document.registryWebhooks.length) delete document.registryWebhooks;
  if (!document.registryWebhookEvents.length) delete document.registryWebhookEvents;
  if (!document.managementLocks.length) delete document.managementLocks;
  if (dataPlanes) document.dataPlanes = dataPlanes;
  return document;
}

function validRoleRecord({ key, value: { id, type, name, properties, globalstack } }) {
  const kind = /^Microsoft\.Authorization\/role(Assignments|Definitions)$/i.exec(type)?.[1].toLowerCase();
  if (!kind) return true;
  if (key !== id.toLowerCase()) return false;
  if (kind === 'definitions') {
    const match = /^\/subscriptions\/([^/]+)\/providers\/Microsoft\.Authorization\/roleDefinitions\/([^/]+)$/i.exec(id);
    return match && guid(match[1]) && guid(name) === roleGuid(id) && !roleDefinitionProblem(name, { properties }, match[1]);
  }
  const { scope, principalId, roleDefinitionId, condition, conditionVersion } = properties;
  const lifecycle = globalstack?.lifecycleState, pending = lifecycle?.nextGrantFields;
  if (globalstack?.retainedAssignment !== undefined && (globalstack.retainedAssignment !== true
    || !Number.isSafeInteger(lifecycle?.heldUntil) || !['Succeeded', 'Failed'].includes(lifecycle.terminalStatus))) return false;
  if (pending !== undefined && (globalstack?.retainedAssignment !== true || lifecycle.terminalStatus !== 'Succeeded'
    || !pending || typeof pending !== 'object' || Array.isArray(pending) || Object.entries(pending).some(([field, value]) =>
      !['condition', 'conditionVersion', 'principalType'].includes(field) || value !== null && (typeof value !== 'string' || value.length > 8192)))) return false;
  return typeof scope === 'string' && /^\/subscriptions\/[a-f0-9-]{36}(?:\/[^/\\?#]+)*$/i.test(scope)
    && typeof roleDefinitionId === 'string' && /^\/subscriptions\/[a-f0-9-]{36}\/providers\/Microsoft\.Authorization\/roleDefinitions\/[^/]+$/i.test(roleDefinitionId)
    && guid(scope.split('/', 4)[2]) && guid(roleDefinitionId.split('/', 4)[2]) && roleGuid(roleDefinitionId) && guid(principalId)
    && name && !/[/\\?#]/.test(name) && id.toLowerCase() === `${scope}/providers/Microsoft.Authorization/roleAssignments/${name}`.toLowerCase()
    && (condition == null || typeof condition === 'string' && condition.length <= 8192)
    && (conditionVersion == null || typeof conditionVersion === 'string' && conditionVersion.length <= 64);
}

/** Parses and checks a state document given as JSON text or an object. Throws StateFormatError. */
export function parseState(input) {
  let document = input;
  if (typeof input === 'string') {
    try { document = JSON.parse(input); }
    catch (error) { throw new StateFormatError('InvalidStateFile', `The state file is not valid JSON: ${error.message}`); }
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document) || document.format !== stateFormat) {
    throw new StateFormatError('InvalidStateFile', `The state file is not a ${stateFormat} document.`);
  }
  if (!Number.isInteger(document.version) || document.version < 1) {
    throw new StateFormatError('InvalidStateFile', 'The state file has no valid format version.');
  }
  if (document.version > stateFormatVersion) {
    throw new StateFormatError('UnsupportedStateVersion',
      `The state file uses format version ${document.version}; this GlobalStack reads up to version ${stateFormatVersion}. Use a newer GlobalStack or reset the state directory.`);
  }
  for (const section of sections) {
    const entries = document[section] ?? [];
    if (!Array.isArray(entries) || entries.some(entry => entry === null || typeof entry !== 'object' || typeof entry.key !== 'string' || !('value' in entry))) {
      throw new StateFormatError('InvalidStateFile', `The state file section '${section}' is not a list of { key, value } entries.`);
    }
    if (recordSections.has(section) && entries.some(({ value }) => value === null || typeof value !== 'object' || Array.isArray(value))) {
      throw new StateFormatError('InvalidStateFile', `The state file section '${section}' has an entry whose value is not an object.`);
    }
  }
  // Listings read these fields of every record.
  for (const section of ['resourceGroups', 'resources']) {
    const broken = document[section]?.find(({ value }) => ['id', 'name', ...(section === 'resources' ? ['type'] : [])].some(field => typeof value[field] !== 'string')
      || section === 'resources' && (value.properties === null || typeof value.properties !== 'object' || Array.isArray(value.properties)));
    if (broken) {
      throw new StateFormatError('InvalidStateFile', `The state file section '${section}' has an invalid entry '${broken.key}': `
        + (section === 'resources' ? 'id, name and type must be strings, and properties an object.' : 'id and name must be strings.'));
    }
  }
  if (document.resources?.some(entry => !validRoleRecord(entry))) throw new StateFormatError('InvalidStateFile', 'A stored role definition or assignment is invalid.');
  if (document.managementLocks?.some(({ key, value }) => typeof value?.id !== 'string' || value.id.toLowerCase() !== key
    || typeof value.name !== 'string' || !value.name || !value.id.endsWith('/providers/Microsoft.Authorization/locks/' + value.name)
    || !['CanNotDelete', 'ReadOnly'].includes(value.properties?.level))) {
    throw new StateFormatError('InvalidStateFile', 'Invalid management lock.');
  }
  if (document.registryWebhookEvents?.some(({ value }) => !Array.isArray(value))) {
    throw new StateFormatError('InvalidStateFile', 'Invalid registry webhook events.');
  }
  if (document.storageDeletions?.some(({ value }) => !Number.isSafeInteger(value) || value < 0)) {
    throw new StateFormatError('InvalidStateFile', 'Invalid storage deletion deadline.');
  }
  if (document.pendingTableCors?.some(({ key, value }) => !key.endsWith('/tableservices/default')
    || !Number.isSafeInteger(value?.until) || value.until < 0 || !Array.isArray(value.rules))) {
    throw new StateFormatError('InvalidStateFile', 'Invalid pending Table CORS rules.');
  }
  const planes = document.dataPlanes;
  if (planes !== undefined && (planes === null || typeof planes !== 'object' || Array.isArray(planes)
    || Object.values(planes).some(entries => !Array.isArray(entries) || entries.some(entry => entry === null || typeof entry !== 'object' || typeof entry.name !== 'string')))) {
    throw new StateFormatError('InvalidStateFile', "The state file section 'dataPlanes' is not an object of { name, contents } lists.");
  }
  return document;
}

// A state saved before types had one spelling is read with the listed one. The key is the lower-cased ID and does not change.
function withListedType(record) {
  if (typeof record.type === 'string') record.type = canonicalResourceType(record.type).type;
  if (typeof record.id === 'string') record.id = canonicalResourceId(record.id);
  return record;
}

// Earlier versions stored a written config/appsettings or config/web of a Function App here, where the app and the reads did not use it.
const unusedSiteSettings = resource => /^Microsoft\.Web\/sites\/config$/i.test(resource.type) && /\/config\/(appsettings|web)$/i.test(resource.id);

function moveWebhookAddress(resource) {
  if (!/^Microsoft\.EventGrid\/(systemTopics\/)?eventSubscriptions$/i.test(resource.type)) return;
  for (const destination of [resource.properties?.destination, resource.properties?.deliveryWithResourceIdentity?.destination]) {
    if (destination?.endpointType !== 'WebHook') continue;
    const { endpointBaseUrl, endpointUrl, ...properties } = destination.properties ?? {};
    const address = destination.endpointUrl ?? endpointUrl ?? endpointBaseUrl;
    delete destination.endpointUrl;
    if (address != null) destination.properties = { ...properties, endpointUrl: address };
  }
}

/** Replaces the contents of a resource store with a parsed state document. Records are not validated again. */
export function restoreState(store, input) {
  const document = parseState(input);
  store.unrefused(() => {
    for (const section of sections) {
      store[section].clear();
      for (const { key, value } of document[section] ?? []) {
        const copy = structuredClone(value);
        if (section === 'resources') {
          const resource = withoutLinkedProperties(withListedType(copy));
          if (unusedSiteSettings(resource)) continue;
          moveWebhookAddress(resource);
          if (resource.type === 'Microsoft.App/containerApps') {
            const environmentId = resource.properties?.managedEnvironmentId ?? resource.properties?.environmentId;
            if (environmentId) Object.assign(resource.properties, { environmentId, managedEnvironmentId: environmentId });
          }
          if (resource.type === 'Microsoft.Web/serverfarms') {
            if (resource.sku?.name === 'Y1' && (resource.properties.reserved === true || !/(^|,)\s*linux\s*(,|$)/i.test(resource.kind))) resource.kind = 'functionapp';
            resource.properties.reserved ??= false;
          }
          if (resource.type === 'Microsoft.App/containerApps' && resource.globalstack?.syntheticIngress === undefined) {
            // Older records kept the runtime hostname even when ingress was omitted.
            const ingress = resource.properties?.configuration?.ingress;
            if (ingress?.fqdn === `${resource.name}.${resource.resourceGroupName}.globalstack.local` && Object.keys(ingress).length === 1) {
              resource.globalstack.syntheticIngress = true;
            }
          }
          if (resource.type === 'Microsoft.Devices/IotHubs' && !store.serviceKeys.has(key)) store.storeHubPolicies(resource);
          storeOwnedResource(store.resources, key, store.appSecrets.has(key)
            ? resource : appSecretMetadata(resource.type, resource, store.appSecrets, key));
        } else store[section].set(key, copy);
      }
    }
    for (const type of ['Microsoft.Web/sites/config', 'Microsoft.Web/sites/slots/config']) {
      for (const child of store.resources.ofType(type)) {
        const id = child.id.toLowerCase();
        if (!id.endsWith('/config/azurestorageaccounts')) continue;
        const parent = store.resources.get(id.slice(0, -'/config/azurestorageaccounts'.length));
        if (!parent) continue;
        const siteConfig = parent.properties.siteConfig ?? {};
        const mounts = withoutNullEntries(child.properties ?? {});
        if (!object(mounts.provisioningState)) delete mounts.provisioningState;
        if (!Object.values(mounts).every(object)) continue;
        const document = object(mounts.document) ? withoutNullEntries(mounts.document) : mounts.document;
        const siblings = Object.keys(mounts).length > 1;
        const wrapped = object(document) && Object.values(document).every(object);
        // A nested dictionary alongside other mounts has no unambiguous wrapper shape.
        if (wrapped && siblings && Object.keys(document).length) continue;
        const effective = wrapped && !siblings ? document : mounts;
        store.change(parent, { properties: { ...parent.properties, siteConfig: { ...siteConfig, azureStorageAccounts: effective } } });
        store.resources.delete(id);
      }
    }
    for (const sub of store.resources.ofType('Microsoft.ServiceBus/namespaces/topics/subscriptions')) {
      if (!sub.globalstack?.rootRuleDeleted && !store.resources.has(sub.id.toLowerCase() + '/rules/$default')) store.putDefaultRule(sub);
    }
  });
  store.rebuildHeldProvisioning();
  store.clearAsyncOperations();
  store.calls.length = 0;
  store.resetWebGenerations();
  return document;
}
