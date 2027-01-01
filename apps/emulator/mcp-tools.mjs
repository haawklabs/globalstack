import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { setTimeout as wait } from 'node:timers/promises';
import { azureResourceType } from '../../packages/azure-control-plane/src/provider-metadata.mjs';
import { errorCatalog } from '../../packages/core/src/error-catalog.mjs';
import { checkJsonShape, JsonShapeError } from '../../packages/core/src/json-limits.mjs';
import { codesOf } from './explain.mjs';
import { ToolError } from './mcp-client.mjs';
import { callPath, known } from './mcp-results.mjs';
import { compiled, jsonObject } from './preflight-command.mjs';

const versions = { resources: '2021-04-01', activityLog: '2015-04-01' };
// Azure accepts templates of up to 4 MB.
const maxFileBytes = 4 * 1024 * 1024;
const longSeconds = 600;
const lower = text => text.toLowerCase();

/** Whether `path` leads to a .json file below `folder` that is not hidden, and `handle` is that very file. */
export async function isOpenedInside(folder, path, handle) {
  const real = await realpath(path), inside = relative(await realpath(folder), real);
  if (isAbsolute(inside) || inside.split(sep).some(part => part.startsWith('.')) || lower(extname(real)) !== '.json') return false;
  // A link can be changed between the check and the opening.
  const [opened, named] = await Promise.all([handle.stat({ bigint: true }), stat(real, { bigint: true })]);
  return opened.ino === named.ino && opened.dev === named.dev;
}

/** The JSON object in a file below the working folder. Hidden files and folders, links that lead out and anything but a regular .json file are refused. */
async function readJsonFile(file) {
  compiled(file, 'the JSON file');
  const refused = reason => new ToolError(`${file} was not read: ${reason}`), path = resolve(file);
  let handle;
  try {
    // A pipe would block the open.
    handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(() => null);
    // One answer for all, as it must not tell what exists elsewhere.
    if (!handle || !await isOpenedInside(process.cwd(), path, handle).catch(() => false)) throw refused('only .json files that exist below the folder in which this server was started are read, and no hidden ones.');
    if (!(await handle.stat()).isFile()) throw refused('it is not a regular file.');
    const bytes = await buffer(handle.createReadStream({ end: maxFileBytes }));
    if (bytes.length > maxFileBytes) throw refused(`it is larger than ${maxFileBytes} bytes.`);
    const content = bytes.toString('utf8');
    checkJsonShape(content);
    return jsonObject(content, file);
  } catch (error) {
    if (error instanceof JsonShapeError) throw refused(error.message);
    throw error.syscall ? refused(`${error.code}.`) : error;
  } finally { await handle?.close(); }
}

async function readTemplate({ template, templateFile, parameters, parametersFile }) {
  if ((template === undefined) === (templateFile === undefined)) throw new ToolError('Give either template or templateFile.');
  if (parameters !== undefined && parametersFile !== undefined) throw new ToolError('Give parameters or parametersFile, not both.');
  let given = parameters ?? {};
  if (parametersFile !== undefined) {
    const document = await readJsonFile(parametersFile);
    given = document.parameters ?? document;
  // A parameter can be called "parameters". Only a whole parameters file has one of these texts, as each parameter is an object.
  } else if ([given.$schema, given.contentVersion].some(item => typeof item === 'string')) given = given.parameters ?? {};
  return { template: template ?? await readJsonFile(templateFile), parameters: given };
}

async function subscriptionOf(client) {
  const { value: [subscription] = [] } = await client.call('GET', `/subscriptions?api-version=${versions.resources}`);
  if (!/^[\w-]+$/.test(subscription?.subscriptionId)) throw new ToolError('GlobalStack shows no subscription to this server.');
  return subscription.subscriptionId;
}

const groupPath = (subscription, name) => `/subscriptions/${subscription}/resourceGroups/${encodeURIComponent(name)}`;

/** The request path and type of a resource ID. It stays below the subscription: no encoding, dot segment or query can lead elsewhere. */
export function resourcePath(id, subscription) {
  const parts = id.split('/'), invalid = reason => new ToolError(`Not a resource ID that can be used here: ${reason}`);
  if (parts.shift() !== '' || lower(parts[0] ?? '') !== 'subscriptions') throw invalid('it must begin with /subscriptions/.');
  if (parts.some(part => part === '' || part === '.' || part === '..' || /[%\\?#\p{C}\u2028\u2029]/u.test(part))) {
    throw invalid('a part is empty, a dot segment, or holds one of the characters % \\ ? #. Write the ID as the list of resources shows it.');
  }
  if (lower(parts[1] ?? '') !== lower(subscription)) throw invalid(`the subscription of this emulator is ${subscription}.`);
  let at = lower(parts[2] ?? '') === 'resourcegroups' ? 4 : 2, type = at === 4 ? 'Microsoft.Resources/resourceGroups' : 'Microsoft.Resources/subscriptions';
  while (at < parts.length) {
    if (lower(parts[at]) !== 'providers' || !parts[at + 1]?.includes('.')) throw invalid('it must go on with /providers/<namespace>/<type>/<name>.');
    type = parts[at + 1];
    at += 2;
    do {
      type += `/${parts[at]}`;
      at += 2;
    } while (at < parts.length && lower(parts[at]) !== 'providers');
  }
  if (at !== parts.length) throw invalid('the last type has no name.');
  return { path: `/${parts.map(encodeURIComponent).join('/')}`, type };
}

/** The newest API version of a type, preferably not a preview. */
function apiVersionOf(type) {
  if (/^microsoft\.resources\//i.test(type)) return versions.resources;
  const [namespace, ...rest] = type.split('/');
  // A nested type that Azure does not list has the versions of the nearest one above it that is listed.
  while (rest.length > 1 && !azureResourceType(namespace, rest.join('/'))) rest.pop();
  const known = [...azureResourceType(namespace, rest.join('/'))?.apiVersions ?? []].sort().reverse();
  const version = known.find(item => /^[\d-]+$/.test(item)) ?? known[0];
  if (!version) throw new ToolError(`No API version is known for ${type}. Give apiVersion.`);
  return version;
}

/** For `catch`: null when the emulator says that the resource group does not exist. Any other 404 says nothing about the group. */
function noGroup(error) {
  if (error.status === 404 && error.code === 'ResourceGroupNotFound') return null;
  throw error;
}

const errorFields = ({ code, message, details } = {}) => ({ code, message, ...(details?.length ? { details: details.map(errorFields) } : {}) });

const deploying = new Set();

async function deployTemplate(client, { resourceGroup, location, deploymentName = `mcp-${randomUUID()}`, ...source }) {
  const properties = { mode: 'Incremental', ...await readTemplate(source) };
  const subscription = await subscriptionOf(client), group = groupPath(subscription, resourceGroup), version = `?api-version=${versions.resources}`;
  const existing = await client.call('GET', group + version).catch(noGroup);
  if (!existing) await client.call('PUT', group + version, { body: { location: location ?? 'eastus' } });
  const path = `${group}/providers/Microsoft.Resources/deployments/${encodeURIComponent(deploymentName)}`;
  // The emulator keeps one record per name, so two at once could not tell their outcomes apart.
  const key = lower(`${resourceGroup}/${deploymentName}`);
  if (deploying.has(key)) throw new ToolError(`The deployment ${deploymentName} still runs. Wait for its result, or use another name.`);
  deploying.add(key);
  try { return await deployTo(client, path, version, properties, !existing); } finally { deploying.delete(key); }
}

async function deployTo(client, path, version, properties, resourceGroupCreated) {
  const until = Date.now() + longSeconds * 1000;
  let deployment = await client.call('PUT', path + version, { body: { properties }, seconds: longSeconds });
  while (!['Succeeded', 'Failed', 'Canceled'].includes(deployment.properties?.provisioningState)) {
    if (Date.now() > until) throw new ToolError(`The deployment ${decodeURIComponent(path.split('/').at(-1))} did not end within ${longSeconds} seconds and can still go on.`);
    await wait(250);
    deployment = await client.call('GET', path + version);
  }
  const { provisioningState: state, error, outputs, outputResources } = deployment.properties;
  const result = { state, deploymentId: known(deployment.id), resourceGroupCreated };
  if (state === 'Succeeded') return { ...result, outputs: outputs ?? {}, resources: (outputResources ?? []).map(({ id }) => known(id)) };
  const { value: operations = [] } = await client.call('GET', `${path}/operations${version}`);
  return { failed: true, ...result, error: errorFields(error ?? undefined), failedOperations: operations.filter(item => item.properties.provisioningState === 'Failed').map(({ properties: operation }) => ({
    ...known({ resourceId: operation.targetResource?.id, operation: operation.provisioningOperation, statusCode: operation.statusCode }), error: errorFields(operation.statusMessage?.error) })) };
}

async function preflightTemplate(client, { resourceGroup, location, ...source }) {
  const report = await client.call('POST', '/_globalstack/preflight', { body: { ...await readTemplate(source), resourceGroup, location }, seconds: longSeconds });
  const { scope, resourceGroupExists, fails, passes, notChecked } = report;
  // Without a single check, as for a management group, nothing has passed.
  return { passed: passes.length > 0 && !fails.length, ...known({ scope, resourceGroup, resourceGroupExists }), fails: fails.map(({ check, resourceId, code, message }) => ({ ...known({ check, resourceId, code }), message })),
    passes: passes.map(({ check }) => check), notChecked: notChecked.map(({ check, resourceId, reason }) => ({ ...known({ check, resourceId }), reason })) };
}

async function listResources(client, { resourceGroup, type }) {
  const subscription = await subscriptionOf(client), version = `api-version=${versions.resources}`;
  const scope = resourceGroup === undefined ? `/subscriptions/${subscription}` : groupPath(subscription, resourceGroup);
  const [groups, { value }] = await Promise.all([resourceGroup === undefined ? client.call('GET', `/subscriptions/${subscription}/resourcegroups?${version}`) : null,
    client.call('GET', `${scope}/resources?${version}`)]);
  const resources = value.filter(item => type === undefined || lower(item.type) === lower(type)).map(({ id, type: kind, location }) => known({ id, type: kind, location }));
  return { ...(groups ? { resourceGroups: groups.value.map(({ name, location }) => known({ name, location })) } : {}), count: resources.length, resources };
}

/** `properties` in which the names of app settings, connection strings and container secrets are known: these lists are masked whole otherwise. */
function withKnownNames(type, properties) {
  const named = (holder, ...lists) => ({ ...holder, ...Object.fromEntries(lists.filter(list => Array.isArray(holder[list])).map(list =>
    [list, holder[list].map(item => (typeof item?.name === 'string' ? { ...item, name: known(item.name) } : item))])) });
  if (/^microsoft\.web\/sites(\/slots)?$/i.test(type) && properties?.siteConfig) return { ...properties, siteConfig: named(properties.siteConfig, 'appSettings', 'connectionStrings') };
  if (/^microsoft\.web\/sites(\/slots)?\/config$/i.test(type) && properties) return named(properties, 'appSettings', 'connectionStrings');
  if (/^microsoft\.app\/(containerapps|jobs)$/i.test(type) && properties?.configuration) return { ...properties, configuration: named(properties.configuration, 'secrets') };
  return properties;
}

async function getResource(client, { id, apiVersion }) {
  const subscription = await subscriptionOf(client), { path, type } = resourcePath(id, subscription);
  const resource = await client.call('GET', `${path}?api-version=${apiVersion ?? apiVersionOf(type)}`);
  const { sku, zones, identity, tags, properties } = resource;
  return { ...known({ id: resource.id, name: resource.name, type: resource.type, kind: resource.kind, location: resource.location }), sku, zones, identity, tags, properties: withKnownNames(type, properties) };
}

async function deleteResourceGroup(client, { resourceGroup }) {
  const path = `${groupPath(await subscriptionOf(client), resourceGroup)}?api-version=${versions.resources}`, until = Date.now() + longSeconds * 1000;
  await client.call('DELETE', path, { seconds: longSeconds });
  for (;;) {
    if (!await client.call('GET', path).catch(noGroup)) return { deleted: known(resourceGroup) };
    if (Date.now() > until) throw new ToolError(`The resource group ${resourceGroup} is still being deleted after ${longSeconds} seconds.`);
    await wait(250);
  }
}

async function listRecordedCalls(client, filters) {
  const { time, value, gaps } = await client.call('GET', `/_globalstack/calls?${new URLSearchParams(filters)}`);
  return { time, count: value.length, gaps, calls: value.reverse().map(({ time: began, source, target, operation, path, status, durationMs }) =>
    ({ ...known({ time: began, source, operation }), target, path: callPath(path), status, durationMs })) };
}

async function listChanges(client, { resourceGroup, resourceId, since }) {
  if (resourceGroup !== undefined && resourceId !== undefined) throw new ToolError('Give resourceGroup or resourceId, not both.');
  const subscription = await subscriptionOf(client), quoted = text => `'${text.replaceAll("'", "''")}'`;
  if (resourceId !== undefined) resourcePath(resourceId, subscription);
  const from = since ?? new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const filter = [`eventTimestamp ge ${quoted(from)}`, ...(resourceGroup === undefined ? [] : [`resourceGroupName eq ${quoted(resourceGroup)}`]), ...(resourceId === undefined ? [] : [`resourceUri eq ${quoted(resourceId)}`])].join(' and ');
  const { value, nextLink } = await client.call('GET', `/subscriptions/${subscription}/providers/Microsoft.Insights/eventtypes/management/values?${new URLSearchParams({ 'api-version': versions.activityLog, $filter: filter })}`);
  return { since: from, more: Boolean(nextLink), changes: value.filter(event => event.eventName.value === 'EndRequest').map(event => ({ ...known({ time: event.eventTimestamp, operation: event.operationName.value,
    resourceId: event.resourceId, status: event.status.value, httpStatus: event.subStatus.value }), caller: event.caller })) };
}

function explainError(_client, { error }) {
  const { found, unknown } = codesOf(error);
  return { errors: found.map(code => {
    const { cause, fix, local, emulatorOnly, unconfirmed, docs } = errorCatalog()[code];
    return known({ code, cause, fix, inGlobalStack: local, emulatorOnly, unconfirmed, docs });
  }), notInCatalog: unknown };
}

async function checkSecurity(client) {
  const { findings } = await client.call('GET', '/_globalstack/check');
  return { count: findings.length, findings: findings.map(({ severity, ruleId, resourceId, property, fix }) => ({ ...known({ severity, ruleId, resourceId, fix }), property })) };
}

async function reportPolicy(client) {
  const { assignments, compliant, exempt, nonCompliant, notEvaluated } = await client.call('GET', '/_globalstack/policy/report');
  return { assignments, compliant, exempt, nonCompliant: nonCompliant.map(({ resourceId, policy, effect, enforced, policyAssignmentId, message, violations }) => ({ ...known({ resourceId, policy, effect, policyAssignmentId }), enforced, message, violations })),
    notEvaluated: notEvaluated.map(({ resourceId, reason }) => ({ ...known({ resourceId }), reason })) };
}

const snapshots = '/_globalstack/snapshots';
async function saveSnapshot(client, { name }) {
  const { resources, replaced } = await client.call('PUT', `${snapshots}/${name}`, { seconds: longSeconds });
  return { saved: known(name), resources, replaced };
}
async function restoreSnapshot(client, { name }) {
  const { resources, notCaptured, warnings } = await client.call('POST', `${snapshots}/${name}/restore`, { seconds: longSeconds });
  return { restored: known(name), resources, notCaptured, warnings };
}
async function listSnapshots(client) {
  const { value, limit } = await client.call('GET', snapshots);
  return { limit, snapshots: value.map(({ name, createdAt, resources, sizeBytes }) => known({ name, createdAt, resources, sizeBytes })) };
}

const string = (description, extra = {}) => ({ type: 'string', minLength: 1, maxLength: 2000, description, ...extra });
const groupName = string('Name of the resource group', { pattern: '^[\\p{L}\\p{N}_().-]{0,89}[\\p{L}\\p{N}_()-]$' });
const snapshotName = string('Name of the snapshot: lower-case letters, digits and hyphens', { pattern: '^[a-z0-9][a-z0-9-]{0,62}$' });
const source = {
  template: { type: 'object', description: 'The compiled ARM template as JSON. Give this or templateFile.' },
  templateFile: string('Path of the compiled ARM template, a .json file below the folder in which this server was started'),
  parameters: { type: 'object', description: 'Parameter values: { "<name>": { "value": ... } }, or a whole ARM parameters file with its $schema' },
  parametersFile: string('Path of an ARM parameters file, under the same rules as templateFile'),
  location: string('Region such as westeurope for a resource group that does not exist. A deployment uses eastus without it; a check needs it'),
};
const reads = { readOnlyHint: true, destructiveHint: false }, writes = { readOnlyHint: false, destructiveHint: true };

/** One entry for each tool. `run(client, args)` gets arguments that fit `input`, and its result is masked and cut by the server. `offline` tools need no emulator. */
export const tools = [
  { name: 'deploy_template', hints: writes, required: ['resourceGroup'], input: { resourceGroup: groupName, ...source, deploymentName: string('Name of the deployment', { maxLength: 64, pattern: '^(?!\\.{1,2}$)[\\p{L}\\p{N}_().-]+$' }) }, run: deployTemplate,
    description: 'Deploys a compiled ARM template to a resource group of the local emulator and waits for the end. Creates the group when it does not exist. Existing resources that the template names are updated, others stay. A failure comes with the operations that failed. Bicep must be compiled to JSON first.' },
  { name: 'preflight_template', hints: reads, input: { resourceGroup: groupName, ...source }, run: preflightTemplate,
    description: 'Checks a compiled ARM template without deploying it, and says what was not checked. The template says whether it is for a resource group or the subscription. Without resourceGroup, one for a group is checked as if in a new group. Bicep must be compiled to JSON first.' },
  { name: 'list_resources', hints: reads, input: { resourceGroup: groupName, type: string('Resource type such as Microsoft.Storage/storageAccounts') }, run: listResources,
    description: 'Lists the deployed resources with their IDs. Without resourceGroup it lists the resource groups and the top-level resources of the subscription; with it, child resources too.' },
  { name: 'get_resource', hints: reads, required: ['id'], input: { id: string('Resource ID as list_resources shows it, also of a resource group or a deployment'), apiVersion: string('API version. Default: the newest stable one of the type', { pattern: '^\\d{4}-\\d\\d-\\d\\d(-[A-Za-z]+)?$' }) }, run: getResource,
    description: 'Reads one resource with its properties. Values that look like secrets are shown as ********. Do not look for another way to read them.' },
  { name: 'delete_resource_group', hints: writes, required: ['resourceGroup'], input: { resourceGroup: groupName }, run: deleteResourceGroup,
    description: 'Deletes a resource group of the local emulator with everything in it, and waits for the end.' },
  { name: 'list_recorded_calls', hints: reads, input: { source: string('Host name of the caller, or "client" for a program outside the emulator'), target: string('Host name called, which a path can follow'), operation: string('HTTP method'),
    since: string('Calls that began at this time or later, such as 2026-01-31T12:00:00Z'), until: string('Calls that began at this time or earlier') }, run: listRecordedCalls,
    description: 'Lists the HTTP calls between deployed resources that the emulator recorded, newest first. "gaps" says why a call can be missing: only when it is empty does an empty list mean that there was no call.' },
  { name: 'list_changes', hints: reads, input: { resourceGroup: groupName, resourceId: string('ID of one resource'), since: string('Start time such as 2026-01-31T12:00:00Z, at most 90 days ago. Default: 24 hours ago') }, run: listChanges,
    description: 'Lists the writes, deletions and actions sent to the management API, newest first, from the Azure activity log. A deployment is one entry. "more" says that there are older ones.' },
  { name: 'explain_error', hints: reads, offline: true, required: ['error'], input: { error: string('Error code, message or JSON', { maxLength: 20_000 }) }, run: explainError,
    description: 'Gives the cause and fix of an Azure error.' },
  { name: 'check_security', hints: reads, input: {}, run: checkSecurity, description: 'Lists security misconfigurations in the deployed resources, each with its fix.' },
  { name: 'report_policy', hints: reads, input: {}, run: reportPolicy, description: 'Lists the resources that break an assigned Azure policy, with the field that failed.' },
  { name: 'save_snapshot', hints: writes, required: ['name'], input: { name: snapshotName }, run: saveSnapshot,
    description: 'Saves the state of the emulator under a name, in its memory. Replaces a snapshot of the same name.' },
  { name: 'restore_snapshot', hints: writes, required: ['name'], input: { name: snapshotName }, run: restoreSnapshot,
    description: 'Replaces everything the emulator holds with a saved snapshot. What was deployed since is lost.' },
  { name: 'list_snapshots', hints: reads, input: {}, run: listSnapshots, description: 'Lists the saved snapshots.' },
].map(({ hints, input, required, ...tool }) => ({ ...tool, annotations: { ...hints, openWorldHint: false },
  inputSchema: { type: 'object', properties: input, ...(required ? { required } : {}), additionalProperties: false } }));

/** Runs one tool. Throws ToolError or UsageError with a message for the caller. */
export async function runTool(client, { run, offline }, args) {
  if (!offline) await client.verify();
  return run(client, args);
}
