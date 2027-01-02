import { guid as parseRoleGuid } from './role-permissions.mjs';
import { templateIdentityFlags } from './template-identity.mjs';
import { cosmosThroughputTypes } from './cosmos-throughput.mjs';
import { customRoleAtScope, isBuiltinRole } from './builtin-role-definitions.mjs';
import { balancerCollections, zonalNetworkTypes } from '../../core/src/resource-store.mjs';
import { validVaultName } from './key-vault-management.mjs';
import { randomUUID } from 'node:crypto';
import { validateWebPlan } from './web-plan-validation.mjs';
import { azureResourceType, unavailableLocation } from './provider-metadata.mjs';
import { changes, validateDocumentedValues, validServerPassword } from './documented-values.mjs';
import { validateNamespaceSku, validateServerSku } from './sku-validation.mjs';
import { validateWebAppSite } from './app-service-web-apps.mjs';
import { isWebAppKind } from '../../core/src/app-service-sites.mjs';
import { linearRegexProblem, stepBudget, StepLimitError } from '../../core/src/linear-regex.mjs';
import { wildcardLimits, withinWildcardLimits } from '../../core/src/wildcard-match.mjs';
import { azureSystemTopicTypes, emulatedSystemTopicTypes } from '../../core/src/event-grid-storage-contract.mjs';
import { isIP } from 'node:net';

import {
  acceptedDeleteNotFoundResourceTypes,
  aksMissingServicePrincipalProfile,
  appServiceError,
  containerRegistryValidationError,
  emptyObject,
  envelopedError,
  invalidApiManagementName,
  invalidAppConfigurationName,
  invalidAksName,
  invalidAppServiceName,
  invalidCdnName,
  invalidContainerRegistryName,
  invalidCosmosName,
  invalidDataMigrationName,
  invalidEventGridName,
  invalidEventHubName,
  invalidKeyVaultName,
  invalidLogicWorkflowName,
  invalidRedisName,
  invalidRequestContent,
  invalidResourceLocation,
  malformedLocation,
  validateMonitorEnvelope,
  validateTagShape,
  invalidServiceBusName,
  invalidStorageAccountName,
  invalidStorageChildName,
  invalidSynapseName,
  invalidWafName,
  locationRequired,
  locationValidatedResourceTypes,
  putMissingParentResourceTypes,
  serviceBusNameFromTypePath,
  storageAccountKinds,
  storageAccountSkuNames,
  topLevelError,
} from './provider-validation-support.mjs';

function validateServiceBusName(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.ServiceBus/namespaces') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'namespaces');
    if (!/^[A-Za-z][A-Za-z0-9-]{4,48}[A-Za-z0-9]$/.test(name)) {
      return invalidServiceBusName(
        resourceType,
        name,
        'Namespace names must be 6 through 50 characters, use alphanumerics and hyphens, start with a letter, and end with a letter or number.',
      );
    }
  }

  if (resourceType === 'Microsoft.ServiceBus/namespaces/queues') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'queues');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._/-]{0,258}[A-Za-z0-9])?$/.test(name)) {
      return invalidServiceBusName(
        resourceType,
        name,
        'Queue names must be 1 through 260 characters, use alphanumerics, periods, hyphens, underscores, and slashes, and start and end with an alphanumeric character.',
      );
    }
  }

  if (resourceType === 'Microsoft.ServiceBus/namespaces/topics') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'topics');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._/-]{0,258}[A-Za-z0-9])?$/.test(name)) {
      return invalidServiceBusName(
        resourceType,
        name,
        'Topic names must be 1 through 260 characters, use alphanumerics, periods, hyphens, underscores, and slashes, and start and end with an alphanumeric character.',
      );
    }
  }

  const rule = resourceType === 'Microsoft.ServiceBus/namespaces/topics/subscriptions/rules';
  if (rule || resourceType === 'Microsoft.ServiceBus/namespaces/topics/subscriptions') {
    const name = rule ? providerRoute?.typePath?.split('/').at(-1) ?? '' : serviceBusNameFromTypePath(providerRoute?.typePath, 'subscriptions');
    if (rule && name.toLowerCase() === '$default') return null;
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,48}[A-Za-z0-9])?$/.test(name)) {
      return invalidServiceBusName(
        resourceType,
        name,
        `${rule ? 'Rule' : 'Subscription'} names must be 1 through 50 characters, use alphanumerics, periods, hyphens, and underscores, and start and end with an alphanumeric character.`,
      );
    }
  }

  return null;
}

function isIso8601Duration(value) {
  return typeof value === 'string' && /^P(?=\d|T\d)(\d+D)?(T(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/.test(value);
}

function validateServiceBusPayload(resourceType, body, isDeferred) {
  if (resourceType === 'Microsoft.ServiceBus/namespaces/topics/subscriptions/rules') {
    if (isDeferred?.(body.properties)) return null;
    const { filterType, sqlFilter, correlationFilter, action } = body.properties ?? {};
    const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    const fields = ['contentType', 'correlationId', 'label', 'messageId', 'replyTo', 'replyToSessionId', 'sessionId', 'to'];
    if ((!isDeferred?.(filterType) && !['SqlFilter', 'CorrelationFilter'].includes(filterType))
      || ((filterType === 'SqlFilter' || sqlFilter !== undefined) && !isDeferred?.(sqlFilter) && typeof sqlFilter?.sqlExpression !== 'string')
      || ((filterType === 'CorrelationFilter' || correlationFilter !== undefined) && !isDeferred?.(correlationFilter) && !object(correlationFilter))
      || fields.some(key => correlationFilter?.[key] !== undefined && typeof correlationFilter[key] !== 'string')
      || (correlationFilter?.properties !== undefined && !isDeferred?.(correlationFilter.properties) && (!object(correlationFilter.properties)
        || Object.values(correlationFilter.properties).some(value => typeof value !== 'string')))
      || (action !== undefined && !isDeferred?.(action) && typeof action?.sqlExpression !== 'string')) {
      return envelopedError(400, 'BadRequest', 'Invalid Service Bus rule filter or action.');
    }
  }

  if (resourceType === 'Microsoft.ServiceBus/namespaces/topics') {
    const maxSizeInMegabytes = body.properties?.maxSizeInMegabytes;
    if (maxSizeInMegabytes != null
      // Zero asks for the default size; azurerm sends it when the size is not set.
      && (!Number.isInteger(maxSizeInMegabytes) || maxSizeInMegabytes < 0)) {
      return envelopedError(400, 'BadRequest', 'Service Bus topic properties.maxSizeInMegabytes must be a positive integer.');
    }
    const defaultMessageTimeToLive = body.properties?.defaultMessageTimeToLive;
    if (defaultMessageTimeToLive != null && !isIso8601Duration(defaultMessageTimeToLive)) {
      return envelopedError(400, 'BadRequest', 'Service Bus topic properties.defaultMessageTimeToLive must be an ISO 8601 duration.');
    }
  }

  if (resourceType === 'Microsoft.ServiceBus/namespaces/topics/subscriptions'
    || resourceType === 'Microsoft.ServiceBus/namespaces/queues') {
    const maxDeliveryCount = body.properties?.maxDeliveryCount;
    if (maxDeliveryCount != null
      && (!Number.isInteger(maxDeliveryCount) || maxDeliveryCount < 1)) {
      return envelopedError(400, 'BadRequest', 'Service Bus subscription and queue properties.maxDeliveryCount must be an integer greater than 0.');
    }
  }

  return null;
}

function validateEventGridName(resourceType, providerRoute) {
  const name = serviceBusNameFromTypePath(providerRoute?.typePath, resourceType.endsWith('/topics') ? 'topics' : 'eventSubscriptions');
  if (resourceType === 'Microsoft.EventGrid/topics') {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{1,48}[A-Za-z0-9])?$/.test(name)) {
      return invalidEventGridName(
        resourceType,
        name,
        'Topic names must be 3 through 50 characters, use alphanumerics and hyphens, and not start or end with a hyphen.',
      );
    }
  }

  if (resourceType === 'Microsoft.EventGrid/systemTopics') {
    const systemTopicName = serviceBusNameFromTypePath(providerRoute?.typePath, 'systemTopics');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{1,48}[A-Za-z0-9])?$/.test(systemTopicName)) {
      return invalidEventGridName(
        resourceType,
        systemTopicName,
        'System topic names must be 3 through 50 characters, use alphanumerics and hyphens, and not start or end with a hyphen.',
      );
    }
  }

  return null;
}

function validateEventHubName(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.EventHub/namespaces') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'namespaces');
    // Captured from Azure on 2026-12-10.
    if (name.length < 6 || name.length > 50) {
      return { status: 400, body: { error: { code: 'NamespaceUnavailable',
        message: `Namespace name '${name}' is not available. Reason: InvalidNamespaceLength. Message: Namespace name must be between 6 and 50 characters long.` } } };
    }
    if (!/^[A-Za-z][A-Za-z0-9-]{4,48}[A-Za-z0-9]$/.test(name)) {
      return invalidEventHubName(
        resourceType,
        name,
        'Namespace names must be 6 through 50 characters, use alphanumerics and hyphens, start with a letter, and end with a letter or number.',
      );
    }
  }

  if (resourceType === 'Microsoft.EventHub/namespaces/eventhubs') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'eventhubs');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,254}[A-Za-z0-9])?$/.test(name)) {
      return invalidEventHubName(
        resourceType,
        name,
        'Event hub names must be 1 through 256 characters, use alphanumerics, periods, hyphens, and underscores, and start and end with an alphanumeric character.',
      );
    }
  }

  return null;
}

function validateSynapseName(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.Synapse/workspaces') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'workspaces');
    if (!/^(?!.*-ondemand)[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/.test(name)) {
      return synapseWorkspaceValidationFailed([{
        code: 'InvalidName',
        message: "Workspace name must be at most 50 characters long, must contain only lower-case letters, digits and hyphens but can not start or end with '-', and must not contain the string '-ondemand' anywhere in the name.",
      }]);
    }
  }

  if (resourceType === 'Microsoft.Synapse/workspaces/sqlPools') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'sqlPools');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,58}[a-zA-Z0-9]$/.test(name)) {
      return invalidSynapseName(
        resourceType,
        name,
        'SQL pool names must be 2 through 60 characters, use alphanumerics and hyphens, and not start or end with a hyphen.',
      );
    }
  }

  return null;
}

function validateDataMigrationName(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.DataMigration/services') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'services');
    if (/[{}]/.test(name)) return envelopedError(400, 'InvalidRequest', 'The URL of the request does not contain a valid resource ID.');
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{1,61}[A-Za-z0-9]$/.test(name)) {
      return invalidDataMigrationName(
        resourceType,
        name,
        'Service names must be 3 through 63 characters, use alphanumerics and hyphens, and not start or end with a hyphen.',
      );
    }
  }

  if (resourceType === 'Microsoft.DataMigration/services/projects') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'projects');
    if (name.includes('{')) return null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,78}[A-Za-z0-9]$/.test(name)) {
      return invalidDataMigrationName(
        resourceType,
        name,
        'Project names must be 2 through 80 characters, use alphanumerics, periods, underscores, and hyphens, and not start or end with punctuation.',
      );
    }
  }

  if (resourceType === 'Microsoft.DataMigration/services/projects/tasks') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'tasks');
    if (name.includes('{')) return null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,78}[A-Za-z0-9]$/.test(name)) {
      return invalidDataMigrationName(
        resourceType,
        name,
        'Task names must be 2 through 80 characters, use alphanumerics, periods, underscores, and hyphens, and not start or end with punctuation.',
      );
    }
  }

  return null;
}

function validateApiManagementName(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.ApiManagement/service') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'service');
    if (!/^[A-Za-z](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/.test(name)) {
      return envelopedError(400, 'InvalidCharactersInServiceName',
        'Service Name can contain only letters, numbers and hyphens. The first character must be a letter and last character must be a letter or a number.');
    }
  }

  if (resourceType === 'Microsoft.ApiManagement/service/apis') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'apis');
    if (!name || name.length > 256 || /[*#&+:<>?]/.test(name)) {
      return invalidApiManagementName(
        resourceType,
        name,
        'API identifiers must be 1 through 256 characters and cannot contain *, #, &, +, :, <, >, or ?.',
      );
    }
  }

  return null;
}

function validateAppServiceName(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.Web/serverfarms') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'serverfarms');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?$/.test(name)) {
      return invalidAppServiceName(
        resourceType,
        name,
        'Server farm names must be 1 through 40 characters, use alphanumerics and hyphens, and not start or end with a hyphen.',
      );
    }
  }

  if (resourceType === 'Microsoft.Web/sites') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'sites');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,58}[A-Za-z0-9])?$/.test(name)) {
      return invalidAppServiceName(
        resourceType,
        name,
        'Function App names must be 2 through 60 characters, use alphanumerics and hyphens, and not start or end with a hyphen.',
      );
    }
  }

  return null;
}

export function validateKeyVaultName(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.KeyVault/vaults') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'vaults');
    if (!validVaultName(name)) {
      return invalidKeyVaultName(
        resourceType,
        name,
        'Vault names must be 3 through 24 characters, use alphanumerics and hyphens, start with a letter, end with a letter or number, and not contain consecutive hyphens.',
      );
    }
  }

  if (resourceType === 'Microsoft.KeyVault/vaults/keys') {
    const name = providerRoute?.typePath?.split('/')[3] ?? '';
    if (!/^[A-Za-z0-9-]{1,127}$/.test(name)) {
      return invalidKeyVaultName(
        resourceType,
        name,
        'Key names must be 1 through 127 characters and use alphanumerics and hyphens.',
      );
    }
  }

  if (resourceType === 'Microsoft.KeyVault/vaults/secrets') {
    const name = providerRoute?.typePath?.split('/')[3] ?? '';
    if (!/^[A-Za-z0-9-]{1,127}$/.test(name)) {
      return invalidKeyVaultName(
        resourceType,
        name,
        'Secret names must be 1 through 127 characters and use alphanumerics and hyphens.',
      );
    }
  }

  return null;
}

function validateContainerRegistryName(resourceType, providerRoute) {
  if (resourceType !== 'Microsoft.ContainerRegistry/registries') return null;
  const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'registries');
  if (!/^[A-Za-z0-9]{5,50}$/.test(name)) {
    return invalidContainerRegistryName(
      resourceType,
      name,
      'Registry names must be 5 through 50 characters and use only alphanumerics.',
    );
  }
  return null;
}

function validateAksName(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.ContainerService/managedClusters') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'managedClusters');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?$/.test(name)) {
      return invalidAksName(
        resourceType,
        name,
        'Cluster names must be 1 through 63 characters, use alphanumerics, hyphens, and underscores, and start and end with an alphanumeric character.',
      );
    }
  }
  if (resourceType === 'Microsoft.ContainerService/managedClusters/agentPools') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'agentPools');
    if (!/^[a-z][a-z0-9]{0,11}$/.test(name)) {
      return invalidAksName(
        resourceType,
        name,
        'AKS agent pool names must start with a lowercase letter, use lowercase alphanumerics only, and be 1 through 12 characters.',
      );
    }
  }
  return null;
}

function validateCosmosName(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.DocumentDB/databaseAccounts') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'databaseAccounts');
    if (!/^[a-z0-9](?:[a-z0-9-]{1,42}[a-z0-9])?$/.test(name)) {
      return invalidCosmosName(
        resourceType,
        name,
        'Account names must be 3 through 44 lowercase letters, numbers, or hyphens, and start and end with a letter or number.',
      );
    }
  }

  const databaseOrTable = resourceType === 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases' || resourceType === 'Microsoft.DocumentDB/databaseAccounts/tables';
  if (databaseOrTable) {
    const name = providerRoute?.typePath?.split('/')[3] ?? '';
    if (!/^[A-Za-z0-9_-]{1,255}$/.test(name)) {
      return invalidCosmosName(
        resourceType,
        name,
        `${resourceType.endsWith('/tables') ? 'Table' : 'SQL database'} names must be 1 through 255 characters and use alphanumerics, underscore, or hyphen for this local parity surface.`,
      );
    }
  }

  if (resourceType === 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'containers');
    if (!/^[A-Za-z0-9_-]{1,255}$/.test(name)) {
      return invalidCosmosName(
        resourceType,
        name,
        'SQL container names must be 1 through 255 characters and use alphanumerics, underscore, or hyphen for this local parity surface.',
      );
    }
  }

  return null;
}

function validateRedisName(resourceType, providerRoute) {
  if (resourceType !== 'Microsoft.Cache/redis') return null;
  const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'redis');
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(name)) {
    return invalidRedisName(
      resourceType,
      name,
      'Redis cache names must be 1 through 63 characters, use alphanumerics and hyphens, and not start or end with a hyphen.',
    );
  }
  return null;
}

function validateLogicWorkflowName(resourceType, providerRoute) {
  if (resourceType !== 'Microsoft.Logic/workflows') return null;
  const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'workflows');
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,78}[A-Za-z0-9])?$/.test(name)) {
    return invalidLogicWorkflowName(
      resourceType,
      name,
      'Workflow names must be 1 through 80 characters, use alphanumerics, underscore, period, or hyphen, and start and end with an alphanumeric character.',
    );
  }
  return null;
}

function validateCdnName(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.Cdn/profiles') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'profiles');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,258}[A-Za-z0-9])?$/.test(name)) {
      return envelopedError(400, 'BadRequest', `Invalid profile name '${name}'.`);
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/afdEndpoints') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'afdEndpoints');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,44}[A-Za-z0-9])?$/.test(name)) {
      return invalidCdnName(
        resourceType,
        name,
        'Front Door endpoint names must be 1 through 46 characters, use alphanumerics and hyphens, and start and end with an alphanumeric character.',
      );
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/endpoints') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'endpoints');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/.test(name)) {
      return invalidCdnName(
        resourceType,
        name,
        'CDN endpoint names must be 1 through 50 characters, use alphanumerics and hyphens, and start and end with an alphanumeric character.',
      );
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/originGroups') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'originGroups');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,258}[A-Za-z0-9])?$/.test(name)) {
      return invalidCdnName(
        resourceType,
        name,
        'Front Door origin group names must be 1 through 260 characters, use alphanumerics and hyphens, and start and end with an alphanumeric character.',
      );
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/originGroups/origins') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'origins');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,258}[A-Za-z0-9])?$/.test(name)) {
      return invalidCdnName(
        resourceType,
        name,
        'Front Door origin names must be 1 through 260 characters, use alphanumerics and hyphens, and start and end with an alphanumeric character.',
      );
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/afdEndpoints/routes') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'routes');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,258}[A-Za-z0-9])?$/.test(name)) {
      return invalidCdnName(
        resourceType,
        name,
        'Front Door route names must be 1 through 260 characters, use alphanumerics and hyphens, and start and end with an alphanumeric character.',
      );
    }
  }

  return null;
}

function validateWafName(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'ApplicationGatewayWebApplicationFirewallPolicies');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,78}[A-Za-z0-9])?$/.test(name)) {
      return invalidWafName(
        resourceType,
        name,
        'Application Gateway WAF policy names must be 1 through 80 characters, use alphanumerics, underscore, period, or hyphen, and start and end with an alphanumeric character.',
      );
    }
  }

  if (resourceType === 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'FrontDoorWebApplicationFirewallPolicies');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,78}[A-Za-z0-9])?$/.test(name)) {
      return invalidWafName(
        resourceType,
        name,
        'Front Door WAF policy names must be 1 through 80 characters, use alphanumerics, underscore, period, or hyphen, and start and end with an alphanumeric character.',
      );
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/securityPolicies') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'securityPolicies');
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,258}[A-Za-z0-9])?$/.test(name)) {
      return invalidWafName(
        resourceType,
        name,
        'CDN security policy names must be 1 through 260 characters, use alphanumerics and hyphens, and start and end with an alphanumeric character.',
      );
    }
  }

  return null;
}

function validateAppConfigurationName(resourceType, providerRoute) {
  if (resourceType !== 'Microsoft.AppConfiguration/configurationStores') return null;
  const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'configurationStores');
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{3,48}[a-zA-Z0-9])$/.test(name)) {
    return invalidAppConfigurationName(
      resourceType,
      name,
      'Store names must be 5 through 50 characters, use alphanumerics and hyphens, and start and end with an alphanumeric character.',
    );
  }
  return null;
}

const storageCorsMethods = new Set(['DELETE', 'GET', 'HEAD', 'MERGE', 'OPTIONS', 'PATCH', 'POST', 'PUT']);

function validateStorageServiceSettings(resourceType, properties) {
  if (!properties) return null;
  const blob = resourceType === 'Microsoft.Storage/storageAccounts/blobServices';
  const file = resourceType === 'Microsoft.Storage/storageAccounts/fileServices';
  if (blob || file) {
    const policy = blob ? properties.deleteRetentionPolicy : properties.shareDeleteRetentionPolicy;
    if (policy?.enabled === true && (!Number.isInteger(policy.days) || policy.days < 1 || policy.days > 365)) {
      return envelopedError(400, blob ? 'ContainerOperationFailure' : 'InvalidRequestPropertyValue',
        'An enabled retention policy requires a whole number of days from 1 through 365.');
    }
  }
  const queue = resourceType === 'Microsoft.Storage/storageAccounts/queueServices';
  const table = resourceType === 'Microsoft.Storage/storageAccounts/tableServices';
  const rules = properties.cors?.corsRules;
  if ((queue || table) && Array.isArray(rules) && rules.some(rule =>
    Array.isArray(rule?.allowedMethods) && rule.allowedMethods.some(method => !storageCorsMethods.has(method)))) {
    return envelopedError(400, queue ? 'InvalidXmlNodeValue' : 'InternalSrpError',
      'The CORS rule contains an unsupported HTTP method.');
  }
  return null;
}

function validateStorageChildName(resourceType, providerRoute, method = 'PUT') {
  const formatCode = name => name.length < 3 || name.length > 63 ? 'OutOfRangeInput' : 'InvalidResourceName';
  const dnsStyle = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
  const noConsecutiveHyphen = name => !name.includes('--');

  if (resourceType === 'Microsoft.Storage/storageAccounts/blobServices/containers') {
    const service = providerRoute?.typePath?.split('/')[3];
    if (service && service.toLowerCase() !== 'default') {
      return envelopedError(404, 'HttpResourceNotFound', 'The requested blob service was not found.');
    }
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'containers');
    if (!dnsStyle.test(name) || !noConsecutiveHyphen(name)) {
      return invalidStorageChildName(
        resourceType,
        name,
        'Container names must be lowercase DNS-style names from 3 through 63 characters, use alphanumerics and hyphens, and not start, end, or repeat hyphens.',
        'ContainerOperationFailure',
      );
    }
  }

  if (resourceType === 'Microsoft.Storage/storageAccounts/queueServices/queues') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'queues');
    if (!dnsStyle.test(name) || !noConsecutiveHyphen(name)) {
      return invalidStorageChildName(
        resourceType,
        name,
        'Queue names must be lowercase DNS-style names from 3 through 63 characters, use alphanumerics and hyphens, and not start, end, or repeat hyphens.',
        method === 'PUT' ? 'InvalidQueueName' : formatCode(name),
      );
    }
  }

  if (resourceType === 'Microsoft.Storage/storageAccounts/fileServices/shares') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'shares');
    if (!dnsStyle.test(name) || !noConsecutiveHyphen(name)) {
      return invalidStorageChildName(
        resourceType,
        name,
        'File share names must be lowercase DNS-style names from 3 through 63 characters, use alphanumerics and hyphens, and not start, end, or repeat hyphens.',
        formatCode(name),
      );
    }
  }

  if (resourceType === 'Microsoft.Storage/storageAccounts/tableServices/tables') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'tables');
    if (!/^[A-Za-z][A-Za-z0-9]{2,62}$/.test(name)) {
      return invalidStorageChildName(
        resourceType,
        name,
        'Table names must be 3 through 63 alphanumeric characters and start with a letter.',
        'InvalidTableName',
      );
    }
  }

  return null;
}

function validateApiManagementPayload(resourceType, body) {
  if (resourceType === 'Microsoft.ApiManagement/service') {
    if (!body.sku || !body.sku.name) {
      return envelopedError(
        400,
        'InvalidParameters',
        'Invalid parameter: Value cannot be null.\r\nParameter name: skuproperties',
      );
    }
    if (!body.properties?.publisherEmail) {
      const field = body.properties ? 'publisherEmail' : 'properties';
      return envelopedError(400, 'InvalidParameters', `Invalid parameter: Value cannot be null.\r\nParameter name: ${field}`);
    }
    if (!body.properties.publisherName) return envelopedError(400, 'InvalidPublisherName', 'publisherName');
  }

  if (resourceType === 'Microsoft.ApiManagement/service/apis') {
    if (!body.properties?.path) {
      return envelopedError(
        400,
        'ValidationError',
        'API Management API properties.path is required.',
      );
    }
    if (body.properties.protocols && !Array.isArray(body.properties.protocols)) {
      return envelopedError(
        400,
        'ValidationError',
        'API Management API properties.protocols must be an array when provided.',
      );
    }
  }

  return null;
}

function validRegistryIpRule(rule, isDeferred) {
  if (isDeferred?.(rule)) return true;
  if (rule?.action !== 'Allow' && !isDeferred?.(rule?.action)) return false;
  if (typeof rule.value !== 'string' || Object.keys(rule).length !== 2) return false;
  if (isDeferred?.(rule.value)) return true;
  const [ip, width, extra] = rule.value.split('/');
  return isIP(ip) === 4 && extra === undefined && (width === undefined || /^(?:[0-9]|[12][0-9]|3[0-2])$/.test(width));
}

function validateContainerRegistryPayload(resourceType, body, isDeferred) {
  if (resourceType !== 'Microsoft.ContainerRegistry/registries') return null;
  if (!body.sku?.name) return containerRegistryValidationError();
  if (!['Basic', 'Standard', 'Premium'].includes(body.sku.name)) {
    return envelopedError(
      400,
      'SkuNameInvalid',
      `The SKU name '${body.sku.name}' is invalid. Allowed values are Basic, Standard, and Premium.`,
    );
  }
  const enabled = body.properties?.dataEndpointEnabled;
  if (enabled !== undefined && !isDeferred?.(enabled)
    && (typeof enabled !== 'boolean' || (enabled && body.sku.name !== 'Premium'))) {
    return envelopedError(400, 'InvalidRequestBody', 'dataEndpointEnabled must be a boolean. Enabling data endpoints requires Premium.');
  }
  const anonymous = body.properties?.anonymousPullEnabled;
  if (anonymous !== undefined && !isDeferred?.(anonymous)
    && (typeof anonymous !== 'boolean' || (anonymous && body.sku.name === 'Basic'))) {
    return envelopedError(400, 'InvalidRequestBody', 'anonymousPullEnabled must be a boolean. Enabling anonymous pull requires Standard or Premium.');
  }
  const rules = body.properties?.networkRuleSet;
  const validRules = isDeferred?.(rules) || (rules && typeof rules === 'object' && !Array.isArray(rules)
    && Object.keys(rules).every(key => ['defaultAction', 'ipRules'].includes(key))
    && (rules.defaultAction === undefined || isDeferred?.(rules.defaultAction) || ['Allow', 'Deny'].includes(rules.defaultAction))
    && (rules.ipRules === undefined || isDeferred?.(rules.ipRules)
      || (Array.isArray(rules.ipRules) && rules.ipRules.every(rule => validRegistryIpRule(rule, isDeferred)))));
  if (rules !== undefined && (body.sku.name !== 'Premium' || !validRules)) {
    return envelopedError(400, 'InvalidRequestBody', 'Invalid networkRuleSet. Network rules require Premium, Allow or Deny as default action and Allow rules with IPv4 addresses or ranges.');
  }
  if (Object.hasOwn(body.properties ?? {}, 'adminUserEnabled') && typeof body.properties.adminUserEnabled !== 'boolean') {
    return envelopedError(
      400,
      'InvalidRequestBody',
      'Container Registry properties.adminUserEnabled must be a boolean when provided.',
    );
  }
  if (
    Object.hasOwn(body.properties ?? {}, 'publicNetworkAccess')
    && !['Enabled', 'Disabled'].includes(body.properties.publicNetworkAccess)
  ) {
    return envelopedError(
      400,
      'InvalidRequestBody',
      'Container Registry properties.publicNetworkAccess must be Enabled or Disabled when provided.',
    );
  }
  return null;
}

function validateAksAgentPoolProperties(pool = {}) {
  const poolMode = pool.mode ?? 'User';
  const minimumCount = poolMode === 'System' ? 1 : 0;
  if (!Number.isInteger(pool.count) || pool.count < minimumCount || pool.count > 1000) {
    return envelopedError(
      400,
      'InvalidAgentPoolCount',
      `AKS agent pool count must be an integer between ${minimumCount} and 1000 for ${poolMode} pools.`,
    );
  }
  if (typeof pool.vmSize !== 'string' || pool.vmSize.trim() === '') {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS agent pool vmSize is required.',
    );
  }
  if (pool.mode && !['System', 'User'].includes(pool.mode)) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS agent pool mode must be System or User when provided.',
    );
  }
  if (pool.osType && !['Linux', 'Windows'].includes(pool.osType)) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS agent pool osType must be Linux or Windows when provided.',
    );
  }
  if (pool.type && !['VirtualMachineScaleSets', 'AvailabilitySet'].includes(pool.type)) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS agent pool type must be VirtualMachineScaleSets or AvailabilitySet when provided.',
    );
  }
  if (pool.orchestratorVersion && !/^\d+\.\d+(?:\.\d+)?$/.test(pool.orchestratorVersion)) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS agent pool orchestratorVersion must use a semantic version such as 1.29.2 when provided.',
    );
  }
  if (Array.isArray(pool.availabilityZones) && pool.availabilityZones.length > 0 && (pool.type ?? 'VirtualMachineScaleSets') !== 'VirtualMachineScaleSets') {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS agent pool availabilityZones requires type VirtualMachineScaleSets.',
    );
  }
  if (Object.hasOwn(pool, 'enableAutoScaling') && typeof pool.enableAutoScaling !== 'boolean') {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS agent pool enableAutoScaling must be a boolean when provided.',
    );
  }
  if (pool.enableAutoScaling === true) {
    if (!Number.isInteger(pool.minCount) || !Number.isInteger(pool.maxCount)) {
      return envelopedError(
        400,
        'InvalidParameter',
        'AKS autoscaled agent pools require integer minCount and maxCount values.',
      );
    }
    if (pool.minCount < minimumCount || pool.minCount > 1000 || pool.maxCount < minimumCount || pool.maxCount > 1000) {
      return envelopedError(
        400,
        'InvalidParameter',
        `AKS autoscaled agent pools require minCount and maxCount between ${minimumCount} and 1000 for ${poolMode} pools.`,
      );
    }
    if (pool.minCount > pool.maxCount) {
      return envelopedError(
        400,
        'InvalidParameter',
        'AKS autoscaled agent pools require minCount to be less than or equal to maxCount.',
      );
    }
    if (pool.count < pool.minCount || pool.count > pool.maxCount) {
      return envelopedError(
        400,
        'InvalidParameter',
        'AKS autoscaled agent pool count must stay within minCount and maxCount.',
      );
    }
  } else if (
    (pool.minCount !== undefined && pool.minCount !== null)
    || (pool.maxCount !== undefined && pool.maxCount !== null)
  ) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS minCount and maxCount require enableAutoScaling to be true.',
    );
  }
  return null;
}

function normalizeSemver(version) {
  return String(version ?? '')
    .split('.')
    .map(part => Number(part))
    .concat([0, 0, 0])
    .slice(0, 3);
}

function compareSemver(left, right) {
  const leftParts = normalizeSemver(left);
  const rightParts = normalizeSemver(right);
  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] > rightParts[index]) return 1;
    if (leftParts[index] < rightParts[index]) return -1;
  }
  return 0;
}

function parseIpv4Address(value) {
  const text = String(value ?? '');
  if (isIP(text) !== 4) return null;
  return text
    .split('.')
    .reduce((sum, part) => (sum << 8) + Number(part), 0) >>> 0;
}

function parseIpv4Cidr(value) {
  const [address, prefixText, extra] = String(value ?? '').split('/');
  if (extra !== undefined) return null;
  const prefix = Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 8 || prefix > 29) return null;
  const parsedAddress = parseIpv4Address(address);
  if (parsedAddress === null) return null;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return {
    address,
    prefix,
    network: parsedAddress & mask,
    mask,
  };
}

function ipv4InCidr(address, cidr) {
  const parsedAddress = parseIpv4Address(address);
  if (parsedAddress === null || !cidr) return false;
  return (parsedAddress & cidr.mask) === cidr.network;
}

function validateAksNetworkProfile(networkProfile = {}) {
  if (networkProfile.networkPolicy && !['azure', 'calico', 'none'].includes(networkProfile.networkPolicy)) {
    return envelopedError(
      400,
      'NetworkPolicyNotSupported',
      'NetworkPolicy is not supported (only azure, calico, and cilium are supported)',
    );
  }
  const serviceCidr = networkProfile.serviceCidr ?? networkProfile.serviceCIDR;
  const parsedServiceCidr = serviceCidr ? parseIpv4Cidr(serviceCidr) : null;
  if (serviceCidr && !parsedServiceCidr) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS networkProfile.serviceCidr must be an IPv4 CIDR with a prefix between /8 and /29.',
    );
  }
  if (networkProfile.dnsServiceIP) {
    if (parseIpv4Address(networkProfile.dnsServiceIP) === null) {
      return envelopedError(
        400,
        'InvalidParameter',
        'AKS networkProfile.dnsServiceIP must be an IPv4 address when provided.',
      );
    }
    if (parsedServiceCidr && !ipv4InCidr(networkProfile.dnsServiceIP, parsedServiceCidr)) {
      return envelopedError(
        400,
        'InvalidParameter',
        'AKS networkProfile.dnsServiceIP must be inside networkProfile.serviceCidr.',
      );
    }
  }
  if (networkProfile.dockerBridgeCidr && !parseIpv4Cidr(networkProfile.dockerBridgeCidr)) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS networkProfile.dockerBridgeCidr must be an IPv4 CIDR with a prefix between /8 and /29 when provided.',
    );
  }
  if (networkProfile.dockerBridgeCidr && serviceCidr && networkProfile.dockerBridgeCidr === serviceCidr) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS networkProfile.dockerBridgeCidr must not match networkProfile.serviceCidr.',
    );
  }
  return null;
}

function validateAksApiServerAccessProfile(profile = {}) {
  if (Object.hasOwn(profile, 'enablePrivateCluster') && typeof profile.enablePrivateCluster !== 'boolean') {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS apiServerAccessProfile.enablePrivateCluster must be a boolean when provided.',
    );
  }
  if (Object.hasOwn(profile, 'enablePrivateClusterPublicFQDN') && typeof profile.enablePrivateClusterPublicFQDN !== 'boolean') {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS apiServerAccessProfile.enablePrivateClusterPublicFQDN must be a boolean when provided.',
    );
  }
  if (profile.privateDNSZone !== undefined && typeof profile.privateDNSZone !== 'string') {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS apiServerAccessProfile.privateDNSZone must be a string resource ID, System, or None when provided.',
    );
  }
  if (profile.enablePrivateCluster !== true && profile.enablePrivateClusterPublicFQDN === true) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS apiServerAccessProfile.enablePrivateClusterPublicFQDN requires enablePrivateCluster to be true.',
    );
  }
  if (
    profile.enablePrivateCluster === true
    && String(profile.privateDNSZone ?? '').toLowerCase() === 'none'
    && profile.enablePrivateClusterPublicFQDN === false
  ) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS apiServerAccessProfile.privateDNSZone None requires the private cluster public FQDN to remain enabled.',
    );
  }
  return null;
}

function validateAksPayload(resourceType, body) {
  if (resourceType === 'Microsoft.ContainerService/managedClusters/agentPools') {
    const pool = body.properties ?? {};
    return validateAksAgentPoolProperties(pool);
  }
  if (resourceType !== 'Microsoft.ContainerService/managedClusters') return null;
  const properties = body.properties ?? {};
  const identityTypes = String(body.identity?.type ?? '')
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  const usesManagedIdentity = identityTypes.some(type => type === 'SystemAssigned' || type === 'UserAssigned');
  if (!properties.servicePrincipalProfile && !usesManagedIdentity) return aksMissingServicePrincipalProfile();
  if (
    properties.servicePrincipalProfile
    && (typeof properties.servicePrincipalProfile.clientId !== 'string' || properties.servicePrincipalProfile.clientId.trim() === '')
  ) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS properties.servicePrincipalProfile.clientId must be provided for this local metadata surface.',
    );
  }
  if (typeof properties.dnsPrefix !== 'string' || properties.dnsPrefix.trim() === '') {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS properties.dnsPrefix is required.',
    );
  }
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,52}[A-Za-z0-9])?$/.test(properties.dnsPrefix)) {
    return envelopedError(
      400,
      'InvalidDnsPrefix',
      'AKS properties.dnsPrefix must be 1 through 54 characters, use alphanumerics and hyphens, and start and end with an alphanumeric character.',
    );
  }
  if (Object.hasOwn(properties, 'disableLocalAccounts') && typeof properties.disableLocalAccounts !== 'boolean') {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS properties.disableLocalAccounts must be a boolean when provided.',
    );
  }
  if (properties.disableLocalAccounts === true && properties.aadProfile?.managed !== true) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS properties.disableLocalAccounts can only be enabled on Microsoft Entra managed clusters.',
    );
  }
  if (!Array.isArray(properties.agentPoolProfiles) || properties.agentPoolProfiles.length === 0) {
    return envelopedError(
      400,
      'InvalidParameter',
      'AKS properties.agentPoolProfiles must include at least one node pool.',
    );
  }
  for (const pool of properties.agentPoolProfiles) {
    if (!/^[a-z][a-z0-9]{0,11}$/.test(pool?.name ?? '')) {
      return envelopedError(
        400,
        'InvalidAgentPoolName',
        'AKS agent pool names must start with a lowercase letter, use lowercase alphanumerics only, and be 1 through 12 characters.',
      );
    }
    const poolValidation = validateAksAgentPoolProperties(pool);
    if (poolValidation) return poolValidation;
  }
  if (properties.kubernetesVersion && !/^\d+\.\d+(?:\.\d+)?$/.test(properties.kubernetesVersion)) {
    return envelopedError(
      400,
      'InvalidKubernetesVersion',
      'AKS properties.kubernetesVersion must use a semantic version such as 1.29.2.',
    );
  }
  const controlPlaneVersion = properties.kubernetesVersion ?? '1.29.2';
  for (const pool of properties.agentPoolProfiles) {
    if (pool.orchestratorVersion && compareSemver(pool.orchestratorVersion, controlPlaneVersion) > 0) {
      return envelopedError(
        400,
        'InvalidParameter',
        'AKS agent pool orchestratorVersion cannot be greater than the control-plane kubernetesVersion.',
      );
    }
  }
  if (properties.networkProfile) {
    const networkValidation = validateAksNetworkProfile(properties.networkProfile);
    if (networkValidation) return networkValidation;
  }
  if (properties.apiServerAccessProfile) {
    const apiServerAccessValidation = validateAksApiServerAccessProfile(properties.apiServerAccessProfile);
    if (apiServerAccessValidation) return apiServerAccessValidation;
  }
  if (body.identity?.type && !['SystemAssigned', 'UserAssigned', 'SystemAssigned, UserAssigned', 'None'].includes(body.identity.type)) {
    return envelopedError(
      400,
      'InvalidIdentityType',
      'AKS identity.type must be SystemAssigned, UserAssigned, SystemAssigned, UserAssigned, or None when provided.',
    );
  }
  if (identityTypes.includes('UserAssigned') && Object.keys(body.identity?.userAssignedIdentities ?? {}).length === 0) {
    return envelopedError(
      400,
      'InvalidIdentityValues',
      'AKS identity.userAssignedIdentities must include at least one identity when identity.type uses UserAssigned.',
    );
  }
  return null;
}

function validateKeyVaultPayload(resourceType, body, isDeferred) {
  if (resourceType === 'Microsoft.KeyVault/vaults') {
    if (body.properties === null) return envelopedError(400, 'BadRequest', 'The vault properties are missing.');
    // Azure rejects an explicit false even when creating a new vault.
    if (body.properties?.enablePurgeProtection === false) {
      return envelopedError(400, 'BadRequest', 'The property "enablePurgeProtection" cannot be set to false. Enabling the purge protection for a vault is an irreversible action.');
    }
    if (!body.properties?.tenantId) {
      return envelopedError(
        400,
        'BadRequest',
        'Key Vault properties.tenantId is required.',
      );
    }
    if (body.properties?.sku?.family !== 'A' || !['standard', 'premium'].includes(String(body.properties?.sku?.name ?? '').toLowerCase())) {
      return envelopedError(
        400,
        'BadRequest',
        'The key vault sku is invalid.',
      );
    }
    // RBAC vault templates may omit legacy access policies. Explicit values still need array validation.
    const policies = body.properties?.accessPolicies;
    if (!Array.isArray(policies) && !isDeferred?.(policies) && !(policies === undefined && body.properties?.enableRbacAuthorization === true)) {
      return envelopedError(
        400,
        'BadParameter',
        'Key Vault properties.accessPolicies must be an array.',
      );
    }
  }

  if (resourceType === 'Microsoft.KeyVault/vaults/secrets') {
    if (typeof body.properties?.value !== 'string' || body.properties.value.length === 0) {
      return envelopedError(
        400,
        'ParameterNotSpecified',
        'The parameter value is not specified.',
      );
    }
    for (const date of [body.properties.attributes?.exp, body.properties.attributes?.nbf]) {
      if (date !== undefined && !isDeferred?.(date) && (!Number.isInteger(date) || date < 0)) {
        return envelopedError(400, 'BadParameter', 'Secret exp and nbf must be nonnegative whole seconds.');
      }
    }
    if (Object.hasOwn(body.properties, 'contentType') && typeof body.properties.contentType !== 'string') {
      return envelopedError(
        400,
        'BadParameter',
        'Key Vault secret properties.contentType must be a string when provided.',
      );
    }
  }

  if (resourceType === 'Microsoft.KeyVault/vaults/keys') {
    const supportedKeyTypes = new Set(['RSA', 'RSA-HSM', 'EC', 'EC-HSM']);
    if (!supportedKeyTypes.has(body.properties?.kty)) {
      return envelopedError(
        400,
        'InvalidKeyParameter',
        "An invalid value was provided for 'kty'.",
      );
    }
    if (body.properties?.keyOps && !Array.isArray(body.properties.keyOps)) {
      return envelopedError(
        400,
        'BadParameter',
        'Key Vault key properties.keyOps must be an array when provided.',
      );
    }
    if (Array.isArray(body.properties?.keyOps)) {
      const supportedOps = new Set(['encrypt', 'decrypt', 'sign', 'verify', 'wrapKey', 'unwrapKey']);
      if (body.properties.keyOps.some(op => !supportedOps.has(op))) {
        return envelopedError(
          400,
          'BadParameter',
          'Key Vault key properties.keyOps contains an unsupported operation.',
        );
      }
    }
    if (body.properties?.keySize !== undefined && ![2048, 3072, 4096].includes(body.properties.keySize)) {
      return envelopedError(
        400,
        'BadParameter',
        'Key Vault RSA key properties.keySize must be 2048, 3072 or 4096 when provided.',
      );
    }
  }

  return null;
}

function validateMonitorMetricsPayload(resourceType, body, apiVersion) {
  if (resourceType.toLowerCase() === 'microsoft.insights/actiongroups') {
    if (body.properties === null) return envelopedError(400, 'PropertiesIsNull', 'PropertiesIsNull');
    const properties = body.properties ?? {};
    const name = properties.groupShortName;
    if (typeof name !== 'string' || name.trim() === '') {
      const code = apiVersion === '2023-01-01' && typeof name === 'string' ? 'GroupShortNameIsNullOrEmpty' : 'BadRequest';
      return topLevelError(400, code, "'Group Short Name' must not be empty.");
    }
    if (properties.groupShortName.length > 12) {
      return topLevelError(400, 'GroupShortNameIsTooLong', `The action group short name '${properties.groupShortName}' is too long. Please specify a short name with '12' or less characters.`);
    }
    if (Object.hasOwn(properties, 'enabled') && typeof properties.enabled !== 'boolean') {
      return topLevelError(400, 'BadRequest', "Property 'enabled' must be a boolean.");
    }
  }

  if (resourceType === 'Microsoft.Insights/metricAlerts') {
    const properties = body.properties ?? {};
    if (body.properties === null) return topLevelError(400, 'BadRequest',
      `Required property 'Properties' not found in JSON Activity ID: ${randomUUID()}.`);
    if (!Number.isInteger(properties.severity)) {
      return topLevelError(
        400,
        'BadRequest',
        `Required property 'severity' not found in JSON. Path 'properties', line 1, position ${JSON.stringify(body).lastIndexOf('}')}. Activity ID: ${randomUUID()}.`,
      );
    }
    if (properties.severity < 0 || properties.severity > 4) {
      return topLevelError(400, 'BadRequest', "Property 'severity' must be between 0 and 4.");
    }
    if (Object.hasOwn(properties, 'enabled') && typeof properties.enabled !== 'boolean') {
      return topLevelError(400, 'BadRequest', "Property 'enabled' must be a boolean.");
    }
    if (!Array.isArray(properties.scopes) || properties.scopes.length === 0) {
      return topLevelError(400, 'BadRequest', "Required property 'scopes' not found in JSON. Path 'properties'.");
    }
    if (!properties.criteria || !Array.isArray(properties.criteria.allOf) || properties.criteria.allOf.length === 0) {
      return topLevelError(400, 'BadRequest', "Required property 'criteria.allOf' not found in JSON. Path 'properties.criteria'.");
    }
  }

  if (resourceType === 'Microsoft.Insights/activityLogAlerts') {
    const properties = body.properties ?? {};
    if (body.location && body.location !== 'global') {
      return topLevelError(400, 'BadRequest', "Property 'location' must be 'global'.");
    }
    if (Object.hasOwn(properties, 'enabled') && typeof properties.enabled !== 'boolean') {
      return topLevelError(400, 'BadRequest', "Property 'enabled' must be a boolean.");
    }
    if (!Array.isArray(properties.scopes) || properties.scopes.length === 0) {
      return topLevelError(400, 'BadRequest', "Required property 'scopes' not found in JSON. Path 'properties'.");
    }
    if (!properties.condition || !Array.isArray(properties.condition.allOf) || properties.condition.allOf.length === 0) {
      return topLevelError(400, 'BadRequest', "Required property 'condition.allOf' not found in JSON. Path 'properties.condition'.");
    }
    for (const clause of properties.condition.allOf) {
      if (typeof clause?.field !== 'string' || clause.field.trim() === '') {
        return topLevelError(400, 'BadRequest', "Property 'condition.allOf[].field' must be a non-empty string.");
      }
      if (!['equals', 'containsAny', 'containsAnyCaseInsensitive'].some((operator) => Object.hasOwn(clause ?? {}, operator))) {
        return topLevelError(400, 'BadRequest', "Property 'condition.allOf[]' must include one of 'equals', 'containsAny', or 'containsAnyCaseInsensitive'.");
      }
    }
    if (Object.hasOwn(properties, 'actions')) {
      if (typeof properties.actions !== 'object' || properties.actions === null) {
        return topLevelError(400, 'BadRequest', "Property 'actions' must be an object.");
      }
      if (!Array.isArray(properties.actions.actionGroups)) {
        return topLevelError(400, 'BadRequest', "Property 'actions.actionGroups' must be an array.");
      }
      for (const actionGroup of properties.actions.actionGroups) {
        if (typeof actionGroup?.actionGroupId !== 'string' || actionGroup.actionGroupId.trim() === '') {
          return topLevelError(400, 'BadRequest', "Property 'actions.actionGroups[].actionGroupId' must be a non-empty string.");
        }
      }
    }
  }

  return null;
}

function validateActivityLogAuditPayload(resourceType, body) {
  if (resourceType !== 'Microsoft.EventGrid/systemTopics') return null;

  if (body.properties === null) return envelopedError(400, 'InvalidRequest',
    "The argument systemTopic.Properties is null. (Parameter 'systemTopic.Properties')");
  const properties = body.properties ?? {};
  for (const field of ['topicType', 'source']) {
    if (typeof properties[field] !== 'string' || properties[field].trim() === '') {
      return envelopedError(400, 'InvalidRequest',
        `Required property '${field}' not found in JSON. Path 'properties', line 1, position ${JSON.stringify(body).lastIndexOf('}')}.`);
    }
  }
  const topicType = properties.topicType.toLowerCase();
  if (!azureSystemTopicTypes.has(topicType)) {
    return { status: 400, body: { error: { code: 'InvalidRequest', message: `Unrecognized topic type ${properties.topicType} in system topic properties.` } } };
  }
  if (!emulatedSystemTopicTypes.has(topicType)) {
    return { status: 501, body: { error: { code: 'GlobalStackSystemTopicTypeNotEmulated',
      message: `GlobalStack does not emulate Event Grid system topics with properties.topicType ${properties.topicType}.` } } };
  }
  if (Object.hasOwn(properties, 'identity') && typeof properties.identity !== 'object') {
    return envelopedError(
      400,
      'InvalidRequest',
      "Property 'identity' must be an object when provided.",
    );
  }

  return null;
}

function synapseWorkspaceValidationFailed(details) {
  return envelopedError(
    400,
    'ValidationFailed',
    'Workspace request validation failed, check error details for more information',
    details,
  );
}

function validateSynapsePayload(resourceType, body) {
  if (resourceType === 'Microsoft.Synapse/workspaces') {
    if (body.location && emptyObject(body.properties)) {
      return synapseWorkspaceValidationFailed([
        {
          code: 'SystemAssignedManagedIdentityNotSpecified',
          message: 'Workspace creation request should have an identity section with Type = SystemAssigned',
        },
        {
          code: 'UserAssignedOnlyManagedIdentity',
          message: "Workspace cannot be created with only UserAssigned identity. Specify Identity Type to be either 'SystemAssigned' or 'SystemAssigned,UserAssigned'",
        },
        {
          code: 'DefaultDataLakeStorageNotSpecified',
          message: 'Default data lake storage section not specified. Please specify defaultDataLakeStorage section with accountUrl and fileSystem under properties',
        },
        {
          code: 'CustomerSubscriptionNotRegisteredWithSqlRp',
          message: 'Customer subscription <subscription-id> needs to be registered with Microsoft.Sql resource provider. For steps to register, go to https://go.microsoft.com/fwlink/?linkid=2150550',
        },
      ]);
    }
    if (!String(body.identity?.type ?? '').split(',').map(value => value.trim()).includes('SystemAssigned')) {
      return synapseWorkspaceValidationFailed([
        {
          code: 'SystemAssignedManagedIdentityNotSpecified',
          message: 'Workspace creation request should have an identity section with Type = SystemAssigned',
        },
      ]);
    }
    if (
      typeof body.properties?.defaultDataLakeStorage?.accountUrl !== 'string'
      || typeof body.properties?.defaultDataLakeStorage?.filesystem !== 'string'
      || body.properties.defaultDataLakeStorage.accountUrl.trim() === ''
      || body.properties.defaultDataLakeStorage.filesystem.trim() === ''
    ) {
      return synapseWorkspaceValidationFailed([
        {
          code: 'DefaultDataLakeStorageNotSpecified',
          message: 'Default data lake storage section not specified. Please specify defaultDataLakeStorage section with accountUrl and fileSystem under properties',
        },
      ]);
    }
  }

  if (resourceType === 'Microsoft.Synapse/workspaces/sqlPools') {
    if (body.sku?.name === undefined && !emptyObject(body.properties)) {
      return envelopedError(400, 'InvalidSku', 'SQL pool sku.name is required.');
    }
    if (body.sku?.name !== undefined && !/^DW[0-9]+c$/i.test(String(body.sku.name))) {
      return envelopedError(400, 'InvalidSku', `SQL pool sku.name '${body.sku.name}' is invalid.`);
    }
    if (Object.hasOwn(body.properties ?? {}, 'createMode') && !['Default', 'Recovery', 'PointInTimeRestore'].includes(body.properties.createMode)) {
      return envelopedError(400, 'InvalidParameterValue', `SQL pool createMode '${body.properties.createMode}' is invalid.`);
    }
    if (Object.hasOwn(body.properties ?? {}, 'maxSizeBytes') && (!Number.isInteger(body.properties.maxSizeBytes) || body.properties.maxSizeBytes <= 0)) {
      return envelopedError(400, 'InvalidParameterValue', 'SQL pool maxSizeBytes must be a positive integer when provided.');
    }
  }

  return null;
}

function validateDataMigrationPayload(resourceType, body) {
  if (resourceType === 'Microsoft.DataMigration/services') {
    if (body.sku?.name !== undefined && !['Premium_4vCores', 'Standard_1vCore', 'Standard_2vCores'].includes(body.sku.name)) {
      return envelopedError(400, 'InvalidSku', `Database Migration Service sku.name '${body.sku.name}' is invalid.`);
    }
    if (Object.hasOwn(body.properties ?? {}, 'publicNetworkAccess') && !['Enabled', 'Disabled'].includes(body.properties.publicNetworkAccess)) {
      return envelopedError(400, 'InvalidParameterValue', "Database Migration Service publicNetworkAccess must be 'Enabled' or 'Disabled'.");
    }
  }

  if (resourceType === 'Microsoft.DataMigration/services/projects') {
    const properties = body.properties ?? {};
    const sourcePlatforms = new Set(['SQL', 'MySQL', 'MySql', 'PostgreSql', 'PostgreSQL', 'MongoDb']);
    const targetPlatforms = new Set([
      'SQLDB',
      'SQLMI',
      'AzureDbForMySql',
      'AzureDbForMySQL',
      'AzureDbForPostgreSql',
      'AzureDbForPostgreSQL',
      'MongoDb',
    ]);
    if (!emptyObject(properties)) {
      if (typeof properties.sourcePlatform !== 'string' || !sourcePlatforms.has(properties.sourcePlatform)) {
        return envelopedError(400, 'InvalidProjectProperties', 'Migration project properties.sourcePlatform must be one of SQL, MySQL, PostgreSql, or MongoDb.');
      }
      if (typeof properties.targetPlatform !== 'string' || !targetPlatforms.has(properties.targetPlatform)) {
        return envelopedError(400, 'InvalidProjectProperties', 'Migration project properties.targetPlatform must be one of SQLDB, SQLMI, AzureDbForMySql, AzureDbForPostgreSql, or MongoDb.');
      }
    }
    if (Object.hasOwn(properties, 'sourceConnectionInfo') && typeof properties.sourceConnectionInfo !== 'object') {
      return envelopedError(400, 'InvalidProjectProperties', 'Migration project sourceConnectionInfo must be an object when provided.');
    }
    if (Object.hasOwn(properties, 'targetConnectionInfo') && typeof properties.targetConnectionInfo !== 'object') {
      return envelopedError(400, 'InvalidProjectProperties', 'Migration project targetConnectionInfo must be an object when provided.');
    }
  }

  if (resourceType === 'Microsoft.DataMigration/services/projects/tasks') {
    const properties = body.properties ?? {};
    const supportedTaskTypes = new Set([
      'ConnectToSource.MySql',
      'ConnectToSource.PostgreSql.Sync',
      'ConnectToTarget.AzureDbForMySql',
      'ConnectToTarget.AzureDbForPostgreSql.Sync',
      'GetUserTables.MySql',
      'GetUserTables.PostgreSql',
      'Migrate.MySql.AzureDbForMySql',
      'Migrate.MySql.AzureDbForMySql.Sync',
      'Migrate.PostgreSql.AzureDbForPostgreSql.SyncV2',
    ]);
    if (typeof properties.taskType !== 'string' || !supportedTaskTypes.has(properties.taskType)) {
      return envelopedError(
        400,
        'InvalidTaskProperties',
        'Migration task properties.taskType must be one of ConnectToSource.MySql, ConnectToSource.PostgreSql.Sync, ConnectToTarget.AzureDbForMySql, ConnectToTarget.AzureDbForPostgreSql.Sync, GetUserTables.MySql, GetUserTables.PostgreSql, Migrate.MySql.AzureDbForMySql, Migrate.MySql.AzureDbForMySql.Sync, or Migrate.PostgreSql.AzureDbForPostgreSql.SyncV2.',
      );
    }
    if (properties.input !== undefined && (typeof properties.input !== 'object' || Array.isArray(properties.input) || !properties.input)) {
      return envelopedError(400, 'InvalidTaskProperties', 'Migration task properties.input must be an object when provided.');
    }
  }

  return null;
}

function isIpv4Cidr(value) {
  const match = String(value ?? '').match(/^(\d{1,3})(?:\.(\d{1,3})){3}\/(\d{1,2})$/);
  if (!match) return false;
  const [address, prefix] = String(value).split('/');
  const octets = address.split('.').map(Number);
  return octets.every(octet => Number.isInteger(octet) && octet >= 0 && octet <= 255)
    && Number(prefix) >= 0
    && Number(prefix) <= 32;
}

function resourcePath(route, fallback) {
  return route ? `/subscriptions/${route.subscriptionId}/resourceGroups/${route.resourceGroupName}/providers/${route.providerNamespace}/${route.typePath}` : fallback;
}

function invalidPrefix(prefix, id) {
  // Anything else can hold values that do not belong in an answer.
  return envelopedError(400, 'InvalidAddressPrefixFormat',
    `Address prefix ${typeof prefix === 'string' ? prefix : `of type ${typeof prefix}`} of resource ${id} is not formatted correctly. It should follow CIDR notation, for example 10.0.0.0/24.`);
}

function isIpv6Cidr(value) {
  const [ip, bits, ...extra] = String(value).split('/');
  return typeof value === 'string' && !extra.length && !ip.includes('%') && isIP(ip) === 6 && /^\d{1,3}$/.test(bits) && Number(bits) <= 128;
}

const invalidCidr = prefix => typeof prefix !== 'string' || (!isIpv4Cidr(prefix) && !isIpv6Cidr(prefix));

function ipv6Number(ip) {
  const hex = ip.replace(/[\d.]+\.[\d.]+$/, tail => {
    const value = parseIpv4Address(tail);
    return (value >>> 16).toString(16) + ':' + (value & 65535).toString(16);
  });
  const [left, right = ''] = hex.split('::').map(side => side && side.split(':').map(word => word.padStart(4, '0')).join(''));
  return BigInt('0x' + left.padEnd(32 - right.length, '0') + right);
}

const ipv4Number = value => value.split('.').reduce((sum, octet) => sum * 256 + Number(octet), 0);

function parentBlocks(spaces) {
  if (!Array.isArray(spaces) || !spaces.length) return null;
  const blocks = { v4: new Map(), v6: new Map() };
  for (const space of spaces) {
    // A state saved before may hold a prefix inside a list.
    const [ip, bits] = String(space).split('/');
    const v6 = ip.includes(':');
    const family = v6 ? blocks.v6 : blocks.v4;
    const width = Number(bits);
    if (!family.has(width)) family.set(width, new Set());
    family.get(width).add(v6 ? ipv6Number(ip) >> BigInt(128 - width) : Math.floor(ipv4Number(ip) / 2 ** (32 - width)));
  }
  return blocks;
}

// Call only after validating CIDR syntax. A subnet must fit in one parent block.
function validateSubnetRange(prefixes, spaces, addressPrefix, subnetId) {
  if (prefixes.length > 1 && isIpv6Cidr(addressPrefix)) return envelopedError(501, 'GlobalStackNetworkShapeNotCaptured',
    'An IPv6 addressPrefix combined with addressPrefixes is unsupported.');
  for (const prefix of prefixes) {
    const [ip, bits] = prefix.split('/');
    const v6 = isIpv6Cidr(prefix);
    if (v6 && Number(bits) !== 64) return envelopedError(400, 'InvalidIPv6AddressSpacePrefixLength',
      `Invalid address prefix length ${bits} specified for subnet ${subnetId}. Prefix length can only be 64 in case of IPv6 address prefixes in subnets.`);
    const start = v6 ? ipv6Number(ip) : ipv4Number(ip);
    if (v6 ? BigInt.asUintN(64, start) : start % 2 ** (32 - Number(bits))) {
      return envelopedError(400, 'InvalidCIDRNotation', 'The subnet prefix must start at a network boundary.');
    }
    if (!v6 && Number(bits) > 29) {
      return envelopedError(400, 'NetcfgInvalidIPAddressPrefix', 'An IPv4 subnet requires at least eight addresses.');
    }
    if (!spaces) continue;
    let contained = false;
    for (const [width, blocks] of v6 ? spaces.v6 : spaces.v4) {
      if (width > Number(bits)) continue;
      const block = v6 ? start >> BigInt(128 - width) : Math.floor(start / 2 ** (32 - width));
      if (blocks.has(block)) {
        contained = true;
        break;
      }
    }
    if (!contained) return envelopedError(400, 'NetcfgSubnetRangeOutsideVnet',
      'The subnet address prefix is outside the virtual network address space.');
  }
  return null;
}

// Compare half-open intervals so adjacent subnets can share a boundary.
function subnetOverlap(subnets) {
  const ipv6 = new Set();
  const blocks = [];
  for (const { properties } of subnets) {
    const prefixes = properties?.addressPrefix ? [properties.addressPrefix] : properties?.addressPrefixes;
    if (!Array.isArray(prefixes)) continue;
    for (const prefix of prefixes) {
      if (isIpv6Cidr(prefix)) {
        // All IPv6 subnets are aligned /64 blocks.
        const start = ipv6Number(prefix.split('/')[0]) >> 64n;
        if (ipv6.has(start)) return envelopedError(400, 'NetcfgSubnetRangesOverlap', 'Subnet ranges in a virtual network must not overlap.');
        ipv6.add(start);
        continue;
      }
      if (!isIpv4Cidr(prefix)) continue;
      const [ip, width] = String(prefix).split('/');
      const start = ip.split('.').reduce((sum, octet) => sum * 256 + Number(octet), 0);
      blocks.push({ start, end: start + 2 ** (32 - Number(width)) });
    }
  }
  blocks.sort((left, right) => left.start - right.start);
  if (blocks.some((block, i) => i > 0 && block.start < blocks[i - 1].end)) {
    return envelopedError(400, 'NetcfgSubnetRangesOverlap', 'Subnet ranges in a virtual network must not overlap.');
  }
  return null;
}

function invalidSubnetAssociations(properties = {}) {
  const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const text = value => value == null || typeof value === 'string';
  const each = (list, valid) => list == null || Array.isArray(list) && list.every(valid);
  if (!plain(properties)) return true;
  const { addressPrefixes, applicationGatewayIPConfigurations, defaultOutboundAccess, delegations, ipAllocations, ipamPoolPrefixAllocations,
    serviceEndpointPolicies, serviceEndpoints } = properties;
  return ![properties.privateEndpointNetworkPolicies, properties.privateLinkServiceNetworkPolicies, properties.sharingScope].every(text)
    || defaultOutboundAccess != null && typeof defaultOutboundAccess !== 'boolean'
    || addressPrefixes != null && !Array.isArray(addressPrefixes)
    || ![applicationGatewayIPConfigurations, ipAllocations, ipamPoolPrefixAllocations].every(list => each(list, plain))
    || ![properties.natGateway, properties.networkSecurityGroup, properties.routeTable].every(value => value == null || refId(value))
    || !each(serviceEndpointPolicies, refId)
    || !each(delegations, item => plain(item) && text(item.name) && isNonEmptyString((item.properties === undefined ? item : item.properties)?.serviceName))
    || !each(serviceEndpoints, item => plain(item) && isNonEmptyString(item.service) && each(item.locations, isNonEmptyString)
      && (item.networkIdentifier == null || refId(item.networkIdentifier)));
}

function validateVirtualNetworkPayload(resourceType, body, providerRoute = null, parentSpaces, siblings, store) {
  if (resourceType === 'Microsoft.Network/virtualNetworks') {
    const addressPrefixes = body.properties?.addressSpace?.addressPrefixes;
    if (!Array.isArray(addressPrefixes) || addressPrefixes.length === 0) {
      return envelopedError(
        400,
        'NoAddressPrefixOrPoolProvided',
        `Address prefix and ipam pool reference are both empty/null in request payload of resource ${resourcePath(providerRoute, 'virtualNetworks')}. Please provide either address prefix or ipam pool reference.`,
      );
    }
    if (addressPrefixes.some(invalidCidr)) {
      return invalidPrefix(addressPrefixes.find(invalidCidr), resourcePath(providerRoute, 'virtualNetworks'));
    }
    const spaces = parentBlocks(addressPrefixes);
    if (body.subnets !== undefined && (!Array.isArray(body.subnets) || body.subnets.some(subnet =>
      !isNonEmptyString(subnet?.name ?? subnet?.subnetName) || invalidSubnetAssociations(subnet.properties === undefined ? subnet : subnet.properties)))) {
      return envelopedError(400, 'InvalidRequestFormat', 'Expected a subnet collection.');
    }
    const subnets = body.properties.subnets != null ? body.properties.subnets
      : body.subnets ? body.subnets.map(subnet => ({ name: subnet.name ?? subnet.subnetName, properties: subnet.properties ?? subnet }))
        : store && providerRoute ? store.listResourcesByType({ ...providerRoute, typePath: `${providerRoute.typePath}/subnets` }) : [];
    if (!Array.isArray(subnets)) return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
    for (const subnet of subnets) {
      if (typeof subnet?.name !== 'string' || subnet.name.trim() === '') {
        return envelopedError(400, 'InvalidRequestFormat', 'Subnet name is required.');
      }
      if (body.properties.subnets && invalidSubnetAssociations(subnet.properties)) {
        return envelopedError(400, 'InvalidRequestFormat', 'Invalid subnet association or service endpoint.');
      }
      const subnetId = `${resourcePath(providerRoute, 'virtualNetworks')}/subnets/${subnet.name}`;
      const subnetPrefixes = [
        subnet.properties?.addressPrefix,
        ...(Array.isArray(subnet.properties?.addressPrefixes) ? subnet.properties.addressPrefixes : []),
      ].filter((prefix, index) => prefix || (body.properties.subnets ?? body.subnets) && (index > 0 || prefix != null && prefix !== ''));
      if (subnetPrefixes.length === 0 && !subnet.properties?.ipamPoolPrefixAllocations) {
        return envelopedError(
          400,
          'NoAddressPrefixOrPoolProvided',
          `Address prefix and ipam pool reference are both empty/null in request payload of resource ${subnetId}. Please provide either address prefix or ipam pool reference.`,
        );
      }
      if (subnetPrefixes.some(invalidCidr)) {
        return invalidPrefix(subnetPrefixes.find(invalidCidr), subnetId);
      }
      const outside = validateSubnetRange(subnetPrefixes, spaces, subnet.properties?.addressPrefix, subnetId);
      if (outside) return outside;
    }
    return subnetOverlap(subnets);
  }

  if (resourceType === 'Microsoft.Network/virtualNetworks/subnets') {
    if (invalidSubnetAssociations(body.properties)) {
      return envelopedError(400, 'InvalidRequestFormat', 'Invalid subnet association or service endpoint.');
    }
    const prefixes = [
      ...([undefined, null, ''].includes(body.properties?.addressPrefix) ? [] : [body.properties.addressPrefix]),
      ...(Array.isArray(body.properties?.addressPrefixes) ? body.properties.addressPrefixes : []),
    ];
    if (prefixes.length === 0) {
      return envelopedError(400, 'NoAddressPrefixOrPoolProvided', 'Provide a subnet address prefix or an IP address pool.');
    }
    if (prefixes.some(invalidCidr)) {
      return envelopedError(400, 'InvalidAddressPrefixFormat', prefixes.some(value => String(value).includes(':'))
        ? 'Subnet address prefixes must be valid CIDR blocks.' : 'Subnet address prefixes must be valid IPv4 CIDR blocks.');
    }
    return validateSubnetRange(prefixes, parentBlocks(parentSpaces), body.properties?.addressPrefix, resourcePath(providerRoute, 'virtualNetworks/subnets'))
      ?? subnetOverlap([body, ...(siblings ?? [])]);
  }

  if (resourceType === 'Microsoft.Network/virtualNetworks/virtualNetworkPeerings') {
    if (typeof body.properties?.remoteVirtualNetwork?.id !== 'string' || body.properties.remoteVirtualNetwork.id.trim() === '') {
      return envelopedError(400, 'RemoteVirtualNetworkIdRequired', 'Virtual network peering requires properties.remoteVirtualNetwork.id.');
    }
    for (const flag of ['allowVirtualNetworkAccess', 'allowForwardedTraffic', 'allowGatewayTransit', 'useRemoteGateways']) {
      if (Object.hasOwn(body.properties ?? {}, flag) && typeof body.properties[flag] !== 'boolean') {
        return envelopedError(400, 'InvalidRequestFormat', `Virtual network peering properties.${flag} must be a boolean when provided.`);
      }
    }
  }

  if (resourceType === 'Microsoft.Network/privateEndpoints') {
    const endpoint = providerRoute
      ? `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/Microsoft.Network/${providerRoute.typePath}`
      : 'privateEndpoints';
    const lists = ['privateLinkServiceConnections', 'manualPrivateLinkServiceConnections'];
    const connections = lists.flatMap(list => (body.properties?.[list] ?? []));
    if (connections.length === 0 || lists.some(list => !Array.isArray(body.properties?.[list] ?? []))) {
      return envelopedError(
        400,
        'MissingParameterOnPrivateEndpoint',
        `Private endpoint ${endpoint} is missing required parameter 'private link service connection.'.`,
      );
    }
    if (typeof body.properties?.subnet?.id !== 'string' || body.properties.subnet.id.trim() === '') {
      return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
    }
    for (const connection of connections) {
      if (typeof connection?.name !== 'string' || connection.name.trim() === '') {
        return envelopedError(400, 'InvalidRequestFormat', 'Private link service connection name is required.');
      }
      if (typeof connection.properties?.privateLinkServiceId !== 'string' || connection.properties.privateLinkServiceId.trim() === '') {
        return envelopedError(400, 'MissingParameterOnPrivateLinkServiceConnection',
          `Private link service connection ${endpoint}/${lists.find(list => body.properties[list]?.includes(connection))}/${connection.name} is missing required parameter 'private link service Id'.`);
      }
      const id = connection.properties.privateLinkServiceId;
      if (/[{}]/.test(id)) {
        return envelopedError(400, 'InvalidResourceId', `String ${id} is not a valid resource ID.`);
      }
      // A private link service, which an alias names, has no group IDs.
      if (!/\.azure\.privatelinkservice$/i.test(id) && (!Array.isArray(connection.properties?.groupIds) || connection.properties.groupIds.length === 0)) {
        return envelopedError(400, 'PrivateEndpointGroupIdRequired', 'Private link service connection requires at least one group ID.');
      }
    }
  }

  if (resourceType === 'Microsoft.Network/privateEndpoints/privateDnsZoneGroups') {
    const configs = body.properties?.privateDnsZoneConfigs;
    if (!Array.isArray(configs) || configs.length === 0) {
      return envelopedError(400, 'PrivateDnsZoneGroupConfigsRequired', 'Private DNS zone groups require properties.privateDnsZoneConfigs.');
    }
    for (const config of configs) {
      if (typeof config?.name !== 'string' || config.name.trim() === '') {
        return envelopedError(400, 'InvalidRequestFormat', 'Private DNS zone group configs require a non-empty name.');
      }
      if (typeof config?.properties?.privateDnsZoneId !== 'string' || config.properties.privateDnsZoneId.trim() === '') {
        return envelopedError(400, 'PrivateDnsZoneIdRequired', 'Private DNS zone group configs require properties.privateDnsZoneId.');
      }
    }
  }

  if (resourceType === 'Microsoft.Network/privateDnsZones') {
    const name = providerRoute?.typePath?.split('/')[1] ?? '';
    if (!/^(?!-)[A-Za-z0-9-]{1,63}(?<!-)(?:\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*$/.test(name) || !name.includes('.')) {
      return envelopedError(400, 'InvalidDomainName', `The private DNS zone name '${name}' is invalid.`);
    }
    if (body.location && body.location !== 'global') {
      return envelopedError(400, 'InvalidResourceLocation', "Private DNS zones must use location 'global'.");
    }
  }

  return null;
}

function dnsNameFromTypePath(providerRoute, collection) {
  const parts = providerRoute?.typePath?.split('/') ?? [];
  const index = parts.findIndex(part => part.toLowerCase() === collection.toLowerCase());
  return index >= 0 ? parts[index + 1] ?? '' : '';
}

function isValidZoneName(name) {
  return /^(?!-)[A-Za-z0-9-]{1,63}(?<!-)(?:\.(?!-)[A-Za-z0-9-]{1,63}(?<!-))*$/.test(name) && name.includes('.');
}

function isValidRelativeRecordName(name) {
  if (name === '@') return true;
  return /^(?!-)[A-Za-z0-9_*.-]{1,253}(?<!-)$/.test(name) && !String(name).includes('..');
}

function dnsProperty(properties, ...names) {
  for (const name of names) {
    if (Object.hasOwn(properties ?? {}, name)) return properties[name];
  }
  return undefined;
}

function ttlValue(properties) {
  return dnsProperty(properties, 'TTL', 'ttl');
}

function validateRecordArray({ properties, arrayNames, code, message, predicate }) {
  const records = dnsProperty(properties, ...arrayNames);
  if (!Array.isArray(records) || records.length === 0) return envelopedError(400, code, message);
  if (predicate && records.some(record => !predicate(record))) return envelopedError(400, code, message);
  return null;
}

function validateDnsRecordSet(resourceType, body, providerRoute, publicZone) {
  let properties = body.properties ?? {};
  if (emptyObject(body) || emptyObject(properties)) {
    return envelopedError(400, 'BadRequest', 'DNS record set properties are required.');
  }
  const ttl = ttlValue(properties);
  if (!Number.isInteger(ttl) || ttl < 0 || ttl > 2147483647) {
    return envelopedError(400, 'InvalidTtl', 'DNS record set TTL must be an integer between 0 and 2147483647.');
  }

  const parts = providerRoute?.typePath?.split('/') ?? [];
  const recordType = parts.at(-2);
  const recordName = parts.at(-1);
  if (!isValidRelativeRecordName(recordName)) {
    return envelopedError(400, 'InvalidRecordSetName', `The DNS record set name '${recordName}' is invalid.`);
  }

  if (resourceType.startsWith('Microsoft.Network/privateDnsZones/') && ['A', 'AAAA', 'MX', 'PTR', 'SRV', 'TXT'].includes(recordType)) {
    const upper = recordType + 'Records', lower = recordType.toLowerCase() + 'Records';
    const other = Object.keys(properties).some(key => /records?$/i.test(key) && key !== upper && key !== lower);
    if (!other && Array.isArray(properties[upper]) && !properties[upper].length && Object.hasOwn(properties, lower)) {
      properties = { ...properties, [upper]: properties[lower] };
    }
    const records = dnsProperty(properties, upper, lower);
    if (!other && (records === undefined || (Array.isArray(records) && !records.length))) {
      properties[lower] ??= [];
      return null;
    }
  }

  switch (recordType) {
    case 'A': {
      const addresses = properties.ARecords ?? properties.aRecords;
      if (publicZone && Array.isArray(addresses) && addresses.length === 0) return null;
      return validateRecordArray({
        properties,
        arrayNames: ['ARecords', 'aRecords'],
        code: publicZone ? 'BadRequest' : 'InvalidARecord',
        message: 'A record sets require at least one valid IPv4 address.',
        predicate: record => isIP(record?.ipv4Address) === 4,
      });
    }
    case 'AAAA':
      return validateRecordArray({
        properties,
        arrayNames: ['AAAARecords', 'aaaaRecords'],
        code: publicZone ? 'BadRequest' : 'InvalidAaaaRecord',
        message: 'AAAA record sets require at least one valid IPv6 address.',
        predicate: record => isIP(record?.ipv6Address) === 6,
      });
    case 'CAA':
      return validateRecordArray({
        properties,
        arrayNames: ['CAARecords', 'caaRecords'],
        code: 'InvalidCaaRecord',
        message: 'CAA record sets require flags, tag, and value.',
        predicate: record => Number.isInteger(record?.flags) && typeof record?.tag === 'string' && record.tag !== '' && typeof record?.value === 'string' && record.value !== '',
      });
    case 'CNAME': {
      const record = dnsProperty(properties, 'CNAMERecord', 'cnameRecord');
      if (!record || typeof record.cname !== 'string' || record.cname.trim() === '') {
        return envelopedError(400, 'InvalidCnameRecord', 'CNAME record sets require properties.CNAMERecord.cname.');
      }
      return null;
    }
    case 'MX':
      return validateRecordArray({
        properties,
        arrayNames: ['MXRecords', 'mxRecords'],
        code: 'InvalidMxRecord',
        message: 'MX record sets require preference and exchange values.',
        predicate: record => Number.isInteger(record?.preference) && typeof record?.exchange === 'string' && record.exchange !== '',
      });
    case 'NS':
      return validateRecordArray({
        properties,
        arrayNames: ['NSRecords', 'nsRecords'],
        code: 'InvalidNsRecord',
        message: 'NS record sets require nsdname values.',
        predicate: record => typeof record?.nsdname === 'string' && record.nsdname !== '',
      });
    case 'PTR':
      return validateRecordArray({
        properties,
        arrayNames: ['PTRRecords', 'ptrRecords'],
        code: 'InvalidPtrRecord',
        message: 'PTR record sets require ptrdname values.',
        predicate: record => typeof record?.ptrdname === 'string' && record.ptrdname !== '',
      });
    case 'SOA': {
      const record = dnsProperty(properties, 'SOARecord', 'soaRecord');
      const integerFields = ['serialNumber', 'refreshTime', 'retryTime', 'expireTime'];
      if (
        !record
        || typeof record.host !== 'string'
        || record.host === ''
        || typeof record.email !== 'string'
        || record.email === ''
        || !Number.isInteger(dnsProperty(record, 'minimumTTL', 'minimumTtl'))
        || integerFields.some(field => !Number.isInteger(record[field]))
      ) {
        return envelopedError(400, 'InvalidSoaRecord', 'SOA record sets require host, email, serialNumber, refreshTime, retryTime, expireTime, and minimumTTL.');
      }
      return null;
    }
    case 'SRV':
      return validateRecordArray({
        properties,
        arrayNames: ['SRVRecords', 'srvRecords'],
        code: 'InvalidSrvRecord',
        message: 'SRV record sets require priority, weight, port, and target values.',
        predicate: record => Number.isInteger(record?.priority) && Number.isInteger(record?.weight) && Number.isInteger(record?.port) && typeof record?.target === 'string' && record.target !== '',
      });
    case 'TXT':
      return validateRecordArray({
        properties,
        arrayNames: ['TXTRecords', 'txtRecords'],
        code: 'InvalidTxtRecord',
        message: 'TXT record sets require at least one text value.',
        predicate: record => Array.isArray(record?.value) && record.value.length > 0 && record.value.every(item => typeof item === 'string' && item !== ''),
      });
    default:
      return envelopedError(501, 'GlobalStackResourceTypeNotEmulated', `GlobalStack does not emulate Azure DNS record type ${resourceType}.`);
  }
}

function validateDnsPayload(resourceType, body, providerRoute, apiVersion) {
  if (resourceType === 'Microsoft.Network/dnsZones') {
    const name = dnsNameFromTypePath(providerRoute, 'dnsZones');
    if (!isValidZoneName(name)) return envelopedError(400, 'InvalidDomainName', `The DNS zone name '${name}' is invalid.`);
    if (body.location && body.location !== 'global') return envelopedError(400, 'InvalidResourceLocation', "DNS zones must use location 'global'.");
  }

  if (resourceType === 'Microsoft.Network/privateDnsZones') {
    const name = dnsNameFromTypePath(providerRoute, 'privateDnsZones');
    if (!isValidZoneName(name)) return envelopedError(400, 'InvalidDomainName', `The private DNS zone name '${name}' is invalid.`);
    if (body.location && body.location !== 'global') return envelopedError(400, 'InvalidResourceLocation', "Private DNS zones must use location 'global'.");
  }

  if (resourceType.startsWith('Microsoft.Network/dnsZones/') || resourceType.startsWith('Microsoft.Network/privateDnsZones/')) {
    if (resourceType === 'Microsoft.Network/privateDnsZones/virtualNetworkLinks') {
      if (body.location && body.location !== 'global') return envelopedError(400, 'InvalidResourceLocation', "Private DNS virtual network links must use location 'global'.");
      if (typeof body.properties?.virtualNetwork?.id !== 'string' || body.properties.virtualNetwork.id.trim() === '') {
        return envelopedError(400, 'VirtualNetworkLinkReferenceMissing', 'Private DNS virtual network links require properties.virtualNetwork.id.');
      }
      if (Object.hasOwn(body.properties ?? {}, 'registrationEnabled') && typeof body.properties.registrationEnabled !== 'boolean') {
        return envelopedError(400, 'InvalidRequestFormat', 'Private DNS virtual network link properties.registrationEnabled must be a boolean.');
      }
      return null;
    }
    const publicZone = apiVersion === '2018-05-01' && resourceType.startsWith('Microsoft.Network/dnsZones/');
    return validateDnsRecordSet(resourceType, body, providerRoute, publicZone);
  }

  return null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function isPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

function arrayProp(body, name) {
  if (Array.isArray(body.properties?.[name])) return body.properties[name];
  return Array.isArray(body[name]) ? body[name] : [];
}

function nestedProp(item, name) {
  return item?.properties?.[name] ?? item?.[name];
}

function refId(value) {
  return isNonEmptyString(value?.id);
}

function validateNamedCollection(items, code, message) {
  if (!Array.isArray(items) || items.length === 0) return envelopedError(400, code, message);
  if (items.some(item => !isNonEmptyString(item?.name))) return envelopedError(400, 'InvalidRequestFormat', `${message} Each item requires a name.`);
  return null;
}

function validateApplicationGatewayPayload(resourceType, body) {
  if (resourceType !== 'Microsoft.Network/applicationGateways') return null;

  const gatewayIpConfigurations = arrayProp(body, 'gatewayIPConfigurations');
  if (gatewayIpConfigurations.some(item => /[{}]/.test(nestedProp(item, 'subnet')?.id ?? ''))) {
    return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
  }
  const gatewayIpValidation = validateNamedCollection(gatewayIpConfigurations, 'SubnetIsRequired', 'Application Gateway requires gatewayIPConfigurations.');
  if (gatewayIpValidation) return gatewayIpValidation;
  if (gatewayIpConfigurations.some(item => !refId(nestedProp(item, 'subnet')))) {
    return envelopedError(400, 'SubnetIsRequired', 'Subnet reference is required for ipconfiguration Application gateway subnet is required.');
  }

  const sku = body.sku ?? body.properties?.sku;
  const skuName = sku?.name;
  if (!['Standard_v2', 'WAF_v2'].includes(skuName)) {
    return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
  }
  if (!['Standard_v2', 'WAF_v2'].includes(sku?.tier)) {
    return envelopedError(400, 'ApplicationGatewaySkuTierNotSupported', 'Application Gateway sku.tier must be Standard_v2 or WAF_v2 for this local parity surface.');
  }

  const frontendIpConfigurations = arrayProp(body, 'frontendIPConfigurations');
  const frontendIpValidation = validateNamedCollection(frontendIpConfigurations, 'ApplicationGatewayFrontendIpConfigurationRequired', 'Application Gateway requires frontendIPConfigurations.');
  if (frontendIpValidation) return frontendIpValidation;
  if (frontendIpConfigurations.some(item => !refId(nestedProp(item, 'publicIPAddress')) && !refId(nestedProp(item, 'subnet')))) {
    return envelopedError(400, 'ApplicationGatewayFrontendIpConfigurationInvalid', 'Application Gateway frontend IP configurations require publicIPAddress.id or subnet.id.');
  }

  const frontendPorts = arrayProp(body, 'frontendPorts');
  const frontendPortValidation = validateNamedCollection(frontendPorts, 'ApplicationGatewayFrontendPortRequired', 'Application Gateway requires frontendPorts.');
  if (frontendPortValidation) return frontendPortValidation;
  if (frontendPorts.some(item => !isPort(nestedProp(item, 'port')))) {
    return envelopedError(400, 'ApplicationGatewayFrontendPortInvalid', 'Application Gateway frontendPorts[].properties.port must be between 1 and 65535.');
  }

  const backendPools = arrayProp(body, 'backendAddressPools');
  const backendPoolValidation = validateNamedCollection(backendPools, 'ApplicationGatewayBackendPoolRequired', 'Application Gateway requires backendAddressPools.');
  if (backendPoolValidation) return backendPoolValidation;

  const backendSettings = arrayProp(body, 'backendHttpSettingsCollection');
  const backendSettingsValidation = validateNamedCollection(backendSettings, 'ApplicationGatewayBackendHttpSettingsRequired', 'Application Gateway requires backendHttpSettingsCollection.');
  if (backendSettingsValidation) return backendSettingsValidation;
  if (backendSettings.some(item => !isPort(nestedProp(item, 'port')) || !['Http', 'Https'].includes(nestedProp(item, 'protocol')))) {
    return envelopedError(400, 'ApplicationGatewayBackendHttpSettingsInvalid', 'Application Gateway backend HTTP settings require protocol Http/Https and a port between 1 and 65535.');
  }

  const listeners = arrayProp(body, 'httpListeners');
  const listenerValidation = validateNamedCollection(listeners, 'ApplicationGatewayHttpListenerRequired', 'Application Gateway requires httpListeners.');
  if (listenerValidation) return listenerValidation;
  if (listeners.some(item => !refId(nestedProp(item, 'frontendIPConfiguration')) || !refId(nestedProp(item, 'frontendPort')) || !['Http', 'Https'].includes(nestedProp(item, 'protocol')))) {
    return envelopedError(400, 'ApplicationGatewayHttpListenerInvalid', 'Application Gateway HTTP listeners require frontendIPConfiguration.id, frontendPort.id, and protocol Http/Https.');
  }

  const rules = arrayProp(body, 'requestRoutingRules');
  const ruleValidation = validateNamedCollection(rules, 'ApplicationGatewayRequestRoutingRuleRequired', 'Application Gateway requires requestRoutingRules.');
  if (ruleValidation) return ruleValidation;
  if (rules.some(item => !['Basic', 'PathBasedRouting'].includes(nestedProp(item, 'ruleType')) || !refId(nestedProp(item, 'httpListener')) || !refId(nestedProp(item, 'backendAddressPool')) || !refId(nestedProp(item, 'backendHttpSettings')))) {
    return envelopedError(400, 'ApplicationGatewayRequestRoutingRuleInvalid', 'Application Gateway request routing rules require a supported ruleType and listener, backend pool, and backend settings references.');
  }

  return null;
}

function validateNatGatewayPayload(resourceType, body, providerRoute) {
  if (resourceType !== 'Microsoft.Network/natGateways') return null;
  const p = body.properties ?? {};
  // A client that reads and writes back sends what an answer shows.
  for (const key of ['provisioningState', 'resourceGuid', 'subnets']) delete p[key];
  for (const key of ['publicIpAddressesV6', 'publicIpPrefixesV6']) if (Array.isArray(p[key]) && !p[key].length) delete p[key];
  const valid = (list, kind, limit) => {
    const pattern = new RegExp(`^/subscriptions/[^/]+/resourceGroups/[^/]+/providers/Microsoft.Network/${kind}/[^/]+$`, 'i');
    return Array.isArray(list) && list.length <= limit
      && list.every(ref => typeof ref?.id === 'string' && pattern.test(ref.id))
      && new Set(list.map(ref => ref.id.toLowerCase())).size === list.length;
  };
  const none = list => list === undefined || Array.isArray(list) && list.length === 0;
  if (body.sku?.name && !['Standard', 'StandardV2'].includes(body.sku.name)) {
    return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
  }
  const supported = body.sku?.name === 'Standard'
    && typeof body.properties === 'object' && !Array.isArray(body.properties)
    && (none(p.publicIpAddresses) && none(p.publicIpPrefixes)
      || valid(p.publicIpAddresses, 'publicIPAddresses', 16) && none(p.publicIpPrefixes)
      || none(p.publicIpAddresses) && valid(p.publicIpPrefixes, 'publicIPPrefixes', 1))
    && (p.idleTimeoutInMinutes === undefined || Number.isInteger(p.idleTimeoutInMinutes))
    && Object.keys(p).every(key => ['publicIpAddresses', 'publicIpPrefixes', 'idleTimeoutInMinutes'].includes(key));
  if (!supported) return envelopedError(501, 'GlobalStackNatConfigurationNotSupported',
    'Standard NAT supports up to 16 distinct static public IPv4 addresses or one public IP prefix. The idle timeout must be an integer.');
  if (p.idleTimeoutInMinutes < 4 || p.idleTimeoutInMinutes > 120) {
    return envelopedError(400, 'NatGatewayIdleTimeoutIsOutOfRange',
      `NAT Gateway ${providerRoute?.typePath.split('/').at(-1)} has invalid Idle Timeout. The value must be between 4 and 120 minutes.`);
  }
  return null;
}

function validatePublicIpPayload(resourceType, body, providerRoute) {
  if (resourceType !== 'Microsoft.Network/publicIPAddresses') return null;

  const properties = body.properties ?? body;
  const allocationMethod = properties.publicIPAllocationMethod;
  if (['Standard', 'StandardV2'].includes(body.sku?.name) && (allocationMethod == null || allocationMethod === 'Dynamic')) {
    return envelopedError(400, 'StandardAndStandardV2SkuPublicIPAddressesMustBeStatic',
      `${body.sku.name} sku publicIp ${resourcePath(providerRoute, resourceType)} must have AllocationMethod set to Static.`);
  }
  if (!['Static', 'Dynamic'].includes(allocationMethod)) {
    return envelopedError(400, 'PublicIPAddressAllocationMethodInvalid', 'Public IP address properties.publicIPAllocationMethod must be Static or Dynamic.');
  }

  const ipVersion = properties.publicIPAddressVersion ?? 'IPv4';
  if (!['IPv4', 'IPv6'].includes(ipVersion)) {
    return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
  }

  const skuName = body.sku?.name ?? properties.sku?.name ?? null;
  if (skuName && !['Basic', 'Standard', 'StandardV2'].includes(skuName)) {
    return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
  }

  const name = providerRoute?.typePath?.split('/').at(-1);
  if (name && !/^\w(?:[\w.-]{0,78}\w)?$/.test(name)) {
    return envelopedError(400, 'InvalidResourceName',
      `Resource name ${name} is invalid. The name can be up to 80 characters long. It must begin with a word character, and it must end with a word character or with '_'. The name may contain word characters or '.', '-', '_'.`);
  }
  const domainNameLabel = properties.dnsSettings?.domainNameLabel;
  if (domainNameLabel !== undefined) {
    if (!isNonEmptyString(domainNameLabel)) {
      return envelopedError(400, 'DnsRecordLabelInvalid', 'Public IP address dnsSettings.domainNameLabel must be a non-empty string when provided.');
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/.test(domainNameLabel)) {
      return envelopedError(400, 'DnsRecordLabelInvalid', 'Public IP address dnsSettings.domainNameLabel must be 3-63 characters of lowercase letters, digits, or hyphens and must start and end with a letter or digit.');
    }
  }

  return null;
}

function validateLoadBalancerPayload(resourceType, body, route) {
  if (resourceType !== 'Microsoft.Network/loadBalancers') return null;

  const skuName = body.sku?.name;
  if (skuName !== undefined && !['Basic', 'Standard'].includes(skuName)) {
    return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
  }

  for (const key of balancerCollections) {
    let entries = body.properties?.[key];
    if (key === 'frontendIPConfigurations') entries ??= body[key] ?? [];
    if (entries === undefined) entries = body[key];
    if (entries !== undefined && !Array.isArray(entries)) {
      return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
    }
  }

  const frontendIpConfigurations = arrayProp(body, 'frontendIPConfigurations');
  if (frontendIpConfigurations.some(item => !refId(item.properties?.publicIPAddress) && !refId(item.properties?.subnet))) {
    return envelopedError(400, 'LoadBalancerFrontendIpConfigurationInvalid', 'Load Balancer frontend IP configurations require publicIPAddress.id or subnet.id.');
  }

  const backendPools = arrayProp(body, 'backendAddressPools');
  if (backendPools.some(pool => !isNonEmptyString(pool?.name))
    || new Set(backendPools.map(pool => pool.name.toLowerCase())).size !== backendPools.length) {
    return envelopedError(400, 'InvalidRequestFormat', 'Backend pools require distinct names.');
  }

  const probes = arrayProp(body, 'probes');
  if (probes.some(item => !['Tcp', 'Http', 'Https'].includes(item.properties?.protocol) || !isPort(item.properties?.port))) {
    return envelopedError(400, 'LoadBalancerProbeInvalid', 'Load Balancer probes require protocol Tcp/Http/Https and a port between 1 and 65535.');
  }

  const rules = arrayProp(body, 'loadBalancingRules');
  const ruleNames = rules.map(rule => rule?.name).filter(name => name && typeof name === 'string').map(name => name.toLowerCase());
  if (new Set(ruleNames).size !== ruleNames.length) {
    return envelopedError(400, 'InvalidRequestFormat', 'Load balancing rules require distinct names.');
  }

  return validateBalancerRules(rules, probes, resourcePath(route, resourceType));
}

export function validateBalancerRules(rules, probes, id) {
  const probeIds = new Set();
  for (const { name } of probes ?? []) if (typeof name === 'string' && name) probeIds.add((id + '/probes/' + name).toLowerCase());
  const validProbe = probe => probe == null || (refId(probe) && probeIds.has(probe.id.toLowerCase()));
  const hasPool = rule => refId(rule.backendAddressPool)
    || (Array.isArray(rule.backendAddressPools) && rule.backendAddressPools.length > 0 && rule.backendAddressPools.every(refId));
  if (rules.some(({ properties: rule }) => !['Tcp', 'Udp', 'All'].includes(rule?.protocol) || !isPort(rule.frontendPort)
    || !isPort(rule.backendPort) || !refId(rule.frontendIPConfiguration) || !hasPool(rule) || !validProbe(rule.probe))) {
    return envelopedError(400, 'LoadBalancerRuleInvalid', 'Load Balancer rules require protocol, frontend/backend ports, frontend IP and backend pool references. A specified probe must exist.');
  }

  return null;
}

function validatePostgresqlPayload(resourceType, body, providerRoute, postgres, missingStorage, stored) {
  if (resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers') {
    const name = providerRoute?.typePath?.split('/')[1] ?? '';
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) {
      return envelopedError(400, 'InvalidParameterValue', 'Invalid value given for parameter serverName. Specify a valid parameter value.');
    }
    if (!body.sku?.name || !body.sku?.tier) {
      return envelopedError(
        400,
        'MissingRequiredParameter',
        "Parameter 'Sku.Tier' must be specified. This parameter cannot be NULL or empty.",
      );
    }
    const skuError = validateServerSku(body, stored);
    if (skuError) return skuError;
    if (body.properties === null) return envelopedError(400, 'MissingRequiredParameter',
      "Parameter 'Version' must be specified. This parameter cannot be NULL or empty.");
    const versions = postgres?.versions;
    if (versions && body.properties?.version && !versions.includes(String(body.properties.version))) {
      return envelopedError(400, 'ParameterOutOfRange',
        `The value of the 'Version' should be in: [${versions.join(',')}]. Verify that the specified parameter value is correct.`);
    }
    const entraOnly = body.properties?.authConfig?.activeDirectoryAuth === 'Enabled'
      && body.properties?.authConfig?.passwordAuth === 'Disabled';
    if (!entraOnly && !isNonEmptyString(body.properties?.administratorLogin)) {
      return envelopedError(400, 'MissingRequiredParameter', "Parameter 'AdministratorLogin' must be specified. This parameter cannot be NULL or empty.");
    }
    if (!entraOnly && !isNonEmptyString(body.properties?.administratorLoginPassword)) {
      return envelopedError(
        400,
        'MissingRequiredParameter',
        "Parameter 'AdministratorLoginPassword' must be specified. This parameter cannot be NULL or empty.",
      );
    }
    if (!entraOnly && !missingStorage && !validServerPassword(body.properties.administratorLoginPassword)
      && changes(body, stored, 'properties.administratorLoginPassword')) {
      return envelopedError(400, 'InvalidParameterValue', 'The password validation failed. Please retry using a valid password.');
    }
  }

  if (resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers/administrators') {
    const name = providerRoute?.typePath?.split('/').at(-1) ?? '';
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(name)
      || body.properties?.principalType !== 'ServicePrincipal'
      || !isNonEmptyString(body.properties?.principalName)
      || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(body.properties?.tenantId ?? '')) {
      return envelopedError(400, 'InvalidParameterValue', 'The PostgreSQL Entra administrator requires a service principal, object ID, name and tenant ID.');
    }
  }

  if (resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers/databases') {
    const name = providerRoute?.typePath?.split('/').at(-1) ?? '';
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(name)) {
      return envelopedError(400, 'InvalidParameterValue', 'Invalid value given for parameter databaseName. Specify a valid parameter value.');
    }
    if (!isNonEmptyString(body.properties?.charset)) {
      return envelopedError(400, 'MissingRequiredParameter', "Parameter 'Charset' must be specified. This parameter cannot be NULL or empty.");
    }
    if (!isNonEmptyString(body.properties?.collation)) {
      return envelopedError(400, 'MissingRequiredParameter', "Parameter 'Collation' must be specified. This parameter cannot be NULL or empty.");
    }
  }

  const postgresRule = resourceType === 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules';
  const redisRule = resourceType === 'Microsoft.Cache/redis/firewallRules';
  if (postgresRule || redisRule || resourceType === 'Microsoft.DBforMySQL/flexibleServers/firewallRules'
    || resourceType === 'Microsoft.Synapse/workspaces/firewallRules') {
    const name = providerRoute?.typePath?.split('/').at(-1) ?? '';
    const start = redisRule ? body.properties?.startIP : body.properties?.startIpAddress;
    const end = redisRule ? body.properties?.endIP : body.properties?.endIpAddress;
    const address = value => typeof value === 'string' && isIP(value) === 4 && value.split('.').every(part => Number(part) <= 255);
    const ordered = address(start) && address(end)
      && start.split('.').reduce((number, part) => number * 256 + Number(part), 0)
        <= end.split('.').reduce((number, part) => number * 256 + Number(part), 0);
    if (!postgresRule && !ordered) return envelopedError(400, 'InvalidParameterValue', 'A firewall rule requires ordered IPv4 start and end addresses.');
    if (postgresRule && (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(name) || !ordered)) {
      return envelopedError(400, 'InvalidParameterValue', 'A PostgreSQL firewall rule requires a name and an ordered IPv4 start and end address.');
    }
  }

  return null;
}

function validateMysqlPayload(resourceType, body, providerRoute, stored) {
  if (resourceType === 'Microsoft.DBforMySQL/flexibleServers') {
    const name = providerRoute?.typePath?.split('/')[1] ?? '';
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) {
      return envelopedError(400, 'InvalidParameterValue', 'Invalid value given for parameter serverName. Specify a valid parameter value.');
    }
    if (!body.sku?.name || !body.sku?.tier) {
      return envelopedError(
        400,
        'InvalidParameterValue',
        'Invalid value given for parameter Sku.Name. Specify a valid parameter value.',
      );
    }
    const skuError = validateServerSku(body, stored);
    if (skuError) return skuError;
    if (!isNonEmptyString(body.properties?.administratorLogin)) {
      return envelopedError(400, 'MissingRequiredParameter', "Parameter 'AdministratorLogin' must be specified. This parameter cannot be NULL or empty.");
    }
    if (!isNonEmptyString(body.properties?.administratorLoginPassword)) {
      return envelopedError(
        400,
        'InvalidAdminLoginPassword',
        'The AdministratorLoginPassword cannot be empty or null.',
      );
    }
    if (!validServerPassword(body.properties.administratorLoginPassword) && changes(body, stored, 'properties.administratorLoginPassword')) {
      return envelopedError(400, 'InvalidAdminLoginPassword', 'The password validation failed. Please retry using a valid password.');
    }
  }

  if (resourceType === 'Microsoft.DBforMySQL/flexibleServers/databases') {
    const name = providerRoute?.typePath?.split('/').at(-1) ?? '';
    if (!/^[A-Za-z_][A-Za-z0-9_$-]{0,62}$/.test(name)) {
      return envelopedError(400, 'InvalidDatabaseName', 'MySQL database names must start with a letter or underscore and use alphanumerics, underscore, dollar, or hyphen for this local parity surface.');
    }
    if (!isNonEmptyString(body.properties?.charset)) {
      return envelopedError(400, 'MissingRequiredParameter', "Parameter 'Charset' must be specified. This parameter cannot be NULL or empty.");
    }
    if (!isNonEmptyString(body.properties?.collation)) {
      return envelopedError(400, 'MissingRequiredParameter', "Parameter 'Collation' must be specified. This parameter cannot be NULL or empty.");
    }
  }

  return null;
}

function validateCosmosPayload(resourceType, body, providerRoute = null) {
  if (resourceType === 'Microsoft.DocumentDB/databaseAccounts') {
    if (body.properties === null) return topLevelError(400, 'BadRequest',
      `Unable to parse request payload. \r\nActivityId: ${randomUUID()}, Microsoft.Azure.Documents.Common/2.14.0`);
    if (body.kind && !['GlobalDocumentDB', 'MongoDB', 'Parse'].includes(body.kind)) {
      return envelopedError(400, 'BadRequest', `Database account kind '${body.kind}' is invalid.`);
    }
    if (body.properties?.databaseAccountOfferType !== 'Standard') {
      return topLevelError(
        400,
        'BadRequest',
        `Value '' for Database account offer type is invalid\r\nActivityId: ${randomUUID()}, Microsoft.Azure.Documents.Common/2.14.0`,
      );
    }
    const locations = body.properties?.locations;
    if (!Array.isArray(locations) || locations.length === 0) {
      return envelopedError(400, 'BadRequest', 'At least one write location is required for Cosmos DB database account creation.');
    }
    const firstLocation = locations[0];
    if (!isNonEmptyString(firstLocation?.locationName) || typeof firstLocation?.failoverPriority !== 'number') {
      return envelopedError(400, 'BadRequest', 'Cosmos DB locations require locationName and numeric failoverPriority.');
    }
    const consistency = body.properties?.consistencyPolicy?.defaultConsistencyLevel;
    if (consistency && !['Eventual', 'Session', 'BoundedStaleness', 'Strong', 'ConsistentPrefix'].includes(consistency)) {
      return envelopedError(400, 'BadRequest', `Consistency level '${consistency}' is invalid.`);
    }
  }

  const databaseOrTable = resourceType === 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases' || resourceType === 'Microsoft.DocumentDB/databaseAccounts/tables';
  if (databaseOrTable) {
    const name = providerRoute?.typePath?.split('/')[3] ?? '';
    if (body.properties?.resource?.id !== name) {
      return envelopedError(400, 'BadRequest', `Cosmos DB ${resourceType.endsWith('/tables') ? 'table' : 'SQL database'} properties.resource.id must match the resource name.`);
    }
  }
  const setting = cosmosThroughputTypes.has(resourceType);
  if (setting || databaseOrTable) {
    const { throughput, autoscaleSettings } = (setting ? body.properties?.resource : body.properties?.options) ?? {};
    if (setting && throughput === undefined && autoscaleSettings?.maxThroughput == null) return envelopedError(400, 'BadRequest', 'Throughput is required.');
    if (setting && autoscaleSettings !== undefined && !(Number.isInteger(autoscaleSettings?.maxThroughput) && autoscaleSettings.maxThroughput > 0)) {
      return envelopedError(400, 'BadRequest', 'Cosmos DB maxThroughput must be a positive integer.');
    }
    if (throughput !== undefined && !Number.isInteger(throughput)) {
      return envelopedError(400, 'BadRequest', 'Cosmos DB throughput must be an integer.');
    }
  }

  if (/^Microsoft\.DocumentDB\/databaseAccounts\/sqlDatabases\/containers\/(storedProcedures|userDefinedFunctions|triggers)$/.test(resourceType)) {
    const label = resourceType.endsWith('/storedProcedures') ? 'Stored procedure' : 'Script';
    const resource = body.properties?.resource;
    if (resource?.id !== providerRoute?.typePath?.split('/').at(-1)) {
      return envelopedError(400, 'BadRequest', `${label} properties.resource.id must match the resource name.`);
    }
    if (typeof resource?.body !== 'string' || resource.body.length === 0) {
      return envelopedError(400, 'BadRequest', `${label} properties.resource.body must be a nonempty string.`);
    }
    if (resourceType.endsWith('/triggers') && (!['Pre', 'Post'].includes(resource.triggerType)
        || !['All', 'Create', 'Update', 'Delete', 'Replace'].includes(resource.triggerOperation))) {
      return envelopedError(400, 'BadRequest', 'Invalid properties.resource.triggerType or triggerOperation.');
    }
  }

  if (resourceType === 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers') {
    const name = serviceBusNameFromTypePath(providerRoute?.typePath, 'containers');
    if (body.properties?.resource?.id !== name) {
      return envelopedError(400, 'BadRequest', 'Cosmos DB SQL container properties.resource.id must match the resource name.');
    }
    const partitionKey = body.properties?.resource?.partitionKey;
    if (!Array.isArray(partitionKey?.paths) || partitionKey.paths.length === 0) {
      return envelopedError(400, 'BadRequest', 'Cosmos DB SQL containers require at least one partitionKey path.');
    }
    if (partitionKey.kind && !['Hash', 'Range', 'MultiHash'].includes(partitionKey.kind)) {
      return envelopedError(400, 'BadRequest', `Cosmos DB partition key kind '${partitionKey.kind}' is invalid.`);
    }
    const throughput = body.properties?.options?.throughput;
    if (throughput !== undefined && !Number.isInteger(throughput)) {
      return envelopedError(400, 'BadRequest', 'Cosmos DB throughput must be an integer.');
    }
    const searchPolicyError = validateCosmosSearchPolicies(body.properties?.resource ?? {});
    if (searchPolicyError) return envelopedError(400, 'BadRequest', searchPolicyError);
  }

  return null;
}

// Vector, full-text and TTL container settings, following the documented Cosmos DB limits.
function validateCosmosSearchPolicies(resource) {
  const { defaultTtl, vectorEmbeddingPolicy, fullTextPolicy, indexingPolicy } = resource;
  if (defaultTtl !== undefined && defaultTtl !== null && !(Number.isInteger(defaultTtl) && (defaultTtl > 0 || defaultTtl === -1))) {
    return 'The defaultTtl must be -1 or a positive integer number of seconds.';
  }
  const pathPattern = /^\/[A-Za-z_][A-Za-z0-9_]*(?:\/[A-Za-z_][A-Za-z0-9_]*)*$/;
  const embeddings = vectorEmbeddingPolicy?.vectorEmbeddings ?? [];
  if (vectorEmbeddingPolicy !== undefined && !Array.isArray(vectorEmbeddingPolicy?.vectorEmbeddings)) return 'The vectorEmbeddingPolicy requires a vectorEmbeddings array.';
  const vectorPaths = new Map();
  for (const embedding of embeddings) {
    if (!pathPattern.test(embedding?.path ?? '')) return `The vector embedding path '${embedding?.path}' is invalid; wildcards and array paths are not supported.`;
    if (vectorPaths.has(embedding.path)) return `The vector embedding path '${embedding.path}' is specified more than once.`;
    if (!['float32', 'float16', 'int8', 'uint8'].includes(String(embedding.dataType ?? 'float32').toLowerCase())) return `The vector dataType '${embedding.dataType}' is not supported.`;
    if (!['cosine', 'dotproduct', 'euclidean'].includes(String(embedding.distanceFunction ?? 'cosine').toLowerCase())) return `The vector distanceFunction '${embedding.distanceFunction}' is not supported.`;
    const dimensions = embedding.dimensions ?? 1536;
    if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 4096) return 'Vector dimensions must be an integer between 1 and 4096.';
    vectorPaths.set(embedding.path, dimensions);
  }
  for (const index of indexingPolicy?.vectorIndexes ?? []) {
    if (!vectorPaths.has(index?.path)) return `The vector index path '${index?.path}' must be defined in the vectorEmbeddingPolicy.`;
    if (!['flat', 'quantizedflat', 'diskann'].includes(String(index.type).toLowerCase())) return `The vector index type '${index.type}' is not supported.`;
    if (String(index.type).toLowerCase() === 'flat' && vectorPaths.get(index.path) > 505) return 'The flat vector index supports at most 505 dimensions.';
  }
  const fullTextPaths = new Set();
  if (fullTextPolicy !== undefined && !Array.isArray(fullTextPolicy?.fullTextPaths)) return 'The fullTextPolicy requires a fullTextPaths array.';
  for (const entry of fullTextPolicy?.fullTextPaths ?? []) {
    if (!pathPattern.test(entry?.path ?? '')) return `The full text path '${entry?.path}' is invalid.`;
    fullTextPaths.add(entry.path);
  }
  for (const index of indexingPolicy?.fullTextIndexes ?? []) {
    if (!fullTextPaths.has(index?.path)) return `The full text index path '${index?.path}' must be defined in the fullTextPolicy.`;
  }
  return null;
}

function validateRedisPayload(resourceType, body) {
  if (resourceType !== 'Microsoft.Cache/redis') return null;
  if (body.properties === null) return envelopedError(400, 'InvalidRequestBody',
    `The value of the parameter 'properties' is invalid.\r\nRequestID=${randomUUID()}`);
  const sku = body.properties?.sku ?? {};
  if (!['Basic', 'Standard', 'Premium'].includes(sku.name)) {
    return envelopedError(
      400,
      'InvalidRequestBody',
      `The value of the parameter 'properties.sku.name' is invalid.\r\nRequestID=${randomUUID()}`,
    );
  }
  const validFamilies = sku.name === 'Premium' ? ['P'] : ['C'];
  if (!validFamilies.includes(sku.family)) {
    return envelopedError(400, 'InvalidRequestBody', `The value of the parameter 'properties.sku.family' is invalid.\r\nRequestID=${randomUUID()}`);
  }
  if (!Number.isInteger(sku.capacity) || sku.capacity < 0 || sku.capacity > 6) {
    return envelopedError(400, 'InvalidRequestBody', `The value of the parameter 'properties.sku.capacity' is invalid.\r\nRequestID=${randomUUID()}`);
  }
  if (Object.hasOwn(body.properties ?? {}, 'enableNonSslPort') && typeof body.properties.enableNonSslPort !== 'boolean') {
    return envelopedError(400, 'InvalidRequestBody', `The value of the parameter 'properties.enableNonSslPort' is invalid.\r\nRequestID=${randomUUID()}`);
  }
  return null;
}

function validateLogicWorkflowPayload(resourceType, body) {
  if (resourceType !== 'Microsoft.Logic/workflows') return null;
  if (body.properties === null) return envelopedError(400, 'InvalidWorkflow', 'The provided workflow definition is not valid.');
  const definition = body.properties?.definition;
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    return envelopedError(
      400,
      'InvalidWorkflow',
      "The workflow 'workflow-local' must have Definition property set.",
    );
  }
  if (!definition.triggers || typeof definition.triggers !== 'object' || Array.isArray(definition.triggers)) {
    return envelopedError(400, 'InvalidWorkflow', "The workflow definition must include a 'triggers' object.");
  }
  if (!definition.actions || typeof definition.actions !== 'object' || Array.isArray(definition.actions)) {
    return envelopedError(400, 'InvalidWorkflow', "The workflow definition must include an 'actions' object.");
  }
  const state = body.properties?.state;
  if (state && !['Enabled', 'Disabled'].includes(state)) {
    return envelopedError(400, 'InvalidRequestContent', `Workflow state '${state}' is invalid.`);
  }
  return null;
}

function validateCdnPayload(resourceType, body) {
  if (resourceType === 'Microsoft.Cdn/profiles') {
    if (body.properties === null) return envelopedError(400, 'BadRequest', 'The properties field must not be null.');
    const skuName = body.sku?.name;
    const validSkus = [
      'Standard_AzureFrontDoor',
      'Premium_AzureFrontDoor',
      'Standard_Microsoft',
      'Standard_Verizon',
      'Premium_Verizon',
      'Standard_Akamai',
    ];
    if (!skuName) return envelopedError(400, 'BadRequest', 'SkuIsNullOrEmpty');
    if (!validSkus.includes(skuName)) {
      return envelopedError(400, 'BadRequest', `The CDN profile sku '${skuName}' is invalid for this local parity surface.`);
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/afdEndpoints') {
    const enabledState = body.properties?.enabledState;
    if (enabledState && !['Enabled', 'Disabled'].includes(enabledState)) {
      return envelopedError(400, 'BadRequest', `The Front Door endpoint enabledState '${enabledState}' is invalid.`);
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/endpoints') {
    const origins = body.properties?.origins;
    if (!Array.isArray(origins) || origins.length === 0) {
      return envelopedError(400, 'BadRequest', 'CDN endpoints require at least one origin.');
    }
    for (const origin of origins) {
      if (!isNonEmptyString(origin?.name) || !isNonEmptyString(origin?.properties?.hostName)) {
        return envelopedError(400, 'BadRequest', 'CDN endpoint origins require name and properties.hostName.');
      }
      const httpPort = origin.properties.httpPort;
      const httpsPort = origin.properties.httpsPort;
      if ((httpPort !== undefined && (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535))
        || (httpsPort !== undefined && (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535))) {
        return envelopedError(400, 'BadRequest', 'CDN endpoint origin ports must be between 1 and 65535.');
      }
    }
    const isHttpAllowed = body.properties?.isHttpAllowed;
    const isHttpsAllowed = body.properties?.isHttpsAllowed;
    if (isHttpAllowed !== undefined && typeof isHttpAllowed !== 'boolean') {
      return envelopedError(400, 'BadRequest', 'CDN endpoint properties.isHttpAllowed must be a boolean.');
    }
    if (isHttpsAllowed !== undefined && typeof isHttpsAllowed !== 'boolean') {
      return envelopedError(400, 'BadRequest', 'CDN endpoint properties.isHttpsAllowed must be a boolean.');
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/originGroups') {
    const loadBalancingSettings = body.properties?.loadBalancingSettings ?? body.loadBalancingSettings;
    if (loadBalancingSettings !== undefined) {
      const sampleSize = loadBalancingSettings?.sampleSize;
      const successfulSamplesRequired = loadBalancingSettings?.successfulSamplesRequired;
      if (!Number.isInteger(sampleSize) || sampleSize < 1 || sampleSize > 256) {
        return envelopedError(400, 'BadRequest', 'Front Door origin groups require loadBalancingSettings.sampleSize to be an integer between 1 and 256.');
      }
      if (!Number.isInteger(successfulSamplesRequired) || successfulSamplesRequired < 1 || successfulSamplesRequired > sampleSize) {
        return envelopedError(400, 'BadRequest', 'Front Door origin groups require loadBalancingSettings.successfulSamplesRequired to be an integer between 1 and sampleSize.');
      }
    }
    const healthProbeSettings = body.properties?.healthProbeSettings ?? body.healthProbeSettings;
    if (healthProbeSettings !== undefined) {
      if (!isNonEmptyString(healthProbeSettings?.probePath)) {
        return envelopedError(400, 'BadRequest', 'Front Door origin groups require healthProbeSettings.probePath when healthProbeSettings is provided.');
      }
      if (!['GET', 'HEAD'].includes(String(healthProbeSettings?.probeRequestType ?? ''))) {
        return envelopedError(400, 'BadRequest', "Front Door origin group healthProbeSettings.probeRequestType must be 'GET' or 'HEAD'.");
      }
      if (!['Http', 'Https'].includes(String(healthProbeSettings?.probeProtocol ?? ''))) {
        return envelopedError(400, 'BadRequest', "Front Door origin group healthProbeSettings.probeProtocol must be 'Http' or 'Https'.");
      }
      const interval = healthProbeSettings?.probeIntervalInSeconds;
      if (!Number.isInteger(interval) || interval < 1 || interval > 255) {
        return envelopedError(400, 'BadRequest', 'Front Door origin group healthProbeSettings.probeIntervalInSeconds must be an integer between 1 and 255.');
      }
    }
    const sessionAffinityState = body.properties?.sessionAffinityState ?? body.sessionAffinityState;
    if (sessionAffinityState !== undefined && !['Enabled', 'Disabled'].includes(sessionAffinityState)) {
      return envelopedError(400, 'BadRequest', "Front Door origin group sessionAffinityState must be 'Enabled' or 'Disabled'.");
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/originGroups/origins') {
    const hostName = body.properties?.hostName ?? body.hostName;
    if (!isNonEmptyString(hostName)) {
      return envelopedError(400, 'BadRequest', 'Front Door origins require hostName.');
    }
    const httpPort = body.properties?.httpPort ?? body.httpPort;
    const httpsPort = body.properties?.httpsPort ?? body.httpsPort;
    if (httpPort !== undefined && (!Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535)) {
      return envelopedError(400, 'BadRequest', 'Front Door origin httpPort must be an integer between 1 and 65535.');
    }
    if (httpsPort !== undefined && (!Number.isInteger(httpsPort) || httpsPort < 1 || httpsPort > 65535)) {
      return envelopedError(400, 'BadRequest', 'Front Door origin httpsPort must be an integer between 1 and 65535.');
    }
    const priority = body.properties?.priority ?? body.priority;
    if (priority !== undefined && (!Number.isInteger(priority) || priority < 1 || priority > 5)) {
      return envelopedError(400, 'BadRequest', 'Front Door origin priority must be an integer between 1 and 5.');
    }
    const weight = body.properties?.weight ?? body.weight;
    if (weight !== undefined && (!Number.isInteger(weight) || weight < 1 || weight > 1000)) {
      return envelopedError(400, 'BadRequest', 'Front Door origin weight must be an integer between 1 and 1000.');
    }
    const enabledState = body.properties?.enabledState ?? body.enabledState;
    if (enabledState !== undefined && !['Enabled', 'Disabled'].includes(enabledState)) {
      return envelopedError(400, 'BadRequest', "Front Door origin enabledState must be 'Enabled' or 'Disabled'.");
    }
    const enforceCertificateNameCheck = body.properties?.enforceCertificateNameCheck ?? body.enforceCertificateNameCheck;
    if (enforceCertificateNameCheck !== undefined && typeof enforceCertificateNameCheck !== 'boolean') {
      return envelopedError(400, 'BadRequest', 'Front Door origin enforceCertificateNameCheck must be a boolean.');
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/afdEndpoints/routes') {
    const originGroupId = body.properties?.originGroup?.id ?? body.originGroup?.id;
    if (!isNonEmptyString(originGroupId)) {
      return envelopedError(400, 'BadRequest', 'Front Door routes require originGroup.id.');
    }
    const patternsToMatch = body.properties?.patternsToMatch ?? body.patternsToMatch;
    if (!Array.isArray(patternsToMatch) || patternsToMatch.length === 0 || patternsToMatch.some(pattern => !isNonEmptyString(pattern))) {
      return envelopedError(400, 'BadRequest', 'Front Door routes require at least one patternsToMatch entry.');
    }
    if (!withinWildcardLimits(patternsToMatch)) {
      return envelopedError(400, 'BadRequest', `GlobalStack accepts at most ${wildcardLimits.patterns} patternsToMatch entries of at most ${wildcardLimits.length} characters each.`);
    }
    const supportedProtocols = body.properties?.supportedProtocols ?? body.supportedProtocols;
    if (!Array.isArray(supportedProtocols) || supportedProtocols.length === 0 || supportedProtocols.some(protocol => !['Http', 'Https'].includes(protocol))) {
      return envelopedError(400, 'BadRequest', "Front Door routes require supportedProtocols containing 'Http' and/or 'Https'.");
    }
    const enabledState = body.properties?.enabledState ?? body.enabledState;
    if (enabledState !== undefined && !['Enabled', 'Disabled'].includes(enabledState)) {
      return envelopedError(400, 'BadRequest', "Front Door route enabledState must be 'Enabled' or 'Disabled'.");
    }
    const forwardingProtocol = body.properties?.forwardingProtocol ?? body.forwardingProtocol;
    if (forwardingProtocol !== undefined && !['MatchRequest', 'HttpOnly', 'HttpsOnly'].includes(forwardingProtocol)) {
      return envelopedError(400, 'BadRequest', "Front Door route forwardingProtocol must be 'MatchRequest', 'HttpOnly', or 'HttpsOnly'.");
    }
    const httpsRedirect = body.properties?.httpsRedirect ?? body.httpsRedirect;
    if (httpsRedirect !== undefined && !['Enabled', 'Disabled'].includes(httpsRedirect)) {
      return envelopedError(400, 'BadRequest', "Front Door route httpsRedirect must be 'Enabled' or 'Disabled'.");
    }
    const linkToDefaultDomain = body.properties?.linkToDefaultDomain ?? body.linkToDefaultDomain;
    if (linkToDefaultDomain !== undefined && !['Enabled', 'Disabled'].includes(linkToDefaultDomain)) {
      return envelopedError(400, 'BadRequest', "Front Door route linkToDefaultDomain must be 'Enabled' or 'Disabled'.");
    }
  }

  return null;
}

// A pattern the firewall cannot run is refused here, where an operator sees it, and not when a request arrives.
function wafPatternProblem(rules) {
  const spend = stepBudget(16e6);
  try {
    for (const rule of rules) for (const condition of rule.matchConditions) {
      if (!['Regex', 'RegEx'].includes(condition?.operator)) continue;
      for (const value of [condition.matchValues ?? condition.matchValue ?? []].flat()) {
        const problem = linearRegexProblem(String(value ?? ''), spend);
        if (problem) return `Custom rule '${rule.name}' has an invalid or unsupported regular expression. ${problem}`;
      }
    }
  } catch (error) {
    // A policy too large to check is stored. The firewall still answers with an error for a pattern it cannot run.
    if (!(error instanceof StepLimitError)) throw error;
  }
  return null;
}

// Rules, conditions and values are figures of Azure, except that Application Gateway documents 10 conditions without enforcing them.
// Azure has fewer transforms and variables than allowed here.
const wafLimits = { rules: 100, values: 10, addresses: 600, transforms: 20, variables: 100 };

function wafSizeProblem(rules, maxConditions) {
  if (rules.length > wafLimits.rules) return `A policy can have at most ${wafLimits.rules} custom rules.`;
  for (const rule of rules) {
    const over = (list, most, what) => (Array.isArray(list) && list.length > most ? `Custom rule '${rule.name}' can have at most ${most} ${what}.` : null);
    const problem = over(rule.matchConditions, maxConditions, 'match conditions');
    if (problem) return problem;
    for (const condition of rule.matchConditions) {
      const addresses = condition?.operator === 'IPMatch';
      const inner = over(condition?.matchValues ?? condition?.matchValue, addresses ? wafLimits.addresses : wafLimits.values, `${addresses ? 'addresses' : 'match values'} in a match condition`)
        ?? over(condition?.transforms, wafLimits.transforms, 'transforms in a match condition') ?? over(condition?.matchVariables, wafLimits.variables, 'match variables in a match condition');
      if (inner) return inner;
    }
  }
  return null;
}

function validateWafPayload(resourceType, body) {
  if (resourceType === 'Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies') {
    const policyLabel = 'Application Gateway WAF';
    let policySettings = body.properties?.policySettings ?? body.policySettings;
    if (body.properties && typeof body.properties === 'object' && !Array.isArray(body.properties)
      && body.properties.policySettings === undefined && body.policySettings === undefined) {
      policySettings = { state: 'Enabled', mode: 'Detection' };
    }
    if (!policySettings || typeof policySettings !== 'object' || Array.isArray(policySettings)) {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} policies require properties.policySettings.`);
    }
    const state = policySettings.state;
    const mode = policySettings.mode;
    if (!['Enabled', 'Disabled'].includes(state)) {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} policySettings.state must be 'Enabled' or 'Disabled'.`);
    }
    if (!['Detection', 'Prevention'].includes(mode)) {
      return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
    }
    if (Object.hasOwn(policySettings, 'requestBodyCheck') && typeof policySettings.requestBodyCheck !== 'boolean') {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} policySettings.requestBodyCheck must be a boolean.`);
    }
    if (Object.hasOwn(policySettings, 'maxRequestBodySizeInKb') && (!Number.isInteger(policySettings.maxRequestBodySizeInKb) || policySettings.maxRequestBodySizeInKb < 8 || policySettings.maxRequestBodySizeInKb > 2000)) {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} policySettings.maxRequestBodySizeInKb must be an integer between 8 and 2000.`);
    }
    const managedRuleSets = (body.properties?.managedRules ?? body.managedRules)?.managedRuleSets;
    if (!Array.isArray(managedRuleSets) || managedRuleSets.length === 0) {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} policies require at least one managed rule set.`);
    }
    for (const ruleSet of managedRuleSets) {
      if (!isNonEmptyString(ruleSet?.ruleSetType) || !isNonEmptyString(ruleSet?.ruleSetVersion)) {
        return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} managed rule sets require ruleSetType and ruleSetVersion.`);
      }
    }
    const customRules = body.properties?.customRules ?? body.customRules;
    if (customRules !== undefined) {
      if (!Array.isArray(customRules)) {
        return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} customRules must be an array.`);
      }
      for (const rule of customRules) {
        if (!isNonEmptyString(rule?.name) || !Number.isInteger(rule?.priority) || rule.priority < 1 || rule.priority > 1000) {
          return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} custom rules require a name and priority between 1 and 1000.`);
        }
        if (!['MatchRule', 'RateLimitRule'].includes(rule.ruleType)) {
          return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} customRules[].ruleType must be 'MatchRule' or 'RateLimitRule'.`);
        }
        if (!['Allow', 'Block', 'Log'].includes(rule.action)) {
          return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} customRules[].action must be 'Allow', 'Block', or 'Log'.`);
        }
        if (!Array.isArray(rule.matchConditions) || rule.matchConditions.length === 0) {
          return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} custom rules require at least one match condition.`);
        }
      }
      const problem = wafSizeProblem(customRules, 100) ?? wafPatternProblem(customRules);
      if (problem) return envelopedError(400, 'InvalidRequestFormat', problem);
    }
  }

  if (resourceType === 'Microsoft.Network/FrontDoorWebApplicationFirewallPolicies') {
    const policyLabel = 'Front Door WAF';
    const policySettings = body.properties?.policySettings ?? body.policySettings;
    if (!policySettings || typeof policySettings !== 'object' || Array.isArray(policySettings)) {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} policies require properties.policySettings.`);
    }
    const enabledState = policySettings.enabledState;
    const mode = policySettings.mode;
    if (enabledState !== undefined && !['Enabled', 'Disabled'].includes(enabledState)) {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} policySettings.enabledState must be 'Enabled' or 'Disabled'.`);
    }
    if (mode !== undefined && !['Detection', 'Prevention'].includes(mode)) {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} policySettings.mode must be 'Detection' or 'Prevention'.`);
    }
    if (Object.hasOwn(policySettings, 'requestBodyCheck')
      && !['Enabled', 'Disabled'].includes(policySettings.requestBodyCheck)) {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} policySettings.requestBodyCheck must be 'Enabled' or 'Disabled'.`);
    }
    if (Object.hasOwn(policySettings, 'captchaExpirationInMinutes')
      && (!Number.isInteger(policySettings.captchaExpirationInMinutes)
        || policySettings.captchaExpirationInMinutes < 5
        || policySettings.captchaExpirationInMinutes > 1440)) {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} policySettings.captchaExpirationInMinutes must be an integer between 5 and 1440.`);
    }
    if (Object.hasOwn(policySettings, 'javascriptChallengeExpirationInMinutes')
      && (!Number.isInteger(policySettings.javascriptChallengeExpirationInMinutes)
        || policySettings.javascriptChallengeExpirationInMinutes < 5
        || policySettings.javascriptChallengeExpirationInMinutes > 1440)) {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} policySettings.javascriptChallengeExpirationInMinutes must be an integer between 5 and 1440.`);
    }
    const skuName = body.sku?.name;
    if (skuName !== undefined && !['Classic_AzureFrontDoor', 'Standard_AzureFrontDoor', 'Premium_AzureFrontDoor'].includes(skuName)) {
      return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} sku.name must be Classic_AzureFrontDoor, Standard_AzureFrontDoor, or Premium_AzureFrontDoor.`);
    }
    const managedRuleSets = (body.properties?.managedRules ?? body.managedRules)?.managedRuleSets;
    if (managedRuleSets !== undefined) {
      if (!Array.isArray(managedRuleSets)) {
        return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} managedRules.managedRuleSets must be an array when provided.`);
      }
      for (const ruleSet of managedRuleSets) {
        if (!isNonEmptyString(ruleSet?.ruleSetType) || !isNonEmptyString(ruleSet?.ruleSetVersion)) {
          return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} managed rule sets require ruleSetType and ruleSetVersion.`);
        }
      }
    }
    const customRules = body.properties?.customRules ?? body.customRules;
    if (customRules !== undefined) {
      const rules = customRules?.rules;
      if (typeof customRules !== 'object' || Array.isArray(customRules) || !Array.isArray(rules)) {
        return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} customRules must be an object with a rules array.`);
      }
      for (const rule of rules) {
        if (!isNonEmptyString(rule?.name) || !Number.isInteger(rule?.priority) || rule.priority < 1 || rule.priority > 1000) {
          return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} custom rules require a name and priority between 1 and 1000.`);
        }
        if (!['MatchRule', 'RateLimitRule'].includes(rule.ruleType)) {
          return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} customRules.rules[].ruleType must be 'MatchRule' or 'RateLimitRule'.`);
        }
        if (!['Allow', 'AnomalyScoring', 'Block', 'CAPTCHA', 'JSChallenge', 'Log', 'Redirect'].includes(rule.action)) {
          return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} customRules.rules[].action is invalid.`);
        }
        if (!Array.isArray(rule.matchConditions) || rule.matchConditions.length === 0) {
          return envelopedError(400, 'InvalidRequestFormat', `${policyLabel} custom rules require at least one match condition.`);
        }
      }
      const problem = wafSizeProblem(rules, 10) ?? wafPatternProblem(rules);
      if (problem) return envelopedError(400, 'InvalidRequestFormat', problem);
    }
  }

  if (resourceType === 'Microsoft.Cdn/profiles/securityPolicies') {
    const parameters = body.properties?.parameters;
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
      return envelopedError(400, 'BadRequest', 'CDN security policies require properties.parameters.');
    }
    if (parameters.type !== 'WebApplicationFirewall') {
      return envelopedError(400, 'BadRequest', "CDN security policy parameters.type must be 'WebApplicationFirewall'.");
    }
    if (!isNonEmptyString(parameters.wafPolicy?.id)) {
      return envelopedError(400, 'BadRequest', 'CDN security policy parameters.wafPolicy.id is required.');
    }
    if (!String(parameters.wafPolicy.id).includes('/providers/Microsoft.Network/FrontDoorWebApplicationFirewallPolicies/')) {
      return envelopedError(400, 'BadRequest', 'CDN security policy parameters.wafPolicy.id must reference a Front Door WAF policy.');
    }
    const associations = parameters.associations;
    if (!Array.isArray(associations) || associations.length === 0) {
      return envelopedError(400, 'BadRequest', 'CDN security policies require at least one association.');
    }
    for (const association of associations) {
      if (!Array.isArray(association?.domains) || association.domains.length === 0) {
        return envelopedError(400, 'BadRequest', 'CDN security policy associations require at least one domain reference.');
      }
      if (!Array.isArray(association.patternsToMatch) || association.patternsToMatch.length === 0) {
        return envelopedError(400, 'BadRequest', 'CDN security policy associations require at least one patternToMatch.');
      }
      if (!withinWildcardLimits(association.patternsToMatch)) {
        return envelopedError(400, 'BadRequest', `GlobalStack accepts at most ${wildcardLimits.patterns} patternsToMatch entries of at most ${wildcardLimits.length} characters each.`);
      }
      if (association.domains.some(domain => !isNonEmptyString(domain?.id))) {
        return envelopedError(400, 'BadRequest', 'CDN security policy association domains require id.');
      }
    }
  }

  return null;
}

function validateAppConfigurationPayload(resourceType, body) {
  if (resourceType !== 'Microsoft.AppConfiguration/configurationStores') return null;
  const skuName = String(body.sku?.name ?? '');
  if (!['free', 'standard', 'Free', 'Standard'].includes(skuName)) {
    return envelopedError(400, 'InvalidProperty', "The property 'Sku' is not valid.");
  }
  if (Object.hasOwn(body.properties ?? {}, 'disableLocalAuth') && typeof body.properties.disableLocalAuth !== 'boolean') {
    return envelopedError(400, 'InvalidProperty', "The property 'properties.disableLocalAuth' is not valid.");
  }
  const publicNetworkAccess = body.properties?.publicNetworkAccess;
  if (publicNetworkAccess && !['Enabled', 'Disabled'].includes(publicNetworkAccess)) {
    return envelopedError(400, 'InvalidProperty', "The property 'Properties.PublicNetworkAccess' is not valid.");
  }
  return null;
}

function validateEventHubPayload(resourceType, body) {
  if (['Microsoft.EventHub/namespaces/eventhubs/authorizationRules', 'Microsoft.EventHub/namespaces/authorizationRules',
    'Microsoft.ServiceBus/namespaces/queues/authorizationRules', 'Microsoft.ServiceBus/namespaces/topics/authorizationRules'].includes(resourceType)) {
    const rights = body.properties?.rights;
    if (!Array.isArray(rights) || !rights.length || rights.some(right => !['Listen', 'Send', 'Manage'].includes(right))
      || (rights.includes('Manage') && !(rights.includes('Listen') && rights.includes('Send')))) {
      return envelopedError(400, 'BadRequest', 'Specify Listen, Send or both. Manage requires both rights.');
    }
  }

  if (resourceType === 'Microsoft.EventHub/namespaces') {
    const skuName = body.sku?.name;
    if (skuName && !['Basic', 'Standard', 'Premium'].includes(skuName)) {
      return envelopedError(
        400,
        'ValidateResourceInfoFailedWithInvalidSkuName',
        `Sku name '${skuName}' is invalid`,
      );
    }
    if (typeof body.sku?.capacity === 'string' && !/^\d+$/.test(body.sku.capacity)) {
      return envelopedError(400, 'InvalidRequestContent', `The request content was invalid and could not be deserialized: 'Could not convert string to integer: ${body.sku.capacity}. Path 'capacity'.'.`);
    }
    if (Object.hasOwn(body.sku ?? {}, 'capacity') && (!Number.isInteger(body.sku.capacity) || body.sku.capacity < 1 || body.sku.capacity > 40)) {
      return envelopedError(400, 'ValidateResourceInfoFailedWithSkuCapacityOutOfRange', `Namespace sku capacity '${body.sku.capacity}' is out of range. Valid range is 1-40`);
    }
  }

  if (resourceType.toLowerCase() === 'microsoft.eventhub/namespaces/eventhubs/consumergroups') {
    const metadata = body.properties?.userMetadata;
    if (typeof metadata === 'string' && metadata.length > 1024) {
      return envelopedError(400, 'InvalidResourceDefinitionBadRequest', 'Consumer group metadata cannot exceed 1024 characters.');
    }
  }

  if (resourceType === 'Microsoft.EventHub/namespaces/eventhubs') {
    const partitionCount = body.properties?.partitionCount;
    if (Object.hasOwn(body.properties ?? {}, 'partitionCount') && (!Number.isInteger(partitionCount) || partitionCount < 1 || partitionCount > 32)) {
      return envelopedError(400, 'BadRequest', 'Event hub partitionCount must be an integer from 1 through 32.');
    }
    const retention = body.properties?.messageRetentionInDays;
    if (Object.hasOwn(body.properties ?? {}, 'messageRetentionInDays') && (!Number.isInteger(retention) || retention < 1 || retention > 7)) {
      return envelopedError(400, 'BadRequest', 'Event hub messageRetentionInDays must be an integer from 1 through 7.');
    }
  }

  return null;
}

/** Checks the modeled fields of a whole file share body, for a write and for template validation. */
export function validateShareWrite(body) {
  const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const object = value => value == null || plain(value);
  const text = value => value == null || typeof value === 'string';
  if (!plain(body) || !object(body.properties)) return envelopedError(400, 'BadRequest', 'File share body and properties must be objects.');
  const { location, kind, tags, sku, identity } = body;
  if (![tags, sku, identity].every(object) || ![location, kind, sku?.name, sku?.tier, identity?.type, ...Object.values(plain(tags) ? tags : {})].every(text)) {
    return envelopedError(400, 'BadRequest', 'The file share has a field of the wrong type.');
  }
  const { enabledProtocols, accessTier, metadata } = body.properties ?? {};
  if (enabledProtocols != null && !['SMB', 'NFS'].includes(enabledProtocols)) {
    return envelopedError(400, 'InvalidHeaderValue', "The value for enabledProtocols must be 'SMB' or 'NFS'.");
  }
  const valid = text(accessTier) && (metadata == null || plain(metadata) && Object.values(metadata).every(value => typeof value === 'string'));
  return valid ? null : envelopedError(400, 'InvalidHeaderValue', 'The value for one of the HTTP headers is not in the correct format.');
}

export function validateAzureFilesPayload(resourceType, body, isDeferred) {
  const account = resourceType === 'Microsoft.Storage/storageAccounts';
  if (!account && resourceType !== 'Microsoft.Storage/storageAccounts/fileServices/shares') return null;
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || (body.properties != null && !isDeferred?.(body.properties)
      && (typeof body.properties !== 'object' || Array.isArray(body.properties)))) {
    return envelopedError(400, 'InvalidRequestContent', 'The request body and properties must be objects.');
  }
  if (account) {
    if (body.location != null && typeof body.location !== 'string') {
      return envelopedError(400, 'InvalidResourceLocation', 'The storage account location must be a string.');
    }
    const state = body.properties?.largeFileSharesState;
    if (state === undefined || isDeferred?.(state) || state === 'Enabled' || state === 'Disabled') return null;
    return envelopedError(400, 'InvalidRequestPropertyValue', 'Expected Enabled or Disabled.');
  }
  const shareQuota = body.properties?.shareQuota;
  if (Object.hasOwn(body.properties ?? {}, 'shareQuota') && (!Number.isInteger(shareQuota) || shareQuota < 1 || shareQuota > 102400)) {
    return envelopedError(400, 'InvalidHeaderValue', 'The value for one of the HTTP headers is not in the correct format.');
  }
  const accessTier = body.properties?.accessTier;
  if (accessTier && !['TransactionOptimized', 'Hot', 'Cool', 'Premium'].includes(accessTier)) {
    return envelopedError(400, 'InvalidHeaderValue', 'The specified access tier is not valid for Azure Files.');
  }
  return null;
}

export function isFunctionAppKind(kind) {
  return String(kind ?? '').toLowerCase().split(',').map(part => part.trim()).includes('functionapp');
}

function validateFunctionAppPayload(resourceType, body, options = {}) {
  if (resourceType === 'Microsoft.Web/serverfarms') {
    if (['Y1', 'EP1', 'EP2', 'EP3'].includes(body.sku?.name)) {
      const { kind, identity } = body, known = value => value == null || options.isDeferred?.(value);
      const record = value => typeof value === 'object' && !Array.isArray(value);
      if (body.sku.name === 'Y1' && !known(body.reserved) && typeof body.reserved !== 'boolean') return envelopedError(400, 'BadRequest', 'The plan setting reserved must be true or false.');
      if (body.sku.name === 'Y1' && kind != null && typeof kind !== 'string') return envelopedError(400, 'BadRequest', 'The plan kind must be a string.');
      if (!known(identity) && !(record(identity) && (known(identity.type) || typeof identity.type === 'string')
        && (known(identity.userAssignedIdentities) || record(identity.userAssignedIdentities)))) {
        return envelopedError(400, 'BadRequest', 'The plan identity must be an object with a type name and a map of identities.');
      }
    }
    const p = body.properties === undefined ? {} : body.properties;
    const modeled = p && typeof p === 'object' && !Array.isArray(p) && Object.keys(p).every(key => key === 'reserved'
      || ['elasticScaleEnabled', 'hyperV', 'perSiteScaling', 'zoneRedundant'].includes(key) && p[key] === false);
    const skuFields = Object.values(body.sku ?? {}).filter(value => value != null).length;
    const consumptionSku = body.sku?.name === 'Y1'
      && Object.entries(body.sku).every(([key, value]) => value == null || value === { name: 'Y1', tier: 'Dynamic', size: 'Y1', family: 'Y', capacity: 0 }[key]);
    const linuxConsumption = modeled && consumptionSku && body.kind === 'linux' && p.reserved === true && body.reserved === undefined;
    if (modeled && ['Y1', 'FC1'].includes(body.sku?.name) && (body.sku.name === 'Y1' ? skuFields : Object.keys(body.sku).length) === 1 && (body.kind === undefined || linuxConsumption)
      && (p.reserved === true || body.sku.name === 'Y1' && body.reserved === undefined && [undefined, false].includes(p.reserved))) return null;
    if (body.sku?.name !== 'Y1') return validateWebPlan(body, options.providerRoute?.typePath?.split('/').at(-1));
    const reserved = body.properties?.reserved ?? body.reserved;
    const localSupportedConsumptionPlan =
      body.sku?.name === 'Y1'
      && (body.sku.tier === 'Dynamic' || modeled && consumptionSku && skuFields > 1)
      && (body.kind == null || isFunctionAppKind(body.kind) || linuxConsumption)
      && (reserved == null || typeof reserved === 'boolean');
    if (!localSupportedConsumptionPlan) {
      return envelopedError(501, 'GlobalStackUnsupportedAppServicePlan', 'This Y1 plan configuration is unsupported locally.');
    }
  }

  if (resourceType === 'Microsoft.Web/sites' && isWebAppKind(body.kind)) {
    return validateWebAppSite(body, { serverFarm: options.serverFarm ?? null, referencesExistingServerFarm: options.referencesExistingServerFarm });
  }

  if (resourceType === 'Microsoft.Web/sites') {
    if (!isFunctionAppKind(body.kind)) {
      return envelopedError(
        400,
        'ValidationError',
        'Function App resources require kind to include functionapp.',
      );
    }
    if (typeof body.properties?.serverFarmId !== 'string' || !body.properties.serverFarmId) {
      return envelopedError(
        400,
        'ValidationError',
        'Function App resources require properties.serverFarmId.',
      );
    }
    if (Object.hasOwn(body.properties, 'httpsOnly') && typeof body.properties.httpsOnly !== 'boolean') {
      return envelopedError(
        400,
        'ValidationError',
        'Function App properties.httpsOnly must be a boolean when provided.',
      );
    }
    if (!options.referencesExistingServerFarm) {
      const planName = body.properties.serverFarmId.split('/').filter(Boolean).at(-1) ?? 'plan-local';
      return appServiceError(404, 'NotFound', `Cannot find serverFarm with name ${planName}.`);
    }
  }

  if (resourceType === 'Microsoft.Web/sites/functions') {
    const config = body.properties?.config;
    const bindings = Array.isArray(config?.bindings) ? config.bindings : null;
    if (!bindings || bindings.length === 0) {
      return envelopedError(
        400,
        'ValidationError',
        'Function resources require properties.config.bindings with at least one binding definition.',
      );
    }
    const httpTriggers = bindings.filter(binding => String(binding?.type ?? '').toLowerCase() === 'httptrigger');
    const orchestrationTriggers = bindings.filter(binding => String(binding?.type ?? '').toLowerCase() === 'orchestrationtrigger');
    const activityTriggers = bindings.filter(binding => String(binding?.type ?? '').toLowerCase() === 'activitytrigger');
    const timerTriggers = bindings.filter(binding => String(binding?.type ?? '').toLowerCase() === 'timertrigger');
    const queueTriggers = bindings.filter(binding => String(binding?.type ?? '').toLowerCase() === 'queuetrigger');
    const blobTriggers = bindings.filter(binding => String(binding?.type ?? '').toLowerCase() === 'blobtrigger');
    const eventGridTriggers = bindings.filter(binding => String(binding?.type ?? '').toLowerCase() === 'eventgridtrigger');
    const serviceBusTriggers = bindings.filter(binding => String(binding?.type ?? '').toLowerCase() === 'servicebustrigger');
    const eventHubTriggers = bindings.filter(binding => String(binding?.type ?? '').toLowerCase() === 'eventhubtrigger');
    const supportedTriggerCount = httpTriggers.length
      + orchestrationTriggers.length
      + activityTriggers.length
      + timerTriggers.length
      + queueTriggers.length
      + blobTriggers.length
      + eventGridTriggers.length
      + serviceBusTriggers.length
      + eventHubTriggers.length;
    if (supportedTriggerCount !== 1) {
      return envelopedError(
        400,
        'ValidationError',
        'Function resources currently require exactly one supported trigger binding in this local parity surface.',
      );
    }
    const trigger = httpTriggers[0]
      ?? orchestrationTriggers[0]
      ?? activityTriggers[0]
      ?? timerTriggers[0]
      ?? queueTriggers[0]
      ?? blobTriggers[0]
      ?? eventGridTriggers[0]
      ?? serviceBusTriggers[0]
      ?? eventHubTriggers[0];
    if (httpTriggers.length === 1 && trigger.authLevel !== undefined && !['anonymous', 'function', 'admin'].includes(String(trigger.authLevel).toLowerCase())) {
      return envelopedError(
        400,
        'ValidationError',
        `Function binding authLevel '${trigger.authLevel}' is invalid.`,
      );
    }
    if (httpTriggers.length === 1 && trigger.methods !== undefined && (!Array.isArray(trigger.methods) || trigger.methods.length === 0 || trigger.methods.some(method => typeof method !== 'string'))) {
      return envelopedError(
        400,
        'ValidationError',
        'Function binding methods must be a non-empty string array when provided.',
      );
    }
    if (timerTriggers.length === 1 && typeof trigger.schedule !== 'string') {
      return envelopedError(
        400,
        'ValidationError',
        'Timer trigger bindings require a string schedule.',
      );
    }
    if (queueTriggers.length === 1 && typeof trigger.queueName !== 'string') {
      return envelopedError(
        400,
        'ValidationError',
        'Queue trigger bindings require a string queueName.',
      );
    }
    if (blobTriggers.length === 1 && typeof trigger.path !== 'string') {
      return envelopedError(
        400,
        'ValidationError',
        'Blob trigger bindings require a string path.',
      );
    }
    if (serviceBusTriggers.length === 1) {
      const hasQueue = typeof trigger.queueName === 'string';
      const hasTopicSubscription = typeof trigger.topicName === 'string' && typeof trigger.subscriptionName === 'string';
      if (!hasQueue && !hasTopicSubscription) {
        return envelopedError(
          400,
          'ValidationError',
          'Service Bus trigger bindings require queueName or topicName plus subscriptionName.',
        );
      }
    }
    if (eventHubTriggers.length === 1 && typeof trigger.eventHubName !== 'string') {
      return envelopedError(
        400,
        'ValidationError',
        'Event Hub trigger bindings require a string eventHubName.',
      );
    }
  }

  return null;
}

function monitorError(status, code, message, exception = 'Microsoft.AppInsights.Nexus.ResourceStore.ResourceStoreException') {
  return { status, body: { error: { code, message, innererror: { trace: [exception] } } } };
}

export const checksResourceEnvelope = type => ['Microsoft.Storage/storageAccounts', 'Microsoft.KeyVault/vaults',
  'Microsoft.Web/sites', 'Microsoft.Web/sites/slots'].includes(type);

const guid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const tenantGuid = new RegExp(`^(?:[a-f0-9]{32}|${guid}|\\{${guid}\\})$`, 'i');

/** Boolean storage account properties that PATCH can change. */
export const patchableStorageBooleans = ['allowSharedKeyAccess', 'allowBlobPublicAccess', 'supportsHttpsTrafficOnly',
  'defaultToOAuthAuthentication', 'allowCrossTenantReplication'];
// The other first-level booleans of the schemas that storage-property-schema.mjs names.
const storageBooleans = [...patchableStorageBooleans, 'isHnsEnabled', 'isNfsV3Enabled', 'isSftpEnabled', 'isLocalUserEnabled',
  'enableExtendedGroups', 'allowCrossTenantDelegationSas'];
// The store also reads these outside `properties`.
const topLevelStorageBooleans = ['allowBlobPublicAccess', 'enableHttpsTrafficOnly', 'supportsHttpsTrafficOnly'];

export function validateResourceInputs(resourceType, body, direct = false) {
  const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const { identity, tags, properties } = body;
  const invalid = detail => envelopedError(400, 'InvalidRequestContent', `The request content was invalid and could not be deserialized: '${detail}'.`);
  if (Array.isArray(identity)) return invalid('Cannot deserialize the current JSON array into a resource identity.');
  if (identity != null && !plain(identity)) return invalid("Error converting value to type 'ResourceIdentity'. Path 'identity'.");
  if (identity?.type != null) {
    if (typeof identity.type === 'object') return invalid(`Unexpected token ${Array.isArray(identity.type) ? 'StartArray' : 'StartObject'} when parsing enum. Path 'identity.type'.`);
    if (templateIdentityFlags(identity) === null) return invalid("Error converting value to type 'ResourceIdentityType'. Path 'identity.type'.");
  }
  if (tags != null && !plain(tags)) {
    // A direct PUT gets its recorded text from the request.
    return direct ? validateTagShape(resourceType, tags) : invalid("Error converting value to type 'TagsValidationDictionary'. Path ''.");
  }
  if (resourceType === 'Microsoft.KeyVault/vaults' && properties != null) {
    const badJson = envelopedError(400, 'BadRequest', 'Bad JSON content found in the request.');
    const invalidTenant = id => id != null && !(typeof id === 'string' && tenantGuid.test(id));
    if (!plain(properties)) return envelopedError(400, 'InvalidRequestContent', 'The properties must be an object.');
    if (invalidTenant(properties.tenantId)) return badJson;
    for (const field of ['enablePurgeProtection', 'enableSoftDelete']) {
      if (properties[field] != null && typeof properties[field] !== 'boolean') return badJson;
    }
    const policies = properties.accessPolicies;
    if (policies != null && !Array.isArray(policies)) return badJson;
    for (const [index, policy] of (policies ?? []).entries()) {
      if (policy == null) return envelopedError(400, 'BadRequest', `accessPolicies[${index}] is null or absent, but must be specified`);
      if (!plain(policy) || invalidTenant(policy.tenantId)) return badJson;
    }
  }
  if (resourceType === 'Microsoft.Storage/storageAccounts') {
    const notBoolean = source => field => source?.[field] != null && typeof source[field] !== 'boolean';
    const wrong = storageBooleans.find(notBoolean(properties)) ?? topLevelStorageBooleans.find(notBoolean(body));
    if (wrong) return envelopedError(400, 'InvalidRequestBody', `Invalid storage account property '${wrong}'. It must be true or false.`);
    if (properties?.publicNetworkAccess != null && typeof properties.publicNetworkAccess !== 'string') {
      return envelopedError(400, 'InvalidRequestBody', 'Invalid storage account publicNetworkAccess.');
    }
    const acls = properties?.networkAcls;
    if (acls == null) return null;
    const badJson = envelopedError(400, 'RequestIsNotValidJson', 'The request cannot be interpreted as valid Json.');
    if (!plain(acls) || (acls.defaultAction != null && typeof acls.defaultAction !== 'string')) return badJson;
    for (const field of ['ipRules', 'virtualNetworkRules', 'ipv6Rules', 'resourceAccessRules']) {
      const rules = acls[field];
      if (rules == null) continue;
      if (!Array.isArray(rules)) return badJson;
      if (['ipv6Rules', 'resourceAccessRules'].includes(field) && rules.includes(null)) {
        return envelopedError(400, 'InvalidValuesForRequestParameters',
          `Values for request parameters are invalid: networkAcls.${field}[*]. For more information, see - https://aka.ms/storagenetworkruleset`);
      }
      if (!rules.every(plain)) return envelopedError(400, 'BadRequest', `Each entry in networkAcls.${field} must be an object.`);
      const keys = field === 'resourceAccessRules' ? ['resourceId', 'tenantId']
        : [field === 'virtualNetworkRules' ? 'id' : 'value', 'action'];
      if (rules.some(rule => keys.some(key => rule[key] != null && typeof rule[key] !== 'string'))) return badJson;
    }
  }
  return null;
}

export function validateStorageAccountName(resourceType, providerRoute) {
  const name = providerRoute?.typePath?.split('/')?.[1] ?? '';
  return resourceType === 'Microsoft.Storage/storageAccounts' && !/^[a-z0-9]{3,24}$/.test(name) ? invalidStorageAccountName(name) : null;
}

const nameRules = [
  validateEventGridName, validateEventHubName, validateApiManagementName, validateAppServiceName, validateKeyVaultName,
  validateContainerRegistryName, validateAksName, validateCosmosName, validateRedisName, validateLogicWorkflowName,
  validateCdnName, validateWafName, validateAppConfigurationName, validateStorageChildName, validateSynapseName,
  validateDataMigrationName,
];

/** The rules of a write that read only the name and the location of a resource. The location that a resource has stays valid, also none. */
export function validateNameAndLocation(resourceType, location, providerRoute, stored) {
  const kept = stored && (location ?? undefined) === stored.location;
  if (!kept && locationValidatedResourceTypes.has(resourceType)) {
    if (!location) return locationRequired();
    if (typeof location !== 'string' || malformedLocation(location)) return invalidResourceLocation(location);
    const [namespace, ...names] = resourceType.split('/');
    // No recorded answer shows a region check of a nested type. A SQL database is the one that people give a region of its own.
    const checked = names.length === 1 || resourceType === 'Microsoft.Sql/servers/databases';
    const unavailable = checked && unavailableLocation(azureResourceType(namespace, names.join('/')), location);
    if (unavailable) return unavailable;
  }
  // An earlier version may have accepted the name of a resource that exists.
  if (stored?.id) return null;
  for (const rule of nameRules) {
    const error = rule(resourceType, providerRoute);
    if (error) return error;
  }
  return null;
}

const rolePatternLists = ['actions', 'notActions', 'dataActions', 'notDataActions'];
const rolePattern = pattern => pattern.split('*').length <= 2
  && /^(?:\*|(?:\*|[a-z][\w-]*(?:\.[\w-]+)+)(?:\/[\w.:$*-]+)+)$/i.test(pattern);

const invalidRoleValue = name => envelopedError(400, 'InvalidRequestContent', `The content of your request was not valid, and the original object could not be deserialized. The value of 'properties.${name}' has the wrong type or is too long.`);

/** The refusal of a custom role definition, or null. A role can be assigned in the local subscription and its resource groups. */
export function roleDefinitionProblem(name, body, subscriptionId) {
  if (emptyObject(body) || !body.properties) {
    return envelopedError(400, 'InvalidCreateRoleDefinitionRequest',
      `The role definition '${name}' request is not valid. The request does not contain the role definition or the role definition properties.`);
  }
  if (!parseRoleGuid(name)) return invalidRequestContent('name');
  const { permissions, assignableScopes, roleName, description, type } = body.properties;
  if (!Array.isArray(permissions)) return invalidRequestContent('permissions');
  if (assignableScopes == null || Array.isArray(assignableScopes) && !assignableScopes.length) {
    return envelopedError(400, 'MissingAssignableScopes',
      'A role definition must have at least one assignable scope and all assignable scopes must be neither null nor empty.');
  }
  if (!Array.isArray(assignableScopes)) return invalidRoleValue('assignableScopes');
  if (permissions.length > 128) return invalidRoleValue('permissions');
  const text = (value, length) => typeof value === 'string' && value.length <= length;
  const lists = permissions.flatMap(block => rolePatternLists.map(list => (block === null || typeof block !== 'object' || Array.isArray(block) ? null : block[list] === undefined ? [] : block[list])));
  const misfit = Object.entries({ roleName: text(roleName, 512), description: text(description ?? '', 2048), type: text(type ?? '', 64),
    assignableScopes: assignableScopes.length <= 2000 && assignableScopes.every(scope => text(scope, 256)),
    permissions: lists.every(list => Array.isArray(list) && list.length <= 2000 && list.every(pattern => text(pattern, wildcardLimits.length))) }).find(([, fits]) => !fits);
  if (misfit) return invalidRoleValue(misfit[0]);
  const refused = message => envelopedError(501, 'GlobalStackRoleNotSupported', message);
  if (!isNonEmptyString(roleName)
    || (type && type !== 'CustomRole')) {
    return refused('A custom role needs a role name and its type is CustomRole.');
  }
  if (assignableScopes.some(scope => /^\/subscriptions\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/resourceGroups\/[\p{L}\p{N}._()-]{1,90})?$/iu.exec(scope)?.[1].toLowerCase() !== subscriptionId.toLowerCase())) {
    return refused(`The assignable scopes of a custom role must be the subscription '${subscriptionId}' or resource groups in it, without a wildcard.`);
  }
  if (permissions.some(block => Object.keys(block).some(key => !rolePatternLists.includes(key))) || !lists.flat().every(rolePattern)) {
    return refused(`The permissions of a custom role must be lists of ${rolePatternLists.join(', ')} only. Each is '*' or a provider and an operation, such as Microsoft.Storage/storageAccounts/read, with at most one wildcard.`);
  }
  return isBuiltinRole(name.toLowerCase()) ? envelopedError(409, 'RoleDefinitionAlreadyExists', 'Role definition ID in use.') : null;
}

export function capturedProviderValidation({ isDeferred, store, stored, apiVersion, parentSpaces, siblings, postgres = null, missingStorage = false, method, resourceType, body = {}, providerRoute = null, referencesExistingServerFarm = false, serverFarm = null }) {
  if (method === 'PUT' && resourceType === 'Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies' && body.properties === null) {
    return envelopedError(400, 'ApplicationGatewayFirewallManagedRuleSetsNoValidPrimaryRuleSetsAttached', `Firewall policy ${resourcePath(providerRoute, resourceType)} does not have any valid Primary Rule Set attached to it.`);
  }
  if (method === 'PUT' && resourceType === 'Microsoft.EventGrid/topics' && body.properties?.inputSchema !== undefined
    && !['EventGridSchema', 'CustomEventSchema', 'CloudEventSchemaV1_0'].includes(body.properties.inputSchema)) {
    return envelopedError(400, 'InvalidRequest', 'The inputSchema value is invalid.');
  }
  if (method === 'PUT' && resourceType === 'Microsoft.Network/applicationGateways' && body.properties === null) {
    return envelopedError(400, 'InvalidRequestFormat', 'Cannot parse the request.');
  }
  if (method === 'PUT' && !store && resourceType.startsWith('Microsoft.Insights/privateLinkScopes')) {
    const error = validateMonitorEnvelope(resourceType, body, isDeferred);
    if (error) return error;
  }
  if (method === 'PUT' && resourceType === 'Microsoft.Insights/privateLinkScopes') {
    if (body.location == null) return locationRequired();
    const settings = body.properties?.accessModeSettings;
    if (isDeferred?.(body.properties) || isDeferred?.(settings)) return null;
    if (settings == null && typeof apiVersion === 'string' && apiVersion.toLowerCase() === '2019-10-17-preview') return null;
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return monitorError(400, 'BadRequest', "Value cannot be null.\r\nParameter name: properties.accessModeSettings must be specified. For example, a valid value for properties.accessModeSettings would be: {'queryAccessMode':'Open', 'ingestionAccessMode':'PrivateOnly'}", 'System.ArgumentNullException');
    }
    const modes = ['queryAccessMode', 'ingestionAccessMode'];
    const validMode = value => isDeferred?.(value) || ['Open', 'PrivateOnly'].includes(value);
    for (const field of modes) {
      if (!validMode(settings[field])) return monitorError(400, 'BadRequest',
        `properties.accessModeSettings.${field} is invalid, allowed values are: Open, PrivateOnly`, 'System.ArgumentException');
    }
    const { exclusions } = settings;
    if (exclusions != null && typeof exclusions !== 'string') {
      if (!Array.isArray(exclusions)) return envelopedError(400, 'BadRequest', 'exclusions must be an array.');
      if (exclusions.length) return envelopedError(501, 'GlobalStackRouteNotImplemented', 'Access mode exclusions of a private link scope are not implemented locally.');
    }
    return null;
  }
  if (method === 'PUT' && resourceType === 'Microsoft.Insights/privateLinkScopes/scopedResources') {
    const id = body.properties?.linkedResourceId;
    if (isDeferred?.(body.properties) || isDeferred?.(id)) return null;
    if (id == null) return monitorError(400, 'BadRequest', 'Value cannot be null.\r\nParameter name: linkedResourceId', 'System.ArgumentNullException');
    if (typeof id !== 'string' || !/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/[^/]+\/[^/]+\/[^/]+$/i.test(id)) {
      return envelopedError(400, 'LinkedInvalidPropertyId', typeof id !== 'string' ? 'properties.linkedResourceId must be a string.'
        : `The value of 'properties.linkedResourceId' is invalid. Expect fully qualified resource Id that start with '/subscriptions/{subscriptionId}' or '/providers/{resourceProviderNamespace}/'.`);
    }
    if (!/\/providers\/(Microsoft\.OperationalInsights\/workspaces|Microsoft\.Insights\/components)\/[^/]+$/i.test(id)) {
      return monitorError(400, 'BadRequest', 'Linked resource type is not supported. Check that the linked resource id is properly formatted.');
    }
    if (!store) return null;
    const key = id.toLowerCase();
    if (!store.resources.has(key)) return monitorError(412, 'PreconditionFailed', `Linked resource not found, correlation ID: ${randomUUID()}`);
    const current = resourcePath(providerRoute).toLowerCase();
    if (store.resources.linkedTo(current.slice(0, current.lastIndexOf('/'))).some(link => link.id.toLowerCase() !== current && link.properties.linkedResourceId.toLowerCase() === key)) {
      return monitorError(409, 'Conflict', 'Scoped resource with same linked resource id already exists in this private link scope');
    }
    return null;
  }
  if (method === 'PUT' && zonalNetworkTypes.has(resourceType) && body.zones != null && !isDeferred?.(body.zones)
    && (!Array.isArray(body.zones) || body.zones.some(zone => typeof zone !== 'string'))) {
    return envelopedError(400, 'InvalidRequestFormat', 'zones must be an array of strings.');
  }
  // Deserialize the request envelope before checking service-specific properties.
  const tagError = method === 'PUT' && validateTagShape(resourceType, body?.tags);
  if (tagError) return tagError;
  if (resourceType === 'Microsoft.Insights/diagnosticSettings') {
    if (method === 'PUT' && (!body?.properties || emptyObject(body))) {
      return topLevelError(400, 'BadRequest', "Missing 'properties'");
    }
    const { workspaceId, logs, metrics } = body.properties ?? {};
    const entries = value => value == null || (Array.isArray(value) && value.every(item => item && typeof item === 'object' && !Array.isArray(item)));
    if (method === 'PUT' && (!entries(logs) || !entries(metrics) || (workspaceId != null && typeof workspaceId !== 'string'))) {
      return envelopedError(400, 'UnsupportedRequestContent', 'Request content is not well formed or supported.');
    }
    return null;
  }

  if (method === 'DELETE' && ['Microsoft.KeyVault/vaults/keys', 'Microsoft.KeyVault/vaults/secrets'].includes(resourceType)) {
    return envelopedError(405, 'DeleteNotSupported', 'The resource type does not support delete operation.');
  }

  if (method === 'GET' && resourceType === 'Microsoft.Authorization/roleDefinitions') {
    return envelopedError(404, 'RoleDefinitionDoesNotExist', `The specified role definition with ID '${providerRoute.typePath.split('/').at(-1)}' does not exist.`);
  }

  if (method !== 'PUT') return null;

  if (resourceType === 'Microsoft.Storage/storageAccounts/managementPolicies') {
    const rules = body.properties?.policy?.rules;
    if (!Array.isArray(rules) || rules.some(rule => typeof rule?.name !== 'string' || !rule.name.trim())) {
      return envelopedError(400, 'InvalidRequestPropertyValue', 'policy.rules must be an array of objects with a name.');
    }
  }

  const storageSettingsError = validateStorageServiceSettings(resourceType, body.properties);
  if (storageSettingsError) return storageSettingsError;

  if (resourceType === 'Microsoft.Storage/storageAccounts/blobServices'
    && body.properties?.isVersioningEnabled !== undefined && typeof body.properties.isVersioningEnabled !== 'boolean') {
    return invalidRequestContent('properties.isVersioningEnabled must be a boolean');
  }

  if (/^Microsoft\.EventGrid\/(systemTopics\/)?eventSubscriptions$/i.test(resourceType)) {
    const destinations = [body.properties?.destination, body.destination, body.properties?.deliveryWithResourceIdentity?.destination];
    if (destinations.some(destination => Object.keys(destination ?? {}).some(key => key.toLowerCase() === 'endpointurl'))) {
      return envelopedError(400, 'InvalidRequest', 'Place the webhook address inside destination.properties.');
    }
    if (resourceType === 'Microsoft.EventGrid/systemTopics/eventSubscriptions') return null;
    const destination = destinations.find(item => item != null);
    if (!destination || typeof destination !== 'object') {
      return envelopedError(400, 'InvalidRequest', body.properties == null
        ? 'Invalid event subscription request: The properties filed is invalid as it should be specified and cannot be null or one of its sub-fields is missing.'
        : "Event Subscription must specify either destination or deliveryWithResourceIdentity's destination during create/update.");
    }
    if (!isNonEmptyString(destination.endpointType)) {
      return envelopedError(400, 'InvalidRequest', 'Event Grid event subscriptions require destination.endpointType.');
    }
    const endpointUrl = destination.properties?.endpointUrl ?? destination.properties?.endpointBaseUrl;
    if (String(destination.endpointType) === 'WebHook' && !isNonEmptyString(endpointUrl)) {
      return envelopedError(400, 'InvalidRequest', 'Webhook event subscriptions require destination.properties.endpointUrl.');
    }
    return null;
  }

  if (resourceType === 'Microsoft.Authorization/roleAssignments') {
    if (emptyObject(body) || !body.properties) {
      return envelopedError(400, 'MalformedRoleAssignmentRequest', 'PASRP RoleAssignment request is malformed');
    }
    if (body.properties.principalId === '') {
      return envelopedError(400, 'InvalidPrincipalId', 'A valid principal ID must be provided for role assignment.');
    }
    if (body.properties.roleDefinitionId === '') {
      return envelopedError(400, 'BadRequestFormat', 'The request was incorrectly formatted.');
    }
    if (!isNonEmptyString(body.properties.principalId)) {
      return invalidRequestContent('principalId');
    }
    if (!isNonEmptyString(body.properties.roleDefinitionId)) {
      return invalidRequestContent('roleDefinitionId');
    }
    const misfit = Object.entries({ condition: 8192, conditionVersion: 64 }).find(([name, limit]) =>
      typeof (body.properties[name] ?? '') !== 'string' || body.properties[name]?.length > limit)?.[0];
    if (misfit) return envelopedError(400, 'InvalidRequestContent', `The content of your request was not valid, and the original object could not be deserialized. The value of 'properties.${misfit}' is no string.`);
    const scoped = body.properties.roleDefinitionId.match(/^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Authorization\/roleDefinitions\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i);
    if (scoped) {
      return envelopedError(400, 'RoleDefinitionDoesNotExist',
        `The specified role definition with ID '${scoped[1].replaceAll('-', '')}' does not exist.`);
    }
    const parts = /^\/subscriptions\/([^/]+)\/providers\/Microsoft\.Authorization\/roleDefinitions\/([^/]+)$/i.exec(body.properties.roleDefinitionId);
    const role = parts && parseRoleGuid(parts[1]) && parseRoleGuid(parts[2]);
    const builtin = role && isBuiltinRole(role);
    if (builtin || (role && customRoleAtScope(store, body.properties.roleDefinitionId, body.properties.scope))) {
      if (!builtin && body.properties.condition != null) {
        return envelopedError(501, 'GlobalStackRoleNotSupported', 'Custom role assignments do not support conditions.');
      }
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(body.properties.principalId)) return invalidRequestContent('principalId');
      return null;
    }
    if (role) {
      return envelopedError(501, 'GlobalStackRoleNotSupported',
        `Role definition '${role}' is not supported by the local authorization runtime.`);
    }
    return invalidRequestContent('roleDefinitionId');
  }

  if (resourceType === 'Microsoft.Authorization/roleDefinitions') {
    return roleDefinitionProblem(providerRoute?.typePath.split('/').at(-1), body, providerRoute?.subscriptionId);
  }

  const envelopeError = validateNameAndLocation(resourceType, body.location, providerRoute, stored);
  if (envelopeError) return envelopeError;

  const apiManagementPayloadValidation = validateApiManagementPayload(resourceType, body);
  if (apiManagementPayloadValidation) return apiManagementPayloadValidation;

  const containerRegistryPayloadValidation = validateContainerRegistryPayload(resourceType, body, isDeferred);
  if (containerRegistryPayloadValidation) return containerRegistryPayloadValidation;

  const aksPayloadValidation = validateAksPayload(resourceType, body);
  if (aksPayloadValidation) return aksPayloadValidation;

  const functionAppPayloadValidation = validateFunctionAppPayload(resourceType, body, { referencesExistingServerFarm, serverFarm, providerRoute, isDeferred });
  if (functionAppPayloadValidation) return functionAppPayloadValidation;

  const keyVaultPayloadValidation = validateKeyVaultPayload(resourceType, body, isDeferred);
  if (keyVaultPayloadValidation) return keyVaultPayloadValidation;

  const monitorMetricsPayloadValidation = validateMonitorMetricsPayload(resourceType, body, apiVersion);
  if (monitorMetricsPayloadValidation) return monitorMetricsPayloadValidation;

  const virtualNetworkPayloadValidation = validateVirtualNetworkPayload(resourceType, body, providerRoute, parentSpaces, siblings, store);
  if (virtualNetworkPayloadValidation) return virtualNetworkPayloadValidation;

  const dnsPayloadValidation = validateDnsPayload(resourceType, body, providerRoute, apiVersion);
  if (dnsPayloadValidation) return dnsPayloadValidation;

  const natValidation = validateNatGatewayPayload(resourceType, body, providerRoute);
  if (natValidation) return natValidation;

  const publicIpPayloadValidation = validatePublicIpPayload(resourceType, body, providerRoute);
  if (publicIpPayloadValidation) return publicIpPayloadValidation;

  const applicationGatewayPayloadValidation = validateApplicationGatewayPayload(resourceType, body);
  if (applicationGatewayPayloadValidation) return applicationGatewayPayloadValidation;

  const loadBalancerPayloadValidation = validateLoadBalancerPayload(resourceType, body, providerRoute);
  if (loadBalancerPayloadValidation) return loadBalancerPayloadValidation;

  const postgresqlPayloadValidation = validatePostgresqlPayload(resourceType, body, providerRoute, postgres, missingStorage, stored);
  if (postgresqlPayloadValidation) return postgresqlPayloadValidation;

  const mysqlPayloadValidation = validateMysqlPayload(resourceType, body, providerRoute, stored);
  if (mysqlPayloadValidation) return mysqlPayloadValidation;

  const serviceBusPayloadValidation = validateServiceBusPayload(resourceType, body, isDeferred);
  if (serviceBusPayloadValidation) return serviceBusPayloadValidation;

  const cosmosPayloadValidation = validateCosmosPayload(resourceType, body, providerRoute);
  if (cosmosPayloadValidation) return cosmosPayloadValidation;

  const redisPayloadValidation = validateRedisPayload(resourceType, body);
  if (redisPayloadValidation) return redisPayloadValidation;

  const logicWorkflowPayloadValidation = validateLogicWorkflowPayload(resourceType, body);
  if (logicWorkflowPayloadValidation) return logicWorkflowPayloadValidation;

  const cdnPayloadValidation = validateCdnPayload(resourceType, body);
  if (cdnPayloadValidation) return cdnPayloadValidation;

  const wafPayloadValidation = validateWafPayload(resourceType, body);
  if (wafPayloadValidation) return wafPayloadValidation;

  const appConfigurationPayloadValidation = validateAppConfigurationPayload(resourceType, body);
  if (appConfigurationPayloadValidation) return appConfigurationPayloadValidation;

  const eventHubPayloadValidation = validateEventHubPayload(resourceType, body);
  if (eventHubPayloadValidation) return eventHubPayloadValidation;

  const azureFilesPayloadValidation = validateAzureFilesPayload(resourceType, body, isDeferred);
  if (azureFilesPayloadValidation) return azureFilesPayloadValidation;

  const activityLogAuditPayloadValidation = validateActivityLogAuditPayload(resourceType, body);
  if (activityLogAuditPayloadValidation) return activityLogAuditPayloadValidation;

  const synapsePayloadValidation = validateSynapsePayload(resourceType, body);
  if (synapsePayloadValidation) return synapsePayloadValidation;

  const dataMigrationPayloadValidation = validateDataMigrationPayload(resourceType, body);
  if (dataMigrationPayloadValidation) return dataMigrationPayloadValidation;

  if (resourceType === 'Microsoft.App/containerApps' && body.properties === null) {
    return envelopedError(400, 'ContainerAppInvalidRequest',
      `Invalid request body for container app '${providerRoute?.typePath.split('/').at(-1)}'. Must contain 'properties'.`);
  }
  if (resourceType === 'Microsoft.App/containerApps' && !body.properties?.template?.containers?.length) {
    return envelopedError(
      400,
      'ContainerAppCreateMustContainContainer',
      `Error creating container app '${providerRoute?.typePath.split('/').at(-1)}'. Must specify atleast one container to create a container app.`,
    );
  }

  if (resourceType === 'Microsoft.App/containerApps' && !body.properties?.managedEnvironmentId && !body.properties?.environmentId) {
    return envelopedError(
      400,
      'ContainerAppMustContainOneEnv',
      'Please use environmentId to specify hosted environment.',
    );
  }

  if (resourceType === 'Microsoft.App/containerApps') {
    const scale = body.properties?.template?.scale;
    if (scale?.minReplicas !== undefined && (!Number.isInteger(scale.minReplicas) || scale.minReplicas < 0)) {
      return envelopedError(400, 'InvalidParameterValue', 'Container App scale.minReplicas must be a non-negative integer.');
    }
    if (scale?.maxReplicas !== undefined && (!Number.isInteger(scale.maxReplicas) || scale.maxReplicas < 1)) {
      return envelopedError(400, 'InvalidParameterValue', 'Container App scale.maxReplicas must be a positive integer.');
    }
    if (Number.isInteger(scale?.minReplicas) && Number.isInteger(scale?.maxReplicas) && scale.minReplicas > scale.maxReplicas) {
      return envelopedError(400, 'InvalidParameterValue', 'Container App scale.minReplicas cannot exceed scale.maxReplicas.');
    }
  }

  if (
    resourceType === 'Microsoft.Storage/storageAccounts'
    && body.sku?.name
    && !storageAccountSkuNames.has(body.sku.name)
  ) {
    return envelopedError(
      400,
      'InvalidAccountType',
      `AccountType ${body.sku.name} is invalid. For more information, see - https://aka.ms/storageaccountskus`,
    );
  }

  // Not captured from Azure: the code and wording are an approximation of its answer to an unknown account kind.
  if (resourceType === 'Microsoft.Storage/storageAccounts' && body.kind !== undefined && body.kind !== null && !storageAccountKinds.has(String(body.kind).toLowerCase())) {
    return envelopedError(400, 'InvalidValuesForRequestParameters', 'Values for request parameters are invalid: kind.');
  }

  const accountNameError = validateStorageAccountName(resourceType, providerRoute);
  if (accountNameError) return accountNameError;

  if (['Microsoft.EventHub/namespaces', 'Microsoft.ServiceBus/namespaces'].includes(resourceType)) {
    const skuError = validateNamespaceSku(resourceType, body, stored);
    if (skuError) return skuError;
  }

  if (resourceType.startsWith('Microsoft.ServiceBus/')) {
    const serviceBusNameValidation = validateServiceBusName(resourceType, providerRoute);
    if (serviceBusNameValidation) return serviceBusNameValidation;
  }

  return validateDocumentedValues(resourceType, body, stored);
}

export function capturedPutMissingParent(resourceType, parent) {
  const code = putMissingParentResourceTypes.get(resourceType);
  if (!code) return null;
  if (resourceType === 'Microsoft.Network/virtualNetworks/subnets' && parent) {
    return { status: 404, body: { error: { code,
      message: `The Resource '${parent.providerNamespace}/${parent.typePath}' under resource group '${parent.resourceGroupName}' was not found.` } } };
  }
  return envelopedError(404, code, `The parent resource for ${resourceType} was not found.`);
}

export function acceptsDeleteMissing(resourceType) {
  return acceptedDeleteNotFoundResourceTypes.has(resourceType);
}

export function storageAccountNotProvisioned() {
  return envelopedError(409, 'StorageAccountIsNotProvisioned', "The storage account provisioning state must be 'Succeeded' before executing the operation.");
}

// Captured from a new StorageV2 account in Azure on 2026-12-09 (API version 2025-08-01).
const storageServiceDefaults = {
  'Microsoft.Storage/storageAccounts/blobServices': {
    sku: true,
    properties: { cors: { corsRules: [] }, deleteRetentionPolicy: { allowPermanentDelete: false, enabled: false }, staticWebsite: { enabled: false } },
  },
  'Microsoft.Storage/storageAccounts/fileServices': {
    sku: true,
    properties: { cors: { corsRules: [] }, protocolSettings: { smb: {} }, shareDeleteRetentionPolicy: { days: 7, enabled: true } },
  },
  'Microsoft.Storage/storageAccounts/queueServices': {
    properties: { cors: { corsRules: [] }, logging: { delete: false, read: false, retentionPolicy: { enabled: false }, version: '1.0', write: false } },
  },
  'Microsoft.Storage/storageAccounts/tableServices': { properties: { cors: { corsRules: [] } } },
};

// The default service already exists with the account. Its PUT response reports
// the submitted settings, while subsequent reads include defaults and earlier writes.
export function storageServiceUpdate(resourceType, route, properties, store) {
  const defaults = storageServiceDefaults[resourceType];
  if (!defaults || !route.typePath.toLowerCase().endsWith('/default')) return null;
  const previous = store.getResource(route)?.properties;
  const settings = { ...structuredClone(defaults.properties), ...previous, ...properties };
  if (defaults.properties.deleteRetentionPolicy && properties?.deleteRetentionPolicy) {
    settings.deleteRetentionPolicy = { allowPermanentDelete: false, ...properties.deleteRetentionPolicy };
  }
  if (defaults.properties.shareDeleteRetentionPolicy && properties?.shareDeleteRetentionPolicy?.enabled === false) {
    settings.shareDeleteRetentionPolicy = { ...properties.shareDeleteRetentionPolicy, days: 0 };
  }
  return settings;
}

/** The `default` service of an account whose service properties were never written, or null. */
export function defaultStorageService(resourceType, account, serviceName) {
  const defaults = storageServiceDefaults[resourceType];
  if (!defaults || !account || serviceName !== 'default') return null;
  return {
    ...(defaults.sku ? { sku: account.sku } : {}),
    id: `${account.id}/${resourceType.split('/').at(-1)}/default`,
    name: 'default',
    type: resourceType,
    properties: structuredClone(defaults.properties),
  };
}

// Only called for an absent child of a provisioned account. Azure differentiates
// invalid names from idempotent deletes, with a separate contract for tables.
export function missingStorageDelete(resourceType, providerRoute) {
  if (resourceType === 'Microsoft.Storage/storageAccounts/tableServices/tables') return storagePostDeleteNotFound(resourceType);
  const invalid = validateStorageChildName(resourceType, providerRoute, 'DELETE');
  if (invalid) return invalid;
  if (resourceType === 'Microsoft.Storage/storageAccounts/fileServices/shares') return { status: 200 };
  return null;
}

export function storagePostDeleteNotFound(resourceType) {
  if (resourceType === 'Microsoft.Storage/storageAccounts/blobServices/containers') {
    return envelopedError(404, 'ContainerNotFound', 'The specified container does not exist.');
  }
  if (resourceType === 'Microsoft.Storage/storageAccounts/queueServices/queues') {
    return envelopedError(404, 'QueueNotFound', 'The specified queue does not exist.');
  }
  if (resourceType === 'Microsoft.Storage/storageAccounts/fileServices/shares') {
    return envelopedError(404, 'ShareNotFound', 'The specified share does not exist.');
  }
  if (resourceType === 'Microsoft.Storage/storageAccounts/tableServices/tables') {
    return envelopedError(404, 'ResourceNotFound', 'The Resource was not found.');
  }
  return null;
}
