import { createHash } from 'node:crypto';
import { unsupportedRecurrence } from '../../azure-data-plane/src/data-factory-schedule.mjs';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';

const lower = value => String(value ?? '').toLowerCase();
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const childKinds = {
  linkedservices: 'linkedservices',
  datasets: 'datasets',
  pipelines: 'pipelines',
  triggers: 'triggers',
  integrationruntimes: 'integrationruntimes',
};
const linkedServiceTypes = new Set(['AzureBlobStorage', 'AzureBlobFS', 'AzureSqlDatabase', 'AzurePostgreSql', 'HttpServer', 'AzureKeyVault']);
const datasetTypes = new Set(['DelimitedText', 'Json', 'Parquet', 'Orc', 'Avro', 'Binary', 'AzureSqlTable', 'AzurePostgreSqlTable']);
const activityTypes = new Set(['Copy', 'Lookup', 'GetMetadata', 'ForEach', 'IfCondition', 'Switch', 'Until', 'Wait', 'SetVariable',
  'AppendVariable', 'ExecutePipeline', 'WebActivity', 'Fail', 'Filter']);
const triggerTypes = new Set(['ScheduleTrigger', 'BlobEventsTrigger']);
const autoResolve = 'AutoResolveIntegrationRuntime';

function adfError(status, code, message, target = null) {
  return { status, body: { error: { code, message, target, details: null } } };
}

function gap(message) {
  return { status: 501, body: { error: { code: 'GlobalStackRouteNotImplemented', message,
    details: [{ code: 'ExplicitGap', message: 'This Data Factory feature is outside the local subset; see the data-factory capability known gaps.' }] } } };
}

function factoryRouteOf(providerRoute, factoryName) {
  return { subscriptionId: providerRoute.subscriptionId, resourceGroupName: providerRoute.resourceGroupName,
    providerNamespace: 'Microsoft.DataFactory', typePath: `factories/${factoryName}` };
}

function childRoute(providerRoute, factoryName, kind, name) {
  return { ...factoryRouteOf(providerRoute, factoryName), typePath: `factories/${factoryName}/${kind}/${name}` };
}

function resourceId(route) {
  return `/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/Microsoft.DataFactory/${route.typePath}`;
}

// Parses a Microsoft.DataFactory typePath into a canonical form.
function dataFactoryPath(providerRoute) {
  if (lower(providerRoute?.providerNamespace) !== 'microsoft.datafactory') return null;
  const parts = providerRoute.typePath.split('/');
  if (lower(parts[0]) !== 'factories') return { unsupported: true, parts };
  const factoryName = parts[1] ?? null;
  const kind = parts[2] === undefined ? null : childKinds[lower(parts[2])] ?? null;
  return { parts, factoryName, kind, rawKind: parts[2] ?? null, name: parts[3] ?? null, action: parts[4] ?? null };
}

function collectKeyVaultReferences(value, found = []) {
  if (Array.isArray(value)) value.forEach(item => collectKeyVaultReferences(item, found));
  else if (plain(value)) {
    if (value.type === 'AzureKeyVaultSecret' && plain(value.store)) found.push(value.store);
    else Object.values(value).forEach(item => collectKeyVaultReferences(item, found));
  }
  return found;
}

function referenceProblem(store, providerRoute, factoryName, kind, reference, expectedType, targetId, { allow = [] } = {}) {
  const name = reference?.referenceName;
  if (!plain(reference) || typeof name !== 'string' || !name) {
    return adfError(400, 'BadRequest', `The reference of type '${expectedType}' is missing a referenceName.`, targetId);
  }
  if (reference.type !== undefined && reference.type !== expectedType) {
    return adfError(400, 'BadRequest', `The reference '${name}' must be of type '${expectedType}'.`, targetId);
  }
  if (allow.includes(name)) return null;
  if (!store.getResource(childRoute(providerRoute, factoryName, kind, name))) {
    return adfError(400, 'BadRequest', `The document creation or update failed because of invalid reference '${name}'.`, targetId);
  }
  return null;
}

function walkActivities(activities, visit, scope = 'pipeline') {
  if (!Array.isArray(activities)) return null;
  const names = new Set();
  for (const activity of activities) {
    const problem = visit(activity, activities, names, scope);
    if (problem) return problem;
    names.add(activity?.name);
    const typeProperties = activity?.typeProperties ?? {};
    const nested = [typeProperties.activities, typeProperties.ifTrueActivities, typeProperties.ifFalseActivities, typeProperties.defaultActivities,
      ...(Array.isArray(typeProperties.cases) ? typeProperties.cases.map(item => item?.activities) : [])];
    for (const list of nested) {
      if (list === undefined) continue;
      const result = walkActivities(list, visit, activity.name);
      if (result) return result;
    }
  }
  return null;
}

function validatePipeline(store, providerRoute, factoryName, name, properties, targetId) {
  if (!Array.isArray(properties.activities ?? [])) return adfError(400, 'BadRequest', 'The pipeline activities must be an array.', targetId);
  const datasetRef = reference => referenceProblem(store, providerRoute, factoryName, 'datasets', reference, 'DatasetReference', targetId);
  return walkActivities(properties.activities ?? [], (activity, siblings, seen) => {
    if (!plain(activity) || typeof activity.name !== 'string' || !activity.name) return adfError(400, 'BadRequest', 'Every activity needs a name.', targetId);
    if (seen.has(activity.name)) return adfError(400, 'BadRequest', `The activity name '${activity.name}' is used more than once in the same scope.`, targetId);
    if (!activityTypes.has(activity.type)) {
      return gap(`Data Factory activity type '${activity.type}' is not supported by the local runtime.`);
    }
    for (const field of ['dependsOn', 'inputs', 'outputs']) {
      if (activity[field] != null && !Array.isArray(activity[field])) {
        return adfError(400, 'BadRequest', `The ${field} of activity '${activity.name}' must be an array.`, targetId);
      }
    }
    for (const dependency of activity.dependsOn ?? []) {
      if (!siblings.some(item => item?.name === dependency?.activity) || dependency.activity === activity.name) {
        return adfError(400, 'BadRequest', `Activity '${activity.name}' depends on '${dependency?.activity}', which is not an activity in the same scope.`, targetId);
      }
      const conditions = dependency.dependencyConditions;
      if (!Array.isArray(conditions) || !conditions.length || conditions.some(condition => !['Succeeded', 'Failed', 'Skipped', 'Completed'].includes(condition))) {
        return adfError(400, 'BadRequest', `The dependency conditions of activity '${activity.name}' must be Succeeded, Failed, Skipped or Completed.`, targetId);
      }
    }
    const typeProperties = activity.typeProperties ?? {};
    for (const reference of [...(activity.inputs ?? []), ...(activity.outputs ?? [])]) {
      const problem = datasetRef(reference);
      if (problem) return problem;
    }
    if (typeProperties.dataset) {
      const problem = datasetRef(typeProperties.dataset);
      if (problem) return problem;
    }
    if (activity.type === 'Copy' && (activity.inputs?.length !== 1 || activity.outputs?.length !== 1)) {
      return adfError(400, 'BadRequest', `Copy activity '${activity.name}' needs exactly one input and one output dataset.`, targetId);
    }
    if (activity.linkedServiceName) {
      const problem = referenceProblem(store, providerRoute, factoryName, 'linkedservices', activity.linkedServiceName, 'LinkedServiceReference', targetId);
      if (problem) return problem;
    }
    if (activity.type === 'ExecutePipeline') {
      const problem = referenceProblem(store, providerRoute, factoryName, 'pipelines', typeProperties.pipeline, 'PipelineReference', targetId, { allow: [name] });
      if (problem) return problem;
    }
    return null;
  });
}

function validateLinkedService(store, providerRoute, factoryName, properties, targetId) {
  if (!linkedServiceTypes.has(properties.type)) return gap(`Data Factory linked service type '${properties.type}' is not supported by the local runtime.`);
  if (properties.connectVia) {
    const problem = referenceProblem(store, providerRoute, factoryName, 'integrationruntimes', properties.connectVia, 'IntegrationRuntimeReference', targetId, { allow: [autoResolve] });
    if (problem) return problem;
  }
  const typeProperties = properties.typeProperties ?? {};
  for (const reference of collectKeyVaultReferences(typeProperties)) {
    const problem = referenceProblem(store, providerRoute, factoryName, 'linkedservices', reference, 'LinkedServiceReference', targetId);
    if (problem) return problem;
    const vault = store.getResource(childRoute(providerRoute, factoryName, 'linkedservices', reference.referenceName));
    if (vault?.properties?.type !== 'AzureKeyVault') {
      return adfError(400, 'BadRequest', `The linked service '${reference.referenceName}' referenced by a secret must be of type 'AzureKeyVault'.`, targetId);
    }
  }
  if (properties.type === 'AzureKeyVault' && !typeProperties.baseUrl) return adfError(400, 'BadRequest', 'The Azure Key Vault linked service needs a baseUrl.', targetId);
  if (properties.type === 'HttpServer' && !typeProperties.url) return adfError(400, 'BadRequest', 'The HTTP linked service needs a url.', targetId);
  return null;
}

function validateDataset(store, providerRoute, factoryName, properties, targetId) {
  if (!datasetTypes.has(properties.type)) return gap(`Data Factory dataset type '${properties.type}' is not supported by the local runtime.`);
  return referenceProblem(store, providerRoute, factoryName, 'linkedservices', properties.linkedServiceName, 'LinkedServiceReference', targetId);
}

function validateTrigger(store, providerRoute, factoryName, properties, targetId) {
  if (!triggerTypes.has(properties.type)) return gap(`Data Factory trigger type '${properties.type}' is not supported by the local runtime.`);
  if (properties.pipelines != null && !Array.isArray(properties.pipelines)) return adfError(400, 'BadRequest', 'The trigger pipelines must be an array.', targetId);
  for (const entry of properties.pipelines ?? []) {
    const problem = referenceProblem(store, providerRoute, factoryName, 'pipelines', entry?.pipelineReference, 'PipelineReference', targetId);
    if (problem) return problem;
  }
  const typeProperties = properties.typeProperties ?? {};
  if (properties.type === 'ScheduleTrigger') {
    const problem = unsupportedRecurrence(typeProperties.recurrence);
    if (problem) return problem.gap ? gap(problem.message) : adfError(400, 'BadRequest', problem.message, targetId);
  } else {
    if (!Array.isArray(typeProperties.events) || !typeProperties.events.length
      || typeProperties.events.some(event => !['Microsoft.Storage.BlobCreated', 'Microsoft.Storage.BlobDeleted'].includes(event))) {
      return adfError(400, 'BadRequest', 'A blob events trigger needs events from Microsoft.Storage.BlobCreated and Microsoft.Storage.BlobDeleted.', targetId);
    }
    if (!typeProperties.blobPathBeginsWith && !typeProperties.blobPathEndsWith) {
      return adfError(400, 'BadRequest', 'A blob events trigger needs blobPathBeginsWith or blobPathEndsWith.', targetId);
    }
    const scope = lower(typeProperties.scope);
    if (!/^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+\/providers\/microsoft\.storage\/storageaccounts\/[^/]+$/.test(scope)
      || !store.resources.get(scope)) {
      return adfError(400, 'BadRequest', `The document creation or update failed because of invalid reference '${typeProperties.scope}'.`, targetId);
    }
  }
  return null;
}

function validateIntegrationRuntime(properties) {
  if (properties.type !== 'Managed') return gap(`Data Factory integration runtime type '${properties.type}' is not supported; only the managed AutoResolve runtime is emulated.`);
  const typeProperties = properties.typeProperties ?? {};
  const location = typeProperties.computeProperties?.location;
  if ((location && location !== 'AutoResolve') || typeProperties.ssisProperties || properties.managedVirtualNetwork || typeProperties.customerVirtualNetwork) {
    return gap('Only a managed integration runtime with AutoResolve location and no SSIS or virtual network configuration is emulated.');
  }
  return null;
}

// Validates and normalizes a Data Factory PUT before the store write. Returns
// { error } or { providerRoute, body }.
export function prepareDataFactoryPut({ store, providerRoute, body }) {
  const path = dataFactoryPath(providerRoute);
  if (!path || path.unsupported || !path.factoryName || (path.parts.length > 2 && (!path.kind || path.parts.length !== 4))) {
    return { error: gap(`The Data Factory resource path '${providerRoute.typePath}' is not supported by the local runtime.`) };
  }
  if (!plain(body)) return { error: adfError(400, 'BadRequest', 'The request body must be a JSON object.') };
  const factoryRoute = factoryRouteOf(providerRoute, path.factoryName);
  if (!path.kind) {
    if (!body.location) return { error: { status: 400, body: { error: { code: 'LocationRequired', message: 'The location property is required for this definition.' } } } };
    const identityType = body.identity?.type;
    if (identityType !== undefined && !['SystemAssigned', 'UserAssigned', 'SystemAssigned,UserAssigned', 'None'].includes(identityType)) {
      return { error: adfError(400, 'BadRequest', `The identity type '${identityType}' is not valid.`) };
    }
    const existing = store.getResource(factoryRoute);
    return { providerRoute: factoryRoute, body: { ...body, properties: { ...(body.properties ?? {}),
      provisioningState: 'Succeeded', createTime: existing?.properties?.createTime ?? new Date().toISOString(), version: '2018-06-01' } } };
  }
  const route = childRoute(providerRoute, path.factoryName, path.kind, path.name);
  const targetId = resourceId(route);
  if (!store.getResource(factoryRoute)) {
    return { error: { status: 404, body: { error: { code: 'ResourceNotFound',
      message: `The Resource 'Microsoft.DataFactory/factories/${path.factoryName}' under resource group '${providerRoute.resourceGroupName}' was not found.`, details: [] } } } };
  }
  const properties = body.properties;
  if (!plain(properties) || (path.kind !== 'pipelines' && typeof properties.type !== 'string')) {
    return { error: adfError(400, 'BadRequest', 'The request body must include properties with a type.', targetId) };
  }
  const existing = store.getResource(route);
  const validators = {
    linkedservices: () => validateLinkedService(store, providerRoute, path.factoryName, properties, targetId),
    datasets: () => validateDataset(store, providerRoute, path.factoryName, properties, targetId),
    pipelines: () => validatePipeline(store, providerRoute, path.factoryName, path.name, properties, targetId),
    triggers: () => validateTrigger(store, providerRoute, path.factoryName, properties, targetId),
    integrationruntimes: () => validateIntegrationRuntime(properties),
  };
  const problem = validators[path.kind]();
  if (problem) return { error: problem };
  let next = { ...properties };
  if (path.kind === 'triggers') {
    if (existing?.properties?.runtimeState === 'Started') {
      return { error: adfError(400, 'TriggerEnabledCannotUpdate', 'Cannot update enabled Trigger; it needs to be stopped first.', targetId) };
    }
    next.runtimeState = 'Stopped';
  }
  if (path.kind === 'integrationruntimes') next.state = 'Online';
  // A child PUT replaces the definition; clear properties the new body omits.
  const cleared = Object.fromEntries(Object.keys(existing?.properties ?? {}).map(key => [key, undefined]));
  next = { ...cleared, ...next };
  return { providerRoute: route, body: { properties: next } };
}

function etag(resource) {
  const hash = createHash('sha256').update(JSON.stringify(resource.properties ?? {})).digest('hex');
  return `"${hash.slice(0, 8)}-0000-0100-0000-${hash.slice(8, 20)}"`;
}

function mask(value) {
  if (Array.isArray(value)) return value.map(mask);
  if (!plain(value)) return value;
  if (value.type === 'SecureString') return { type: 'SecureString', value: '**********' };
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mask(item)]));
}

const canonicalTypes = {
  linkedservices: 'Microsoft.DataFactory/factories/linkedservices',
  datasets: 'Microsoft.DataFactory/factories/datasets',
  pipelines: 'Microsoft.DataFactory/factories/pipelines',
  triggers: 'Microsoft.DataFactory/factories/triggers',
  integrationruntimes: 'Microsoft.DataFactory/factories/integrationruntimes',
};

function dataFactoryView(resource) {
  if (!resource) return null;
  const properties = Object.fromEntries(Object.entries(resource.properties ?? {}).filter(([, value]) => value !== undefined));
  const name = resource.name.split('/').at(-1);
  if (lower(resource.type) === 'microsoft.datafactory/factories') {
    return { id: resource.id, name, type: 'Microsoft.DataFactory/factories', location: resource.location, tags: resource.tags ?? {},
      ...(resource.identity ? { identity: resource.identity } : {}), properties, eTag: etag(resource) };
  }
  const kind = lower(resource.type.split('/').at(-1));
  delete properties.provisioningState;
  return { id: resource.id, name, type: canonicalTypes[kind] ?? resource.type, properties: kind === 'linkedservices' ? mask(properties) : properties,
    etag: etag(resource) };
}

function readJson(body) {
  return plain(body) ? body : {};
}

// Handles Microsoft.DataFactory ARM routes. Returns { status, body } or null
// when the route is not a Data Factory route.
export async function handleDataFactoryRequest({ method, providerRoute, url, readBody, store, runner, putProviderResource }) {
  const path = dataFactoryPath(providerRoute);
  if (!path) return null;
  if (path.unsupported) return gap(`The Data Factory route '${providerRoute.typePath}' is not supported by the local runtime.`);
  const { parts, factoryName } = path;
  const factoryRoute = factoryName ? factoryRouteOf(providerRoute, factoryName) : null;
  const runnerRoute = { subscriptionId: providerRoute.subscriptionId, resourceGroupName: providerRoute.resourceGroupName, factoryName };
  const groupExists = store.getResourceGroup(providerRoute.subscriptionId, providerRoute.resourceGroupName);
  if (!groupExists) {
    return { status: 404, body: { error: { code: 'ResourceGroupNotFound', message: `Resource group '${providerRoute.resourceGroupName}' could not be found.` } } };
  }
  const factoryMissing = () => ({ status: 404, body: { error: { code: 'ResourceNotFound',
    message: `The Resource 'Microsoft.DataFactory/factories/${factoryName}' under resource group '${providerRoute.resourceGroupName}' was not found.`, details: [] } } });
  const needRunner = () => (runner ? null : { status: 501, body: { error: { code: 'GlobalStackRouteNotImplemented',
    message: 'No Data Factory runner is configured for local pipeline execution.' } } });
  const fromResult = result => (result.error
    ? { status: result.error.status, body: { error: { code: result.error.code, message: result.error.message, target: null, details: null } } }
    : { status: 200, body: result.body ?? undefined });

  if (parts.length === 1) {
    if (method !== 'GET') return gap('Only GET is supported on the factories collection.');
    const value = store.listResourcesByType({ ...providerRoute, typePath: 'factories' }).map(dataFactoryView);
    return { status: 200, body: { value } };
  }

  if (parts.length === 2) {
    if (method === 'PUT') {
      const result = putProviderResource({ providerRoute: factoryRoute, body: await readBody() });
      if (result.status >= 400) return result;
      return { status: 200, body: dataFactoryView(store.getResource(factoryRoute)) };
    }
    if (method === 'GET') {
      const factory = store.getResource(factoryRoute);
      return factory ? { status: 200, body: dataFactoryView(factory) } : factoryMissing();
    }
    if (method === 'DELETE') {
      const existed = store.deleteResource(factoryRoute);
      runner?.forgetFactory(runnerRoute);
      return { status: existed ? 200 : 204, body: undefined };
    }
    return gap(`${method} is not supported on a Data Factory factory.`);
  }

  if (!store.getResource(factoryRoute)) return factoryMissing();
  const third = lower(parts[2]);

  if (parts.length === 3 && ['querypipelineruns', 'querytriggerruns'].includes(third)) {
    if (method !== 'POST') return gap(`${method} is not supported on ${parts[2]}.`);
    const missing = needRunner();
    if (missing) return missing;
    const body = readJson(await readBody());
    return fromResult(third === 'querypipelineruns' ? runner.queryRuns({ route: runnerRoute, body }) : runner.queryTriggerRuns({ route: runnerRoute, body }));
  }

  if (third === 'pipelineruns' && parts.length >= 4 && parts.length <= 5) {
    const missing = needRunner();
    if (missing) return missing;
    const runId = parts[3];
    const action = lower(parts[4]);
    if (parts.length === 4 && method === 'GET') return fromResult(runner.getRun({ route: runnerRoute, runId }));
    if (action === 'queryactivityruns' && method === 'POST') {
      return fromResult(runner.queryActivityRuns({ route: runnerRoute, runId, body: readJson(await readBody()) }));
    }
    if (action === 'cancel' && method === 'POST') {
      return fromResult(runner.cancelRun({ route: runnerRoute, runId, isRecursive: lower(url.searchParams.get('isRecursive')) === 'true' }));
    }
    return gap(`${method} ${parts.slice(2).join('/')} is not supported by the local Data Factory runtime.`);
  }

  if (!path.kind) return gap(`The Data Factory child type '${parts[2]}' is not supported by the local runtime.`);
  const kind = path.kind;

  if (parts.length === 3) {
    if (method !== 'GET') return gap(`${method} is not supported on the ${kind} collection.`);
    const value = store.listResourcesByType({ ...factoryRoute, typePath: `factories/${factoryName}/${kind}` }).map(dataFactoryView);
    return { status: 200, body: { value } };
  }

  const route = childRoute(providerRoute, factoryName, kind, parts[3]);
  if (parts.length === 4) {
    if (method === 'PUT') {
      const result = putProviderResource({ providerRoute: route, body: await readBody() });
      if (result.status >= 400) return result;
      return { status: 200, body: dataFactoryView(store.getResource(route)) };
    }
    if (method === 'GET') {
      const resource = store.getResource(route);
      return resource ? { status: 200, body: dataFactoryView(resource) }
        : adfError(404, 'NotFound', `Entity ${parts[3]} not found`, resourceId(route));
    }
    if (method === 'DELETE') {
      const existing = store.getResource(route);
      if (kind === 'triggers' && existing) runner?.triggerStopped({ route: runnerRoute, triggerName: parts[3] });
      return { status: store.deleteResource(route) ? 200 : 204, body: undefined };
    }
    return gap(`${method} is not supported on a Data Factory ${kind} resource.`);
  }

  const action = lower(parts[4]);
  if (parts.length === 5 && method === 'POST' && kind === 'pipelines' && action === 'createrun') {
    const missing = needRunner();
    if (missing) return missing;
    for (const option of ['isRecovery', 'startActivityName', 'startFromFailure', 'referencePipelineRunId']) {
      if (url.searchParams.has(option)) return gap(`The createRun option '${option}' (rerun and recovery) is not supported by the local runtime.`);
    }
    const result = runner.createRun({ route: runnerRoute, pipelineName: parts[3], parameters: await readBody() });
    return result.error ? fromResult(result) : { status: 200, body: { runId: result.body.runId } };
  }
  if (parts.length === 5 && method === 'POST' && kind === 'triggers' && ['start', 'stop'].includes(action)) {
    const trigger = store.getResource(route);
    if (!trigger) return adfError(404, 'NotFound', `Entity ${parts[3]} not found`, resourceId(route));
    const runtimeState = action === 'start' ? 'Started' : 'Stopped';
    if (trigger.properties?.runtimeState !== runtimeState) {
      store.putResource({ ...route, body: { properties: { runtimeState } }, apiVersion: url.searchParams.get('api-version'),
        capability: capabilityForResourceType('Microsoft.DataFactory/factories/triggers') });
    }
    if (action === 'start') runner?.triggerStarted({ route: runnerRoute, triggerName: parts[3] });
    else runner?.triggerStopped({ route: runnerRoute, triggerName: parts[3] });
    return { status: 200, body: undefined };
  }
  return gap(`${method} ${parts.slice(2).join('/')} is not supported by the local Data Factory runtime.`);
}
