import { createHash, randomInt } from 'node:crypto';

const workspaceType = 'Microsoft.Databricks/workspaces';
const connectorType = 'Microsoft.Databricks/accessConnectors';
const skus = ['standard', 'premium', 'trial'];
// AzureDatabricks first-party application principal and the Owner role, as Azure reports in workspace authorizations.
const databricksAuthorization = Object.freeze({ principalId: '9a74af6f-d153-4348-988a-e2672920bee9', roleDefinitionId: '8e3af657-a8ff-443c-a75c-2fe8c4bcb635' });
const booleanParameters = ['enableNoPublicIp', 'prepareEncryption', 'requireInfrastructureEncryption', 'enableFedRampCertification'];
const stringParameters = ['customVirtualNetworkId', 'customPublicSubnetName', 'customPrivateSubnetName', 'storageAccountName',
  'storageAccountSkuName', 'vnetAddressPrefix', 'natGatewayName', 'publicIpName', 'loadBalancerId', 'loadBalancerBackendPoolName', 'amlWorkspaceId'];
const objectParameters = ['resourceTags', 'encryption'];
const lower = value => String(value ?? '').toLowerCase();
const fail = (status, code, message) => ({ status, body: { error: { code, message } } });
const groupIdPattern = /^\/subscriptions\/([0-9a-f-]{36})\/resourceGroups\/([-\w._()]{1,90})(?<!\.)$/i;
const vnetIdPattern = /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[-\w._()]{1,90}\/providers\/Microsoft\.Network\/virtualNetworks\/[-\w.]{2,64}$/i;
const connectorIdPattern = /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[-\w._()]{1,90}\/providers\/Microsoft\.Databricks\/accessConnectors\/[-\w]{3,64}$/i;

function randomSuffix(length) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join('');
}

function workspaceId() {
  return `${randomInt(1, 10)}${Array.from({ length: 15 }, () => randomInt(10)).join('')}`;
}

// Azure assigns the shard digit per region; this is a stable local stand-in.
function regionShard(location) {
  return createHash('sha256').update(lower(location).replace(/\s+/g, '')).digest()[0] % 20 + 1;
}

export function databricksWorkspaceHost(resource) {
  return lower(resource?.properties?.workspaceUrl);
}

function validateParameters(parameters) {
  if (parameters === undefined || parameters === null) return null;
  if (typeof parameters !== 'object' || Array.isArray(parameters)) return fail(400, 'InvalidRequestContent', 'The workspace parameters must be an object.');
  for (const [name, entry] of Object.entries(parameters)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !Object.hasOwn(entry, 'value')) {
      return fail(400, 'InvalidRequestContent', `The workspace parameter '${name}' must be an object with a value property.`);
    }
    const value = entry.value;
    if (booleanParameters.includes(name) && typeof value !== 'boolean') return fail(400, 'InvalidRequestContent', `The workspace parameter '${name}' must have a boolean value.`);
    if (stringParameters.includes(name) && typeof value !== 'string') return fail(400, 'InvalidRequestContent', `The workspace parameter '${name}' must have a string value.`);
    if (objectParameters.includes(name) && (!value || typeof value !== 'object' || Array.isArray(value))) return fail(400, 'InvalidRequestContent', `The workspace parameter '${name}' must have an object value.`);
  }
  const vnet = parameters.customVirtualNetworkId?.value, publicSubnet = parameters.customPublicSubnetName?.value, privateSubnet = parameters.customPrivateSubnetName?.value;
  if (vnet !== undefined || publicSubnet !== undefined || privateSubnet !== undefined) {
    if (!vnet || !publicSubnet || !privateSubnet) {
      return fail(400, 'InvalidParameter', 'VNet injection requires customVirtualNetworkId, customPublicSubnetName and customPrivateSubnetName together.');
    }
    if (!vnetIdPattern.test(vnet)) return fail(400, 'InvalidParameter', `The customVirtualNetworkId '${vnet}' is not a valid virtual network resource ID.`);
    if (lower(publicSubnet) === lower(privateSubnet)) return fail(400, 'InvalidParameter', 'The public and private subnets must be different.');
  }
  return null;
}

function materializeParameters(parameters = {}, existing, apiVersion) {
  const typed = Object.fromEntries(Object.entries(parameters).map(([name, entry]) => [name, {
    type: entry.type ?? (booleanParameters.includes(name) ? 'Bool' : objectParameters.includes(name) ? 'Object' : 'String'), value: entry.value,
  }]));
  const injected = Boolean(typed.customVirtualNetworkId);
  // Newer API versions create secure cluster connectivity workspaces by default.
  const noPublicIp = typed.enableNoPublicIp?.value ?? existing?.enableNoPublicIp?.value ?? apiVersion >= '2024-05-01';
  return {
    enableNoPublicIp: { type: 'Bool', value: noPublicIp },
    prepareEncryption: { type: 'Bool', value: false },
    requireInfrastructureEncryption: { type: 'Bool', value: false },
    storageAccountName: { type: 'String', value: existing?.storageAccountName?.value ?? `dbstorage${randomSuffix(13)}` },
    storageAccountSkuName: { type: 'String', value: 'Standard_GRS' },
    ...(injected ? {} : { vnetAddressPrefix: { type: 'String', value: '10.139' } }),
    ...(noPublicIp && !injected ? { natGatewayName: { type: 'String', value: 'nat-gateway' }, publicIpName: { type: 'String', value: 'nat-gw-public-ip' } } : {}),
    resourceTags: { type: 'Object', value: { application: 'databricks', 'databricks-environment': 'true' } },
    ...typed,
  };
}

/**
 * Validates a Databricks PUT and returns the body to store, or an ARM error result.
 * Computed workspace properties are kept from the existing record on update.
 */
export function prepareDatabricksPut({ resourceType, body = {}, providerRoute, existing, store, apiVersion }) {
  const name = providerRoute.typePath.split('/').at(-1);
  if (resourceType === connectorType) {
    if (!/^[-\w]{3,64}$/.test(name)) return fail(400, 'InvalidResourceName', `The access connector name '${name}' is invalid. It must be 3 to 64 letters, digits, underscores or hyphens.`);
    if (!body.location) return fail(400, 'LocationRequired', 'The location property is required for this definition.');
    const type = body.identity?.type;
    if (type !== undefined && !['SystemAssigned', 'UserAssigned', 'None'].includes(type)) {
      return fail(400, 'InvalidIdentityType', `The identity type '${type}' is not supported. Supported types are SystemAssigned, UserAssigned and None.`);
    }
    if (type === 'UserAssigned' && (!body.identity.userAssignedIdentities || !Object.keys(body.identity.userAssignedIdentities).length)) {
      return fail(400, 'InvalidIdentity', 'A UserAssigned identity requires at least one entry in userAssignedIdentities.');
    }
    return { body: { ...body, properties: { ...(body.properties ?? {}), referedBy: existing?.properties?.referedBy ?? [] } } };
  }
  if (resourceType !== workspaceType) return { body };
  if (!/^[-\w]{3,64}$/.test(name)) return fail(400, 'InvalidResourceName', `The workspace name '${name}' is invalid. It must be 3 to 64 letters, digits, underscores or hyphens.`);
  if (!body.location) return fail(400, 'LocationRequired', 'The location property is required for this definition.');
  if (existing && lower(existing.location).replace(/\s+/g, '') !== lower(body.location).replace(/\s+/g, '')) {
    return fail(400, 'InvalidResourceLocation', `The resource '${name}' already exists in location '${existing.location}' in resource group '${providerRoute.resourceGroupName}'. A resource with the same name cannot be created in location '${body.location}'. Please select a new resource name.`);
  }
  const sku = body.sku?.name;
  if (typeof sku !== 'string') return fail(400, 'InvalidSku', 'The sku property with a name is required for Databricks workspaces.');
  if (!skus.includes(lower(sku))) return fail(400, 'InvalidSkuName', `The SKU '${sku}' is not supported. Supported SKUs are standard, premium and trial.`);
  if (existing && lower(sku) === 'trial' && lower(existing.sku?.name) !== 'trial') {
    return fail(400, 'InvalidSkuUpdate', `The workspace SKU cannot be changed from '${existing.sku?.name}' to 'trial'.`);
  }
  const properties = body.properties ?? {};
  if (typeof properties !== 'object' || Array.isArray(properties)) return fail(400, 'InvalidRequestContent', 'The properties field must be an object.');
  const managed = properties.managedResourceGroupId;
  if (typeof managed !== 'string' || !managed) return fail(400, 'InvalidParameter', "The 'managedResourceGroupId' property is required.");
  const managedMatch = groupIdPattern.exec(managed);
  if (!managedMatch) return fail(400, 'InvalidParameter', `The managedResourceGroupId '${managed}' is not a valid resource group ID.`);
  if (lower(managedMatch[1]) !== lower(providerRoute.subscriptionId)) {
    return fail(400, 'InvalidParameter', 'The managed resource group must be in the same subscription as the workspace.');
  }
  if (lower(managedMatch[2]) === lower(providerRoute.resourceGroupName)) {
    return fail(400, 'InvalidParameter', 'The managed resource group cannot be the resource group that contains the workspace.');
  }
  if (existing && lower(existing.properties?.managedResourceGroupId) !== lower(managed)) {
    return fail(400, 'InvalidParameter', 'The managedResourceGroupId of an existing workspace cannot be changed.');
  }
  const workspaceResourceId = `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/${workspaceType}/${name}`;
  const managedGroup = store.getResourceGroup(managedMatch[1], managedMatch[2]);
  if (!existing && managedGroup && lower(store.resourceGroups.get(managedGroup.id.toLowerCase())?.managedBy) !== lower(workspaceResourceId)) {
    return fail(409, 'ManagedResourceGroupConflict', `The managed resource group '${managedMatch[2]}' already exists and is not managed by this workspace. Specify a new managed resource group.`);
  }
  const parameterError = validateParameters(properties.parameters);
  if (parameterError) return parameterError;
  if (existing && lower(existing.properties?.parameters?.customVirtualNetworkId?.value) !== lower(properties.parameters?.customVirtualNetworkId?.value ?? existing.properties?.parameters?.customVirtualNetworkId?.value)) {
    return fail(400, 'InvalidParameter', 'The custom virtual network of an existing workspace cannot be changed.');
  }
  if (properties.publicNetworkAccess !== undefined && !['Enabled', 'Disabled'].includes(properties.publicNetworkAccess)) {
    return fail(400, 'InvalidParameter', `The publicNetworkAccess value '${properties.publicNetworkAccess}' is invalid. Allowed values are Enabled and Disabled.`);
  }
  if (properties.requiredNsgRules !== undefined && !['AllRules', 'NoAzureDatabricksRules', 'NoAzureServiceRules'].includes(properties.requiredNsgRules)) {
    return fail(400, 'InvalidParameter', `The requiredNsgRules value '${properties.requiredNsgRules}' is invalid.`);
  }
  if (properties.publicNetworkAccess === 'Disabled' && lower(sku) !== 'premium') {
    return fail(400, 'InvalidParameter', 'Disabling public network access requires a premium workspace.');
  }
  const connector = properties.accessConnector;
  if (connector !== undefined) {
    if (!connector?.id || !connectorIdPattern.test(connector.id) || !['SystemAssigned', 'UserAssigned'].includes(connector.identityType)) {
      return fail(400, 'InvalidParameter', 'The accessConnector requires an access connector resource ID and an identityType of SystemAssigned or UserAssigned.');
    }
    if (!store.resources.get(lower(connector.id))) return fail(400, 'InvalidParameter', `The access connector '${connector.id}' was not found.`);
  }
  const now = new Date().toISOString();
  const id = existing?.properties?.workspaceId ?? workspaceId();
  const createdBy = existing?.properties?.createdBy ?? { oid: '22222222-2222-2222-2222-222222222222', applicationId: '11111111-1111-1111-1111-111111111111' };
  return {
    body: {
      ...body,
      sku: { ...body.sku, name: lower(sku) },
      properties: {
        ...properties,
        parameters: materializeParameters(properties.parameters, existing?.properties?.parameters, apiVersion),
        publicNetworkAccess: properties.publicNetworkAccess ?? 'Enabled',
        requiredNsgRules: properties.requiredNsgRules ?? 'AllRules',
        authorizations: existing?.properties?.authorizations ?? [{ ...databricksAuthorization }],
        createdBy,
        updatedBy: createdBy,
        createdDateTime: existing?.properties?.createdDateTime ?? now,
        workspaceId: id,
        workspaceUrl: existing?.properties?.workspaceUrl ?? `adb-${id}.${regionShard(body.location)}.azuredatabricks.net`,
      },
    },
    managedResourceGroup: !existing ? { subscriptionId: managedMatch[1], name: managedMatch[2], location: body.location, workspaceResourceId } : null,
  };
}

// Azure creates the managed resource group with the workspace and removes it with the workspace.
export function claimDatabricksManagedResourceGroup(store, { subscriptionId, name, location, workspaceResourceId }) {
  const { resourceGroup } = store.putResourceGroup(subscriptionId, name, { location, tags: { application: 'databricks', 'databricks-environment': 'true' } });
  store.change(store.resourceGroups.get(resourceGroup.id.toLowerCase()), { managedBy: workspaceResourceId });
}

export function releaseDatabricksManagedResourceGroup(store, resource) {
  if (lower(resource?.type) !== lower(workspaceType)) return;
  const match = groupIdPattern.exec(resource.properties?.managedResourceGroupId ?? '');
  if (!match) return;
  const group = store.resourceGroups.get(`/subscriptions/${match[1]}/resourcegroups/${match[2]}`.toLowerCase());
  if (group && lower(group.managedBy) === lower(resource.id)) store.deleteResourceGroup(match[1], match[2]);
}
