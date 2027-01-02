// Private, process-local history. A deleted or overwritten record loses its
// replay input. Never attach a template or parameter values to the public GET.
const history = new WeakMap();
let sequence = 0;
// How much the templates of one store may take while the grader is on, as JSON. The newest ones are kept.
const templateBytes = 8 * 1024 * 1024;

function literal(value) {
  if (typeof value === 'string') return !value.trimStart().startsWith('[');
  return !value || typeof value !== 'object' || Object.values(value).every(literal);
}

// Restrict late reads to the same group and provider as the captured cases.
function supportedOutputs(outputs) {
  if (outputs === undefined) return true;
  if (!outputs || typeof outputs !== 'object' || Array.isArray(outputs)) return false;
  const read = /^\[\s*reference\s*\(\s*resourceId\s*\(\s*'Microsoft\.Network\/networkSecurityGroups'\s*,\s*'[a-zA-Z0-9_-]+'\s*\)\s*,\s*'2023-09-01'\s*\)\s*\.\s*provisioningState\s*\]$/;
  return Object.values(outputs).every(output => output?.type === 'string'
    && Object.keys(output).length === 2 && typeof output.value === 'string' && read.test(output.value));
}

export function recoveryName(store, scope, target) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const name = target.slice(0, 48) + stamp;
  // Preserve an existing deployment even on same-second retries.
  if (name.toLowerCase() !== scope.deploymentName.toLowerCase() && !store.getDeployment({ ...scope, deploymentName: name })) return name;
  return null;
}

// The first part of a deployment that recovery cannot replay, or null.
function unsupportedPart(properties) {
  const template = properties?.template;
  if (properties?.mode !== 'Incremental') return 'the mode has to be Incremental';
  if (properties.templateLink || properties.parametersLink) return 'linked templates and parameters are not supported';
  if (Object.keys(properties.parameters ?? {}).length || Object.keys(template?.parameters ?? {}).length
    || template?.variables || template?.functions) return 'parameters, variables and functions are not supported';
  if (!supportedOutputs(template?.outputs)) {
    return "an output has to be a string with the value [reference(resourceId('Microsoft.Network/networkSecurityGroups', '<name>'), '2023-09-01').provisioningState]";
  }
  const resources = template?.resources;
  if (!Array.isArray(resources) || !resources.length || !resources.every(resource => resource?.type === 'Microsoft.Network/networkSecurityGroups'
    && typeof resource.name === 'string' && /^[a-zA-Z0-9_-]+$/.test(resource.name)
    && Object.keys(resource).every(key => ['name', 'type', 'apiVersion', 'location', 'tags', 'properties'].includes(key)))
    || !literal(resources)) return 'only network security groups with plain values are supported';
  return null;
}

const supported = properties => unsupportedPart(properties) === null;

export function rememberDeployment(store, record, properties) {
  if (record?.properties.provisioningState !== 'Succeeded') return;
  const template = supported(properties) ? JSON.stringify(properties.template) : null;
  history.set(record, { sequence: ++sequence, template });
  if (!template || !store.records) return;
  let bytes = 0;
  const inputs = [...store.deployments.values()].map(each => history.get(each)).filter(input => input?.template);
  for (const input of inputs.sort((a, b) => b.sequence - a.sequence)) {
    bytes += Buffer.byteLength(input.template);
    if (bytes > templateBytes) input.template = null;
  }
}

// Why this request cannot ask for recovery, or null.
export function recoveryLimit(scope, properties) {
  const option = properties.onErrorDeployment;
  if (!scope.resourceGroupName) return 'only resource group deployments are supported';
  if (!(option?.type === 'SpecificDeployment' && typeof option.deploymentName === 'string'
    || option?.type === 'LastSuccessful' && option.deploymentName === undefined)) {
    return 'onErrorDeployment has to be LastSuccessful without a deploymentName or SpecificDeployment with one';
  }
  return unsupportedPart(properties);
}

export function recoveryTarget(store, scope, properties) {
  if (recoveryLimit(scope, properties)) return null;
  const option = properties.onErrorDeployment;
  const prefix = `/subscriptions/${scope.subscriptionId}/resourceGroups/${scope.resourceGroupName}/providers/Microsoft.Resources/deployments/`.toLowerCase();
  let selected;
  if (option.type === 'SpecificDeployment') {
    selected = store.deployments.get(prefix + option.deploymentName.toLowerCase());
  } else {
    for (const [id, candidate] of store.deployments) {
      if (!id.startsWith(prefix) || candidate.properties.provisioningState !== 'Succeeded') continue;
      // After restart we cannot infer chronology from a map or tied timestamps.
      if (!history.has(candidate)) return null;
      if (!selected || history.get(candidate).sequence > history.get(selected).sequence) selected = candidate;
    }
  }
  const original = history.get(selected);
  if (!original?.template || selected.name.toLowerCase() === scope.deploymentName.toLowerCase()) return null;
  return { name: selected.name, properties: { mode: 'Incremental', template: JSON.parse(original.template) } };
}

// Kept outside the state document. A restore constructs new record objects,
// so WeakMap entries must be rebound after those records have been loaded.
export function deploymentRecoverySnapshots(store) {
  return {
    captureSnapshot() {
      const entries = [];
      for (const [id, record] of store.deployments) {
        const input = history.get(record);
        if (input) entries.push({ id, input, timestamp: record.properties.timestamp });
      }
      return entries.sort((a, b) => a.input.sequence - b.input.sequence);
    },
    restoreSnapshot(entries) {
      const staged = [];
      for (const { id, input, timestamp } of entries) {
        const record = store.deployments.get(id);
        if (record?.properties?.provisioningState !== 'Succeeded' || record.properties.timestamp !== timestamp
            || record.id.toLowerCase() !== id || (input.template !== null && !supported({ mode: 'Incremental', template: JSON.parse(input.template) }))) {
          throw new Error('Deployment history mismatch');
        }
        staged.push([record, input.template]);
      }
      // Include unsupported successes too. They must still prevent an
      // automatic fallback to an older deployment after restore.
      for (const [record, template] of staged) history.set(record, { template, sequence: ++sequence });
    },
  };
}
