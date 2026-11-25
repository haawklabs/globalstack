param serviceName string
param location string
param runId string

// The diagnostic omits PostgreSQL, which normally creates this shared identity.
resource ingress 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${serviceName}-ingress'
  location: location
  tags: { project: 'globalstack-production-scenarios', run: runId }
}
output ingressIdentityId string = ingress.id
