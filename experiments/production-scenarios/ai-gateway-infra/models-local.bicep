// GlobalStack only: stands in for the shared Azure model account and the owner-created spillover deployment.
// Never deployed to Azure, where runs only reference gsscenarioopenai and its existing deployments.
param location string = resourceGroup().location
param accountName string = 'gsscenarioopenai'
param spilloverDeployment string = 'chat-spill'
param spilloverCapacity int = 1

resource openai 'Microsoft.CognitiveServices/accounts@2024-10-01' = {
  name: accountName
  location: location
  tags: { project: 'globalstack-production-scenarios', run: 'shared-openai' }
  kind: 'OpenAI'
  sku: { name: 'S0' }
  properties: { customSubDomainName: accountName, disableLocalAuth: true, publicNetworkAccess: 'Enabled' }
}
resource embedding 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: openai
  name: 'embed'
  // The gateway embeds every cacheable prompt before it reaches a model; 10K TPM throttled the cache under the
  // scenario's own load (large token-limit and capacity prompts), and a throttled embedding silently skips the cache.
  sku: { name: 'GlobalStandard', capacity: 100 }
  properties: { model: { format: 'OpenAI', name: 'text-embedding-3-small', version: '1' } }
}
resource chat 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: openai
  name: 'chat'
  sku: { name: 'GlobalStandard', capacity: 10 }
  properties: { model: { format: 'OpenAI', name: 'gpt-4.1-mini', version: '2025-04-14' } }
  dependsOn: [embedding]
}
resource spill 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: openai
  name: spilloverDeployment
  sku: { name: 'GlobalStandard', capacity: spilloverCapacity }
  properties: { model: { format: 'OpenAI', name: 'gpt-4.1-mini', version: '2025-04-14' } }
  dependsOn: [chat]
}

output endpoint string = openai.properties.endpoint
