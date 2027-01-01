import { validateBalancerRules, validateNameAndLocation } from './provider-validation.mjs';
import { validateHeaderValue } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { isIPv4 } from 'node:net';
import { loadBalancerEntry } from '../../core/src/resource-store.mjs';
import { checkTags } from '../../core/src/stored-records.mjs';
import { createHash } from 'node:crypto';
import { capabilityForResourceType } from '../../core/src/azure-tier1-capabilities.mjs';
import { facadeOrigin, readBody, sendJson } from './server-support.mjs';

const lower = value => String(value ?? '').toLowerCase();
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => structuredClone(value);
const guidFor = seed => {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
};
const armError = (status, code, message) => ({ status, body: { error: { code, message } } });
const fail = (status, code, message, details = []) => ({ status, body: { error: { code, message, details } } });
export const gap = message => ({ status: 501, body: { error: { code: 'GlobalStackNetworkShapeNotCaptured', message,
  details: [{ code: 'ExplicitGap', message: 'Capture this request shape against Azure before accepting it locally.' }] } } });
const resourceNotFound = (type, name, group) => armError(404, 'ResourceNotFound',
  `The Resource '${type}/${name}' under resource group '${group}' was not found. For more details please go to https://aka.ms/ARMResourceNotFoundFix`);
const notFound = id => fail(404, 'NotFound', `Resource ${id} not found.`);
export const sameLocation = (left, right) => lower(left).replace(/\s+/g, '') === lower(right).replace(/\s+/g, '');
const locationRequired = () => armError(400, 'LocationRequired', 'The location property is required for this definition.');
const locationConflict = (name, existing, group, requested) => armError(409, 'InvalidResourceLocation',
  `The resource '${name}' already exists in location '${existing}' in resource group '${group}'. A resource with the same name cannot be created in location '${requested}'. Please select a new resource name.`);

// Azure upper-cases the resource group and resource names in back-references and reference errors.
const upperNames = id => String(id).replace(/\/(resourceGroups|virtualNetworks|subnets|networkSecurityGroups|publicIPPrefixes|publicIPAddresses|privateDnsZones)\/([^/]+)/gi,
  (_, key, value) => `/${key}/${value.toUpperCase()}`);

const balancerType = 'Microsoft.Network/loadBalancers';
const balancerChildren = ['backendAddressPools', 'loadBalancingRules'];
const balancerChild = part => balancerChildren.find(key => lower(key) === lower(part));
const nsgType = 'Microsoft.Network/networkSecurityGroups';
const prefixType = 'Microsoft.Network/publicIPPrefixes';
const tableType = 'Microsoft.Network/routeTables';
const asgType = 'Microsoft.Network/applicationSecurityGroups';
const policyType = 'Microsoft.Network/serviceEndpointPolicies';
const definitions = 'serviceEndpointPolicyDefinitions';
const storageScope = /^\/subscriptions\/[^/\s]+(?:\/resourceGroups\/[^/\s]+(?:\/providers\/Microsoft\.Storage\/storageAccounts\/[^/\s]+)?)?$/i;
const types = [nsgType, prefixType, tableType, asgType, policyType];
const contract = 'Microsoft.WindowsAzure.Networking.Nrp.Frontend.Contract.Csm.Public';
const namePattern = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,78}[A-Za-z0-9_])?$/;
const protocols = ['Icmp', 'Tcp', 'Udp', 'Esp', 'Ah', 'Icmpv6', '*'];
const accessValues = ['Allow', 'Deny', 'AlwaysAllow'];
const directionValues = ['Inbound', 'Outbound', 'Both'];
// Azure Public, eastus listServiceTags change 244. Names identify possible
// service tags, not a promise of support for their rule or region semantics.
// Refresh with az network list-service-tags -l eastus --query 'values[].name'.
// Keep the lower-case first segment of each name, including regional entries.
const serviceTagFamilies = new Set(`
actiongroup agentfabric apimanagement appconfiguration applicationinsightsavailability appservice
appservicemanagement autonomousdevelopmentplatform azureactivedirectory
azureactivedirectorydomainservices azureadvancedthreatprotection azurearcinfrastructure azureattestation
azurebackup azurebotservice azurecloud azurecognitivesearch azureconnectors azurecontainerregistry
azurecosmosdb azuredatabricks azuredatabricksmysql azuredatabricksserverless azuredataexplorermanagement
azuredatalake azuredeviceupdate azuredevops azuredevspaces azuredigitaltwins azureeventgrid
azurefrontdoor azurehealthcareapis azureinformationprotection azureiothub azurekeyvault
azureloadtestinginstancemanagement azuremachinelearning azuremachinelearninginference azuremanagedgrafana
azuremonitor azuremonitorforsap azureopendatasets azureportal azurequantum azureremoterendering
azureresourcemanager azuresecuritycenter azuresentinel azuresignalr azuresiterecovery azuresphere
azurespringcloud azurestack azuretrafficmanager azureupdatedelivery azurewebpubsub batchnodemanagement
chaosstudio cognitiveservicesfrontend cognitiveservicesmanagement containerappsmanagement copilotactions
datafactory datafactorymanagement dynamics365businesscentral dynamics365formarketingemail
dynamics365fraudprotection eopexternalpublishedips eventhub gatewaymanager genevaactions grafana
guestandhybridmanagement hdinsight kustoanalytics logicapps logicappsmanagement m365lighthouseprod
m365managementactivityapi m365managementactivityapiwebhook marketplace microsoftazurefluidrelay
microsoftcloudappsecurity microsoftcontainerregistry microsoftdefenderforendpoint
microsoftpurviewpolicydistribution onedscollector powerbi powerplatforminfra powerplatformplex
powerqueryonline sccservice scuba securitycopilot serialconsole servicebus servicefabric sql
sqlmanagement storage storagemover storagesyncservice systemserviceazurespringappsresourceprovider
videoindexer windows365 windowsadmincenter windowsvirtualdesktop zerotrustsegmentation
`.trim().split(/\s+/));

const capturedServiceTags = ['Internet', 'VirtualNetwork', 'AzureLoadBalancer'];
// Azure ignores the read-only fields a GET returns when they are sent back on PUT, stale or altered values included.
const echoedKeys = ['name', 'id', 'type', 'etag'];
const ruleKeys = ['sourceApplicationSecurityGroups', 'destinationApplicationSecurityGroups', 'provisioningState', 'description', 'protocol', 'sourcePortRange', 'destinationPortRange', 'sourceAddressPrefix', 'destinationAddressPrefix',
  'sourcePortRanges', 'destinationPortRanges', 'sourceAddressPrefixes', 'destinationAddressPrefixes', 'access', 'priority', 'direction'];

// [name, description, source, destination, priority, access, direction]
const defaultRules = [
  ['AllowVnetInBound', 'Allow inbound traffic from all VMs in VNET', 'VirtualNetwork', 'VirtualNetwork', 65000, 'Allow', 'Inbound'],
  ['AllowAzureLoadBalancerInBound', 'Allow inbound traffic from azure load balancer', 'AzureLoadBalancer', '*', 65001, 'Allow', 'Inbound'],
  ['DenyAllInBound', 'Deny all inbound traffic', '*', '*', 65500, 'Deny', 'Inbound'],
  ['AllowVnetOutBound', 'Allow outbound traffic from all VMs to all VMs in VNET', 'VirtualNetwork', 'VirtualNetwork', 65000, 'Allow', 'Outbound'],
  ['AllowInternetOutBound', 'Allow outbound traffic from all VMs to Internet', '*', 'Internet', 65001, 'Allow', 'Outbound'],
  ['DenyAllOutBound', 'Deny all outbound traffic', '*', '*', 65500, 'Deny', 'Outbound'],
];

// Offset just past the value at `path` in the compact JSON text of `root`, which Azure reports as the error position.
export function jsonEndOffset(root, path) {
  let offset = 0;
  let node = root;
  for (const key of path) {
    if (Array.isArray(node)) {
      offset += 1 + node.slice(0, key).reduce((total, item) => total + JSON.stringify(item ?? null).length + 1, 0);
    } else {
      for (const [name, value] of Object.entries(node)) {
        if (value === undefined) continue;
        offset += JSON.stringify(name).length + 2;
        if (name === key) break;
        offset += JSON.stringify(value).length;
      }
    }
    node = node[key];
  }
  return offset + JSON.stringify(node).length;
}

function enumError(root, path, value, typeName) {
  const pathText = path.reduce((text, key) => typeof key === 'number' ? `${text}[${key}]` : text ? `${text}.${key}` : key, '');
  return fail(400, 'InvalidRequestFormat', 'Cannot parse the request.', [{ code: 'InvalidJson',
    message: `Error converting value "${value}" to type '${contract}.${typeName}'. Path '${pathText}', line 1, position ${jsonEndOffset(root, path)}.` }]);
}

// Deserialization failure for a string outside the enum; null when the value is absent or usable.
function enumCheck(root, path, value, allowed, supported, typeName, label) {
  if (value === undefined || supported.includes(value)) return null;
  if (typeof value !== 'string') return gap(`A non-string ${label} was not captured against Azure.`);
  if (typeName.startsWith('SecurityRule') && supported.some(item => lower(item) === lower(value))) return null;
  if (!allowed.some(item => lower(item) === lower(value))) return enumError(root, path, value, typeName);
  return gap(`The ${label} value '${value}' was not captured against Azure.`);
}

const validPort = value => value === '*' || (/^\d{1,5}(-\d{1,5})?$/.test(value)
  && value.split('-').every(part => Number(part) <= 65535) && (!value.includes('-') || Number(value.split('-')[0]) <= Number(value.split('-')[1])));
function validIpv4(value) {
  if (!/^(\d{1,3})(\.\d{1,3}){3}(\/\d{1,2})?$/.test(value)) return false;
  const [address, width = '32'] = value.split('/');
  const octets = address.split('.').map(Number);
  if (Number(width) > 32 || octets.some(octet => octet > 255)) return false;
  const ip = octets.reduce((total, octet) => total * 256 + octet, 0);
  return ip % 2 ** (32 - Number(width)) === 0;
}

const given = value => value !== undefined && !(Array.isArray(value) && value.length === 0);

function ruleError(ruleId, properties) {
  const unknown = Object.keys(properties).find(key => !ruleKeys.includes(key));
  if (unknown) return gap(`The security rule property '${unknown}' was not captured against Azure.`);
  for (const side of ['source', 'destination']) {
    for (const kind of ['PortRange', 'AddressPrefix']) {
      const single = properties[`${side}${kind}`];
      const list = properties[`${side}${kind === 'PortRange' ? 'PortRanges' : 'AddressPrefixes'}`];
      if (single !== undefined && typeof single !== 'string') return gap(`A non-string ${side}${kind} was not captured against Azure.`);
      if (list !== undefined && (!Array.isArray(list) || list.some(item => typeof item !== 'string'))) {
        return gap(`${side}${kind} lists must be arrays of strings.`);
      }
      if (single === '' && (given(list) || kind === 'AddressPrefix' && given(properties[`${side}ApplicationSecurityGroups`]))) {
        delete properties[`${side}${kind}`];
        continue;
      }
      if (!given(single) || !given(list)) continue;
      if (kind === 'AddressPrefix') return gap(`Combining ${side}${kind} with its list form was not captured against Azure.`);
      const title = `${side[0].toUpperCase()}${side.slice(1)}PortRange`;
      return fail(400, 'SecurityRuleParametersUnsupportedForPortRanges',
        `Security rule with Id ${ruleId} must specify a non-empty value for either ${title} or ${title}s, but not both.`);
    }
  }
  const missing = `Required security rule parameters are missing for security rule with Id: ${ruleId}.`;
  if (properties.protocol === undefined) {
    return fail(400, 'SecurityRuleParameterMissing', `Required security rule parameter Protocol is missing for security rule with Id: ${ruleId}.`);
  }
  for (const [side, title] of [['source', 'Source'], ['destination', 'Destination']]) {
    const groups = properties[`${side}ApplicationSecurityGroups`];
    if (groups !== undefined && !Array.isArray(groups)) return gap('Application security groups must be a list.');
    const address = given(properties[`${side}AddressPrefix`]) || given(properties[`${side}AddressPrefixes`]);
    if (given(groups) && address) return gap('Combining application security groups and address prefixes is unsupported.');
    if (!given(groups) && !address) {
      return fail(400, 'SecurityRuleParametersMissing',
        `${missing} Security rule must specify ${title}AddressPrefixes, ${title}AddressPrefix, or ${title}ApplicationSecurityGroups.`);
    }
  }
  for (const [side, title] of [['source', 'Source'], ['destination', 'Destination']]) {
    if ((!given(properties[`${side}PortRange`]) || properties[`${side}PortRange`] === '') && !given(properties[`${side}PortRanges`])) {
      return fail(400, 'SecurityRuleParametersMissingForPortRanges', `${missing} Security rule must specify either ${title}PortRange or ${title}PortRanges.`);
    }
  }
  const priority = properties.priority ?? 0;
  if (!Number.isInteger(priority)) return gap('A non-integer security rule priority was not captured against Azure.');
  if (priority < 100 || priority > 4096) {
    return fail(400, 'SecurityRuleInvalidPriority', `Security rule has invalid Priority. Value provided: ${priority} Allowed range 100-4096.`);
  }
  if (properties.access === undefined) {
    return fail(400, 'SecurityRuleInvalidAccessType', `Security rule has invalid Accees type. Value provided: Unknown Allowed values: ${accessValues.join(',')}.`);
  }
  if (properties.direction === undefined) {
    return fail(400, 'SecurityRuleInvalidDirectionType', `Security rule has invalid Direction type. Value provided: Unknown Allowed values: ${directionValues.join(',')}.`);
  }
  if (typeof properties.protocol !== 'string') return gap('A non-string security rule protocol was not captured against Azure.');
  if (!protocols.some(item => lower(item) === lower(properties.protocol))) {
    return fail(400, 'SecurityRuleInvalidProtocol', `Security rule has invalid Protocol. Value provided: ${properties.protocol} Allowed values: ${protocols.join(',')}.`);
  }
  for (const side of ['source', 'destination']) {
    for (const port of [properties[`${side}PortRange`], ...(properties[`${side}PortRanges`] ?? [])]) {
      if (port !== undefined && !validPort(port)) {
        return fail(400, 'SecurityRuleInvalidPortRange',
          `Security rule has invalid Port range. Value provided: ${port}. Value should be an integer OR integer range with '-' delimiter. Valid range 0-65535.`);
      }
    }
  }
  for (const side of ['source', 'destination']) {
    for (const address of [properties[`${side}AddressPrefix`], ...(properties[`${side}AddressPrefixes`] ?? [])]) {
      if (address === undefined || address === '*' || capturedServiceTags.includes(address) || validIpv4(address)) continue;
      const family = address.split('.', 1)[0].toLowerCase();
      if (address === properties[`${side}AddressPrefix`] && serviceTagFamilies.has(family)
        && /^[a-z0-9]+(?:\.[a-z0-9]+)?$/i.test(address)) continue;
      if (address.includes(':') || serviceTagFamilies.has(family) || capturedServiceTags.some(tag => lower(tag) === family)) {
        return gap(`The address prefix '${address}' is outside the captured set (IPv4, *, ${capturedServiceTags.join(', ')}).`);
      }
      return fail(400, 'SecurityRuleInvalidAddressPrefix', `Security rule ${ruleId} has invalid Address prefix. Value provided: ${address}`);
    }
  }
  if (properties.description !== undefined && (typeof properties.description !== 'string' || properties.description.length > 140)) {
    return gap('Security rule descriptions must be strings of at most 140 characters.');
  }
  return null;
}

function conflictError(rules) {
  const seen = new Map();
  for (const rule of rules) {
    const key = `${rule.properties.direction}/${rule.properties.priority}`;
    const earlier = seen.get(key);
    if (!earlier) seen.set(key, rule);
    else {
      return fail(400, 'SecurityRuleConflict',
        `Security rule ${earlier.name} conflicts with rule ${rule.name}. Rules cannot have the same Priority and Direction. To learn more, see aka.ms/nsgrules.`);
    }
  }
  return null;
}

// Azure returns the scalar fields first and always includes the four list forms.
function ruleProperties(input) {
  const pick = key => given(input[key]) ? { [key]: input[key] } : {};
  const groups = key => Array.isArray(input[key]) && input[key].length
    ? { [key]: input[key].map(ref => ({ id: ref?.id })) } : pick(key);
  return {
    provisioningState: 'Succeeded',
    ...pick('sourcePortRange'), ...pick('destinationPortRange'), ...pick('sourceAddressPrefix'), ...pick('destinationAddressPrefix'),
    priority: input.priority,
    ...pick('description'), ...groups('sourceApplicationSecurityGroups'), ...groups('destinationApplicationSecurityGroups'),
    // ARM preserves protocol spelling but canonicalizes access and direction before conflict checks.
    protocol: input.protocol,
    access: accessValues.find(value => lower(value) === lower(input.access)),
    direction: directionValues.find(value => lower(value) === lower(input.direction)),
    sourcePortRanges: input.sourcePortRanges ?? [], destinationPortRanges: input.destinationPortRanges ?? [],
    sourceAddressPrefixes: input.sourceAddressPrefixes ?? [], destinationAddressPrefixes: input.destinationAddressPrefixes ?? [],
  };
}

const statesByStore = new WeakMap();

function groupLists(type, properties) {
  if (lower(type) === 'microsoft.network/networkinterfaces') {
    return [properties.applicationSecurityGroups, ...(properties.ipConfigurations ?? []).map(item => item?.properties?.applicationSecurityGroups)];
  }
  return (properties.securityRules ?? []).flatMap(({ properties: rule }) => [rule.sourceApplicationSecurityGroups, rule.destinationApplicationSecurityGroups]);
}

export function applicationGroupError(store, type, id, properties) {
  for (const list of groupLists(type, properties)) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) return gap('Application security groups must be a list.');
    for (const ref of list) {
      const error = missingNetworkReference(store, ref?.id, 'applicationSecurityGroups', id);
      if (error) return error;
    }
  }
  return null;
}

export function usesApplicationGroup(item, ids) {
  return groupLists(item.type, item.properties).some(list => Array.isArray(list) && list.some(ref => ids.has(lower(ref?.id))));
}

const childKey = type => type === tableType ? 'routes' : type === policyType ? definitions : null;
const invalidDefinition = () => fail(400, 'InvalidRequestFormat', 'Invalid service endpoint policy definition.');
function definitionError(name, entry) {
  const fields = entry?.properties;
  if (entry?.name !== undefined && entry.name !== name) return invalidDefinition();
  if (typeof name !== 'string' || !namePattern.test(name) || !plain(fields)
    || Object.keys(entry).some(key => entry[key] !== undefined && ![...echoedKeys, 'properties'].includes(key))
    || Object.keys(fields).some(key => !['service', 'serviceResources', 'description', 'provisioningState'].includes(key))) return invalidDefinition();
  const { service, serviceResources, description } = fields;
  const scope = service === 'Microsoft.Storage' ? storageScope : service === 'Global' ? /^\/services\/Azure[\w.-]+$/ : null;
  if (!scope || !Array.isArray(serviceResources) || !serviceResources.length
    || serviceResources.some(value => typeof value !== 'string' || !scope.test(value))
    || description !== undefined && (typeof description !== 'string' || description.length > 140)) return invalidDefinition();
  return null;
}

function routeError(name, body, includeName = false) {
  if (typeof name !== 'string' || !namePattern.test(name)) return gap('Invalid route name.');
  if (!plain(body) || !plain(body.properties)) return fail(400, 'InvalidRequestFormat', 'Cannot parse the request.');
  if (body.name !== undefined && body.name !== name) return gap('Route name differs from the URL.');
  if (Object.keys(body).some(key => body[key] !== undefined && ![...echoedKeys, 'properties', 'tags'].includes(key))
    || Object.keys(body.properties).some(key => !['addressPrefix', 'nextHopType', 'nextHopIpAddress', 'hasBgpOverride', 'provisioningState'].includes(key))) {
    return gap('Unsupported route field.');
  }
  if (body.tags !== undefined && (!plain(body.tags) || Object.values(body.tags).some(value => typeof value !== 'string'))) return gap('Tags must be an object of strings.');
  checkTags(tableType + '/routes', body.tags);
  const { addressPrefix, nextHopType, nextHopIpAddress, hasBgpOverride = false } = body.properties;
  if (typeof addressPrefix !== 'string' || (!/^[a-z][a-z0-9.]*$/i.test(addressPrefix)
    && (!addressPrefix.includes('/') || !isIPv4(addressPrefix.split('/')[0]) || !validIpv4(addressPrefix)))) {
    return fail(400, 'InvalidAddressPrefix', 'A route requires an IPv4 network prefix or service tag.');
  }
  if (!['VirtualNetworkGateway', 'VnetLocal', 'Internet', 'VirtualAppliance', 'None'].includes(nextHopType)) {
    return fail(400, 'InvalidNextHopType', 'Invalid next hop type.');
  }
  if (nextHopType === 'VirtualAppliance' && (nextHopIpAddress == null || nextHopIpAddress === '')) {
    return fail(400, 'MissingNextHopIpAddress', includeName
      ? `NextHopIpAddress cannot be Null or Empty in route ${name} when NextHopType is VirtualAppliance.`
      : 'NextHopIpAddress is required when NextHopType is VirtualAppliance.');
  }
  if (nextHopType === 'VirtualAppliance' ? typeof nextHopIpAddress !== 'string' || !isIPv4(nextHopIpAddress) : nextHopIpAddress != null) {
    return fail(400, 'InvalidNextHopIpAddress', 'Invalid next hop IP address.');
  }
  if (typeof hasBgpOverride !== 'boolean') return gap('hasBgpOverride must be a boolean.');
  return null;
}

export function createNetworkSecurityPlane({ store }) {
  if (!statesByStore.has(store)) statesByStore.set(store, { operations: new Map() });
  const state = statesByStore.get(store);
  const resourceId = (route, typePath) => `/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/Microsoft.Network/${typePath}`;
  const stored = id => store.resources.get(lower(id));
  const etagFor = (id, content) => `W/"${guidFor(`globalstack:etag:${lower(id)}:${JSON.stringify(content)}`)}"`;

  const save = (...write) => store.atomic(() => saveRecord(...write));
  function saveRecord(route, typePath, type, { location, tags, sku, properties, etag }) {
    store.putResource({ subscriptionId: route.subscriptionId, resourceGroupName: route.resourceGroupName, providerNamespace: 'Microsoft.Network',
      typePath, body: { location, tags: tags ?? {}, sku }, apiVersion: route.apiVersion, capability: capabilityForResourceType(type) });
    const resource = stored(resourceId(route, typePath));
    // Azure returns tags only when the last PUT sent them, an empty object included.
    if (tags === undefined) resource.globalstack.tagsOmitted = true;
    store.change(resource, { sku: resource.sku, identity: resource.identity, kind: resource.kind, properties, etag });
    return resource;
  }

  function envelopeError(body, name, existing, route, id, type, allowed) {
    if (!plain(body)) return fail(400, 'InvalidRequestFormat', 'Cannot parse the request.');
    if (!namePattern.test(name)) return gap(`The resource name '${name}' was not captured against Azure.`);
    if (body.name !== undefined && body.name !== name) {
      return armError(400, 'MismatchingResourceName', `The provided resource name '${body.name}' did not match the name in the Url '${name}'.`);
    }
    if (body.id !== undefined && lower(body.id) !== lower(id) || body.type !== undefined && lower(body.type) !== lower(type)) {
      return gap('A body id or type that differs from the request URL was not captured against Azure.');
    }
    if (typeof body.location !== 'string' || !body.location.trim()) return locationRequired();
    if (existing && !sameLocation(existing.location, body.location)) {
      return locationConflict(name, existing.location, route.resourceGroupName, body.location);
    }
    const refused = !existing && validateNameAndLocation(type, body.location, route);
    if (refused) return refused;
    const unknown = Object.keys(body).find(key => body[key] !== undefined && ![...echoedKeys, ...allowed].includes(key));
    if (unknown) return gap(`The top-level property '${unknown}' was not captured against Azure.`);
    if (body.tags !== undefined && (!plain(body.tags) || Object.values(body.tags).some(value => typeof value !== 'string'))) {
      return gap('Tags must be an object of strings.');
    }
    if (body.properties !== undefined && !plain(body.properties)) return gap('A non-object properties value was not captured against Azure.');
    return null;
  }

  // Network security groups

  function subnetsUsing(id) {
    const target = lower(id);
    return [...store.resources.values()]
      .filter(item => lower(item.type) === 'microsoft.network/virtualnetworks/subnets' && lower(item.properties?.networkSecurityGroup?.id) === target)
      .map(item => upperNames(item.id)).sort();
  }

  function groupView(resource, provisioningState = 'Succeeded') {
    const stamp = rule => ({ ...rule, etag: resource.etag, properties: { ...rule.properties, provisioningState } });
    const subnets = subnetsUsing(resource.id);
    return clone({
      name: resource.name, id: resource.id, etag: resource.etag, type: nsgType, location: resource.location,
      ...(resource.globalstack?.tagsOmitted ? {} : { tags: resource.tags }),
      properties: {
        provisioningState, resourceGuid: resource.properties.resourceGuid,
        securityRules: resource.properties.securityRules.map(stamp),
        defaultSecurityRules: resource.properties.defaultSecurityRules.map(stamp),
        ...(subnets.length ? { subnets: subnets.map(id => ({ id })) } : {}),
      },
    });
  }

  function storeGroup(route, name, { location, tags, rules, existing }) {
    const id = resourceId(route, `networkSecurityGroups/${name}`);
    const content = { tags: tags ?? {}, rules: rules.map(rule => [rule.name, rule.properties]) };
    const etag = etagFor(id, content);
    // A tags-only update completes in the response; a rule change reports Updating first.
    const changed = !existing || JSON.stringify(content.rules) !== JSON.stringify(existing.properties.securityRules.map(rule => [rule.name, rule.properties]));
    const child = (kind, ruleName, properties) => ({ name: ruleName, id: `${id}/${kind}/${ruleName}`, etag,
      type: `${nsgType}/${kind}`, properties });
    const resource = save(route, `networkSecurityGroups/${name}`, nsgType, { location, tags, etag, properties: {
      provisioningState: 'Succeeded',
      resourceGuid: existing?.properties.resourceGuid ?? guidFor(`globalstack:nsg:${lower(id)}`),
      securityRules: rules.map(rule => child('securityRules', rule.name, rule.properties)),
      defaultSecurityRules: defaultRules.map(([ruleName, description, source, destination, priority, access, direction]) => child('defaultSecurityRules', ruleName,
        ruleProperties({ sourcePortRange: '*', destinationPortRange: '*', sourceAddressPrefix: source, destinationAddressPrefix: destination,
          priority, description, protocol: '*', access, direction }))),
    } });
    return { resource, changed };
  }

  function putGroup(route, name, body, validateOnly = false) {
    const id = resourceId(route, `networkSecurityGroups/${name}`);
    const existing = stored(id);
    const invalid = envelopeError(body, name, existing, route, id, nsgType, ['location', 'tags', 'properties']);
    if (invalid) return invalid;
    const unknown = Object.keys(body.properties ?? {})
      .find(key => !['securityRules', 'provisioningState', 'resourceGuid', 'defaultSecurityRules', 'subnets'].includes(key));
    if (unknown) return gap(`The network security group property '${unknown}' was not captured against Azure.`);
    const input = body.properties?.securityRules ?? [];
    if (!Array.isArray(input) || input.some(rule => !plain(rule))) return gap('securityRules must be an array of rule objects.');
    const names = new Set();
    for (const rule of input) {
      if (rule.name === undefined || rule.name === null) {
        return fail(400, 'InvalidRequestFormat', 'Cannot parse the request.', [{ code: 'InvalidRequestFormat', message: 'System.ArgumentException: item.Name is null' }]);
      }
      if (typeof rule.name !== 'string' || !namePattern.test(rule.name)) return gap(`The security rule name '${rule.name}' was not captured against Azure.`);
      if (names.has(lower(rule.name))) {
        return fail(400, 'InvalidRequestFormat', 'Cannot parse the request.', [{ code: 'DuplicateResourceName',
          message: `Resource /subscriptions//resourceGroups//providers/Microsoft.Network/networkSecurityGroups/ has two child resources with the same name (${rule.name}).` }]);
      }
      names.add(lower(rule.name));
      const extra = Object.keys(rule).find(key => ![...echoedKeys, 'properties'].includes(key));
      if (extra) return gap(`The inline security rule field '${extra}' was not captured against Azure.`);
      if (!plain(rule.properties)) return gap('An inline security rule without properties was not captured against Azure.');
    }
    for (const [index, rule] of input.entries()) {
      const path = ['properties', 'securityRules', index, 'properties'];
      const parse = enumCheck(body, [...path, 'access'], rule.properties.access, accessValues, ['Allow', 'Deny'], 'SecurityRuleAccess', 'access')
        ?? enumCheck(body, [...path, 'direction'], rule.properties.direction, directionValues, ['Inbound', 'Outbound'], 'SecurityRuleDirection', 'direction');
      if (parse) return parse;
    }
    for (const rule of input) {
      const invalidRule = ruleError(`${id}/securityRules/${rule.name}`, rule.properties);
      if (invalidRule) return invalidRule;
    }
    const rules = input.map(rule => ({ name: rule.name, properties: ruleProperties(rule.properties) }));
    const conflict = conflictError(rules);
    if (conflict) return conflict;
    if (validateOnly) return null;
    const missing = applicationGroupError(store, nsgType, id, { securityRules: rules });
    if (missing) return missing;
    const { resource, changed } = storeGroup(route, name, { location: existing?.location ?? body.location, tags: body.tags, rules, existing });
    return { status: existing ? 200 : 201, body: groupView(resource, changed ? 'Updating' : 'Succeeded'), operation: true, retryAfter: changed };
  }

  function putRule(route, groupName, name, body) {
    const groupId = resourceId(route, `networkSecurityGroups/${groupName}`);
    const group = stored(groupId);
    if (!group) return resourceNotFound(nsgType, groupName, route.resourceGroupName);
    if (!plain(body)) return fail(400, 'InvalidRequestFormat', 'Cannot parse the request.');
    if (!namePattern.test(name)) return gap(`The security rule name '${name}' was not captured against Azure.`);
    const extra = Object.keys(body).find(key => body[key] !== undefined && ![...echoedKeys, 'properties'].includes(key));
    if (extra) return gap(`The security rule field '${extra}' was not captured against Azure.`);
    if (body.name !== undefined && body.name !== name) return gap('A security rule body name that differs from the request URL was not captured against Azure.');
    if (!plain(body.properties)) return gap('A security rule without properties was not captured against Azure.');
    const invalid = enumCheck(body, ['properties', 'access'], body.properties.access, accessValues, ['Allow', 'Deny'], 'SecurityRuleAccess', 'access')
      ?? enumCheck(body, ['properties', 'direction'], body.properties.direction, directionValues, ['Inbound', 'Outbound'], 'SecurityRuleDirection', 'direction')
      ?? ruleError(`${groupId}/securityRules/${name}`, body.properties);
    if (invalid) return invalid;
    const missing = applicationGroupError(store, nsgType, groupId, { securityRules: [body] });
    if (missing) return missing;
    const current = group.properties.securityRules.map(rule => ({ name: rule.name, properties: rule.properties }));
    const index = current.findIndex(rule => lower(rule.name) === lower(name));
    const next = { name: index >= 0 ? current[index].name : name, properties: ruleProperties(body.properties) };
    const conflict = conflictError([...current.filter((_, position) => position !== index), next]);
    if (conflict) return conflict;
    const rules = index >= 0 ? current.map((rule, position) => position === index ? next : rule) : [...current, next];
    const { resource, changed } = storeGroup(route, group.name, { location: group.location, tags: group.tags, rules, existing: group });
    const rule = groupView(resource, changed ? 'Updating' : 'Succeeded').properties.securityRules.find(item => item.name === next.name);
    return { status: index >= 0 ? 200 : 201, body: rule, operation: true, retryAfter: changed };
  }

  function networkSubnets() {
    const targets = new Map();
    for (const subnet of store.resources.ofType('Microsoft.Network/virtualNetworks/subnets')) {
      const refs = [subnet.properties.routeTable, ...(subnet.properties.serviceEndpointPolicies ?? [])];
      for (const key of new Set(refs.map(ref => lower(ref?.id)))) {
        if (!key) continue;
        if (!targets.has(key)) targets.set(key, []);
        targets.get(key).push(upperNames(subnet.id));
      }
    }
    return targets;
  }

  const subnetsFor = (id, targets = networkSubnets()) => targets.get(lower(id))?.sort().map(id => ({ id }));

  function networkView(resource, provisioningState = 'Succeeded', subnets) {
    const { name, id, etag, type, location, tags } = resource;
    const properties = clone(resource.properties);
    properties.provisioningState = provisioningState;
    const key = childKey(type);
    if (key) {
      for (const item of properties[key]) item.properties.provisioningState = provisioningState;
      if (subnets) properties.subnets = subnets;
    }
    return { name, id, etag, type, location, ...(resource.globalstack?.tagsOmitted ? {} : { tags }), properties };
  }

  function networkList(resources) {
    const targets = childKey(resources[0]?.type) && networkSubnets();
    return resources.map(item => networkView(item, 'Succeeded', targets && subnetsFor(item.id, targets)));
  }

  function parentBody({ location, tags, properties, type }, entries) {
    return { location, tags, properties: { ...properties, [childKey(type)]: entries } };
  }

  function putNetwork(route, body, validateOnly = false) {
    const [kind, name, collection, child, ...rest] = route.typePath.split('/');
    const type = types.find(item => lower(item) === 'microsoft.network/' + lower(kind));
    const existing = stored(resourceId(route, kind + '/' + name));
    const key = childKey(type);
    const path = type.split('/')[1] + '/' + (key && existing ? existing.name : name);
    const id = resourceId(route, path);
    let position, replacing;
    if (collection) {
      if (!key || lower(collection) !== lower(key) || !child || rest.length) return unsupported(route);
      const error = key === definitions ? definitionError(child, body) : routeError(child, body, !validateOnly);
      if (error || validateOnly) return error;
      if (!existing) return resourceNotFound(type, name, route.resourceGroupName);
      const entries = existing.properties[key].slice();
      const index = entries.findIndex(item => lower(item.name) === lower(child));
      replacing = index >= 0;
      position = replacing ? index : entries.length;
      entries[position] = { ...body, name: entries[position]?.name ?? child };
      body = parentBody(existing, entries);
    }
    if (!name) return unsupported(route);
    const invalid = envelopeError(body, name, existing, route, id, type, ['location', 'tags', 'properties']);
    if (invalid) return invalid;
    const invalidHeader = operationError(route, existing?.location ?? body.location, route.apiVersion);
    if (invalidHeader) return invalidHeader;
    checkTags(type, body.tags);
    const p = body.properties ?? {};
    const allowed = type === policyType ? ['resourceGuid', 'subnets', definitions]
      : type === tableType ? ['resourceGuid', 'routes', 'subnets', 'disableBgpRoutePropagation'] : [];
    if (Object.keys(p).some(key => key !== 'provisioningState' && !allowed.includes(key))) return gap('Unsupported network property.');
    const properties = { provisioningState: 'Succeeded' };
    if (type === policyType) {
      const { serviceEndpointPolicyDefinitions: entries = [] } = p;
      if (!Array.isArray(entries)) return invalidDefinition();
      const names = new Set();
      properties.resourceGuid = existing?.properties.resourceGuid ?? guidFor('globalstack:policy:' + lower(id));
      properties[definitions] = [];
      for (const entry of entries) {
        const name = entry?.name;
        const error = definitionError(name, entry);
        if (error) return error;
        if (names.has(lower(name))) return invalidDefinition();
        names.add(lower(name));
        const { service, serviceResources, description } = entry.properties;
        properties[definitions].push({ name, id: id + '/' + definitions + '/' + name, type: type + '/' + definitions,
          properties: { provisioningState: 'Succeeded', service, serviceResources, ...(description !== undefined && { description }) } });
      }
    }
    if (type === tableType) {
      const { routes = [], disableBgpRoutePropagation = false } = p;
      if (!Array.isArray(routes) || typeof disableBgpRoutePropagation !== 'boolean') return gap('Invalid route table properties.');
      const names = new Set();
      properties.resourceGuid = existing?.properties.resourceGuid ?? guidFor('globalstack:routeTable:' + lower(id));
      properties.disableBgpRoutePropagation = disableBgpRoutePropagation;
      properties.routes = [];
      for (const item of routes) {
        const error = routeError(item?.name, item);
        if (error) return error;
        if (names.has(lower(item.name))) return fail(400, 'InvalidRequestFormat', 'Duplicate route name.');
        names.add(lower(item.name));
        const { addressPrefix, nextHopType, nextHopIpAddress, hasBgpOverride = false } = item.properties;
        properties.routes.push({ name: item.name, id: id + '/routes/' + item.name, type: tableType + '/routes',
          ...(item.tags ? { tags: item.tags } : {}), properties: { provisioningState: 'Succeeded', addressPrefix, nextHopType,
            ...(nextHopIpAddress ? { nextHopIpAddress } : {}), hasBgpOverride } });
      }
    }
    if (validateOnly) return null;
    const etag = etagFor(id, { properties, tags: body.tags ?? {} });
    for (const item of properties[key] ?? []) item.etag = etag;
    const content = p => [p.disableBgpRoutePropagation, p[key]?.map(item => [item.name, item.properties])];
    const changed = !existing || JSON.stringify(content(existing.properties)) !== JSON.stringify(content(properties));
    const resource = save(route, path, type, { location: existing?.location ?? body.location, tags: body.tags, properties, etag });
    const provisioningState = changed ? 'Updating' : 'Succeeded';
    const view = child ? clone(resource.properties[key][position]) : networkView(resource, provisioningState);
    if (child) view.properties.provisioningState = provisioningState;
    return { status: (child ? replacing : existing) ? 200 : 201, operation: true, retryAfter: changed, body: view };
  }

  // Public IP prefixes

  function natGatewayUsing(id) {
    const target = lower(id);
    for (const item of store.resources.values()) {
      if (lower(item.type) === 'microsoft.network/natgateways' && item.properties?.publicIpPrefixes?.some(ref => lower(ref?.id) === target)) return item.id;
    }
    return null;
  }

  function prefixView(resource, provisioningState = 'Succeeded') {
    const natGateway = natGatewayUsing(resource.id);
    const { resourceGuid, prefixLength, publicIPAddressVersion, ipPrefix, ipTags } = resource.properties;
    return clone({
      name: resource.name, id: resource.id, etag: resource.etag, type: prefixType, location: resource.location,
      ...(resource.globalstack?.tagsOmitted ? {} : { tags: resource.tags }),
      properties: { provisioningState, resourceGuid, prefixLength, publicIPAddressVersion,
        ...(natGateway ? { natGateway: { id: natGateway } } : {}),
        // Azure allocates the range after accepting the request.
        ...(provisioningState === 'Succeeded' ? { ipPrefix } : {}), ipTags },
      sku: resource.sku,
    });
  }

  function localPrefix(id, prefixLength) {
    const digest = createHash('sha256').update(`globalstack:network:publicipprefix:${lower(id)}`).digest();
    const size = 2 ** (32 - prefixLength);
    return `20.${(digest[0] % 200) + 20}.${digest[1]}.${Math.floor(digest[2] / size) * size}/${prefixLength}`;
  }

  function putPrefix(route, name, body) {
    const id = resourceId(route, `publicIPPrefixes/${name}`);
    const existing = stored(id);
    const invalid = envelopeError(body, name, existing, route, id, prefixType, ['location', 'tags', 'properties', 'sku', 'zones']);
    if (invalid) return invalid;
    const properties = body.properties ?? {};
    const unknown = Object.keys(properties)
      .find(key => !['prefixLength', 'publicIPAddressVersion', 'provisioningState', 'resourceGuid', 'ipPrefix', 'natGateway', 'ipTags'].includes(key));
    if (unknown) return gap(`The public IP prefix property '${unknown}' was not captured against Azure.`);
    if (![body.zones, properties.ipTags].every(list => list === undefined || Array.isArray(list) && list.length === 0)) {
      return gap('Public IP prefix zones and ipTags were captured against Azure only as empty lists.');
    }
    const version = enumCheck(body, ['properties', 'publicIPAddressVersion'], properties.publicIPAddressVersion, ['IPv4', 'IPv6'], ['IPv4'], 'IpVersion', 'publicIPAddressVersion');
    if (version) return version;
    if (body.sku !== undefined && !plain(body.sku)) return gap('A non-object sku was not captured against Azure.');
    if (body.sku?.name === undefined || body.sku.name === 'Basic') {
      return fail(400, 'PublicIpPrefixFeatureBasicSkuNotAllowed', `Basic sku is not supported for Public IP Prefix ${id}.`);
    }
    if (body.sku.name !== 'Standard' || !['Regional', undefined].includes(body.sku.tier) || Object.keys(body.sku).some(key => !['name', 'tier'].includes(key))) {
      return gap('Only the Standard regional public IP prefix sku was captured against Azure.');
    }
    const prefixLength = properties.prefixLength ?? 0;
    if (!Number.isInteger(prefixLength)) return gap('A non-integer prefixLength was not captured against Azure.');
    if (prefixLength < 28 || prefixLength > 31) {
      return fail(400, 'SpecifiedPrefixLengthNotSupported',
        `Specified PrefixLength ${prefixLength} for PublicIpPrefix ${id} is outside limits. Minimum PrefixLength 28 Maximum PrefixLength 31.`);
    }
    if (existing && existing.properties.prefixLength !== prefixLength) {
      return fail(400, 'ExistingPublicIpPrefixCannotBeModified', `Cannot modify existing PublicIpPrefix ${id}.`);
    }
    const etag = etagFor(id, { tags: body.tags ?? {}, prefixLength });
    const resource = save(route, `publicIPPrefixes/${name}`, prefixType, { location: existing?.location ?? body.location, tags: body.tags, etag,
      sku: { name: 'Standard', tier: 'Regional' }, properties: {
        provisioningState: 'Succeeded',
        resourceGuid: existing?.properties.resourceGuid ?? guidFor(`globalstack:publicipprefix:${lower(id)}`),
        prefixLength, publicIPAddressVersion: 'IPv4',
        ipPrefix: existing?.properties.ipPrefix ?? localPrefix(id, prefixLength), ipTags: [],
      } });
    return { status: existing ? 200 : 201, body: prefixView(resource, existing ? 'Succeeded' : 'Updating'), operation: true, retryAfter: !existing };
  }

  function validatePools(top, body) {
    const pools = body.properties?.backendAddressPools ?? body.backendAddressPools ?? [];
    const kept = new Set(pools.map(pool => lower(pool?.name)));
    const removed = new Set((top?.properties.backendAddressPools ?? []).filter(pool => !kept.has(lower(pool.name)))
      .map(pool => lower(pool.id ?? loadBalancerEntry(top.id, 'backendAddressPools', pool).id)));
    for (const key of ['loadBalancingRules', 'outboundRules']) {
      const rules = body.properties?.[key] ?? body[key] ?? [];
      for (const rule of rules) {
        const backendAddressPools = rule?.properties?.backendAddressPools ?? [];
        if (!Array.isArray(backendAddressPools)) return fail(400, 'InvalidRequestFormat', 'Expected a pool collection.');
        for (const ref of [rule?.properties?.backendAddressPool, ...backendAddressPools]) {
          if (ref == null) continue;
          if (typeof ref.id !== 'string') return fail(400, 'InvalidRequestFormat', 'Expected a backend pool ID.');
          if (removed.has(lower(ref.id))) return fail(400, 'BackendAddressPoolInUse', 'A rule references this backend pool.');
        }
      }
    }
  }

  function putBalancerChild(route, parent, collection, name, body) {
    const top = stored(resourceId(route, 'loadBalancers/' + parent));
    if (!top) return resourceNotFound(balancerType, parent, route.resourceGroupName);
    const rule = collection === 'loadBalancingRules';
    if (!plain(body) || !namePattern.test(name) || body.properties !== undefined && !plain(body.properties)) {
      return fail(400, 'InvalidRequestFormat', rule ? 'Invalid load balancing rule.' : 'Invalid backend pool.');
    }
    if (body.name !== undefined && (typeof body.name !== 'string' || lower(body.name) !== lower(name))) {
      return armError(400, 'MismatchingResourceName', 'The ' + (rule ? 'rule' : 'pool') + ' name must match the request path.');
    }
    if (rule) {
      const error = validateBalancerRules([body], top.properties.probes, top.id)
        ?? validatePools(undefined, { loadBalancingRules: [body] });
      if (error) return error;
    }
    const pools = (top.properties[collection] ?? []).slice();
    const index = pools.findIndex(pool => typeof pool?.name === 'string' && lower(pool.name) === lower(name));
    const current = loadBalancerEntry(top.id, collection, pools[index]);
    const pool = loadBalancerEntry(top.id, collection, { ...body, name: current?.name ?? name });
    const changed = !isDeepStrictEqual(current, pool);
    pools[index < 0 ? pools.length : index] = pool;
    store.change(top, { properties: { ...top.properties, [collection]: pools } });
    const view = clone(pool);
    if (changed) view.properties.provisioningState = 'Updating';
    return { status: index < 0 ? 201 : 200, operation: true, retryAfter: changed, body: view };
  }

  function owns(resourceType) {
    const type = lower(resourceType);
    return balancerChildren.some(key => type === lower(balancerType + '/' + key)) || types.some(owned => type === lower(owned) || type.startsWith(`${lower(owned)}/`));
  }
  const unsupported = route => gap(`The route ${route.typePath} is unsupported.`);

  function put({ providerRoute, apiVersion, body }) {
    const route = { ...providerRoute, apiVersion };
    const parts = providerRoute.typePath.split('/');
    const kind = parts.filter((_, index) => index % 2 === 0).map(lower).join('/');
    if (['routetables', 'applicationsecuritygroups', 'serviceendpointpolicies'].includes(lower(parts[0]))) return putNetwork(route, body);
    if (lower(parts[0]) === 'loadbalancers' && parts.length === 4) return putBalancerChild(route, parts[1], balancerChild(parts[2]), parts[3], body);
    if (kind === 'networksecuritygroups' && parts.length === 2) return putGroup(route, parts[1], body);
    if (kind === 'networksecuritygroups/securityrules' && parts.length === 4) return putRule(route, parts[1], parts[3], body);
    if (kind === 'publicipprefixes' && parts.length === 2) return putPrefix(route, parts[1], body);
    return unsupported(providerRoute);
  }

  const operationBase = (req, route, location) => `${req ? facadeOrigin(req) : ''}/subscriptions/${route.subscriptionId}/providers/Microsoft.Network/locations/${lower(location).replace(/\s+/g, '')}`;
  function operationError(route, location, apiVersion, req) {
    // Both operation headers have the same variable fields apart from a generated UUID.
    try { validateHeaderValue('azure-asyncoperation', `${operationBase(req, route, location)}?api-version=${apiVersion}`); }
    catch { return fail(400, 'InvalidRequestFormat', 'Invalid operation URL.'); }
  }

  function operationHeaders(req, route, location, apiVersion, { result = false, retryAfter = '1', scope } = {}) {
    const id = store.random.uuid();
    state.operations.set(id, scope);
    if (state.operations.size > 1000) state.operations.delete(state.operations.keys().next().value);
    const base = operationBase(req, route, location);
    return { 'azure-asyncoperation': `${base}/operations/${id}?api-version=${apiVersion}`,
      ...(result ? { location: `${base}/operationResults/${id}?api-version=${apiVersion}` } : {}), ...(retryAfter ? { 'retry-after': retryAfter } : {}) };
  }

  function deletionBlock(resource) {
    if (resource.type === policyType && networkSubnets().has(lower(resource.id))) {
      return fail(400, 'InUseServiceEndpointPolicyCannotBeDeleted', 'A subnet uses this service endpoint policy.');
    }
    if (resource.type === tableType && networkSubnets().has(lower(resource.id))) {
      return fail(400, 'InUseRouteTableCannotBeDeleted', `Route table ${resource.id} is in use by a subnet.`);
    }
    if (resource.type === asgType) {
      const ids = new Set([lower(resource.id)]);
      for (const type of [nsgType, 'Microsoft.Network/networkInterfaces']) {
        for (const item of store.resources.ofType(type)) {
          if (usesApplicationGroup(item, ids)) {
            return fail(400, 'InUseApplicationSecurityGroupCannotBeDeleted', `Application security group ${resource.id} is in use by ${item.id}.`);
          }
        }
      }
    }
    if (lower(resource?.type) === lower(nsgType)) {
      const subnets = subnetsUsing(resource.id);
      if (subnets.length) {
        return fail(400, 'InUseNetworkSecurityGroupCannotBeDeleted',
          `Network security group ${resource.id} cannot be deleted because it is in use by the following resources: ${subnets.join(', ')}. In order to delete the Network security group, remove the association with the resource(s). To learn how to do this, see aka.ms/deletensg.`);
      }
    }
    if (lower(resource?.type) === lower(prefixType)) {
      const natGateway = natGatewayUsing(resource.id);
      if (natGateway) {
        return fail(400, 'PublicIpPrefixInUseCannotBeDeleted', `PublicIpPrefix ${resource.id} used by resource ${natGateway} cannot be deleted.`);
      }
    }
    return null;
  }

  function readView(resource) {
    if (resource.type === nsgType) return groupView(resource);
    if (resource.type === prefixType) return prefixView(resource);
    const key = childKey(resource.type);
    return networkView(resource, 'Succeeded', key && subnetsFor(resource.id));
  }

  function readPreview(id, resource) {
    if (resource && types.includes(resource.type)) return readView(resource);
    const parent = stored(id.split('/').slice(0, -2).join('/'));
    if (!parent) return resource;
    const collection = id.split('/').at(-2).toLowerCase();
    const key = Object.keys(parent.properties ?? {}).find(field => field.toLowerCase() === collection);
    return (parent.type === nsgType || parent.type === balancerType || childKey(parent.type) === key && key)
      && Array.isArray(parent.properties[key])
      ? parent.properties[key].find(entry => lower(entry.id) === lower(id)) ?? resource : resource;
  }

  // `write` is the server's PUT path, so policy and put hooks apply before this plane's put runs.
  async function handle({ req, res, method, providerRoute, apiVersion, write, onDelete }) {
    const send = result => sendJson(res, result.status, result.body, result.headers ?? {});
    const parts = providerRoute.typePath.split('/');
    const kind = lower(parts[0]);
    const type = types.find(item => lower(item) === 'microsoft.network/' + kind);
    if (kind === 'loadbalancers' && method !== 'GET' && !(parts[3] && ['PUT', 'DELETE'].includes(method))) {
      return send(armError(501, 'GlobalStackResourceTypeNotEmulated', 'Unsupported backend pool operation.'));
    }
    const key = childKey(type);
    const supportsTags = key || type === asgType;
    const group = providerRoute.resourceGroupName;
    if (!store.getResourceGroup(providerRoute.subscriptionId, group)) {
      return send(armError(404, 'ResourceGroupNotFound', `Resource group '${group}' could not be found.`));
    }
    let body = method === 'PUT' || method === 'PATCH' ? await readBody(req) : null;
    const top = parts[1] && stored(resourceId(providerRoute, parts.slice(0, 2).join('/')));
    const view = supportsTags ? networkView : type === prefixType ? prefixView : groupView;
    const children = key && lower(parts[2]) === lower(key) && parts.length <= 4;
    const item = children && top?.properties[key].find(entry => lower(entry.name) === lower(parts[3]));
    const tagUpdate = method === 'PATCH';
    if (method === 'PATCH' && (supportsTags || type === prefixType || type === nsgType) && (parts.length === 2 || children && type === tableType && parts.length === 4)) {
      if (!top) return send(resourceNotFound(type, parts[1], group));
      if (children && !item) return send(notFound(resourceId(providerRoute, providerRoute.typePath)));
      if (!children && plain(body)) {
        if (body.properties !== undefined) {
          return send(fail(400, 'OnlyTagsSupportedForPatch', 'PATCH request content includes properties property. Only tags property is currently supported.'));
        }
        if (body.tags === null) body = { ...body, tags: {} };
      }
      if (type === nsgType && (!plain(body?.tags) || Object.values(body.tags).some(value => typeof value !== 'string'))) {
        return send(fail(400, 'InvalidRequestFormat', 'Expected tags with string values.'));
      }
      if (!plain(body) || !plain(body.tags) || Object.keys(body).some(key => key !== 'tags')) return send(gap('Only tag updates are supported.'));
      // Policy sees a group as a read shows it, with its subnets.
      body = { tags: body.tags, properties: type === nsgType ? groupView(top).properties : (item || top).properties, ...(item ? {} : { location: top.location }) };
      if (type === prefixType) body.sku = top.sku;
      method = 'PUT';
    }
    const location = top?.location ?? (typeof body?.location === 'string' ? body.location : '');
    if (method === 'PUT' || method === 'DELETE') {
      const invalid = operationError(providerRoute, location, apiVersion, req);
      if (invalid) return send(invalid);
    }
    if (method === 'PUT') {
      const subnets = key && parts.length === 2 && subnetsFor(resourceId(providerRoute, providerRoute.typePath));
      const result = write(body, tagUpdate);
      if (!result.operation) return send({ status: result.status, body: result.body });
      if (subnets) result.body.properties.subnets = subnets;
      return send({ status: result.status, body: result.body,
        headers: operationHeaders(req, providerRoute, location, apiVersion, { retryAfter: result.retryAfter && (type === prefixType ? '3' : '1') }) });
    }
    if (parts.length === 1 && method === 'GET') {
      if (supportsTags) return sendJson(res, 200, { value: networkList(store.listResourcesByType(providerRoute)) });
      return sendJson(res, 200, { value: [...store.resources.values()].filter(item => lower(item.type) === lower(type)
        && lower(item.id).startsWith(lower(resourceId(providerRoute, `${parts[0]}/`)))).map(item => view(item)) });
    }
    if (kind === 'loadbalancers') {
      const name = parts[3];
      if (!top) return send(resourceNotFound(balancerType, parts[1], group));
      const collection = balancerChild(parts[2]);
      const entries = top.properties[collection] ?? [];
      if (!name) return sendJson(res, 200, { value: entries });
      const pool = entries.find(entry => typeof entry?.name === 'string' && lower(entry.name) === lower(name));
      if (method === 'GET') return pool ? sendJson(res, 200, pool) : send(resourceNotFound(balancerType + '/' + collection, name, group));
      if (!pool) { res.writeHead(204); return res.end(); }
      const properties = { ...top.properties, [collection]: entries.filter(entry => entry !== pool) };
      const error = validatePools(top, { properties });
      if (error) return send(error);
      store.change(top, { properties });
      if (collection === 'loadBalancingRules') onDelete?.({ providerRoute, resourceType: balancerType + '/' + collection, resource: pool });
      res.writeHead(202, { ...operationHeaders(req, providerRoute, location, apiVersion, { result: true }), 'content-length': 0 });
      return res.end();
    }
    if (children && ['GET', 'DELETE'].includes(method)) {
      if (!top) return send(resourceNotFound(type, parts[1], group));
      if (method === 'GET') {
        if (!parts[3]) return sendJson(res, 200, { value: top.properties[key] });
        return item ? sendJson(res, 200, item, { etag: item.etag }) : send(notFound(resourceId(providerRoute, providerRoute.typePath)));
      }
      if (!parts[3]) return send(unsupported(providerRoute));
      if (!item && type === policyType) return send(notFound(resourceId(providerRoute, providerRoute.typePath)));
      if (!item) { res.writeHead(204); return res.end(); }
      const result = putNetwork({ ...providerRoute, apiVersion, typePath: `${parts[0]}/${top.name}` },
        parentBody(top, top.properties[key].filter(entry => entry !== item)));
      if (!result.operation) return send(result);
      res.writeHead(202, { ...operationHeaders(req, providerRoute, top.location, apiVersion, { result: true }), 'content-length': 0 });
      return res.end();
    }
    if (parts.length === 2 && method === 'GET') {
      return top ? sendJson(res, 200, readView(top), { etag: top.etag }) : send(resourceNotFound(type, parts[1], group));
    }
    if (parts.length === 2 && method === 'DELETE') {
      if (!top) { res.writeHead(204); return res.end(); }
      const blocked = deletionBlock(top);
      if (blocked) return send(blocked);
      const removed = clone(top);
      store.deleteResource(providerRoute);
      onDelete?.({ providerRoute, resourceType: type, resource: removed });
      res.writeHead(202, { ...operationHeaders(req, providerRoute, removed.location, apiVersion, { result: true, retryAfter: type === prefixType ? '10' : '1' }),
        'content-length': 0 });
      return res.end();
    }
    if (kind !== 'networksecuritygroups' || parts.length < 3) return send(unsupported(providerRoute));
    const child = lower(parts[2]);
    if (child === 'defaultsecurityrules' && parts.length === 3 && method === 'GET') {
      return top ? sendJson(res, 200, { value: groupView(top).properties.defaultSecurityRules }) : send(resourceNotFound(nsgType, parts[1], group));
    }
    if (child !== 'securityrules' || parts.length > 4) return send(unsupported(providerRoute));
    if (method === 'GET') {
      if (!top) return send(resourceNotFound(nsgType, parts[1], group));
      const rules = groupView(top).properties.securityRules;
      if (parts.length === 3) return sendJson(res, 200, { value: rules });
      const rule = rules.find(item => lower(item.name) === lower(parts[3]));
      return rule ? sendJson(res, 200, rule, { etag: rule.etag }) : send(notFound(resourceId(providerRoute, providerRoute.typePath)));
    }
    if (method === 'DELETE' && parts.length === 4 && top) {
      const rules = top.properties.securityRules.filter(rule => lower(rule.name) !== lower(parts[3]));
      if (rules.length === top.properties.securityRules.length) { res.writeHead(204); return res.end(); }
      storeGroup(providerRoute, top.name, { location: top.location, tags: top.tags, existing: top,
        rules: rules.map(rule => ({ name: rule.name, properties: rule.properties })) });
      res.writeHead(202, { ...operationHeaders(req, providerRoute, top.location, apiVersion, { result: true }), 'content-length': 0 });
      return res.end();
    }
    return send(unsupported(providerRoute));
  }

  const operationPath = /^\/subscriptions\/[^/]+\/providers\/microsoft\.network\/locations\/[^/]+\/(operations|operationresults)\/([^/]+)$/i;
  /** The resource whose read permission a poll needs, if its operation names one. */
  const operationScope = pathname => state.operations.get(operationPath.exec(pathname)?.[2]);

  // Operation status for the Azure-AsyncOperation URLs issued above; local writes finish before the response.
  function handleSubscriptionRoute({ res, method, pathname }) {
    const match = operationPath.exec(pathname);
    if (!match || method !== 'GET') return false;
    // Captured from Azure on 2026-12-10 for an operation ID it never issued to the caller.
    if (!state.operations.has(match[2])) {
      sendJson(res, 401, { error: { code: 'AuthorizationFailed', message: 'Unable to verify that the user that sent this request is the original caller of the asynchronous operation being polled. Please refer to https://learn.microsoft.com/en-us/azure/azure-resource-manager/management/async-operations for more information.' } });
      return true;
    }
    if (lower(match[1]) === 'operations') sendJson(res, 200, { status: 'Succeeded' });
    // Recorded from Azure for the deletion of an interface.
    else if (operationScope(pathname)) sendJson(res, 200, null);
    else { res.writeHead(204); res.end(); }
    return true;
  }

  function validateGroup(providerRoute, apiVersion, body) {
    const route = { ...providerRoute, apiVersion };
    if (!/^networkSecurityGroups\//i.test(route.typePath)) return putNetwork(route, body, true);
    return putGroup(route, route.typePath.split('/')[1], body, true);
  }

  return { owns, put, handle, handleSubscriptionRoute, operationScope, networkList, readPreview, validateGroup, validatePools, operationError, operationHeaders };
}

/**
 * Azure's answer when `id` does not name a stored resource of the given Microsoft.Network collection, such as
 * publicIPPrefixes or virtualNetworks/subnets; null when it does. A subnet reference names its referrer, a NAT gateway
 * reference does not.
 */
export function missingNetworkReference(store, id, kind, referrerId = null) {
  if (!new RegExp(`^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft\\.Network/${kind.replace('/', '/[^/]+/')}/[^/]+$`, 'i').test(String(id ?? ''))) {
    return gap(`The reference '${id}' is not a ${kind} resource ID.`);
  }
  if (!store) return null;
  const resource = store.resources.get(lower(id));
  if (resource && lower(resource.type) === lower(`Microsoft.Network/${kind}`)) return null;
  return referrerId ? referenceNotFound(id, referrerId) : fail(404, 'NotFound', `Resource ${upperNames(id)} not found.`);
}

const referenceNotFound = (id, referrerId) => fail(400, 'InvalidResourceReference',
  `Resource ${upperNames(id)} referenced by resource ${referrerId} was not found. Please make sure that the referenced resource exists, and that both resources are in the same region.`,
  [{ code: 'NotFound', message: `Resource ${upperNames(id)} not found.` }]);

// Group IDs by lower-case target type. The groups of a type that is not listed are not checked.
const privateLinkGroups = { 'microsoft.insights/privatelinkscopes': ['azuremonitor'],
  'microsoft.storage/storageaccounts': ['blob', 'blob_secondary', 'table', 'table_secondary', 'queue', 'queue_secondary',
  'file', 'file_secondary', 'web', 'web_secondary', 'dfs', 'dfs_secondary'] };

/**
 * Refuses a private endpoint, private DNS zone group or private DNS zone link that names a missing resource.
 * Not captured from Azure for these types: InvalidResourceReference is its answer for other network references,
 * and both BadRequest answers are approximations.
 */
export function missingPrivateLinkReference(store, type, referrerId, { properties }) {
  if (type === 'Microsoft.Network/privateDnsZones/virtualNetworkLinks') {
    const id = properties.virtualNetwork.id;
    return missingNetworkReference(store, id, 'virtualNetworks') && fail(400, 'BadRequest', `Linked virtual network is not found: ${id}.`);
  }
  if (type === 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups') {
    for (const config of properties.privateDnsZoneConfigs) {
      const missing = missingNetworkReference(store, config.properties.privateDnsZoneId, 'privateDnsZones', referrerId);
      if (missing) return missing;
    }
  }
  if (type !== 'Microsoft.Network/privateEndpoints') return null;
  const missing = missingNetworkReference(store, properties.subnet.id, 'virtualNetworks/subnets', referrerId);
  if (missing) return missing;
  for (const connection of [properties.privateLinkServiceConnections, properties.manualPrivateLinkServiceConnections].flat()) {
    const { privateLinkServiceId: id, groupIds } = connection?.properties ?? {};
    // A connection can name a private link service of another tenant by its alias.
    if (typeof id !== 'string' || /\.azure\.privatelinkservice$/i.test(id)) continue;
    const [, namespace, path] = /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/([^/]+)\/([^/]+\/[^/]+(?:\/[^/]+\/[^/]+)*)$/i.exec(id) ?? [];
    if (!namespace) return fail(400, 'InvalidResourceId', `String ${id} is not a valid resource ID.`);
    const target = `${namespace}/${path.split('/').filter((_, index) => index % 2 === 0).join('/')}`;
    // These errors name no value, since a deployment can take it from a secure parameter.
    const isMonitor = lower(target).startsWith('microsoft.insights/privatelinkscopes');
    // A type the emulator does not have cannot be stored, so its absence says nothing.
    if (capabilityForResourceType(target) && !store.resources.has(lower(id))) {
      return isMonitor ? fail(400, 'InvalidResourceReference', 'The private link scope of a connection was not found.') : referenceNotFound(id, referrerId);
    }
    const groups = [groupIds ?? []].flat();
    if (groups.some(group => typeof group !== 'string')) return fail(400, 'InvalidRequestFormat', 'Cannot parse the request.');
    const known = privateLinkGroups[lower(target)];
    const unknown = known && groups.find(group => !known.includes(lower(group)));
    if (unknown !== undefined) return fail(400, 'BadRequest', `Call to ${target} failed. Error message: The group ID${isMonitor ? '' : ` '${unknown}'`} is not valid. Valid values are: ${known.join(', ')}.`);
  }
  return null;
}

/**
 * The body of a private endpoint with the state of each connection, or `refusal`. The state is read-only for the caller:
 * an unchanged connection keeps its own and needs no new approval. `approval(id, action)` is 'allowed', 'denied' or 'unknown'.
 * The states are the documented ones. The refusal is documented for another resource that makes private endpoints.
 */
export function withConnectionStates(existing, body, approval) {
  const lists = { privateLinkServiceConnections: [], manualPrivateLinkServiceConnections: [] };
  for (const list of Object.keys(lists)) {
    for (const connection of body.properties[list] ?? []) {
      const { privateLinkServiceId: id, groupIds } = connection.properties;
      let state = existing?.properties?.[list]?.find(({ name, properties }) => lower(name) === lower(connection.name)
        && lower(properties.privateLinkServiceId) === lower(id) && lower(properties.groupIds) === lower(groupIds))?.properties.privateLinkServiceConnectionState;
      if (!state && list === 'privateLinkServiceConnections') {
        const [namespace, ...path] = id.split(/\/providers\//i).at(-1).split('/');
        const action = `${namespace}/${path.filter((_, index) => index % 2 === 0).join('/')}/privateEndpointConnectionsApproval/action`;
        const answer = approval(id, action);
        if (answer === 'denied') return { refusal: { id, action } };
        if (answer === 'allowed') state = { status: 'Approved', description: 'Auto-approved', actionsRequired: 'None' };
      }
      state ??= { status: 'Pending', description: 'Awaiting approval', actionsRequired: 'None' };
      lists[list].push({ ...connection, properties: { ...connection.properties, privateLinkServiceConnectionState: state } });
    }
  }
  return { body: { ...body, properties: { ...body.properties, ...lists } } };
}
