import { randomUUID } from 'node:crypto';
import { vaultRetentionDays } from '../../core/src/resource-store.mjs';

// Response bodies below were captured from Azure on 2026-12-09.
const vaultType = 'microsoft.keyvault/vaults';
const withoutMillis = date => date.toISOString().replace(/\.\d{3}Z$/, 'Z');

const notFound = name => ({
  status: 404,
  body: { error: { code: 'DeletedVaultNotFound', message: `The specified deleted vault '${name}' does not exist. Ensure that the vault was indeed deleted and that it is in recoverable state. If soft delete was not enabled then the vault is permanently deleted. Follow this link for more information: https://go.microsoft.com/fwlink/?linkid=2149745` } },
});

const sameSubscription = (record, subscriptionId) => record.id.toLowerCase().startsWith(`/subscriptions/${subscriptionId}/`.toLowerCase());

export function collectVaultChild(byVault, child) {
  if (!/^Microsoft\.KeyVault\/vaults\/(keys|secrets)$/i.test(child.type)) return;
  const id = child.id.split('/').slice(0, -2).join('/').toLowerCase();
  if (!byVault.has(id)) byVault.set(id, []);
  byVault.get(id).push(child);
}

/** Keep a deleted vault recoverable for its retention period, as Azure does for every vault. */
export function softDeleteVault(store, resource, byVault) {
  if (String(resource?.type).toLowerCase() !== vaultType) return;
  const now = new Date(store.clock.now());
  const key = resource.name.toLowerCase();
  const subscriptionId = resource.id.split('/')[2];
  const record = {
    id: `/subscriptions/${subscriptionId}/providers/Microsoft.KeyVault/locations/${resource.location}/deletedVaults/${resource.name}`,
    name: resource.name,
    type: 'Microsoft.KeyVault/deletedVaults',
    properties: {
      vaultId: resource.id,
      ...(resource.properties?.enablePurgeProtection === true && { purgeProtectionEnabled: true }),
      location: resource.location,
      tags: resource.tags ?? {},
      deletionDate: withoutMillis(now),
      scheduledPurgeDate: withoutMillis(new Date(now.getTime() + vaultRetentionDays(resource.properties) * 86_400_000)),
    },
  };
  const children = byVault.get(resource.id.toLowerCase()) ?? [];
  store.vaultRecovery.set(record, { resource, children });
  store.deletedVaults.set(key, record);
}

export const recoversVault = body => {
  const mode = body?.properties?.createMode;
  return typeof mode === 'string' && mode.toLowerCase() === 'recover';
};

const vaultShape = {
  location: 'string', kind: 'string', tags: {}, identity: {},
  properties: {
    tenantId: 'string', sku: { family: 'string', name: 'string' }, createMode: 'string', vaultUri: 'string', publicNetworkAccess: 'string',
    provisioningState: 'string', hsmPoolResourceId: 'string', privateEndpointConnections: [{}],
    enabledForDeployment: 'boolean', enabledForDiskEncryption: 'boolean', enabledForTemplateDeployment: 'boolean',
    enableRbacAuthorization: 'boolean', enableSoftDelete: 'boolean', enablePurgeProtection: 'boolean', softDeleteRetentionInDays: /^\d+$/,
    accessPolicies: [{ tenantId: 'string', objectId: 'string', applicationId: 'string',
      permissions: { keys: ['string'], secrets: ['string'], certificates: ['string'], storage: ['string'] } }],
    networkAcls: { bypass: 'string', defaultAction: 'string', ipRules: [{ value: 'string' }],
      virtualNetworkRules: [{ id: 'string', ignoreMissingVnetServiceEndpoint: 'boolean' }] },
  },
};

/** Whether each supplied field of a vault body has its type. Null counts as left out, except in a list. */
export function vaultShaped(value, shape = vaultShape) {
  if (value == null) return true;
  if (typeof shape === 'string') return typeof value === shape;
  if (shape instanceof RegExp) return typeof value !== 'object' && shape.test(value);
  if (Array.isArray(shape)) return Array.isArray(value) && value.every(item => item != null && vaultShaped(item, shape[0]));
  return plain(value) && Object.entries(shape).every(([key, item]) => vaultShaped(value[key], item));
}

const refusal = (status, code, message) => ({ status, body: { error: { code, message } } });
export const deletedVaultConflict = refusal(409, 'ConflictError', 'A vault with the same name already exists in deleted state. You need to either recover or purge existing key vault. Follow this link https://go.microsoft.com/fwlink/?linkid=2149745 for more information on soft delete.');
export const nothingToRecover = refusal(400, 'SoftDeletedVaultDoesNotExist', 'A soft deleted vault with the given name does not exist. Ensure that the name for the vault that is being attempted to recover is in a recoverable state. For more information on soft delete please follow this link https://go.microsoft.com/fwlink/?linkid=2149745');

/** Deleted-vault routes under /subscriptions/{id}/providers/Microsoft.KeyVault, or null for any other path. */
export function deletedVaultResponse({ store, method, segments, origin, apiVersion }) {
  const lowered = segments.map(segment => segment.toLowerCase());
  if (lowered[0] !== 'subscriptions' || lowered[2] !== 'providers' || lowered[3] !== 'microsoft.keyvault') return null;
  const subscriptionId = segments[1];
  if (segments.length === 5 && lowered[4] === 'deletedvaults' && method === 'GET') {
    store.expireDeleted(store.deletedVaults);
    return { status: 200, body: { value: [...store.deletedVaults.values()].filter(record => sameSubscription(record, subscriptionId)) } };
  }
  // Managed HSMs are not emulated, so none is ever soft-deleted. The Azure CLI lists both kinds together.
  if (segments.length === 5 && lowered[4] === 'deletedmanagedhsms' && method === 'GET') return { status: 200, body: { value: [] } };
  if (lowered[4] !== 'locations' || !segments[5]) return null;
  // The purge is complete when the 202 is sent, so the first poll already reports the final state.
  if (segments.length === 8 && lowered[6] === 'operationresults' && method === 'GET') {
    const at = withoutMillis(new Date()).replace('T', ' ');
    return { status: 200, body: { createdDateTime: at, lastActionDateTime: at, status: 'Succeeded' } };
  }
  if (lowered[6] !== 'deletedvaults' || !segments[7]) return null;
  store.expireDeleted(store.deletedVaults, lowered[7]);
  const record = store.deletedVaults.get(lowered[7]);
  const found = record && sameSubscription(record, subscriptionId) && record.properties.location.toLowerCase() === lowered[5];
  if (segments.length === 8 && method === 'GET') return found ? { status: 200, body: record } : notFound(segments[7]);
  if (segments.length === 9 && lowered[8] === 'purge' && method === 'POST') {
    if (!found) return notFound(segments[7]);
    if (record.properties.purgeProtectionEnabled) {
      return { status: 405, body: { error: { code: 'MethodNotAllowed', message: 'Operation DeletedVaultPurge is not allowed as purge protection is enabled.' } } };
    }
    store.deletedVaults.delete(lowered[7]);
    const location = `${origin}/subscriptions/${subscriptionId}/providers/Microsoft.KeyVault/locations/${segments[5]}/operationResults/${randomUUID()}?api-version=${apiVersion}`;
    return { status: 202, headers: { location, 'retry-after': '0' } };
  }
  return null;
}

const policyKey = policy => [policy.tenantId, policy.objectId, policy.applicationId ?? ''].map(value => String(value).toLowerCase()).join('|');
const categories = ['keys', 'secrets', 'certificates', 'storage'];

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validPermissions = permissions => permissions == null || (plain(permissions) && categories.every(category => permissions[category] == null
  || (Array.isArray(permissions[category]) && permissions[category].every(item => typeof item === 'string'))));

function mergedPermissions(current, change, combine) {
  current ??= {};
  change ??= {};
  const result = {};
  for (const category of categories) {
    if (current[category] === undefined && change[category] === undefined) continue;
    const values = combine(current[category] ?? [], change[category] ?? []);
    if (values.length || current[category] !== undefined) result[category] = values;
  }
  return result;
}

/**
 * Access policies after `PUT vaults/{name}/accessPolicies/{add|replace|remove}`, or null for an unknown operation or malformed changes.
 * add unions permissions per identity, replace swaps the identity's entry, and remove drops the listed permissions
 * (or the whole entry when none are listed) and any entry left without permissions.
 */
export function updatedAccessPolicies(existing = [], operation, changes = []) {
  const kind = String(operation).toLowerCase();
  if (!['add', 'replace', 'remove'].includes(kind)) return null;
  if (!Array.isArray(changes) || !changes.every(change => plain(change) && validPermissions(change.permissions))) return null;
  const policies = existing.map(policy => ({ ...policy }));
  for (const change of changes) {
    const index = policies.findIndex(policy => policyKey(policy) === policyKey(change));
    if (kind === 'replace' || (kind === 'add' && index < 0)) {
      if (index < 0) policies.push(change); else policies[index] = change;
    } else if (kind === 'add') {
      const has = (list, value) => list.some(item => item.toLowerCase() === value.toLowerCase());
      policies[index] = { ...policies[index], permissions: mergedPermissions(policies[index].permissions, change.permissions,
        (current, added) => [...current, ...added.filter(value => !has(current, value))]) };
    } else if (index >= 0) {
      const listed = categories.some(category => change.permissions?.[category]?.length);
      const permissions = listed ? mergedPermissions(policies[index].permissions, change.permissions,
        (current, removed) => current.filter(value => !removed.some(item => item.toLowerCase() === value.toLowerCase()))) : {};
      if (categories.some(category => permissions[category]?.length)) policies[index] = { ...policies[index], permissions };
      else policies.splice(index, 1);
    }
  }
  return policies;
}

export const accessPoliciesOperationNotPermitted = {
  status: 400,
  body: { error: { code: 'BadRequest', message: 'Access policies operation not permitted. Allowed operations are "add", "replace", and "remove".' } },
};

export const accessPoliciesNotReadable = {
  status: 404,
  body: { error: { code: 'ResourceNotFound', message: 'The specified resource does not exist. Follow this link for more information: https://go.microsoft.com/fwlink/?linkid=2147446' } },
};

export function isVaultNameCheck(parts) {
  return parts.length === 5 && parts[0].toLowerCase() === 'subscriptions' && parts[2].toLowerCase() === 'providers'
    && parts[3].toLowerCase() === 'microsoft.keyvault' && ['checknameavailability', 'checkmhsmnameavailability'].includes(parts[4].toLowerCase());
}

export const validVaultName = name => typeof name === 'string'
  && /^[A-Za-z][A-Za-z0-9-]{1,22}[A-Za-z0-9]$/.test(name) && !name.includes('--');

// The HSM operation selects its own namespace regardless of the supplied type.
export function vaultNameTakenMessage(name) {
  return "The vault name '" + name + "' is already in use. Vault names are globally unique so it is possible that the name is already taken. "
    + 'If you are sure that the vault name was not taken then it is possible that a vault with the same name was recently deleted but not purged after being placed in a recoverable state. '
    + 'If the vault is in a recoverable state then the vault will need to be purged before reusing the name. '
    + 'For more information about VaultAlreadyExists, soft delete and purging a vault follow this link https://go.microsoft.com/fwlink/?linkid=2147740.';
}

export function vaultNameAvailability(store, body, hsm) {
  const { name, type } = body ?? {};
  const error = (code, message) => ({ status: 400, body: { error: { code, message } } });
  if (name == null || (!hsm && type == null)) {
    return error('ParameterNotSpecified', name == null ? 'A name is required.' : 'A resource type is required.');
  }
  if (!hsm && (typeof type !== 'string' || type.toLowerCase() !== vaultType)) {
    return error('InvalidParameter', 'The resource type must be Microsoft.KeyVault/vaults.');
  }
  const unavailable = (reason, message) => ({ status: 200, body: { nameAvailable: false, reason, message } });
  if (!validVaultName(name)) return unavailable('Invalid', 'The name does not meet the Key Vault naming rules.');
  const target = hsm ? 'microsoft.keyvault/managedhsms' : vaultType;
  const key = name.toLowerCase();
  const taken = () => unavailable('AlreadyExists', hsm ? 'The name is in use.' : vaultNameTakenMessage(name));
  if (!hsm) store.expireDeleted(store.deletedVaults, key);
  if (!hsm && store.deletedVaults.has(key)) return taken();
  for (const resource of store.resources.values()) {
    if (resource.type.toLowerCase() === target && resource.name.toLowerCase() === key) return taken();
  }
  return { status: 200, body: { nameAvailable: true } };
}

const childReadVersions = new Set(['2023-07-01', '2024-11-01', '2025-05-01', '2026-02-01', '2026-05-15']);

// Private Link identifies the missing vault itself. Keys identify a missing parent instead.
export function missingVaultForRead(store, route, apiVersion) {
  if (!childReadVersions.has(apiVersion)) return null;
  const [kind, name, child, , extra] = route.typePath.split('/');
  if (!name || !child || extra !== undefined || !/^(vaults|managedHSMs)$/i.test(kind)) return null;
  const keyRead = kind.toLowerCase() === 'managedhsms' && child.toLowerCase() === 'keys';
  if (!keyRead && !/^(privateEndpointConnections|privateLinkResources)$/i.test(child)) return null;
  const { subscriptionId, resourceGroupName } = route;
  if (!store.getResourceGroup(subscriptionId, resourceGroupName)) {
    return { code: 'ResourceGroupNotFound', message: `Resource group '${resourceGroupName}' could not be found.` };
  }
  const typePath = `${kind}/${name}`;
  if (store.hasResource({ ...route, typePath })) return null;
  if (keyRead) return { code: 'ParentResourceNotFound', message: `The parent resource for ${route.typePath} was not found.` };
  return { code: 'ResourceNotFound', message: `The Resource 'Microsoft.KeyVault/${typePath}' under resource group '${resourceGroupName}' was not found.` };
}
