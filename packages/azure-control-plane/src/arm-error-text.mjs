// Rewrites the emulator's generic error wording into the text Azure sends. Each format was taken from captures in fixtures/azure-captures.

import { azureResourceType } from './provider-metadata.mjs';

// Types whose captured tags error names the tags path and position; the rest get the policy service's wording.
const tagsPathTypes = new Set(['microsoft.datamigration/services', 'microsoft.datamigration/services/projects', 'microsoft.eventgrid/systemtopics', 'microsoft.containerservice/managedclusters', 'microsoft.cdn/profiles/afdendpoints',
  'microsoft.cdn/profiles/endpoints', 'microsoft.keyvault/vaults', 'microsoft.dbforpostgresql/flexibleservers', 'microsoft.synapse/workspaces', 'microsoft.synapse/workspaces/sqlpools']);
const actions = { GET: 'read', HEAD: 'read', PUT: 'write', PATCH: 'write', POST: 'action', DELETE: 'delete' };

function route(url) {
  const path = String(url).split('?')[0];
  const match = /^(\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\/providers\/([^/]+))\/(.+)$/i.exec(path);
  if (!match) return null;
  const segments = match[5].split('/').filter(Boolean);
  return { prefix: match[1], subscriptionId: match[2], resourceGroup: match[3], namespace: match[4], segments,
    type: segments.filter((_, index) => index % 2 === 0).join('/') };
}

// Azure writes type names in its own casing, whatever the request used.
function azureCasing(namespace, segments) {
  const listed = azureResourceType(namespace, segments.filter((_, index) => index % 2 === 0).join('/'));
  if (!listed) return { namespace, segments };
  const types = listed.resourceType.split('/');
  return { namespace: listed.namespace, segments: segments.map((segment, index) => index % 2 === 0 ? types[index / 2] : segment) };
}

// Where the body gives `name` the string that the request has at `path`. A member further down can have the same name and another value.
function ownText(raw, ...path) {
  let body;
  try { body = JSON.parse(raw); } catch { return undefined; }
  const value = path.reduce((part, name) => part?.[name], body);
  if (typeof value !== 'string') return undefined;
  for (const match of raw.matchAll(new RegExp(`"${path.at(-1)}"\\s*:\\s*("[^"\\\\]*(?:\\\\.[^"\\\\]*)*")`, 'g'))) if (JSON.parse(match[1]) === value) return match;
  return undefined;
}

export function azureErrorText({ method, url, rawBody, error, resourceExists = null }) {
  if (error?.code === 'InvalidRequestContent' && /\/providers\/Microsoft\.Authorization\/locks\/[^/]+$/i.test(String(url).split('?')[0])) {
    const level = ownText(rawBody, 'properties', 'level');
    if (level) {
      const lines = rawBody.slice(0, level.index + level[0].length).split('\n');
      return "The request content was invalid and could not be deserialized: 'Error converting value " + level[1] +
        " to type 'System.Nullable`1[Microsoft.WindowsAzure.ResourceStack.Common.Lock.LockLevel]'. Path 'properties.level', line " +
        lines.length + ', position ' + lines.at(-1).length + ".'.";
    }
  }
  const at = route(url);
  if (!at || typeof error?.message !== 'string') return error?.message;
  const message = error.message;
  const type = `${at.namespace}/${at.type}`.toLowerCase();
  if (type.startsWith('microsoft.authorization/role') && error.code === 'InvalidRequestContent'
      && message.includes('Required property') && rawBody) {
    const end = rawBody.lastIndexOf('}', rawBody.lastIndexOf('}') - 1);
    if (end >= 0) {
      const lines = rawBody.slice(0, end + 1).split('\n');
      return message.replace("Path 'properties'.", `Path 'properties', line ${lines.length}, position ${lines.at(-1).length}.`);
    }
  }
  if (type === 'microsoft.logic/workflows' && error.code === 'InvalidRequestContent' && message.startsWith('Workflow state ')) {
    const token = ownText(rawBody, 'properties', 'state');
    if (token) {
      const lines = rawBody.slice(0, token.index + token[0].length).split('\n');
      return `The request content is not valid and could not be deserialized: 'Error converting value ${token[1]} to type 'System.Nullable\`1[Microsoft.Azure.Workflows.Data.Entities.FlowState]'. Path 'properties.state', line ${lines.length}, position ${lines.at(-1).length}.'.`;
    }
  }
  if (type === 'microsoft.eventgrid/topics' && error.code === 'InvalidRequest' && message === 'The inputSchema value is invalid.') {
    const token = ownText(rawBody, 'properties', 'inputSchema');
    if (token) {
      const lines = rawBody.slice(0, token.index + token[0].length).split('\n');
      return `Error converting value ${token[1]} to type 'System.Nullable\`1[Microsoft.Azure.Events.ResourceProvider.Common.Contracts.InputSchema]'. Path 'properties.inputSchema', line ${lines.length}, position ${lines.at(-1).length}.`;
    }
  }
  if (error.code === 'ResourceNotFound') {
    if (type === 'microsoft.eventgrid/eventsubscriptions' && method === 'GET') return "Event subscription doesn't exist.";
    // Some providers report the missing child itself even when the parent is absent.
    if (method === 'GET' && ['microsoft.netapp/netappaccounts/capacitypools/volumes', 'microsoft.cdn/profiles/afdendpoints',
      'microsoft.cdn/profiles/endpoints', 'microsoft.synapse/workspaces/sqlpools', 'microsoft.datamigration/services/projects',
      'microsoft.insights/actiongroups', 'microsoft.insights/metricalerts'].includes(type)) {
      const namespace = type.startsWith('microsoft.insights/') ? 'Microsoft.Insights' : at.namespace;
      const segments = azureCasing(at.namespace, at.segments).segments;
      return `The Resource '${namespace}/${segments.join('/')}' under resource group '${at.resourceGroup}' was not found. For more details please go to https://aka.ms/ARMResourceNotFoundFix`;
    }
    const generic = /^The Resource '([^']+)' under resource group '([^']+)' was not found\.$/.exec(message);
    if (generic) {
      // For a nested path under a top-level resource that does not exist, Azure names the top-level resource.
      const topLevel = at.segments.slice(0, 2).join('/');
      const missingTop = at.segments.length > 2 && resourceExists && !resourceExists(at, topLevel);
      const local = (/^microsoft\./i.test(generic[1]) ? generic[1].split('/').slice(1) : generic[1].split('/'));
      const cased = azureCasing(at.namespace, missingTop ? at.segments.slice(0, 2) : local);
      const name = `${cased.namespace}/${cased.segments.join('/')}`;
      return `The Resource '${name}' under resource group '${generic[2]}' was not found. For more details please go to https://aka.ms/ARMResourceNotFoundFix`;
    }
    if (/^The parent resource for /.test(message) && at.segments.length >= 2) {
      return `The Resource '${at.namespace}/${at.segments.slice(0, 2).join('/')}' under resource group '${at.resourceGroup}' was not found. For more details please go to https://aka.ms/ARMResourceNotFoundFix`;
    }
  }
  if (error.code === 'ParentResourceNotFound' && at.segments.length >= 3) {
    // Azure reports the nearest type it lists for the provider, and that type's parent.
    const types = at.type.split('/');
    let listed = types.length;
    while (listed > 1 && !azureResourceType(at.namespace, types.slice(0, listed).join('/'))) listed -= 1;
    const named = listed < types.length ? at.segments.slice(0, listed * 2) : at.segments;
    const parent = named.slice(0, named.length % 2 === 0 ? -2 : -1);
    if (parent.length === 0) return message;
    const typeName = azureResourceType(at.namespace, types.slice(0, listed).join('/'))?.resourceType ?? types.slice(0, listed).join('/');
    if (typeName.startsWith('dnszones/')) parent[0] = 'dnszones';
    return `Failed to perform '${actions[method] ?? 'read'}' on resource(s) of type '${typeName}', because the parent resource '${at.prefix}/${parent.join('/')}' could not be found.`;
  }
  if (error.code === 'InvalidRequestContent' && message === 'The tags property must be an object.') {
    const tags = ownText(rawBody, 'tags');
    if (!tags) return message;
    return tagsPathTypes.has(`${at.namespace}/${at.type}`.toLowerCase())
      ? `The request content was invalid and could not be deserialized: 'Error converting value ${tags[1]} to type 'Microsoft.WindowsAzure.ResourceStack.Common.Core.Definitions.Resources.TagsDictionary'. Path 'tags', line 1, position ${tags.index + tags[0].length}.'.`
      : `The request content was invalid and could not be deserialized: 'Error converting value ${tags[1]} to type 'Microsoft.WindowsAzure.Governance.PolicyService.Models.Policy.TagsValidationDictionary'. Path ''.'.`;
  }
  return message;
}
