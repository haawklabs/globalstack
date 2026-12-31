import { randomUUID } from 'node:crypto';
import { validateDeployment } from './deployment-validation.mjs';

const supported = new Set(['microsoft.network/networksecuritygroups', 'microsoft.managedidentity/userassignedidentities']);
const unsupported = { status: 501, body: { error: { code: 'GlobalStackWhatIfNotImplemented',
  message: 'Local what-if supports incremental creation of empty network security groups and user-assigned identities in an empty group.' } } };

export function deploymentPreviews(store, { evaluationMode = false } = {}) {
  const results = new Map();
  const groupKey = scope => `/subscriptions/${scope.subscriptionId}/resourceGroups/${scope.resourceGroupName}`.toLowerCase();
  return {
    start(scope, body, principal) {
      const group = store.resourceGroups.get(groupKey(scope));
      if (!group) return { status: 404, body: { error: { code: 'ResourceGroupNotFound', message: 'Resource group not found.' } } };
      const props = body?.properties;
      const format = props?.whatIfSettings?.resultFormat ?? 'FullResourcePayloads';
      const outside = !Array.isArray(props?.template?.resources) || props.template.resources.some(resource => resource?.scope || resource?.resources
        || typeof resource?.type !== 'string' || !supported.has(resource.type.toLowerCase()))
        || props.mode !== 'Incremental' || !['FullResourcePayloads', 'ResourceIdOnly'].includes(format)
        || store.listResources(scope.subscriptionId, scope.resourceGroupName).length
        || Object.values(props.template?.parameters ?? {}).some(p => /^secure/i.test(p?.type));

      const changes = [];
      const validation = validateDeployment({ evaluationMode, ...scope, body, resourceGroupLocation: group.location,
        onValidatedResource({ id, type, operation }) {
          const { location, tags, properties, ...extra } = operation.body;
          const name = operation.providerRoute.typePath.split('/')[1];
          if (!supported.has(type.toLowerCase()) || operation.providerRoute.scopeId || typeof location !== 'string' || !/^[a-z0-9_-]+$/i.test(name)
            || Object.keys(extra).length || Object.keys(properties ?? {}).length) return;
          const change = { resourceId: id, changeType: 'Create' };
          if (format === 'FullResourcePayloads') {
            change.after = { id, type, name, apiVersion: operation.apiVersion, location, ...(tags ? { tags } : {}) };
          }
          changes.push(change);
        } });
      // An invalid namespace is an error of the template, whatever else it holds.
      if (validation.body.error?.code !== 'InvalidResourceNamespace' && (outside || validation.status === 501)) return unsupported;
      if (validation.status === 200 && changes.length !== validation.body.properties.validatedResources.length) return unsupported;
      const result = validation.status === 200
        ? { status: 'Succeeded', properties: { changes, correlationId: randomUUID() } }
        : { status: 'Failed', error: { code: validation.body.error.code, message: 'Template validation failed.' } };
      const now = Date.now();
      for (const [id, entry] of results) if (entry.expires <= now) results.delete(id);
      if (results.size >= 128 || Buffer.byteLength(JSON.stringify(result)) > 262144) return unsupported;
      const id = randomUUID();
      results.set(id, { group: new WeakRef(group), principal, deployment: scope.deploymentName.toLowerCase(), result, expires: now + 300000 });
      setTimeout(() => results.delete(id), 300000).unref();
      return { status: 202, id };
    },
    read(scope, id, principal) {
      const entry = results.get(id);
      if (!entry || entry.expires <= Date.now() || entry.principal !== principal || entry.deployment !== scope.deploymentName.toLowerCase()) return null;
      const group = entry.group.deref();
      if (!group || group !== store.resourceGroups.get(groupKey(scope))) return null;
      return entry.result;
    },
  };
}
