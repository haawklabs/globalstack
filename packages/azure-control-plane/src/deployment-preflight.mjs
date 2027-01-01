import { acceptsApiVersion, azureResourceType, validateAgainstProviderMetadata } from './provider-metadata.mjs';
import { regionName } from './deployment-validation.mjs';
import { secretDeclarations } from './deployment-evidence.mjs';
import { recoversVault } from './key-vault-management.mjs';
import { lockedOperation } from './management-locks.mjs';
import { capturedPutMissingParent } from './provider-validation.mjs';
import { isRole, isSubscriptionRole, nearestCapabilityParentRoute } from './server-support.mjs';

const checkOf = { RequestDisallowedByPolicy: 'policy', NoRegisteredProviderFound: 'API version', InvalidResourceType: 'API version',
  ResourceGroupNotFound: 'resource group', LocationNotAvailableForResourceType: 'region', InvalidResourceLocation: 'region', ScopeLocked: 'lock' };
// What no local check can tell, whatever the template holds.
const never = [
  ['quota', 'GlobalStack does not know the quota or the free capacity of your subscription.'],
  ['SKU availability', 'Which SKUs Azure offers to your subscription in a region is not known. Only the SKU rules of a resource type are checked.'],
  ['name availability in Azure', 'Names are compared with the resources of this instance, not with those of other Azure customers, and only for storage accounts, key vaults and web apps.'],
  ['policy and access in Azure', 'Only policies, locks and roles that exist in this instance are applied.'],
  ['deployment', 'Errors that appear only while resources are created are not found.'],
];

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Finds the values of the secure parameters of a template and of those nested in it, and the names of these parameters. */
function secureParameters(template, parameters, readSecret) {
  const names = new Set(), values = [];
  // In a template, unlike in the parameters sent with it, such a text is an expression and not the value.
  const literal = value => typeof value !== 'string' || !/^\[(?!\[)/.test(value);
  const visit = (value, given) => {
    if (Array.isArray(value)) return value.forEach(item => visit(item));
    if (!plain(value)) return;
    if (plain(value.parameters) && (Array.isArray(value.resources) || plain(value.resources))) {
      const secret = secretDeclarations(value);
      for (const [name, declaration] of Object.entries(value.parameters)) {
        if (!plain(declaration) || !secret(declaration, { metered: false })) continue;
        names.add(name);
        if (literal(declaration.defaultValue)) values.push(declaration.defaultValue);
        for (const [key, entry] of Object.entries(plain(given) ? given : {})) {
          if (key.toLowerCase() !== name.toLowerCase()) continue;
          if (given === parameters || literal(entry?.value)) values.push(entry?.value);
          if (entry?.reference) values.push(readSecret(entry.reference));
        }
      }
    }
    for (const [key, item] of Object.entries(value)) visit(item, key === 'template' ? value.parameters : undefined);
  };
  visit(template, parameters);
  return { names, values };
}

const hidden = '********';

/** Replaces the secrets in a report. Short texts and single words are replaced only in names: in the fixed words around them, the gap would give them away. */
function withoutSecrets(report, secrets) {
  const anywhere = [], inNames = [];
  const collect = value => {
    if (value !== null && typeof value === 'object') return Object.values(value).forEach(collect);
    if (!['string', 'number'].includes(typeof value) || value === '' || (typeof value === 'number' && value < 1000)) return;
    const text = String(value).toWellFormed(), list = text.length < 8 || /^(?:[a-z_]+\d?|\d{4}-\d\d-\d\d(?:-\w+)?|Microsoft\.[\w/]+)$/i.test(text) ? inNames : anywhere;
    list.push(text, JSON.stringify(text).slice(1, -1), encodeURIComponent(text));
  };
  secrets.forEach(collect);
  if (!anywhere.length && !inNames.length) return report;
  const any = list => list.sort((a, b) => b.length - a.length).map(value => value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|') || '(?!)';
  const everywhere = new RegExp(any(anywhere), 'gi'), word = new RegExp(`${any(inNames.filter(text => text.length > 7))}|(?<![a-z\\d])(?:${any(inNames.filter(text => text.length < 8))})(?![a-z\\d])`, 'gi');
  const name = text => text.replace(word, hidden);
  const clean = text => text.replace(everywhere, hidden).replace(/\/subscriptions\/[^\s'",]+|(?<=\bnamed )\S+|'[^',]*'(?!,)/gi, value => (value.startsWith('/')
    ? value.split('/').map((part, index, parts) => (index % 2 || parts[index - 1] === 'providers' ? part : name(part))).join('/')
    : /^'Microsoft\./i.test(value) ? value : name(value)));
  const cleanItem = item => Object.fromEntries(Object.entries(item).map(([key, value]) => [key, ['resourceId', 'message', 'reason'].includes(key) && value ? clean(value) : key === 'resources' ? value.map(clean) : value]));
  return { ...report, fails: report.fails.map(cleanItem), passes: report.passes.map(cleanItem), notChecked: report.notChecked.map(cleanItem) };
}

/**
 * Says what is known about whether a template would deploy, as { fails, passes, notChecked }, and leaves nothing behind.
 * `request` is { template, parameters, resourceGroup, location }. `validate` answers as the validation route does, `inspect` hands over
 * the operations of the template with the checks a deployment makes before its first write, `checkGroup` gives the error of a
 * resource group write, `readSecret` the value of a Key Vault reference, and `namesTaken` holds the name availability check by resource type.
 */
export function preflightReport({ store, subscriptionId, request, policyAssigned, validate, inspect, checkGroup, readSecret, namesTaken }) {
  const { template, parameters = {}, resourceGroup, location } = request ?? {};
  const fails = [], passes = [], notChecked = [], secure = secureParameters(template, parameters, readSecret);
  const pass = (check, resourceId) => {
    const known = passes.find(item => item.check === check);
    if (known) known.resources.push(resourceId); else passes.push({ check, resources: [resourceId] });
  };
  const skip = (check, reason, resourceId) => notChecked.push({ check, ...(resourceId ? { resourceId } : {}), reason });
  const fail = (check, error, resourceId) => {
    let inner = error;
    while (inner.details?.length === 1) [inner] = inner.details;
    const { code, message } = inner, same = fails.find(item => item.code === code && item.message === message);
    if (same) same.resourceId ??= resourceId;
    else fails.push({ check: checkOf[code] ?? check, ...(resourceId ? { resourceId } : {}), code, message });
  };
  const report = scope => withoutSecrets({ ...scope, fails, passes, notChecked: [...notChecked, ...never.map(([check, reason]) => ({ check, reason }))] }, secure.values);

  const wider = /\/(subscription|managementGroup|tenant)deploymentTemplate\.json/i.exec(template?.$schema)?.[1];
  if (wider && wider.toLowerCase() !== 'subscription') {
    skip('template', `Deployments to a ${wider} scope are not emulated.`);
    return report({ scope: wider });
  }
  if (wider && resourceGroup) {
    fail('template', { code: 'InvalidTemplate', message: 'This is a template for a subscription. Leave out the resource group.' });
    return report({ scope: 'subscription' });
  }
  // Named after no group of this instance, so that the template is not checked against one by accident.
  let standIn = 'globalstack-preflight';
  while (!resourceGroup && store.getResourceGroup(subscriptionId, standIn)) standIn += '-';
  const resourceGroupName = wider ? null : resourceGroup ?? standIn;
  const existing = resourceGroupName && store.getResourceGroup(subscriptionId, resourceGroupName);
  if (resourceGroup && !existing && !location) {
    fail('resource group', { code: 'ResourceGroupNotFound', message: `Resource group '${resourceGroup}' does not exist. Give a location to check the template as if the group was there.` });
    return report({ scope: 'resourceGroup', resourceGroup });
  }
  const region = location ?? existing?.location ?? 'eastus';
  const scope = { scope: wider ? 'subscription' : 'resourceGroup', ...(resourceGroupName ? { resourceGroup: resourceGroupName, resourceGroupExists: Boolean(existing) } : {}), location: region };
  if (resourceGroup) {
    const error = checkGroup(resourceGroup, { location: region });
    if (error) {
      fail('resource group', error.body.error);
      return report(scope);
    }
  }
  if (!resourceGroupName || existing) checkTemplate();
  else {
    // Nothing else runs until the group is gone again: every check here is synchronous.
    const { resourceGroup: added } = store.putResourceGroup(subscriptionId, resourceGroupName, { location: region });
    try { checkTemplate(); } finally { store.resourceGroups.delete(added.id.toLowerCase()); }
  }
  return report(scope);

  function checkTemplate() {
    const route = { subscriptionId, resourceGroupName, deploymentName: 'preflight' };
    const body = () => structuredClone({ ...(resourceGroupName ? {} : { location: region }), properties: { mode: 'Incremental', template, parameters } });
    // Both read the template with the same values of newGuid() and utcNow().
    const generated = new Map(), { status, body: { error } } = validate(route, body(), generated);
    if (status === 501) skip('template and resource definitions', error.message);
    else if (error) {
      const provider = error.code === 'InvalidTemplateDeployment' || Object.hasOwn(checkOf, error.code);
      fail(provider ? 'resource definition' : 'template', error);
      if (provider) skip('resource definition', 'Validation stops at the first resource that fails. Run the check again after the fix.');
    } else passes.push({ check: 'template and resource definitions' });
    const refused = inspect(route, { ...body(), name: 'preflight' }, checkOperations, generated);
    if (refused?.status === 501) skip('deployment checks', refused.body.error.message);
    // The template error is reported already when validation failed.
    else if (refused && !error) fail('template', refused.body.error);
    else if (refused) skip('API version, region, name availability and policy', 'The template could not be read.');
  }

  function checkOperations(operations, beforeWrite, bodyOf) {
    const planned = new Map(), missingGroups = new Set();
    const idOf = ({ kind, id, name, providerRoute: at }) => id ? id : kind === 'resourceGroup' ? `/subscriptions/${subscriptionId}/resourceGroups/${name}`
      : at && `${at.scopeId ?? `/subscriptions/${at.subscriptionId}/resourceGroups/${at.resourceGroupName}`}/providers/${at.providerNamespace}/${at.typePath}`;
    for (const operation of operations) {
      const id = idOf(operation)?.toLowerCase();
      if (['resource', 'resourceGroup'].includes(operation.kind)) planned.set(id, operation.body);
      for (const name of operation.evaluationContext ? secure.names : []) secure.values.push(operation.evaluationContext[name]);
    }
    // What a nested deployment writes is not known when its parameters read other resources.
    const complete = !operations.some(({ kind }) => kind === 'deployment');
    const exists = id => planned.has(id) || store.resources.has(id) || store.resourceGroups.has(id);
    for (const operation of operations) {
      const id = idOf(operation), group = /^\/subscriptions\/[^/]+\/resourceGroups\/([^/]+)/i.exec(id);
      if (group && operation.kind !== 'resourceGroup' && !exists(group[0].toLowerCase()) && !missingGroups.has(group[0].toLowerCase())) {
        missingGroups.add(group[0].toLowerCase());
        if (complete) fail('resource group', { code: 'ResourceGroupNotFound', message: `Resource group '${group[1]}' could not be found.` }, group[0]);
        else skip('resource group', 'It was found neither in this instance nor in the template.', group[0]);
      }
      if (operation.kind === 'link') continue;
      if (operation.kind === 'deployment') {
        skip('nested deployment', 'Its parameters read other resources, so what it deploys is known only when these are deployed.', id);
        continue;
      }
      const refused = beforeWrite(operation) ?? lockedOperation(store, 'PUT', id);
      if (refused?.status === 501) skip('deployment checks', refused.body.error.message, id);
      else if (refused) fail(operation.kind === 'error' ? 'template' : 'resource definition', refused.body.error, id);
      if (operation.kind === 'error') continue;
      if (operation.kind === 'resourceGroup') {
        const error = checkGroup(operation.name, operation.body);
        if (error) fail('resource group', error.body.error, id);
        else pass('resource group', id);
        continue;
      }
      let resource, missing = null;
      try { resource = bodyOf(operation, read => { missing = read; return null; }); }
      catch { skip('policy and values', missing ? `It reads ${missing}, which is not in this instance.` : 'It has a value that is known only when it is deployed.', id); }
      checkParent(operation, id);
      if (resource && policyAssigned && !refused && !recoversVault(resource)) pass('policy', id);
      checkVersion(operation, id, resource ?? operation.body, planned);
      checkName(operation, id, resource);
    }
    if (!policyAssigned) skip('policy', 'No policy is assigned in this instance.');
    return null;

    function checkParent({ providerRoute }, id) {
      let parent = providerRoute.scopeId || missingGroups.has(id.split('/').slice(0, 5).join('/').toLowerCase()) ? null : nearestCapabilityParentRoute(providerRoute);
      // Azure makes services such as blobServices/default together with the resource above them.
      while (parent?.typePath.endsWith('/default')) parent = nearestCapabilityParentRoute(parent);
      if (!parent || exists(idOf({ providerRoute: parent }).toLowerCase())) return;
      const type = `${providerRoute.providerNamespace}/${providerRoute.typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`;
      if (!complete) return skip('parent resource', 'Its parent was found neither in this instance nor in the template.', id);
      fail('parent resource', capturedPutMissingParent(type, parent)?.body.error ?? { code: 'ParentResourceNotFound', message: `The parent resource for ${type} was not found.` }, id);
    }
  }

  function checkVersion({ providerRoute, apiVersion }, id, body, planned) {
    // Azure holds a type it does not list to the versions of the nearest listed parent.
    let type = null;
    for (const names = providerRoute.typePath.split('/').filter((_, index) => index % 2 === 0); names.length && !type; names.pop()) {
      type = azureResourceType(providerRoute.providerNamespace, names.join('/'));
    }
    const findResource = parent => store.getResource(parent)
      ?? planned.get(`/subscriptions/${parent.subscriptionId}/resourceGroups/${parent.resourceGroupName}/providers/${parent.providerNamespace}/${parent.typePath}`.toLowerCase());
    const error = providerRoute.scopeId && !isSubscriptionRole(providerRoute) && !isRole(providerRoute) ? null : validateAgainstProviderMetadata({ method: 'PUT', providerRoute, apiVersion, body, findResource,
      groupLocation: store.getResourceGroup(subscriptionId, providerRoute.resourceGroupName)?.location });
    if (error) fail('API version', error.body.error, id);
    if (!error && typeof body.location === 'string' && type?.locations.includes(regionName(body.location))) pass('region', id);
    if (error) return;
    if (type && acceptsApiVersion(type, apiVersion)) pass('API version', id);
    else skip('API version', `GlobalStack has no list of API versions that settles '${apiVersion}' for this resource.`, id);
  }

  function checkName({ providerRoute }, id, body) {
    const [kind, name, child] = providerRoute.typePath.split('/');
    const type = `${providerRoute.providerNamespace}/${kind}`, available = !child && namesTaken[type.toLowerCase()];
    // A write to a resource that exists updates it, and a recovered vault keeps its name.
    if (!available || store.resources.has(id.toLowerCase()) || recoversVault(body)) return;
    const { nameAvailable, reason, message } = available(store, { name, type }).body;
    if (nameAvailable) pass('name availability in this instance', id);
    // The rules for a name are part of the resource definition too.
    else if (reason === 'AlreadyExists' || !fails.some(item => item.resourceId === id && item.check === 'resource definition')) fail('name availability', { code: reason, message }, id);
  }
}
