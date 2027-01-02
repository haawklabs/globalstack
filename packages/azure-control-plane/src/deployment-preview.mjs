import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { changedPreviewSiteLogSecrets, readablePreviewResource, withoutGeneratedValues } from './arm-response.mjs';
import { isTemplateLimit } from './arm-expression-meter.mjs';
import { storedId } from './server-support.mjs';

const limit = 256 * 1024;
const unsupportedCode = 'GlobalStackWhatIfNotImplemented';
const retainedLimit = 8 * 1024 * 1024;
const errorReply = (status, code, message) => ({ status, body: { error: { code, message } } });
export const previewRefusal = message => errorReply(501, unsupportedCode, message);
export const privateSiteConfigMessage = 'App Service configuration that can hold credentials cannot be shown. Deploy to a separate local instance.';
export const isPrivateSiteConfig = id => typeof id === 'string'
  && /^(?:\/subscriptions\/[^/]+(?:\/resourceGroups\/[^/]+)?)\/providers\/Microsoft\.Web\/sites\/[^/]+(?:\/slots\/[^/]+)?\/config\/(?:appsettings|connectionstrings|azurestorageaccounts|logs)$/i.test(id);
const sizeError = new Error('Preview exceeds 256 KiB. Use ResourceIdOnly or a smaller template.');

const transient = /^(provisioningState|etag|resourceGuid)$/i;
const timedResource = /^Microsoft\.(App|DataMigration|EventGrid|EventHub|Synapse)\//;
const stampedChildren = new Map([
  ['microsoft.network/networksecuritygroups', ['securityRules', 'defaultSecurityRules']],
  ['microsoft.network/routetables', ['routes']],
  ['microsoft.network/serviceendpointpolicies', ['serviceEndpointPolicyDefinitions']],
  ['microsoft.network/loadbalancers', ['backendAddressPools', 'loadBalancingRules']],
  ['microsoft.network/virtualnetworks', ['subnets']],
  ['microsoft.network/virtualnetworkgateways', ['ipConfigurations']],
]);
const withoutTransient = (object, fields) => Object.fromEntries(Object.entries(object ?? {}).filter(([key]) => !fields.test(key)));
const project = (value, existing) => {
  const { globalstack, systemData, etag, properties, ...fields } = readablePreviewResource(withoutGeneratedValues(value, existing));
  const configuration = withoutTransient(properties, timedResource.test(value.type)
    ? /^(provisioningState|etag|resourceGuid|createdAt|updatedAt)$/i : transient);
  for (const key of stampedChildren.get(value.type.toLowerCase()) ?? []) {
    if (Array.isArray(configuration[key])) configuration[key] = configuration[key].map(({ etag, globalstack, properties, ...child }) =>
      ({ ...child, properties: withoutTransient(properties, transient) }));
  }
  return JSON.parse(JSON.stringify({ ...fields, properties: properties == null ? properties : configuration }));
};

// Count the indented JSON without constructing it.
function charge(value, depth, spend) {
  if (!value || typeof value !== 'object') {
    if (typeof value !== 'string') spend(Buffer.byteLength(JSON.stringify(value)));
    else {
      spend(2 + Buffer.byteLength(value));
      for (const [character] of value.matchAll(/["\\\u0000-\u001f\ud800-\udfff]/gu)) {
        spend(character.charCodeAt(0) >= 0xd800 ? 3 : '\b\t\n\f\r"\\'.includes(character) ? 1 : 5);
      }
    }
    return;
  }
  spend(2);
  const array = Array.isArray(value);
  let count = 0;
  for (const key of Object.keys(value)) {
    if (value[key] === undefined && !array) continue;
    spend(1 + 2 * (depth + 1) + (count++ ? 1 : 0));
    if (!array) {
      charge(key, depth + 1, spend);
      spend(2);
    }
    charge(value[key] ?? null, depth + 1, spend);
  }
  if (count) spend(1 + 2 * depth);
}

function delta(before, after, emit, path = '') {
  if (before && after && typeof before === 'object' && typeof after === 'object'
    && !Array.isArray(before) && !Array.isArray(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const next = /^[\w-]+$/.test(key) ? (path ? path + '.' : '') + key : path + '[' + JSON.stringify(key) + ']';
      delta(Object.hasOwn(before, key) ? before[key] : undefined, Object.hasOwn(after, key) ? after[key] : undefined, emit, next);
    }
  } else if (!isDeepStrictEqual(before, after)) {
    emit({ path, propertyChangeType: before === undefined ? 'Create' : after === undefined ? 'Delete' : 'Modify', before, after });
  }
}

async function plan(key, correlationId, scope, body, execute, caller, headers) {
  const props = body?.properties;
  const format = props?.whatIfSettings?.resultFormat ?? 'FullResourcePayloads';
  const idsOnly = format === 'ResourceIdOnly';
  if (!idsOnly && format !== 'FullResourcePayloads') return previewRefusal('Use FullResourcePayloads or ResourceIdOnly for what-if.');
  if (String(props?.mode ?? 'Incremental').toLowerCase() !== 'incremental') return previewRefusal('Use Incremental mode for local what-if.');
  if (props?.onErrorDeployment) return previewRefusal('Remove onErrorDeployment to preview the template.');
  if (props?.templateLink || props?.parametersLink) return previewRefusal('Put the template and its parameters inline for what-if.');
  const { fork, before: original, versions, readBefore, readAfter, answer } = execute(scope, body, caller, headers);
  const outcome = answer.body?.properties;
  if (outcome?.provisioningState !== 'Succeeded') return answer;
  const changes = [], targets = new Map();
  const prefix = key + '/providers/';
  // Reserve the envelope and the closing line of a nonempty changes array.
  let bytes = Buffer.byteLength(successPayload(correlationId, [])) + 5;
  const spend = size => {
    bytes += size;
    if (bytes > limit) throw sizeError;
  };
  function add(change) {
    const modified = change.changeType === 'Modify';
    spend(7 + (changes.length ? 1 : 0));
    if (modified) change.delta = [];
    charge(change, 3, spend);
    if (!modified) return changes.push(change);
    spend(9);
    delta(change.before, change.after, entry => {
      spend(11 + (change.delta.length ? 1 : 0));
      charge(entry, 5, spend);
      change.delta.push(entry);
    });
    changes.push(change);
  }
  for (const { id } of outcome.outputResources ?? []) {
    const key = storedId(id).toLowerCase();
    if (!key.startsWith(prefix)) return previewRefusal('Preview a template with readable resources in this group.');
    targets.set(key, id);
  }
  for (const inventory of [original?.resources, fork.resources]) {
    for (const key of inventory?.groupKeys?.(prefix) ?? inventory?.keys() ?? []) {
      if (key.startsWith(prefix) && !targets.has(key)) targets.set(key, null);
    }
  }
  const result = (reply, key) => reply?.status === 200 && reply.body?.id?.toLowerCase() === key ? reply.body : null;
  for (const [key, declaredId] of targets) {
    const explicit = declaredId !== null;
    const oldRecord = original?.resources.get(key) ?? original?.managementLocks.get(key);
    const newRecord = fork.resources.get(key) ?? fork.managementLocks.get(key);
    const changedRecord = !isDeepStrictEqual(oldRecord, newRecord);
    if (idsOnly && !explicit && !changedRecord) continue;
    const version = versions?.get(key) ?? newRecord?.apiVersion ?? oldRecord?.apiVersion;
    const resourceId = newRecord?.id ?? oldRecord?.id ?? declaredId;
    if (isPrivateSiteConfig(key)) {
      if (explicit || changedRecord) return previewRefusal(privateSiteConfigMessage);
      add({ resourceId, changeType: 'Ignore' });
      continue;
    }
    if (!explicit && !version && !changedRecord) {
      add({ resourceId, changeType: 'Ignore' });
      continue;
    }
    const id = declaredId ?? oldRecord?.id ?? resourceId;
    const existingReply = await readBefore(id, version), currentReply = await readAfter(id, version);
    const existing = result(existingReply, key), current = result(currentReply, key);
    if ((explicit && !current) || ((explicit || changedRecord) && !existing
      && (oldRecord || (existingReply && existingReply.status !== 404)))
      || (!current && ((changedRecord && newRecord) || ((changedRecord || existing) && currentReply?.status !== 404)))) {
      return previewRefusal('A changed resource could not be read. Deploy to a separate local instance.');
    }
    if (!idsOnly && existing && current && changedPreviewSiteLogSecrets(existing, current)) {
      return previewRefusal(privateSiteConfigMessage);
    }
    const before = existing && !idsOnly ? project(existing, existing) : undefined;
    const after = current && !idsOnly ? project(current, existing ?? undefined) : undefined;
    if (existing && !current) add({ resourceId: existing.id, changeType: 'Delete', ...(!idsOnly && { before }) });
    else if (idsOnly) add({ resourceId: current.id, changeType: existing ? 'Deploy' : 'Create' });
    else if (!existing && current) add({ resourceId: current.id, changeType: 'Create', after });
    else if (existing) {
      const changeType = isDeepStrictEqual(before, after) ? 'NoChange' : 'Modify';
      add(explicit || changeType === 'Modify'
        ? { resourceId: current.id, changeType, before, after } : { resourceId, changeType: 'Ignore' });
    } else add({ resourceId, changeType: 'Ignore' });
  }
  const payload = successPayload(correlationId, changes);
  if (Buffer.byteLength(payload) > limit) throw sizeError;
  return payload;
}

const successPayload = (correlationId, changes) =>
  JSON.stringify({ status: 'Succeeded', properties: { changes, correlationId } }, null, 2);
const capacity = () => errorReply(429, unsupportedCode, 'Preview capacity reached. Retry later.');
const groupMissing = () => errorReply(404, 'ResourceGroupNotFound', 'Resource group not found.');

export function deploymentPreviews(store, execute) {
  const results = new Map(), waiting = [];
  let retained = 0, running = false;
  const groupKey = scope => `/subscriptions/${scope.subscriptionId}/resourceGroups/${scope.resourceGroupName}`.toLowerCase();
  async function run(key, lifetime, scope, body, caller, headers) {
    const now = store.clock.now();
    for (const [id, entry] of results) {
      if (entry.expires > now) continue;
      retained -= entry.bytes;
      results.delete(id);
    }
    if (results.size >= 1024 || retained >= retainedLimit) return capacity();
    const id = randomUUID();
    let answer;
    try {
      answer = await plan(key, id, scope, body, execute, caller, headers);
    } catch (error) {
      if (isTemplateLimit(error)) return errorReply(400, 'InvalidTemplate', error.message);
      answer = previewRefusal(error === sizeError || error.code === unsupportedCode ? error.message
        : 'The deployment could not be previewed. Check the template with deployment validate.');
    }
    const status = typeof answer === 'string' ? 'Succeeded' : 'Failed';
    let payload = answer;
    if (status === 'Failed') {
      const deploymentError = answer.body?.properties?.error ?? answer.body?.error;
      const failure = deploymentError?.code === 'DeploymentFailed' ? deploymentError.details?.[0] ?? deploymentError : deploymentError;
      const code = /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(failure?.code ?? '') ? failure.code : 'DeploymentFailed';
      payload = JSON.stringify({ status, error: { code, message: code === unsupportedCode ? failure.message
        : `Deployment preview failed (${code}). Check the template with deployment validate.` } }, null, 2);
    }
    const bytes = Buffer.byteLength(payload);
    if (retained + bytes > retainedLimit) return capacity();
    retained += bytes;
    results.set(id, { lifetime, principal: caller?.principal, deployment: scope.deploymentName.toLowerCase(),
      result: { status, payload }, bytes, expires: store.clock.now() + 300000 });
    return { status: 202, id };
  }
  return {
    async start(scope, body, caller, headers) {
      const key = groupKey(scope), lifetime = store.groupLifetime(key);
      if (!lifetime) return groupMissing();
      let deadline = Infinity;
      if (running) {
        // The request parser caps each queued body at 8 MiB.
        if (waiting.length === 2) return capacity();
        deadline = performance.now() + 5000;
        const admitted = await new Promise(resolve => {
          const admit = () => { clearTimeout(timer); resolve(true); };
          const timer = setTimeout(() => {
            waiting.splice(waiting.indexOf(admit), 1);
            resolve(false);
          }, 5000);
          waiting.push(admit);
        });
        if (!admitted) return capacity();
      }
      running = true;
      try {
        if (performance.now() >= deadline) return capacity();
        if (lifetime !== store.groupLifetime(key)) return groupMissing();
        return await run(key, lifetime, scope, body, caller, headers);
      } finally {
        const next = waiting.shift();
        if (next) next();
        else running = false;
      }
    },
    read(scope, id, caller) {
      const entry = results.get(id);
      if (!entry || entry.expires <= store.clock.now() || entry.principal !== caller?.principal || entry.deployment !== scope.deploymentName.toLowerCase()) return null;
      if (entry.lifetime !== store.groupLifetime(groupKey(scope))) return null;
      return entry.result;
    },
  };
}
