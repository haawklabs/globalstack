// Event Grid delivery of landed transcripts to the processor. Deployed once the processor's functions are
// registered, because Azure validates the AzureFunction destination at creation.
param location string = resourceGroup().location
param runId string
@maxLength(12)
param serviceName string
param maxDeliveryAttempts int = 4
param eventTimeToLiveInMinutes int = 60

var tags = { project: 'globalstack-production-scenarios', run: runId }
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' existing = { name: '${serviceName}data' }
resource processor 'Microsoft.Web/sites@2024-11-01' existing = { name: '${serviceName}-processor' }

resource topic 'Microsoft.EventGrid/systemTopics@2025-02-15' = {
  name: '${serviceName}-landing-events'
  location: location
  tags: tags
  identity: { type: 'SystemAssigned' }
  properties: { source: storage.id, topicType: 'Microsoft.Storage.StorageAccounts' }
}
resource deadLetterGrant 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: storage
  name: guid(storage.id, topic.id, 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')
  properties: { principalId: topic.identity.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe') }
}
resource subscription 'Microsoft.EventGrid/systemTopics/eventSubscriptions@2025-02-15' = {
  parent: topic
  name: 'transcripts'
  properties: {
    eventDeliverySchema: 'EventGridSchema'
    destination: {
      endpointType: 'AzureFunction'
      properties: { resourceId: '${processor.id}/functions/transcriptEvents' }
    }
    filter: {
      includedEventTypes: ['Microsoft.Storage.BlobCreated', 'Microsoft.Storage.BlobDeleted']
      subjectBeginsWith: '/blobServices/default/containers/landing/blobs/transcripts/'
      isSubjectCaseSensitive: true
    }
    retryPolicy: { maxDeliveryAttempts: maxDeliveryAttempts, eventTimeToLiveInMinutes: eventTimeToLiveInMinutes }
    deadLetterWithResourceIdentity: {
      identity: { type: 'SystemAssigned' }
      deadLetterDestination: { endpointType: 'StorageBlob', properties: { resourceId: storage.id, blobContainerName: 'event-deadletters' } }
    }
  }
  dependsOn: [deadLetterGrant]
}

output systemTopicId string = topic.id
output eventSubscriptionId string = subscription.id
