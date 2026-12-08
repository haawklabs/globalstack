const senderRoles = new Set(['c6a89b2d-59bc-44d0-9896-0f6e12d7b80a', '974c5e8b-45b9-4653-ba55-5f855dd0fb88']);
const eventHubSenderRoles = new Set(['2b629674-e913-4c01-ae53-ef4638d8f975', 'f526a384-b230-433a-b45c-95f59c4a2dec']);
const blobContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe';
const lower = value => String(value ?? '').toLowerCase();
const error = (status, code, message) => ({ status, body: { error: { code, message } } });
export const storedResource = (store, id) => store.resources.get(lower(id));

// Names from GET /providers/Microsoft.EventGrid/topicTypes. Azure matches topicType case-insensitively
// and stores it as sent.
export const azureSystemTopicTypes = new Set([
  'Microsoft.Eventhub.Namespaces', 'Microsoft.Storage.StorageAccounts', 'Microsoft.Resources.Subscriptions',
  'Microsoft.Resources.ResourceGroups', 'Microsoft.Devices.IoTHubs', 'Microsoft.EventGrid.Topics', 'Microsoft.ServiceBus.Namespaces',
  'Microsoft.ContainerRegistry.Registries', 'Microsoft.Media.MediaServices', 'Microsoft.Maps.Accounts', 'Microsoft.EventGrid.Domains',
  'Microsoft.AppConfiguration.ConfigurationStores', 'Microsoft.KeyVault.vaults', 'Microsoft.Web.Sites', 'Microsoft.Web.ServerFarms',
  'Microsoft.SignalRService.SignalR', 'Microsoft.MachineLearningServices.Workspaces', 'Microsoft.Cache.Redis',
  'Microsoft.Communication.CommunicationServices', 'Microsoft.PolicyInsights.PolicyStates', 'Microsoft.AgFoodPlatform.FarmBeats',
  'Microsoft.ContainerService.ManagedClusters', 'Microsoft.ApiManagement.Service', 'Microsoft.HealthcareApis.Workspaces',
  'Microsoft.ResourceNotifications.Resources', 'Microsoft.ResourceNotifications.HealthResources', 'Microsoft.DataBox.Jobs',
  'Microsoft.EventGrid.Namespaces', 'Microsoft.Maintenance.MaintenanceConfigurations', 'Microsoft.ApiCenter.Services',
  'Microsoft.ResourceNotifications.ContainerServiceEventResources', 'Microsoft.Edge.Contexts', 'Microsoft.ResourceNotifications.AKSResources',
].map(lower));
export const emulatedSystemTopicTypes = new Set(['Microsoft.Resources.ResourceGroups', 'Microsoft.Storage.StorageAccounts',
  'Microsoft.EventGrid.Topics', 'Microsoft.KeyVault.Vaults', 'Microsoft.ContainerRegistry.Registries', 'Microsoft.Eventhub.Namespaces'].map(lower));
const storageTopicType = 'microsoft.storage.storageaccounts', eventHubTopicType = 'microsoft.eventhub.namespaces';
const sourceFormats = {
  [storageTopicType]: /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.Storage\/storageAccounts\/[^/]+$/i,
  [eventHubTopicType]: /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.EventHub\/namespaces\/[^/]+$/i,
};
// Captured defaults; includedEventTypes is all the topic type can emit.
const defaultEventTypes = {
  [storageTopicType]: ['Microsoft.Storage.BlobCreated', 'Microsoft.Storage.BlobDeleted'],
  [eventHubTopicType]: ['Microsoft.EventHub.CaptureFileCreated'],
};
const eventHubIdPattern = /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.EventHub\/namespaces\/([^/]+)\/eventhubs\/([^/]+)$/i;

export function eventHubDestination(resourceId) {
  const match = eventHubIdPattern.exec(String(resourceId ?? ''));
  return match ? { namespaceName: match[1], eventHubName: match[2] } : null;
}

export function validateSystemTopic(store, topicId, body) {
  const { source, topicType } = body.properties ?? {};
  const format = sourceFormats[lower(topicType)];
  if (!format) return null;
  if (!format.test(source)) return error(400, 'InvalidRequest', `Source ${source} format is invalid. Source format can be found in topic type properties.`);
  if (lower(topicType) !== eventHubTopicType) return null;
  if (storedResource(store, source)?.type !== 'Microsoft.EventHub/namespaces') return error(400, 'InvalidRequest', `Couldn't verify the source resource ${source}.`);
  const other = [...store.resources.values()].find(resource => resource.type === 'Microsoft.EventGrid/systemTopics'
    && lower(resource.id) !== lower(topicId) && lower(resource.properties?.source) === lower(source));
  if (other) return error(400, 'InvalidRequest', `There is an existing tracked system topic ${other.id} for the given source ${source}. Only one system topic is allowed per source.`);
  return null;
}

export function systemTopicSubscriptionDefaults(store, subscriptionId, properties) {
  const topic = storedResource(store, subscriptionId.slice(0, lower(subscriptionId).lastIndexOf('/eventsubscriptions/')));
  const eventTypes = defaultEventTypes[lower(topic?.properties?.topicType)];
  if (!eventTypes) return {};
  return { topic: topic.id, eventDeliverySchema: properties.eventDeliverySchema ?? 'EventGridSchema',
    filter: { subjectBeginsWith: '', subjectEndsWith: '', ...properties.filter, includedEventTypes: properties.filter?.includedEventTypes ?? eventTypes },
    retryPolicy: { maxDeliveryAttempts: 30, eventTimeToLiveInMinutes: 1440, ...properties.retryPolicy } };
}

export function eventHubSenderAuthorized(store, principal, eventHubId) {
  if (!principal || !eventHubId) return false;
  const target = lower(eventHubId);
  return [...store.resources.values()].some(resource => {
    if (lower(resource.type) !== 'microsoft.authorization/roleassignments') return false;
    const properties = resource.properties ?? {};
    const scope = lower(properties.scope);
    return scope && (target === scope || target.startsWith(`${scope}/`))
      && lower(properties.principalId) === lower(principal)
      && !properties.condition && eventHubSenderRoles.has(lower(properties.roleDefinitionId).split('/').at(-1));
  });
}

export function queueSenderAuthorized(store, principal, destinationId) {
  if (!principal || !destinationId) return false;
  const target = lower(destinationId);
  return [...store.resources.values()].some(resource => {
    if (lower(resource.type) !== 'microsoft.authorization/roleassignments') return false;
    const properties = resource.properties ?? {};
    const scope = lower(properties.scope);
    return scope && (target === scope || target.startsWith(`${scope}/`))
      && lower(properties.principalId) === lower(principal)
      && !properties.condition && senderRoles.has(lower(properties.roleDefinitionId).split('/').at(-1));
  });
}

export function blobDeadLetterAuthorized(store, principal, containerId) {
  if (!principal || !containerId) return false;
  const target = lower(containerId);
  return [...store.resources.values()].some(resource => {
    if (lower(resource.type) !== 'microsoft.authorization/roleassignments') return false;
    const properties = resource.properties ?? {};
    const scope = lower(properties.scope);
    return scope && (target === scope || target.startsWith(`${scope}/`))
      && lower(properties.principalId) === lower(principal)
      && !properties.condition && lower(properties.roleDefinitionId).split('/').at(-1) === blobContributor;
  });
}

export function systemTopicDeadLetter(store, topic, properties) {
  const config = properties?.deadLetterWithResourceIdentity;
  const destination = config?.deadLetterDestination;
  const account = storedResource(store, destination?.properties?.resourceId);
  const containerId = account && typeof destination?.properties?.blobContainerName === 'string'
    ? `${account.id}/blobServices/default/containers/${destination.properties.blobContainerName}` : null;
  return { config, destination, account, containerId, container: storedResource(store, containerId), principal: topic?.identity?.principalId };
}

export function systemTopicDestination(store, topic, properties) {
  const delivery = properties?.deliveryWithResourceIdentity;
  const destination = delivery?.destination;
  const account = storedResource(store, destination?.properties?.resourceId);
  const queueId = account ? `${account.id}/queueServices/default/queues/${destination?.properties?.queueName}` : null;
  return { delivery, destination, account, queueId, queue: storedResource(store, queueId), principal: topic?.identity?.principalId };
}

export function validateStorageSystemSubscription(store, providerRoute, body, functionsRouter) {
  const topicId = `/subscriptions/${providerRoute.subscriptionId}/resourceGroups/${providerRoute.resourceGroupName}/providers/Microsoft.EventGrid/${providerRoute.typePath.split('/').slice(0, 2).join('/')}`;
  const topic = storedResource(store, topicId);
  if (!topic) return error(404, 'ResourceNotFound', 'The system topic does not exist.');
  const properties = body.properties ?? {};
  const unsupported = message => error(501, 'GlobalStackEventDeliveryNotImplemented', message);
  if (!defaultEventTypes[lower(topic.properties?.topicType)]) return unsupported('Only Storage and Event Hubs system topic subscriptions are implemented.');
  if (properties.eventDeliverySchema && properties.eventDeliverySchema !== 'EventGridSchema') return unsupported('Only EventGridSchema delivery is implemented.');
  if (properties.deadLetterDestination || properties.expirationTimeUtc) return unsupported('Non-identity dead-letter destinations and expiring subscriptions are not implemented.');
  if (properties.deadLetterWithResourceIdentity) {
    const { config, destination, account, container } = systemTopicDeadLetter(store, topic, properties);
    if (config.identity?.type !== 'SystemAssigned' || destination?.endpointType !== 'StorageBlob') {
      return unsupported('Only system-assigned identity dead lettering to Storage Blob is implemented.');
    }
    if (!topic.identity?.principalId || !account || account.type !== 'Microsoft.Storage/storageAccounts' || !container) {
      return error(400, 'InvalidRequest', 'The dead-letter Storage account, container or system topic identity does not exist.');
    }
  }
  const filter = properties.filter ?? {};
  if (Object.keys(filter).some(key => !['includedEventTypes', 'subjectBeginsWith', 'subjectEndsWith', 'isSubjectCaseSensitive'].includes(key))) return unsupported('Only event type and subject prefix/suffix filters are implemented.');
  if (filter.includedEventTypes !== undefined && (!Array.isArray(filter.includedEventTypes) || !filter.includedEventTypes.every(type => typeof type === 'string'))) return error(400, 'InvalidRequest', 'includedEventTypes must be a string array.');
  if (['subjectBeginsWith', 'subjectEndsWith'].some(key => filter[key] !== undefined && typeof filter[key] !== 'string')
    || filter.isSubjectCaseSensitive !== undefined && typeof filter.isSubjectCaseSensitive !== 'boolean') return error(400, 'InvalidRequest', 'Invalid subject filter.');
  const policy = properties.retryPolicy ?? {};
  if (policy.maxDeliveryAttempts !== undefined && (!Number.isInteger(policy.maxDeliveryAttempts) || policy.maxDeliveryAttempts < 1 || policy.maxDeliveryAttempts > 30)
    || policy.eventTimeToLiveInMinutes !== undefined && (!Number.isInteger(policy.eventTimeToLiveInMinutes) || policy.eventTimeToLiveInMinutes < 1 || policy.eventTimeToLiveInMinutes > 1440)) return error(400, 'InvalidRequest', 'Invalid event retry policy.');
  if (properties.destination?.endpointType === 'AzureFunction') {
    if (properties.deliveryWithResourceIdentity) return unsupported('Identity-based Azure Function delivery is not implemented.');
    const destination = properties.destination.properties ?? {};
    if (Object.keys(destination).some(key => key !== 'resourceId')) return unsupported('Azure Function batching options are not implemented.');
    const functionId = destination.resourceId;
    const match = typeof functionId === 'string' && /^(.*\/providers\/Microsoft\.Web\/sites\/[^/]+)\/functions\/[^/]+$/i.exec(functionId);
    const fn = match && storedResource(store, functionId), site = match && storedResource(store, match[1]);
    if (!site) {
      return error(400, 'InvalidRequest', 'The destination must be an existing Event Grid function.');
    }
    if (!functionsRouter?.hasNativeWorker(site.id)) return unsupported('The destination function needs a configured native worker.');
    if (!functionsRouter.hasNativeEventGridFunction(functionId)
      || (fn && !fn.properties?.config?.bindings?.some(binding => lower(binding.type) === 'eventgridtrigger'))) {
      return error(400, 'InvalidRequest', 'The destination must be an existing Event Grid function.');
    }
    return null;
  }
  const eventHub = properties.destination?.endpointType === 'EventHub' ? properties.destination
    : properties.deliveryWithResourceIdentity?.destination?.endpointType === 'EventHub' ? properties.deliveryWithResourceIdentity.destination : null;
  if (eventHub) {
    const unknown = Object.keys(eventHub.properties ?? {}).find(key => key !== 'resourceId');
    if (unknown) return unsupported(`Event Hub destination property ${unknown} is not implemented.`);
    const resourceId = eventHub.properties?.resourceId;
    if (!eventHubDestination(resourceId) || storedResource(store, resourceId)?.type !== 'Microsoft.EventHub/namespaces/eventhubs') {
      return error(400, 'Endpoint validation', `Destination endpoint not found. Resource details: resourceId: ${resourceId}. Resource should pre-exist before attempting this operation.`);
    }
    if (!properties.deliveryWithResourceIdentity) return null;
    if (properties.deliveryWithResourceIdentity.identity?.type !== 'SystemAssigned') return unsupported('Only system-assigned identity delivery to Event Hub is implemented.');
    if (!eventHubSenderAuthorized(store, topic.identity?.principalId, resourceId)) {
      return error(409, 'Managed Identity Authorization Error', 'Managed identity for event subscription does not have authorization to deliver to the endpoint.');
    }
    return unsupported('Identity-based delivery to Event Hub has no successful Azure capture yet; use destination with endpointType EventHub.');
  }
  const { delivery, destination, account, queue, principal } = systemTopicDestination(store, topic, properties);
  if (delivery?.identity?.type !== 'SystemAssigned' || destination?.endpointType !== 'StorageQueue') return unsupported('Only system-assigned identity delivery to Storage Queue is implemented.');
  if (!account || account.type !== 'Microsoft.Storage/storageAccounts' || !queue) return error(400, 'InvalidRequest', 'The destination Storage account or queue does not exist.');
  const ttl = destination.properties.queueMessageTimeToLiveInSeconds ?? 604800;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 604800) return unsupported('This delivery path supports queue message TTL between 1 and 604800 seconds.');
  // Account-scoped setup has a successful Azure capture. Queue-only setup
  // failed there, but the cause is not established as a universal Azure rule.
  if (!queueSenderAuthorized(store, principal, account.id)) {
    if (queueSenderAuthorized(store, principal, queue.id)) return unsupported('Queue-scoped identity setup needs further Azure validation; only account-scoped setup is implemented.');
    return error(409, 'Managed Identity Authorization Error', 'Managed identity for event subscription does not have authorization to deliver to the endpoint.');
  }
  return null;
}

export function storageEventMatches(event, filter = {}) {
  if (filter.includedEventTypes?.length && !filter.includedEventTypes.includes(event.eventType)) return false;
  const normalize = value => filter.isSubjectCaseSensitive ? String(value ?? '') : lower(value);
  const subject = normalize(event.subject);
  return subject.startsWith(normalize(filter.subjectBeginsWith)) && subject.endsWith(normalize(filter.subjectEndsWith));
}
