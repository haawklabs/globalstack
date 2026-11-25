// OpenAI account and model deployments for the financial scenario, deployed once per run.
param location string = resourceGroup().location
param runId string
@maxLength(12)
param serviceName string
@description('OpenAI account name; a shared account outlives individual runs.')
param accountName string = '${serviceName}-aoai'
param chatCapacity int = 10
param embeddingCapacity int = 10

resource openai 'Microsoft.CognitiveServices/accounts@2024-10-01' = {
  name: accountName
  location: location
  tags: { project: 'globalstack-production-scenarios', run: runId }
  kind: 'OpenAI'
  sku: { name: 'S0' }
  properties: { customSubDomainName: accountName, disableLocalAuth: true, publicNetworkAccess: 'Enabled' }
}
resource embedding 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: openai
  name: 'embed'
  sku: { name: 'GlobalStandard', capacity: embeddingCapacity }
  properties: { model: { format: 'OpenAI', name: 'text-embedding-3-small', version: '1' } }
}
resource chat 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: openai
  name: 'chat'
  sku: { name: 'GlobalStandard', capacity: chatCapacity }
  properties: { model: { format: 'OpenAI', name: 'gpt-4.1-mini', version: '2025-04-14' } }
  dependsOn: [embedding]
}

output endpoint string = openai.properties.endpoint
