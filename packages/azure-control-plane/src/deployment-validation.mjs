import { sqlAudit, validAudit, validVirtualNetworkRule, databaseSettingProperties, databaseSetting, validDatabaseSettingName } from './sql-database-settings.mjs';
import { computeZoneError } from './compute-zone-preflight.mjs';
import { templateIdentityError, templateIdentityFlags } from './template-identity.mjs';
import { azureResourceType, validateAgainstProviderMetadata } from './provider-metadata.mjs';
import { deploymentParameterValues } from './deployment-evidence.mjs';
import { cosmosThroughputTypes } from './cosmos-throughput.mjs';
import { redisPreflight } from './redis-validation.mjs';
import { aksPreflight, isAksPreflight } from './aks-preflight.mjs';
import { validateContainerAppDeployment } from './container-app-validation.mjs';
import { validateLockLevel } from './management-locks.mjs';
import { randomUUID } from 'node:crypto';
import { withTemplateMeter } from './arm-expression-meter.mjs';
import {
  addTemplateVariables, copyContexts, deploymentFunctionValue, deploymentResourceId, evaluateArmValue, expandDeploymentTemplate, withInlineTemplate, isDeferredArmReference, hasDeferredExpression,
  invalidNamespace, declaredGroupLocations, deferredArmReference, isRole, nestedResourceGroup, nestedScope, parameterContext, providerNamespaces, refuseLinks, resourceCopy, missingSiteKind, storedResourceType, templateParameterViolation,
  deployerKey, generatedKey, guardKey, regionalFunctionPlan, canTakePlan, functionAppPropertiesError,
} from './server-support.mjs';
import { preflightWebPlanSku } from './web-plan-validation.mjs';
import { validateSearchPreflight, validateSearchServiceName } from './search-validation.mjs';
import { loadBalancerPreflight } from './load-balancer-preflight.mjs';
import { isFunctionAppKind, capturedProviderValidation, validateNameAndLocation, validateShareWrite, validateStorageAccountName } from './provider-validation.mjs';
import { changes, validateDocumentedValues } from './documented-values.mjs';
import { envelopedError, invalidResourceLocation, locationRequired, malformedLocation, validateTagShape } from './provider-validation-support.mjs';
import { isGatewayPreflight, validateGateway } from './vpn-preflight.mjs';
import { managedHsmPreflight } from './managed-hsm-preflight.mjs';
import { validateAppSettings } from './app-service-web-apps.mjs';

export const webhookType = 'Microsoft.ContainerRegistry/registries/webhooks';
export const replicationType = 'Microsoft.ContainerRegistry/registries/replications';
const webhookActions = ['push', 'delete', 'quarantine', 'chart_push', 'chart_delete'];
export const regionName = location => String(location).toLowerCase().replaceAll(' ', '');
export const registryError = (code, message, status = 400) => ({ status, body: { error: { code, message }, status: 'Failed' } });

/** Checks the body of a registry webhook or replication. Returns an error answer, or the body with the known fields and their defaults. */
export function validateRegistryChild(type, id, body, deferred = () => false) {
  const valid = (value, test) => value == null || deferred(value) || test(value);
  const texts = value => object(value) && Object.values(value).every(item => deferred(item) || typeof item === 'string');
  const text = value => typeof value === 'string';
  const fieldError = (name, message) => ({ status: 400, body: { errors: { [name]: [message] },
    title: 'One or more validation errors occurred.', status: 400 } });
  if (!object(body) || !valid(body.tags, texts) || !valid(body.properties, object)) {
    return envelopedError(400, 'InvalidResource', 'The resource definition is invalid.');
  }
  if (body.location == null || !valid(body.location, value => typeof value === 'string' && value.trim())) return locationRequired();
  if (!/^[a-z0-9]{5,50}$/i.test(id.split('/').at(-1))) return registryError('ResourceNameInvalid', 'Use 5 to 50 letters or digits for the resource name.');
  const { location, tags } = body;
  if (type === webhookType) {
    if (body.properties == null) return registryError('MissingRequiredParameter', 'Missing property Properties for the webhook.');
    if (deferred(body.properties)) return {};
    const { serviceUri, customHeaders, actions, status, scope } = body.properties;
    if (serviceUri == null) return fieldError('Properties.ServiceUri', 'The ServiceUri field is required.');
    if (actions == null) return fieldError('Properties.Actions', 'The Actions field is required.');
    if (!valid(serviceUri, text)) return fieldError('properties.serviceUri', 'Expected a string.');
    if (!valid(actions, Array.isArray)) return fieldError('properties.actions', 'Expected an array of strings.');
    if (!valid(customHeaders, texts)) return fieldError('properties.customHeaders', 'Expected an object of string values.');
    // Answers and exported state leave out members with these names.
    if (['globalstack', 'globalstackDeploymentSteps'].some(name => Object.hasOwn(customHeaders ?? {}, name))) return fieldError('properties.customHeaders', 'This header name is reserved locally.');
    if (!valid(status, text)) return fieldError('properties.status', 'Expected a string.');
    if (!valid(scope, value => text(value) || typeof value === 'number')) return fieldError('properties.scope', 'Expected a string.');
    if (!actions.length) return registryError('MissingRequiredParameter', 'Missing property Actions for the webhook.');
    if (!valid(actions, list => list.every(item => deferred(item) || webhookActions.includes(item)))) {
      return registryError('InvalidEnumPropertyValue', `Property value Actions is invalid. Expected values are ${webhookActions.join(', ')}.`);
    }
    if (!valid(serviceUri, value => /^https?:\/\/[^\s\p{Cc}\\/][^\s\p{Cc}\\]*$/iu.test(value) && URL.canParse(value))) {
      return registryError('InvalidServiceUri', 'The service URI must be an absolute URI that uses the http or https scheme.');
    }
    return { location, tags, properties: { status: status === 'disabled' ? status : 'enabled', scope: String(scope ?? ''), actions, serviceUri, customHeaders: customHeaders ?? {} } };
  }
  if (!valid(body.location, value => azureResourceType('Microsoft.ContainerRegistry', 'registries/replications').locations.includes(regionName(value)))) {
    return envelopedError(400, 'LocationNotAvailableForResourceType', 'The provided location is not available for registry replications.');
  }
  if (deferred(body.properties)) return {};
  const { regionEndpointEnabled, zoneRedundancy } = body.properties ?? {};
  if (!valid(regionEndpointEnabled, value => typeof value === 'boolean')) return fieldError('properties.regionEndpointEnabled', 'Expected a JSON boolean (true or false).');
  if (!valid(zoneRedundancy, value => ['Enabled', 'Disabled'].includes(value))) {
    return registryError('InvalidZoneRedundancyValue', 'Zone redundancy is invalid. Expected values are Enabled and Disabled.');
  }
  return { location, tags, properties: { regionEndpointEnabled: regionEndpointEnabled ?? true, zoneRedundancy: zoneRedundancy ?? 'Disabled' } };
}

function vaultPreflight(type, version) {
  return version === '2024-11-01' && /^Microsoft\.KeyVault\/(vaults|managedHSMs)$/i.test(type);
}

function networkRegionPreflight(type, version) {
  return version === '2024-05-01' && /^Microsoft\.Network\/(privateEndpoints|azureFirewalls)$/i.test(type);
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (value, key) => Object.hasOwn(value, key);

class ValidationFailure extends Error {
  constructor(code, message, path, status = 400) {
    super(message);
    this.code = code;
    this.path = path;
    this.status = status;
  }
}

function invalid(message, path) {
  throw new ValidationFailure('InvalidTemplate', message, path);
}

function unsupported(message, path) {
  throw new ValidationFailure('GlobalStackValidationNotImplemented', message, path, 501);
}

function validateDocumentPostgres(type, route, body) {
  const path = 'properties.template.resources';
  const parts = route.typePath.split('/');
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const lowerType = type.toLowerCase();
  if (lowerType === 'microsoft.dbforpostgresql/flexibleservers') {
    const properties = body.properties ?? {};
    if (!/^[a-z0-9](?:[a-z0-9-]{1,61})[a-z0-9]$/.test(parts[1] ?? '') || !body.location) {
      invalid('A PostgreSQL server requires a valid name and location.', path);
    }
    if (body.sku?.name !== 'Standard_B1ms' || body.sku?.tier !== 'Burstable'
      || properties.version !== '16' || properties.storage?.storageSizeGB !== 32
      || properties.backup?.backupRetentionDays !== 7 || properties.backup?.geoRedundantBackup !== 'Disabled'
      || properties.highAvailability?.mode !== 'Disabled'
      || properties.authConfig?.activeDirectoryAuth !== 'Enabled' || properties.authConfig?.passwordAuth !== 'Disabled'
      || !uuid.test(properties.authConfig?.tenantId ?? '') || properties.administratorLogin !== undefined
      || properties.administratorLoginPassword !== undefined || properties.network?.publicNetworkAccess !== 'Enabled') {
      unsupported('PostgreSQL provider validation outside the captured Entra-only pilot shape is not implemented.', path);
    }
    return;
  }
  if (lowerType === 'microsoft.dbforpostgresql/flexibleservers/administrators') {
    if (!uuid.test(parts[3] ?? '') || body.properties?.principalType !== 'ServicePrincipal'
      || !body.properties?.principalName || !uuid.test(body.properties?.tenantId ?? '')) {
      unsupported('PostgreSQL administrator validation outside the captured service-principal shape is not implemented.', path);
    }
    return;
  }
  if (lowerType === 'microsoft.dbforpostgresql/flexibleservers/databases') {
    if (parts[3] !== 'documents' || body.properties?.charset !== 'UTF8' || body.properties?.collation !== 'en_US.utf8') {
      unsupported('PostgreSQL database validation outside the captured documents shape is not implemented.', path);
    }
    return;
  }
  unsupported(`PostgreSQL provider validation for ${type} is not implemented.`, path);
}

/** Without `context` only the presence of the values is checked. */
function checkParameters(template, supplied, path, inherited, context) {
  const violation = templateParameterViolation(template, supplied, context && (name => context[name]), inherited);
  if (!violation) return;
  // Azure's paths: an undeclared parameter has none; a type mismatch points at the parameter's type.
  const at = violation.at ? `${path}.${violation.at}` : violation.at;
  if (violation.unsupported) unsupported(violation.message, at);
  invalid(violation.message, at);
}

function resources(template, path) {
  if (template.resources === undefined) return [];
  if (Array.isArray(template.resources)) return template.resources.map((resource, index) => [index, resource]);
  if (object(template.resources) && template.languageVersion === '2.0') return Object.entries(template.resources);
  invalid('Template resources must be an array, or a symbolic object with languageVersion 2.0.', `${path}.resources`);
}

const templateFields = new Set([
  '$schema', 'contentVersion', 'languageVersion', 'metadata', 'parameters', 'variables', 'resources',
  'outputs', 'functions', 'imports', 'extensions', 'definitions', 'asserts',
]);

function invalidContent(message, path) {
  throw new ValidationFailure('InvalidRequestContent', message, path);
}

function checkDocument(template, path) {
  for (const field of ['$schema', 'contentVersion', 'resources']) {
    if (!has(template, field)) invalidContent(`Missing required template property '${field}'.`, path);
  }
  if (Object.keys(template).some(key => !templateFields.has(key))) invalidContent('Unknown template property.', path);
  for (const field of ['variables', 'outputs', 'parameters']) {
    if (has(template, field) && !object(template[field])) invalidContent(`Expected an object for '${field}'.`, `${path}.${field}`);
  }
  if (!Array.isArray(template.resources) && !object(template.resources)) {
    invalidContent('Expected an array or object for resources.', `${path}.resources`);
  }
  // Inspect the identifier only. Validation must never fetch a schema supplied by a caller.
  const schema = /^https?:\/\/schema\.management\.azure\.com\/schemas\/\d{4}-\d{2}-\d{2}(?:-preview)?\/(?:subscription|managementGroup|tenant)?deploymentTemplate\.json#?$/i;
  if (typeof template.$schema !== 'string' || !schema.test(template.$schema)) invalid('Invalid deployment template schema.', `${path}.$schema`);
}

function checkTemplate(template, parameters, scope, path, depth = 0) {
  if (!object(template)) invalid('Deployment request must include an inline template object.', path);
  if (depth === 0) checkDocument(template, path);
  for (const feature of ['imports', 'extensions']) {
    if (has(template, feature)) unsupported(`Template ${feature} validation is not implemented.`, `${path}.${feature}`);
  }
  if (!object(template.parameters ?? {}) || !object(parameters)) invalid('Template parameters must be objects.', `${path}.parameters`);
  for (const [name, definition] of Object.entries(template.parameters ?? {})) {
    if (!object(definition) || typeof (definition.type ?? definition.$ref) !== 'string') invalid(`Parameter '${name}' requires a type.`, `${path}.parameters.${name}`);
  }
  const context = parameterContext(template, parameters, { ...scope, __strictValidation: true, __validationReferences: true });
  checkParameters(template, parameters, path, scope, context);
  if (!object(template.variables ?? {}) || !object(template.outputs ?? {})) invalid('Template variables and outputs must be objects.', path);
  addTemplateVariables(template, context);
  const entries = resources(template, path);
  for (const [key, resource] of entries) if (!object(resource)) invalid('A resource must be an object.', `${path}.resources.${key}`);
  context.__groupLocations = { ...scope.__groupLocations, ...declaredGroupLocations(template, context) };
  checkResources(entries, context, path, depth);
  // An output that reads a resource through reference() has no value before the deployment runs; Azure accepts it at validation.
  for (const output of Object.values(template.outputs ?? {})) {
    try {
      if (output?.copy !== undefined) {
        for (const iteration of copyContexts(output.copy, context)) evaluateArmValue(output.copy.input, iteration);
      } else evaluateArmValue(output, context);
    }
    catch (error) { if (!(depth === 0 && scope.__resourceGroupName && error.evaluationFailed)) throw error; }
  }
}

function checkResources(entries, context, path, depth, parentType = null) {
  for (const [key, declared] of entries) {
    const resourcePath = `${path}.resources.${key}`;
    if (!object(declared)) invalid('A resource must be an object.', resourcePath);
    if (typeof declared.type !== 'string' || (!parentType && !declared.type.includes('/'))) invalid('A resource requires its type.', resourcePath);
    if (typeof declared.apiVersion !== 'string' || !declared.apiVersion) invalid('A resource requires its apiVersion.', resourcePath);
    if (declared.existing === true) continue;
    const { type } = declared;
    const resource = !parentType || type.toLowerCase().startsWith(`${parentType.toLowerCase()}/`) ? declared : { ...declared, type: `${parentType}/${type}` };
    const iterations = has(resource, 'copy') ? copyIterations(resource.copy, context, resourcePath) : [context];
    for (const iteration of iterations) {
      if (has(resource, 'condition')) {
        const enabled = evaluateArmValue(resource.condition, iteration);
        // The expansion refuses a reference() here, and it can read a secret that this pass does not.
        if (isDeferredArmReference(enabled)) continue;
        if (typeof enabled !== 'boolean') invalid('A resource condition must evaluate to a boolean.', `${resourcePath}.condition`);
        // Expansion still records disabled resources as valid dependency targets.
        if (!enabled) continue;
      }
      checkResource(resource, iteration, resourcePath, depth);
    }
  }
}

function copyIterations(copy, context, path) {
  try {
    return copyContexts(resourceCopy(copy), context, 'resource');
  } catch (error) {
    if (error.code === 'GlobalStackCopyNotImplemented') unsupported(error.message, path);
    if (error.code === 'InvalidTemplate') invalid(error.message, path);
    throw error;
  }
}

function messagingNamespace(type, apiVersion) {
  return apiVersion === '2024-01-01' && /^Microsoft\.(ServiceBus|EventHub)\/namespaces$/i.test(type);
}
function cosmosAccount(type, apiVersion) {
  return apiVersion === '2024-05-15' && type.toLowerCase() === 'microsoft.documentdb/databaseaccounts';
}
function postgresServer(type, apiVersion) {
  return apiVersion === '2024-08-01' && type.toLowerCase() === 'microsoft.dbforpostgresql/flexibleservers';
}
// These provider versions defer name, SKU and payload checks until the write.
const regionOnlyVersions = new Map([
  ['microsoft.containerregistry/registries', '2023-07-01'],
  ['microsoft.eventgrid/topics', '2022-06-15'],
  ['microsoft.apimanagement/service', '2024-05-01'],
]);

function regionOnlyPreflight(type, version) {
  return typeof version === 'string' && regionOnlyVersions.get(type.toLowerCase()) === version;
}

function checkResource(rawResource, context, resourcePath, depth) {
  const { copy, ...resource } = rawResource;
  const name = evaluateArmValue(resource.name, context);
  if (!isDeferredArmReference(name) && (typeof name !== 'string' || !name)) invalid('A resource requires its name.', resourcePath);
  if (resource.type.toLowerCase() === 'microsoft.resources/deployments') {
    const group = nestedResourceGroup(resource, context), scope = { __resourceGroupName: group, ...nestedScope(resource, context), __targetGroupName: group };
    const { template, mode } = resource.properties ?? {};
    const parameters = secretsDeferred(evaluateArmValue(resource.properties?.parameters ?? {}, context));
    // Azure skips the content of a nested deployment with a parameter that it cannot evaluate yet.
    const templatePath = `${resourcePath}.properties.template`;
    if (hasDeferred(parameters)) return checkParameters(template, parameters, templatePath, scope);
    checkTemplate(template, parameters, {
      ...scope, __resourceGroupLocation: context.__groupLocations[scope.__resourceGroupName?.toLowerCase()],
      __deployment: deploymentFunctionValue({ name, template, parameters, mode, location: evaluateArmValue(resource.location, context), resourceGroupScoped: Boolean(group) }),
    }, templatePath, depth + 1);
    return;
  }
  const policies = resource.properties?.accessPolicies;
  if (resource.type.toLowerCase() === 'microsoft.keyvault/vaults' && typeof policies === 'string' && hasDeferredExpression(policies)) {
    resource.properties = { ...resource.properties, accessPolicies: undefined };
  }
  const evaluated = evaluateArmValue(resource, context);
  if (isAksPreflight(resource.type, resource.apiVersion)) {
    const error = templateIdentityError(evaluated.identity);
    if (error) throw new ValidationFailure(error.code, error.message, resourcePath + '.identity.type');
  }
  if (vaultPreflight(resource.type, resource.apiVersion)) {
    const flags = templateIdentityFlags(evaluated.identity);
    if (flags === null) invalid('Invalid resource identity type.', resourcePath + '.identity.type');
    // Only Managed HSM accepts a user-assigned identity.
    const unsupportedFlags = resource.type.toLowerCase().endsWith('/vaults') ? (1 | 2 | 8) : (1 | 8);
    if ((flags & unsupportedFlags) !== 0) {
      throw new ValidationFailure('CannotSetResourceIdentity', 'This resource cannot use the requested identity.', resourcePath + '.identity');
    }
    if (/[. ]$/.test(name)) {
      throw new ValidationFailure('InvalidResourceNameTrailingCharacters', 'Resource names cannot end in a period or space.', resourcePath + '.name');
    }
  }
  if (resource.type.toLowerCase() === 'microsoft.network/loadbalancers'
    && resource.apiVersion === '2024-05-01' && /[. ]$/.test(name)) {
    throw new ValidationFailure('InvalidResourceNameTrailingCharacters', 'Resource names cannot end in a period or space.', resourcePath + '.name');
  }
  if (resource.type.toLowerCase() === 'microsoft.cache/redisenterprise' && resource.apiVersion === '2025-04-01') {
    const error = templateIdentityError(evaluated.identity);
    if (error) throw new ValidationFailure(error.code, error.message, resourcePath + '.identity.type');
  }
  if (messagingNamespace(resource.type, resource.apiVersion)
    || cosmosAccount(resource.type, resource.apiVersion)
    || postgresServer(resource.type, resource.apiVersion)) {
    const error = templateIdentityError(evaluated.identity);
    if (error) throw new ValidationFailure(error.code, error.message, resourcePath + '.identity.type');
  }
  if (networkRegionPreflight(resource.type, resource.apiVersion)) {
    const flags = templateIdentityFlags(evaluated.identity);
    if (flags === null) invalid('Invalid resource identity type.', resourcePath + '.identity.type');
    // ARM rejects system-assigned, user-assigned and reserved flags even at Template level.
    if ((flags & (1 | 2 | 8)) !== 0) {
      throw new ValidationFailure('CannotSetResourceIdentity', 'This resource cannot use the requested identity.', resourcePath + '.identity');
    }
    if (/[. ]$/.test(name)) {
      throw new ValidationFailure('InvalidResourceNameTrailingCharacters', 'Resource names cannot end in a period or space.', resourcePath + '.name');
    }
  }
  if (regionOnlyPreflight(resource.type, resource.apiVersion)) {
    if (/[. ]$/.test(name)) {
      throw new ValidationFailure('InvalidResourceNameTrailingCharacters', 'Resource names cannot end in a period or space.', resourcePath + '.name');
    }
    const error = templateIdentityError(evaluated.identity);
    if (error) throw new ValidationFailure(error.code, error.message, resourcePath + '.identity.type');
  }
  if (isGatewayPreflight(resource.type)) {
    const flags = templateIdentityFlags(evaluated.identity);
    if (flags === null) invalid('Invalid resource identity type.', resourcePath + '.identity.type');
    // ARM disallows system-assigned and reserved flags before provider validation.
    if ((flags & (1 | 8)) !== 0) {
      throw new ValidationFailure('CannotSetResourceIdentity', 'The requested gateway identity is not supported.', resourcePath + '.identity');
    }
    if (/[. ]$/.test(name)) {
      throw new ValidationFailure('InvalidResourceNameTrailingCharacters', 'Resource names cannot end in a period or space.', resourcePath + '.name');
    }
  }
  if (context.__level !== 'Template') checkRuntimeValues(resource.type, evaluated, resourcePath, Boolean(context.__targetGroupName));
  if (object(resource.resources) || Array.isArray(resource.resources)) checkResources(Object.entries(resource.resources), context, resourcePath, depth, resource.type);
}

const hasDeferred = value => isDeferredArmReference(value) || (value !== null && typeof value === 'object' && Object.values(value).some(hasDeferred));
// The expansion reads the secrets that parameters refer to. The pass before it treats them as values that are not known yet.
const secretsDeferred = parameters => !object(parameters) ? parameters : Object.fromEntries(Object.entries(parameters)
  .map(([name, entry]) => [name, isDeferredArmReference(entry) || (object(entry) && !has(entry, 'value') && object(entry.reference)) ? { value: deferredArmReference } : entry]));

const guid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const onlyKeys = (value, keys) => object(value) && Object.keys(value).every(key => keys.includes(key));
const expression = value => typeof value === 'string' && /^\s*\[.*\]\s*$/s.test(value);
const isDeferred = value => typeof value === 'string' && hasDeferredExpression(value);
// Deployment expansion keeps reference() expressions as text, which cannot be
// told apart from an escaped literal such as '[[reference(x)]'. Fields that may
// hold a reference are therefore checked here, where it is an opaque value, and
// the expanded text is accepted later only for those fields.
const deferred = value => typeof value === 'string' && /^\[.*\breference\(/is.test(value);
const runtimeGuid = value => isDeferredArmReference(value) || (typeof value === 'string' && guid.test(value));

// Account entitlement is subscription-specific. Only check the request fields here.
function openAiPreflight(body, stored) {
  const { sku, identity, properties } = body;
  const identityType = identity?.type;
  if (identityType != null && !isDeferred(identityType)
    && !/^(?:None|SystemAssigned|UserAssigned|SystemAssigned,\s*UserAssigned|UserAssigned,\s*SystemAssigned)$/i.test(identityType)) {
    invalid('Invalid account identity type.', 'properties.template.resources');
  }
  if (sku == null || sku.name === '') return { code: 'BadRequest', message: 'An account SKU is required.' };
  if (sku.name != null && !isDeferred(sku.name) && !/^S0$/i.test(sku.name) && changes(body, stored, 'sku.name')) {
    return { code: 'InvalidSkuId', message: 'The SKU is invalid for an OpenAI account.' };
  }
  const access = properties?.publicNetworkAccess;
  const acl = properties?.networkAcls;
  if (access != null && access !== '' && !isDeferred(access) && !/^(Enabled|Disabled|SecuredByPerimeter)$/i.test(access)) {
    return { code: 'InvalidResourceProperties', message: 'Invalid publicNetworkAccess value.' };
  }
  if (acl && has(acl, 'defaultAction') && !isDeferred(acl.defaultAction) && !/^(Allow|Deny)$/i.test(acl.defaultAction)) {
    return { code: 'InvalidResourceProperties', message: 'Invalid networkAcls.defaultAction value.' };
  }
  return null;
}

function checkRuntimeValues(type, evaluated, path, inGroup) {
  const lowerType = type.toLowerCase();
  if (lowerType === 'microsoft.authorization/roleassignments' && inGroup && !runtimeGuid(evaluated.properties?.principalId)) {
    unsupported('Role assignment principals outside a GUID or reference() value are not validated locally.', path);
  }
  if (lowerType !== 'microsoft.web/sites') return;
  const config = evaluated.properties?.siteConfig ?? {};
  if (config.acrUserManagedIdentityID !== undefined && !runtimeGuid(config.acrUserManagedIdentityID)) {
    unsupported('Registry identity IDs outside a GUID or reference() value are not validated locally.', path);
  }
  const settings = config.appSettings;
  if (settings !== undefined && !isDeferredArmReference(settings) && !(Array.isArray(settings) && settings.every(item => onlyKeys(item, ['name', 'value'])
    && (isDeferredArmReference(item.name) || (typeof item.name === 'string' && item.name.length > 0)) && (typeof item.value === 'string' || isDeferredArmReference(item.value))))) {
    unsupported('Function app settings outside name and string value pairs are not validated locally.', path);
  }
}

// Bounded provider checks for the captured document worker host and app
// templates. Shapes outside them remain explicit validation gaps.
function validateDocumentWorker(type, route, body, { subscriptionId, declaredIds, resourceExists }) {
  const path = 'properties.template.resources';
  const name = route.typePath.split('/').at(-1);
  const tagsOk = body.tags === undefined || (object(body.tags) && Object.values(body.tags).every(value => typeof value === 'string'));
  const located = typeof body.location === 'string' && body.location.length > 0;
  if (type === 'Microsoft.ManagedIdentity/userAssignedIdentities') {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/.test(name) || !located || !tagsOk || !onlyKeys(body, ['location', 'tags'])) {
      unsupported('Managed identity validation outside the captured worker shape is not implemented.', path);
    }
    return;
  }
  if (type === 'Microsoft.Storage/storageAccounts') {
    const p = body.properties;
    if (!/^[a-z0-9]{3,24}$/.test(name) || !located || !tagsOk || body.kind !== 'StorageV2' || body.sku?.name !== 'Standard_LRS'
      || !onlyKeys(body, ['location', 'tags', 'kind', 'sku', 'properties']) || !onlyKeys(body.sku, ['name'])
      || !onlyKeys(p, ['minimumTlsVersion', 'supportsHttpsTrafficOnly', 'allowBlobPublicAccess', 'allowSharedKeyAccess'])
      || p.minimumTlsVersion !== 'TLS1_2' || p.supportsHttpsTrafficOnly !== true
      || p.allowBlobPublicAccess !== false || p.allowSharedKeyAccess !== false) {
      unsupported('Storage account validation outside the captured worker host shape is not implemented.', path);
    }
    return;
  }
  if (type === 'Microsoft.ContainerRegistry/registries') {
    if (!/^[A-Za-z0-9]{5,50}$/.test(name) || !located || !tagsOk || body.sku?.name !== 'Basic'
      || !onlyKeys(body, ['location', 'tags', 'sku', 'properties']) || !onlyKeys(body.sku, ['name'])
      || !onlyKeys(body.properties, ['adminUserEnabled']) || body.properties.adminUserEnabled !== false) {
      unsupported('Container registry validation outside the captured worker host shape is not implemented.', path);
    }
    return;
  }
  if (type === 'Microsoft.Authorization/roleAssignments') {
    const p = body.properties;
    const definition = (typeof p?.roleDefinitionId === 'string' ? p.roleDefinitionId : '').match(/^\/subscriptions\/([^/]+)\/providers\/Microsoft\.Authorization\/roleDefinitions\/([^/]+)$/i);
    const groupScope = `/subscriptions/${subscriptionId}/resourceGroups/`.toLowerCase();
    if (!guid.test(name) || !onlyKeys(body, ['properties']) || !onlyKeys(p, ['roleDefinitionId', 'principalId', 'principalType', 'description'])
      || !definition || definition[1].toLowerCase() !== subscriptionId.toLowerCase() || !guid.test(definition[2])
      || !(guid.test(p.principalId ?? '') || deferred(p.principalId)) || p.principalType !== 'ServicePrincipal'
      || (p.description !== undefined && typeof p.description !== 'string')
      || !route.scopeId?.toLowerCase().startsWith(groupScope) || !declaredIds.has(route.scopeId.toLowerCase())) {
      unsupported('Role assignment validation outside the captured worker grants is not implemented.', path);
    }
    return;
  }
  if (type === 'Microsoft.Web/sites') {
    const p = body.properties ?? {};
    const c = p.siteConfig ?? {};
    const identities = body.identity?.userAssignedIdentities;
    const identityIds = object(identities) ? Object.keys(identities) : [];
    const identityPrefix = `/subscriptions/${subscriptionId}/resourceGroups/`.toLowerCase();
    const plan = String(p.serverFarmId ?? '');
    const settingsOk = deferred(c.appSettings) || (Array.isArray(c.appSettings) && c.appSettings.every(item => onlyKeys(item, ['name', 'value'])
      && typeof item.name === 'string' && item.name.length > 0 && (typeof item.value === 'string' || deferred(item.value))));
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,58}[A-Za-z0-9])?$/.test(name) || !located || !tagsOk
      || body.kind !== 'functionapp,linux,container' || !onlyKeys(body, ['location', 'tags', 'kind', 'identity', 'properties'])
      || body.identity?.type !== 'UserAssigned' || identityIds.length !== 1
      || !identityIds.every(id => id.toLowerCase().startsWith(identityPrefix) && /\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/[^/]+$/i.test(id)
        && onlyKeys(identities[id], []))
      || !onlyKeys(p, ['serverFarmId', 'httpsOnly', 'siteConfig']) || p.httpsOnly !== true
      || !/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Web\/serverfarms\/[^/]+$/i.test(plan)
      || !onlyKeys(c, ['linuxFxVersion', 'acrUseManagedIdentityCreds', 'acrUserManagedIdentityID', 'ftpsState', 'minTlsVersion',
        'minimumElasticInstanceCount', 'functionAppScaleLimit', 'appSettings'])
      || !/^DOCKER\|[^\s|]+$/.test(c.linuxFxVersion ?? '') || c.acrUseManagedIdentityCreds !== true
      || !(guid.test(c.acrUserManagedIdentityID ?? '') || deferred(c.acrUserManagedIdentityID))
      || c.ftpsState !== 'Disabled' || c.minTlsVersion !== '1.2' || c.minimumElasticInstanceCount !== 1 || c.functionAppScaleLimit !== 1
      || !settingsOk) {
      unsupported('Function app validation outside the captured document worker shape is not implemented.', path);
    }
    // Azure's response for a plan or identity that does not exist yet was not captured.
    for (const id of [plan, ...identityIds]) {
      if (!declaredIds.has(id.toLowerCase()) && !resourceExists(id)) {
        unsupported('Function app validation against an absent hosting plan or identity is not implemented.', path);
      }
    }
    return;
  }
  unsupported(`Provider validation for ${type} is not implemented.`, path);
}

// A type is registered when the emulator declares it, or declares its top-level resource (for child types such as sites/config).
function registeredType(type) {
  const [namespace, ...types] = type.split('/');
  const provider = providerNamespaces().find(item => item.namespace.toLowerCase() === namespace.toLowerCase());
  const declared = new Set((provider?.resourceTypes ?? []).map(item => item.resourceType.toLowerCase()));
  const parent = String(types[0]).toLowerCase();
  // The other children of a Monitor scope are read-only.
  return declared.has(types.join('/').toLowerCase()) || (parent !== 'privatelinkscopes' && declared.has(parent));
}

// Provider validation matches canonical casing, while ARM accepts any casing in a template.
const postgresTypes = new Map(['Microsoft.DBforPostgreSQL/flexibleServers', 'Microsoft.DBforPostgreSQL/flexibleServers/administrators',
  'Microsoft.DBforPostgreSQL/flexibleServers/databases'].map(type => [type.toLowerCase(), type]));
const documentWorkerTypes = new Set(['Microsoft.ManagedIdentity/userAssignedIdentities', 'Microsoft.Storage/storageAccounts',
  'Microsoft.ContainerRegistry/registries', 'Microsoft.Authorization/roleAssignments', 'Microsoft.Web/sites']);

function notImplementedAsFalse(check) {
  try { return check(); }
  catch (error) {
    if (error instanceof ValidationFailure && error.code === 'GlobalStackValidationNotImplemented') return false;
    throw error;
  }
}

// ARM preflight accepts these plan shapes even when a local PUT cannot provision them.
function simpleHostingPlan(body) {
  const { sku, properties = {}, kind } = body;
  if (!onlyKeys(sku, ['name', 'tier']) || !onlyKeys(properties, ['reserved'])) return false;
  if (kind != null && kind !== 'linux') return false;
  if (properties.reserved !== undefined && typeof properties.reserved !== 'boolean') return false;
  return (sku.name === 'B1' && [undefined, 'Basic'].includes(sku.tier))
    || (sku.name === 'Y1' && [undefined, 'Dynamic', 'Basic'].includes(sku.tier));
}

// This pass deliberately has no network client or runtime callbacks; the only
// state it may read is whether a resource referenced by a function app exists.
// Unsupported providers return an explicit gap instead of a deployment promise.
export function validateDeployment(request) {
  return withTemplateMeter(() => validateMeteredDeployment(request), request.evaluationMode);
}

function validateMeteredDeployment({ deployer, guard, checkComputeAvailability, isOpenAiRestricted, subscriptionId, resourceGroupName = null, resourceGroupLocations = {}, resourceGroupLocation = resourceGroupLocations[resourceGroupName?.toLowerCase()], secretReference, deploymentName, body, onValidatedResource, onExpanded, generated, resourceExists = () => false, storedResource = () => undefined }) {
  try {
    body = withInlineTemplate(body);
    if (!object(body) || !object(body.properties)) invalid('Deployment properties must be an object.', 'properties');
    if (has(body.properties, 'onErrorDeployment')) unsupported('Deployment rollback is not implemented.', 'properties.onErrorDeployment');
    refuseLinks(body.properties);
    const providerFailure = error => ({ status: 400, body: { error: {
      code: 'InvalidTemplateDeployment',
      message: `The template deployment '${deploymentName}' is not valid according to the validation procedure. See inner errors for details.`,
      details: [error],
    } } });
    const level = body.properties.validationLevel ?? 'Provider';
    if (!['Template', 'Provider', 'ProviderNoRbac'].includes(level)) invalid('Unknown deployment validation level.', 'properties.validationLevel');
    if (!['Incremental', 'Complete'].includes(body.properties.mode)) invalidContent('Deployment mode must be Incremental or Complete.', 'properties.mode');
    if (!resourceGroupName && body.properties.mode === 'Complete') invalid('Complete mode requires a resource-group deployment.', 'properties.mode');
    const template = body.properties.template;
    const parameters = body.properties.parameters ?? {};
    const deployment = deploymentFunctionValue({ name: deploymentName, template, parameters, mode: body.properties.mode,
      location: body.location, resourceGroupScoped: Boolean(resourceGroupName) });
    checkTemplate(template, secretsDeferred(parameters), { [deployerKey]: deployer, [guardKey]: guard, [generatedKey]: generated, __subscriptionId: subscriptionId, __resourceGroupName: resourceGroupName, __targetGroupName: resourceGroupName, __resourceGroupLocation: resourceGroupLocation,
      __groupLocations: { ...resourceGroupLocations, ...(resourceGroupName ? { [resourceGroupName.toLowerCase()]: resourceGroupLocation } : {}) }, __level: level, __deployment: deployment }, 'properties.template');
    const expanded = expandDeploymentTemplate({
      template, parameters, subscriptionId, resourceGroupName, resourceGroupLocation, resourceGroupLocations, secretReference, deploymentName,
      deploymentMode: body.properties.mode, deploymentLocation: body.location,
      inheritedParameters: { __strictValidation: true, [deployerKey]: deployer, [guardKey]: guard, [generatedKey]: generated },
      deferOutputFailures: Boolean(resourceGroupName),
    });
    const refused = onExpanded?.(expanded.operations);
    if (refused) return refused;
    const waiting = expanded.operations.filter(({ kind }) => kind === 'deployment');
    const groups = new Set([resourceGroupName, ...Object.keys(resourceGroupLocations), ...expanded.operations.filter(({ kind }) => kind === 'resourceGroup').map(({ name }) => name)].map(name => String(name).toLowerCase()));
    for (const operation of level === 'Template' ? [] : expanded.operations) {
      const group = /\/resourceGroups\/([^/]+)/i.exec(operation.id)?.[1];
      // Another nested deployment that is not expanded yet can still create the group.
      if (group && !groups.has(group.toLowerCase()) && waiting.every(other => other === operation)) {
        throw new ValidationFailure('ResourceGroupNotFound', `Resource group '${group}' could not be found.`, 'properties.template.resources', 404);
      }
    }
    const validatedResources = [], diagnostics = [];
    function recordResource(id, type, operation) {
      onValidatedResource?.({ id, type, operation });
      validatedResources.push({ id });
    }
    const resourceId = route => `${route.scopeId ?? `/subscriptions/${subscriptionId}${route.resourceGroupName ? `/resourceGroups/${route.resourceGroupName}` : ''}`}/providers/${route.providerNamespace}/${route.typePath}`;
    const declaredIds = new Set();
    const plans = new Map();
    for (const operation of expanded.operations.filter(item => item.providerRoute)) {
      const id = resourceId(operation.providerRoute);
      declaredIds.add(id.toLowerCase());
      const unknown = level !== 'Template' && invalidNamespace(operation.providerRoute.providerNamespace);
      if (unknown) return unknown;
      if (/\/providers\/Microsoft\.Web\/serverfarms\/[^/]+$/i.test(id)) plans.set(id.toLowerCase(), operation.body);
    }
    for (const operation of expanded.operations) {
      if (operation.kind === 'link') continue;
      if (operation.kind === 'error') throw new ValidationFailure(operation.code, operation.message, 'properties.template.resources', operation.status);
      if (operation.kind === 'deployment') {
        diagnostics.push({ code: 'NestedDeploymentShortCircuited', level: 'Warning', message: 'A nested deployment got short-circuited and all its resources got skipped from validation. This is due to a nested template having a parameter that was not fully evaluated (e.g. contains a reference() function).' });
        continue;
      }
      if (operation.kind === 'resourceGroup') {
        if (typeof operation.body.location !== 'string' || !operation.body.location) invalid('Resource groups require a location.', 'properties.template.resources');
        validatedResources.push({ id: `/subscriptions/${subscriptionId}/resourceGroups/${operation.name}` });
        continue;
      }
      const route = operation.providerRoute;
      const rawType = `${route.providerNamespace}/${route.typePath.split('/').filter((_, index) => index % 2 === 0).join('/')}`;
      const type = rawType.toLowerCase() === 'microsoft.insights/metricalerts' ? 'Microsoft.Insights/metricAlerts' : rawType;
      const id = resourceId(route);
      // The caller of this pass runs the checks of the deployment for these.
      if (isRole(route)) {
        recordResource(id, type, operation);
        continue;
      }
      if (isDeferred(operation.body.tags)) operation.body = { ...operation.body, tags: undefined };
      const partial = hasDeferredExpression({ ...operation.body, tags: undefined });
      if (regionOnlyPreflight(type, operation.apiVersion)) {
        // ARM checks region availability even at the Template validation level.
        const { location, tags } = operation.body;
        if (!isDeferred(location) && malformedLocation(location)) return invalidResourceLocation(location);
        if (level !== 'Template') {
          const tagError = validateTagShape(type, tags);
          if (tagError) return providerFailure(tagError.body.error);
        }
        const rejected = validateAgainstProviderMetadata({ method: 'PUT', providerRoute: route,
          apiVersion: operation.apiVersion, body: operation.body });
        if (rejected) return rejected;
        recordResource(id, type, operation);
        continue;
      }
      if (level !== 'Template') {
        const { location, tags } = operation.body;
        const monitorScope = type.startsWith('Microsoft.Insights/privateLinkScopes');
        if (!monitorScope && !isDeferred(location) && malformedLocation(location) && location !== storedResource(id)?.location) return invalidResourceLocation(location);
        if (type === webhookType || type === replicationType) {
          const { status, body: refused } = validateRegistryChild(type, id, operation.body, isDeferred);
          if (status) return providerFailure(refused.error ?? { code: 'InvalidRequestContent', message: Object.values(refused.errors)[0][0] });
        }
        if (type === 'Microsoft.Sql/servers/virtualNetworkRules' && !validVirtualNetworkRule(operation.body, expression)) {
          return providerFailure({ code: 'BadRequest', message: 'Invalid virtual network rule properties.' });
        }
        if (sqlAudit[type] && !validAudit(type, route.typePath.split('/').at(-1), operation.body, expression)) {
          return providerFailure({ code: 'BadRequest', message: 'Invalid SQL audit setting name or properties.' });
        }
        const setting = databaseSetting(route);
        if (setting && (!validDatabaseSettingName(setting, route.typePath.split('/').at(-1))
          || !onlyKeys(operation.body, ['properties'])
          || !databaseSettingProperties(setting, 'PUT', operation.body.properties, undefined, expression))) {
          return providerFailure({ code: 'BadRequest', message: 'Invalid database setting name or properties.' });
        }
        const zoneError = computeZoneError(type, operation.apiVersion, location, operation.zones);
        if (zoneError) return providerFailure(zoneError);
        if (type.toLowerCase() === 'microsoft.authorization/locks') {
          const invalidLevel = !partial && validateLockLevel(operation.body.properties?.level);
          if (invalidLevel) return providerFailure(invalidLevel.body.error);
          recordResource(id, type, operation);
          continue;
        }
        if (type.toLowerCase() === 'microsoft.app/containerapps') {
          const name = route.typePath.split('/').at(-1);
          if (!/^[a-z][a-z0-9-]{0,30}[a-z0-9]$/.test(name) || name.includes('--')) {
            return providerFailure({
              code: 'ValidationForResourceFailed',
              message: 'Container App validation failed.',
              details: [{
                code: 'ContainerAppInvalidName',
                message: 'Use 2 to 32 lowercase letters, digits or hyphens. Start with a letter, end with a letter or digit and avoid consecutive hyphens.',
              }],
            });
          }
        }
        const tagError = !monitorScope && validateTagShape(type, tags);
        if (tagError) return providerFailure(tagError.body.error);
        if (isAksPreflight(type, operation.apiVersion)) {
          const rejected = aksPreflight(route, operation, providerFailure);
          if (rejected) return rejected;
          recordResource(id, type, operation);
          continue;
        }
        if (vaultPreflight(type, operation.apiVersion)) {
          const rejected = validateAgainstProviderMetadata({ method: 'PUT', providerRoute: route,
            apiVersion: operation.apiVersion, body: operation.body });
          if (rejected) return rejected;
          if (type.toLowerCase().endsWith('/managedhsms')) {
            const error = managedHsmPreflight(operation);
            if (error?.unsupported) unsupported(error.unsupported, 'properties.template.resources');
            if (error) return providerFailure(error);
          }
          recordResource(id, type, operation);
          continue;
        }
        if (type.toLowerCase() === 'microsoft.cache/redisenterprise' && operation.apiVersion === '2025-04-01') {
          const error = redisPreflight(operation, storedResource(id), resourceExists(id));
          if (error) return providerFailure(error);
          // Azure preflight accepts an omitted location even though PUT requires one.
          if (location === undefined) {
            recordResource(id, type, operation);
            continue;
          }
        }
        if (postgresServer(type, operation.apiVersion)) {
          // Azure preflight checks the region but defers server settings to PUT.
          const rejected = validateAgainstProviderMetadata({ method: 'PUT', providerRoute: route,
            apiVersion: operation.apiVersion, body: operation.body });
          if (rejected) return rejected;
          recordResource(id, type, operation);
          continue;
        }
        if (networkRegionPreflight(type, operation.apiVersion)) {
          // Validation checks region availability without invoking the write path.
          const rejected = validateAgainstProviderMetadata({ method: 'PUT', providerRoute: route,
            apiVersion: operation.apiVersion, body: operation.body });
          if (rejected) return rejected;
          recordResource(id, type, operation);
          continue;
        }
        if (isGatewayPreflight(type)) {
          const rejected = validateAgainstProviderMetadata({ method: 'PUT', providerRoute: route,
            apiVersion: operation.apiVersion, body: operation.body, findResource: parent => storedResource(resourceId(parent)) });
          if (rejected) return rejected;
          const error = validateGateway(null, route, operation.body, id);
          if (error) return providerFailure(error.body.error);
          recordResource(id, type, operation);
          continue;
        }
        if (type.toLowerCase() === 'microsoft.cognitiveservices/accounts' && operation.apiVersion === '2024-10-01'
          && /^OpenAI$/i.test(operation.body.kind)) {
          const error = openAiPreflight(operation.body, storedResource(id));
          if (error) return providerFailure(error);
          // Empty and null SKU names do not trigger Azure's S0 eligibility check.
          const sku = operation.body.sku?.name;
          if (typeof sku === 'string' && /^s0$/i.test(sku) && isOpenAiRestricted?.(route.subscriptionId, location)) {
            return providerFailure({ code: 'SpecialFeatureOrQuotaIdRequired',
              message: 'This subscription is not eligible for an OpenAI account in the selected region.' });
          }
        }
        // The shape-specific validators know one captured shape each. Any other shape of a registered type
        // gets the stateless provider checks below, the same ones a PUT applies.
        const shapeValidated = notImplementedAsFalse(() => {
          if (documentWorkerTypes.has(type)) validateDocumentWorker(type, route, operation.body, { subscriptionId, declaredIds, resourceExists });
          else if (postgresTypes.has(type.toLowerCase())) validateDocumentPostgres(type, route, operation.body);
          else return false;
          return true;
        });
        if (shapeValidated) {
          recordResource(id, type, operation);
          continue;
        }
        if (type.toLowerCase() === 'microsoft.network/loadbalancers' && operation.apiVersion === '2024-05-01') {
          const rejected = validateAgainstProviderMetadata({ method: 'PUT', providerRoute: route,
            apiVersion: operation.apiVersion, body: operation.body });
          if (rejected) return rejected;
          const error = loadBalancerPreflight(operation);
          if (error) return providerFailure(error);
          recordResource(id, type, operation);
          continue;
        }
        if (cosmosAccount(type, operation.apiVersion)) {
          // ARM checks the account region but leaves payload constraints to the actual PUT.
          const rejected = validateAgainstProviderMetadata({ method: 'PUT', providerRoute: route,
            apiVersion: operation.apiVersion, body: operation.body });
          if (rejected) return rejected;
          recordResource(id, type, operation);
          continue;
        }
        const isSite = type.toLowerCase() === 'microsoft.web/sites';
        const planId = isSite ? operation.body?.properties?.serverFarmId : null;
        const validId = typeof planId === 'string' && /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Web\/serverfarms\/[^/]+$/i.test(planId);
        const serverFarm = validId ? plans.get(planId.toLowerCase()) : null;
        // A Function App without a plan makes the regional one, which a later app can name.
        const regional = isSite && !storedResource(id) && regionalFunctionPlan(route, operation.body, isDeferred);
        if (regional && !plans.has(regional.id.toLowerCase()) && !storedResource(regional.id)) {
          plans.set(regional.id.toLowerCase(), { location, kind: 'functionapp', sku: { name: 'Y1', tier: 'Dynamic' }, properties: { reserved: regional.linux } });
        }
        // A PUT gives a site without a kind the same one.
        if (isSite && operation.body.kind === undefined) {
          operation.body = { ...operation.body, kind: missingSiteKind(storedResource(id), serverFarm ?? (validId && storedResource(planId))) };
        }
        const emulated = registeredType(type) && (route.scopeId || storedResourceType(type) || databaseSetting(route) || cosmosThroughputTypes.has(type));
        const isSearch = type.toLowerCase() === 'microsoft.search/searchservices';
        // The rules below are those of a write and refuse a value that only the deployment knows. Those of these two types do not.
        if (partial && emulated && !monitorScope && !isSearch) {
          // A region that only the deployment knows counts as a stored one.
          const [region, known] = isDeferred(location) ? ['eastus', { location: 'eastus' }] : [location, storedResource(id)];
          const error = !messagingNamespace(type, operation.apiVersion)
            && (validateNameAndLocation(type, region, route, known) ?? validateStorageAccountName(type, route));
          if (error) return providerFailure(error.body.error);
          recordResource(id, type, operation);
          continue;
        }
        // Azure checks the ARM dependency graph here, but defers site and plan
        // compatibility to provisioning. Keep direct PUT validation independent.
        if (isSite && operation.apiVersion === '2023-12-01'
          && /^(?:app|functionapp)(?:,linux)?$/i.test(operation.body.kind)
          && onlyKeys(operation.body.properties, ['serverFarmId', 'httpsOnly', 'reserved', 'siteConfig',
            'virtualNetworkSubnetId', 'publicNetworkAccess', 'clientCertMode'])
          && onlyKeys(operation.body.properties.siteConfig ?? {}, ['minTlsVersion', 'linuxFxVersion'])) {
          const identity = operation.body.identity?.type;
          if (identity != null && !/^(?:None|SystemAssigned|UserAssigned|SystemAssigned,\s*UserAssigned|UserAssigned,\s*SystemAssigned)$/i.test(identity)) {
            invalid('Invalid site identity type.', 'properties.template.resources');
          }
          if (!location) invalid('A site requires a location.', 'properties.template.resources');
          recordResource(id, type, operation);
          continue;
        }
        if (type.toLowerCase() === 'microsoft.web/serverfarms') {
          const planName = route.typePath.split('/').at(-1);
          if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?$/.test(planName)) unsupported('Hosting plan name validation is outside the supported subset.', 'properties.template.resources');
          if (operation.body.sku?.name != null && typeof operation.body.sku.name !== 'string') invalid('The plan SKU name must be a string.', 'properties.template.resources');
          const preflight = preflightWebPlanSku(operation);
          if (preflight?.error) return providerFailure(preflight.error);
          if (preflight) {
            recordResource(id, type, operation);
            continue;
          }
          const planError = capturedProviderValidation({ method: 'PUT', resourceType: 'Microsoft.Web/serverfarms', body: operation.body, providerRoute: route });
          if (planError?.status === 400 && planError.body.error) return providerFailure(planError.body.error);
          if (planError && !(operation.apiVersion === '2023-12-01' && simpleHostingPlan(operation.body))) {
            unsupported('Provider validation outside the supported hosting plans is not implemented.', 'properties.template.resources');
          }
          if (typeof operation.body.location !== 'string' || !operation.body.location) invalid('A hosting plan requires a location.', 'properties.template.resources');
          recordResource(id, type, operation);
          continue;
        }
        // The deployment checks the policy, once its references have a value.
        if (type === 'Microsoft.Storage/storageAccounts/managementPolicies') {
          recordResource(id, type, operation);
          continue;
        }
        // Namespace validation defers name, location and SKU rules to the write.
        if (messagingNamespace(type, operation.apiVersion)) {
          recordResource(id, type, operation);
          continue;
        }
        if (!isSearch) {
          // Registered types without a captured validation shape get the same stateless provider checks a PUT applies.
          if (!emulated) unsupported(`Provider validation for ${type} is not implemented.`, 'properties.template.resources');
          const metricAlert = type === 'Microsoft.Insights/metricAlerts' && operation.apiVersion === '2018-03-01';
          if (metricAlert && !/^global$/i.test(location)) {
            return providerFailure({ code: 'BadRequest', message: 'Metric alerts require the global location.' });
          }
          const isContainerApp = type.toLowerCase() === 'microsoft.app/containerapps';
          const properties = operation.body?.properties;
          const resourceType = isContainerApp ? 'Microsoft.App/containerApps' : isSite ? 'Microsoft.Web/sites' : postgresTypes.get(type.toLowerCase()) ?? type;
          // A write that names no plan keeps the plan of an existing Function App.
          const site = isSite && [undefined, null, ''].includes(properties?.serverFarmId) && storedResource(id);
          const { kind } = operation.body;
          const kept = site && isFunctionAppKind(site.kind) && typeof kind === 'string' && isFunctionAppKind(kind) && canTakePlan(operation.body) && site.properties?.serverFarmId;
          const invalidSite = kept && functionAppPropertiesError(properties);
          if (invalidSite) return providerFailure({ code: 'ValidationError', message: invalidSite });
          const plan = kept || regional?.id;
          const body = plan ? { ...operation.body, properties: { ...properties, serverFarmId: plan } } : operation.body;
          const share = type.toLowerCase() === 'microsoft.storage/storageaccounts/fileservices/shares';
          const appSettings = /^microsoft\.web\/sites(\/slots)?\/config$/i.test(type) && /\/appsettings$/i.test(id);
          const rejected = share && validateShareWrite(operation.body ?? {}) || appSettings && validateAppSettings(properties)
            || capturedProviderValidation({ method: 'PUT', resourceType, body: body ?? {}, providerRoute: route,
            apiVersion: monitorScope ? operation.apiVersion : undefined,
            stored: storedResource(id), isDeferred, serverFarm, referencesExistingServerFarm: Boolean((kept ? plans.has(kept.toLowerCase()) || storedResource(kept) : plan) || serverFarm || validId && (storedResource(planId) || resourceExists(planId))) });
          // Metric alert PUT errors carry the code and message directly on the response body.
          if (metricAlert && rejected?.body?.code) return providerFailure(rejected.body);
          if (isContainerApp) {
            const error = validateContainerAppDeployment(properties, rejected?.body?.error);
            if (error) return providerFailure(error);
          }
          if (rejected) return providerFailure(rejected.body?.error ?? {
            code: rejected.body?.Code ?? 'InvalidRequestContent',
            message: rejected.body?.Message ?? 'The resource definition is not valid.',
          });
          recordResource(id, type, operation);
          continue;
        }
        const error = validateSearchServiceName(route.typePath.split('/').at(-1))
          ?? (operation.apiVersion === '2025-05-01' ? validateSearchPreflight(operation.body, storedResource(id)) : null)
          ?? (location && !isDeferred(location) ? validateNameAndLocation(type, location, route, storedResource(id))?.body.error : null)
          ?? (partial ? null : validateDocumentedValues(type, operation.body, storedResource(id))?.body.error);
        if (error) return providerFailure(error);
        if (typeof operation.body.location !== 'string' || !operation.body.location) invalid('A Search service requires a location.', 'properties.template.resources');
      }
      recordResource(id, type, operation);
    }
    if (level !== 'Template' && checkComputeAvailability) {
      const error = checkComputeAvailability(expanded.operations);
      if (error) return providerFailure(error);
    }
    // Secure parameter values are never returned in validation responses.
    const responseParameters = deploymentParameterValues(template, parameters, expanded.evaluationContext);
    return { status: 200, body: {
      id: deploymentResourceId(subscriptionId, resourceGroupName, deploymentName),
      name: deploymentName, type: 'Microsoft.Resources/deployments', location: body.location,
      properties: {
        provisioningState: 'Succeeded', validationLevel: level, mode: body.properties.mode,
        parameters: responseParameters, validatedResources, ...(diagnostics.length ? { diagnostics } : {}), timestamp: new Date().toISOString(),
        duration: 'PT0S', correlationId: randomUUID(),
      },
    } };
  } catch (error) {
    if (!error.status && !['GLOBALSTACK_VALIDATION_EXPRESSION', 'InvalidTemplate'].includes(error.code)) throw error;
    return { status: error.status ?? (error.code === 'InvalidTemplate' ? 400 : 501), body: { error: {
      code: ['GLOBALSTACK_VALIDATION_EXPRESSION', 'GlobalStackTemplateParameterNotImplemented', 'GlobalStackDeploymentNotImplemented'].includes(error.code) ? 'GlobalStackValidationNotImplemented' : error.code,
      message: error.message,
      ...(error.path ? { additionalInfo: [{ type: 'TemplateViolation', info: { path: error.path } }] } : {}),
    } } };
  }
}
