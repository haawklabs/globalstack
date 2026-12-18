// Private, process-local history. A deleted or overwritten record loses its
// replay input. Never attach a template or parameter values to the public GET.
const history = new WeakMap();
let sequence = 0;

function literal(value) {
  if (typeof value === 'string') return !value.trimStart().startsWith('[');
  return !value || typeof value !== 'object' || Object.values(value).every(literal);
}

function supported(properties) {
  const template = properties?.template;
  return properties?.mode === 'Incremental' && !properties.templateLink && !properties.parametersLink
    && !Object.keys(properties.parameters ?? {}).length && !Object.keys(template?.parameters ?? {}).length
    && !template?.outputs && !template?.variables && !template?.functions
    && Array.isArray(template?.resources) && template.resources.length > 0
    && template.resources.every(resource => resource?.type === 'Microsoft.Network/networkSecurityGroups'
      && typeof resource.name === 'string' && /^[a-zA-Z0-9_-]+$/.test(resource.name)
      && Object.keys(resource).every(key => ['name', 'type', 'apiVersion', 'location', 'tags', 'properties'].includes(key)))
    && literal(template.resources);
}

export function rememberDeployment(record, properties) {
  if (record?.properties.provisioningState !== 'Succeeded') return;
  const template = supported(properties) ? structuredClone(properties.template) : null;
  history.set(record, { sequence: ++sequence, template });
}

export function recoveryTarget(store, scope, properties) {
  const option = properties.onErrorDeployment;
  if (!scope.resourceGroupName || !supported(properties) || !option) return null;
  const prefix = `/subscriptions/${scope.subscriptionId}/resourceGroups/${scope.resourceGroupName}/providers/Microsoft.Resources/deployments/`.toLowerCase();
  let selected;
  if (option.type === 'SpecificDeployment' && typeof option.deploymentName === 'string') {
    selected = store.deployments.get(prefix + option.deploymentName.toLowerCase());
  } else if (option.type === 'LastSuccessful' && option.deploymentName === undefined) {
    for (const [id, candidate] of store.deployments) {
      if (!id.startsWith(prefix) || candidate.properties.provisioningState !== 'Succeeded') continue;
      // After restart we cannot infer chronology from a map or tied timestamps.
      if (!history.has(candidate)) return null;
      if (!selected || history.get(candidate).sequence > history.get(selected).sequence) selected = candidate;
    }
  }
  const original = history.get(selected);
  if (!original?.template || selected.name.toLowerCase() === scope.deploymentName.toLowerCase()) return null;
  return { name: selected.name, properties: { mode: 'Incremental', template: structuredClone(original.template) } };
}
