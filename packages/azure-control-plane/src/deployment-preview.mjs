import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createArmResponseReplacer, readableResource, resourceResponse } from './arm-response.mjs';

const limit = 256 * 1024;
const unsupportedCode = 'GlobalStackWhatIfNotImplemented';
export const previewRefusal = message => ({ status: 501, body: { error: { code: unsupportedCode, message } } });

const transient = /^(provisioningState|etag|createdTime|changedTime|createdAt|updatedAt|lastModifiedTime|timestamp|resourceGuid)$/i;
const withoutTransient = (object, fields) => Object.fromEntries(Object.entries(object ?? {}).filter(([key]) => !fields.test(key)));
const project = (value, endpoints) => {
  const { globalstack, systemData, etag, properties, ...fields } = resourceResponse(readableResource(value));
  const clean = value.type === 'Microsoft.Insights/components'
    ? withoutTransient(fields, /^(instrumentationKey|connectionString)$/i) : fields;
  const configuration = withoutTransient(properties, transient);
  if (value.type === 'Microsoft.Insights/privateLinkScopes') delete configuration.scopeId;
  if (value.type === 'Microsoft.ManagedIdentity/userAssignedIdentities') {
    delete configuration.principalId;
    delete configuration.clientId;
  }
  if (value.type === 'Microsoft.Sql/servers/databases') delete configuration.databaseId;
  if (value.type === 'Microsoft.Compute/disks') {
    delete configuration.uniqueId;
    delete configuration.timeCreated;
  }
  if (value.type === 'Microsoft.Insights/components') {
    for (const key of Object.keys(configuration)) if (/^(instrumentationKey|connectionString)$/i.test(key)) delete configuration[key];
  }
  const arm = createArmResponseReplacer(endpoints);
  return JSON.parse(JSON.stringify({ ...clean, properties: properties == null ? properties : configuration }, function (key, item) {
    // Several network providers return fresh etags on inline child resources.
    if (typeof this.id === 'string' && typeof this.type === 'string') {
      if (/^etag$/i.test(key)) return undefined;
      if (key === 'properties' && item) return arm(key, withoutTransient(item, transient));
    }
    return arm(key, item);
  }));
};

function delta(before, after, path = '', changes = []) {
  if (before && after && typeof before === 'object' && typeof after === 'object'
    && !Array.isArray(before) && !Array.isArray(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const next = /^[\w-]+$/.test(key) ? (path ? path + '.' : '') + key : path + '[' + JSON.stringify(key) + ']';
      delta(Object.hasOwn(before, key) ? before[key] : undefined, Object.hasOwn(after, key) ? after[key] : undefined, next, changes);
    }
  } else if (!isDeepStrictEqual(before, after)) {
    changes.push({ path, propertyChangeType: before === undefined ? 'Create' : after === undefined ? 'Delete' : 'Modify', before, after });
  }
  return changes;
}

function plan(store, group, scope, body, execute, caller, endpoints) {
  const props = body?.properties;
  const format = props?.whatIfSettings?.resultFormat ?? 'FullResourcePayloads';
  const idsOnly = format === 'ResourceIdOnly';
  if (!idsOnly && format !== 'FullResourcePayloads') return previewRefusal('Use FullResourcePayloads or ResourceIdOnly for what-if.');
  if (String(props?.mode ?? 'Incremental').toLowerCase() !== 'incremental') return previewRefusal('Use Incremental mode for local what-if.');
  if (props?.onErrorDeployment) return previewRefusal('Remove onErrorDeployment to preview the template.');
  if (props?.templateLink || props?.parametersLink) return previewRefusal('Put the template and its parameters inline for what-if.');
  const { readBefore, readAfter, answer } = execute(scope, body, caller);
  const outcome = answer.body?.properties;
  if (outcome?.provisioningState !== 'Succeeded') return answer;
  const changes = [], seen = new Set();
  const prefix = group.id.toLowerCase() + '/providers/';
  const liveView = store.linked();
  let bytes = 0;
  function add(change) {
    bytes += Buffer.byteLength(JSON.stringify(change)) + 1;
    if (bytes > limit - 256) throw Object.assign(new Error(), { previewSize: true });
    changes.push(change);
  }
  for (const { id } of outcome.outputResources ?? []) {
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const current = readAfter(id);
    if (!key.startsWith(prefix) || !current) {
      return previewRefusal('A deployment target has no readable resource in this group. Preview a template with readable group resources.');
    }
    const existing = readBefore(id, liveView);
    const resourceId = current.id;
    if (idsOnly) add({ resourceId, changeType: existing ? 'Deploy' : 'Create' });
    else {
      const after = project(current, endpoints);
      const before = existing && project(existing, endpoints);
      if (before && before.id.toLowerCase() === after.id.toLowerCase()) after.id = before.id;
      const differences = before && delta(before, after);
      if (!before) add({ resourceId, changeType: 'Create', after });
      else if (differences.length) add({ resourceId, changeType: 'Modify', before, after, delta: differences });
      else add({ resourceId, changeType: 'NoChange', before, after });
    }
  }
  if (!idsOnly) for (const [key, resource] of store.resources) {
    if (key.startsWith(prefix) && !seen.has(key)) add({ resourceId: resource.id, changeType: 'Ignore' });
  }
  return { changes };
}

export function deploymentPreviews(store, execute) {
  const results = new Map();
  const groupKey = scope => `/subscriptions/${scope.subscriptionId}/resourceGroups/${scope.resourceGroupName}`.toLowerCase();
  return {
    start(scope, body, caller, endpoints) {
      const group = store.resourceGroups.get(groupKey(scope));
      if (!group) return { status: 404, body: { error: { code: 'ResourceGroupNotFound', message: 'Resource group not found.' } } };
      const now = store.clock.now();
      for (const [id, entry] of results) if (entry.expires <= now) results.delete(id);
      if (results.size >= 128) return { status: 429, body: { error: { code: unsupportedCode, message: 'Preview capacity reached. Retry after existing results expire.' } } };
      let answer;
      try { answer = plan(store, group, scope, body, execute, caller, endpoints); }
      catch (error) {
        answer = previewRefusal(error.previewSize ? 'Preview exceeds 256 KiB. Use ResourceIdOnly or a smaller template.'
          : error.code === unsupportedCode ? error.message : 'The deployment could not be previewed. Check the template with deployment validate.');
      }
      const deploymentError = answer.body?.properties?.error ?? answer.body?.error;
      const failure = deploymentError?.code === 'DeploymentFailed' ? deploymentError.details?.[0] ?? deploymentError : deploymentError;
      const code = /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(failure?.code ?? '') ? failure.code : 'DeploymentFailed';
      const id = randomUUID();
      const result = answer.changes ? { status: 'Succeeded', properties: { changes: answer.changes, correlationId: id } }
        : { status: 'Failed', error: { code, message: code === unsupportedCode ? failure.message
          : `Deployment preview failed (${code}). Check the template with deployment validate.` } };
      results.set(id, { group: new WeakRef(group), principal: caller?.principal, deployment: scope.deploymentName.toLowerCase(), result, expires: now + 300000 });
      return { status: 202, id };
    },
    read(scope, id, caller) {
      const entry = results.get(id);
      if (!entry || entry.expires <= store.clock.now() || entry.principal !== caller?.principal || entry.deployment !== scope.deploymentName.toLowerCase()) return null;
      const group = entry.group.deref();
      if (!group || group !== store.resourceGroups.get(groupKey(scope))) return null;
      return entry.result;
    },
  };
}
