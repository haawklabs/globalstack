# Azure Validation Checklist

This generated checklist tracks real Azure conformance work. An item is checked only when a fixture exists and the removal of everything it created was verified.

## Operating Rules

- [x] Azure CLI installed and authenticated.
- [x] Real Azure execution remains gated by `GLOBALSTACK_REAL_AZURE_CONFORMANCE=1`.
- [x] Runner supports single capability, resource type, and variance-case targeting.
- [x] Runner verifies cleanup after each Azure case: the whole resource group, or each created resource when cases share a group.
- [ ] Captured Azure responses are normalized into local emulator expectations for every checked case.

## Progress

- Candidate calls: 520
- Candidate create/update calls: 130
- Real Azure fixtures with verified cleanup: 932

## Tier 1

### blob-storage / Microsoft.Storage/storageAccounts / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 202; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 202; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified

### blob-storage / Microsoft.Storage/storageAccounts / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### blob-storage / Microsoft.Storage/storageAccounts / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### blob-storage / Microsoft.Storage/storageAccounts / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### blob-storage / Microsoft.Storage/storageAccounts/blobServices/containers / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 409; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 409; cleanup verified
- [x] `empty-body`: captured HTTP 409; cleanup verified
- [x] `null-properties`: captured HTTP 409; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 409; cleanup verified

### blob-storage / Microsoft.Storage/storageAccounts/blobServices/containers / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### blob-storage / Microsoft.Storage/storageAccounts/blobServices/containers / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### blob-storage / Microsoft.Storage/storageAccounts/blobServices/containers / Delete

- [x] `not-found`: captured HTTP 404; cleanup verified

### azure-functions / Microsoft.Web/sites / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [ ] `unsupported-api-version`: pending
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### azure-functions / Microsoft.Web/sites / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### azure-functions / Microsoft.Web/sites / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### azure-functions / Microsoft.Web/sites / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### azure-functions / Microsoft.Web/serverfarms / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 200; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 200; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified

### azure-functions / Microsoft.Web/serverfarms / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### azure-functions / Microsoft.Web/serverfarms / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### azure-functions / Microsoft.Web/serverfarms / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### azure-functions / Microsoft.Web/sites/functions / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### azure-functions / Microsoft.Web/sites/functions / Get

- [ ] `not-found`: pending

### azure-functions / Microsoft.Web/sites/functions / ListByResourceGroup

- [ ] `empty-list`: pending

### azure-functions / Microsoft.Web/sites/functions / Delete

- [ ] `not-found`: pending

### api-management / Microsoft.ApiManagement/service / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `missing-location`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-sku`: captured HTTP 404; cleanup verified
- [x] `missing-publisher-email`: captured HTTP 404; cleanup verified
- [x] `missing-publisher-name`: captured HTTP 404; cleanup verified
- [x] `invalid-service-name`: captured HTTP 404; cleanup verified

### api-management / Microsoft.ApiManagement/service / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### api-management / Microsoft.ApiManagement/service / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### api-management / Microsoft.ApiManagement/service / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### api-management / Microsoft.ApiManagement/service/apiVersionSets / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### api-management / Microsoft.ApiManagement/service/apiVersionSets / Get

- [ ] `not-found`: pending

### api-management / Microsoft.ApiManagement/service/apiVersionSets / ListByResourceGroup

- [ ] `empty-list`: pending

### api-management / Microsoft.ApiManagement/service/apiVersionSets / Delete

- [ ] `not-found`: pending

### api-management / Microsoft.ApiManagement/service/apis / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `missing-path`: captured HTTP 404; cleanup verified
- [x] `invalid-protocols-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-api-identifier`: captured HTTP 404; cleanup verified

### api-management / Microsoft.ApiManagement/service/apis / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### api-management / Microsoft.ApiManagement/service/apis / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### api-management / Microsoft.ApiManagement/service/apis / Delete

- [x] `not-found`: captured HTTP 404; cleanup verified

### api-management / Microsoft.ApiManagement/service/apis/operations / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### api-management / Microsoft.ApiManagement/service/apis/operations / Get

- [ ] `not-found`: pending

### api-management / Microsoft.ApiManagement/service/apis/operations / ListByResourceGroup

- [ ] `empty-list`: pending

### api-management / Microsoft.ApiManagement/service/apis/operations / Delete

- [ ] `not-found`: pending

### api-management / Microsoft.ApiManagement/service/apis/policies / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### api-management / Microsoft.ApiManagement/service/apis/policies / Get

- [ ] `not-found`: pending

### api-management / Microsoft.ApiManagement/service/apis/policies / ListByResourceGroup

- [ ] `empty-list`: pending

### api-management / Microsoft.ApiManagement/service/apis/policies / Delete

- [ ] `not-found`: pending

### api-management / Microsoft.ApiManagement/service/policies / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### api-management / Microsoft.ApiManagement/service/policies / Get

- [ ] `not-found`: pending

### api-management / Microsoft.ApiManagement/service/policies / ListByResourceGroup

- [ ] `empty-list`: pending

### api-management / Microsoft.ApiManagement/service/policies / Delete

- [ ] `not-found`: pending

### identity-rbac / Microsoft.ManagedIdentity/userAssignedIdentities / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 201; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 201; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### identity-rbac / Microsoft.ManagedIdentity/userAssignedIdentities / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### identity-rbac / Microsoft.ManagedIdentity/userAssignedIdentities / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### identity-rbac / Microsoft.ManagedIdentity/userAssignedIdentities / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### identity-rbac / Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### identity-rbac / Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials / Get

- [ ] `not-found`: pending

### identity-rbac / Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials / ListByResourceGroup

- [ ] `empty-list`: pending

### identity-rbac / Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials / Delete

- [ ] `not-found`: pending

### identity-rbac / Microsoft.Authorization/roleAssignments / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `missing-principal-id`: captured HTTP 404; cleanup verified
- [x] `empty-principal-id`: captured HTTP 404; cleanup verified
- [x] `missing-role-definition-id`: captured HTTP 404; cleanup verified
- [x] `empty-role-definition-id`: captured HTTP 404; cleanup verified

### identity-rbac / Microsoft.Authorization/roleAssignments / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### identity-rbac / Microsoft.Authorization/roleAssignments / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### identity-rbac / Microsoft.Authorization/roleAssignments / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### identity-rbac / Microsoft.Authorization/roleDefinitions / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `missing-permissions`: captured HTTP 404; cleanup verified
- [x] `empty-permissions`: captured HTTP 404; cleanup verified
- [x] `missing-assignable-scopes`: captured HTTP 404; cleanup verified
- [x] `empty-assignable-scopes`: captured HTTP 404; cleanup verified

### identity-rbac / Microsoft.Authorization/roleDefinitions / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### identity-rbac / Microsoft.Authorization/roleDefinitions / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### identity-rbac / Microsoft.Authorization/roleDefinitions / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### key-vault-secrets / Microsoft.KeyVault/vaults / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 200; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified

### key-vault-secrets / Microsoft.KeyVault/vaults / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### key-vault-secrets / Microsoft.KeyVault/vaults / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### key-vault-secrets / Microsoft.KeyVault/vaults / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### key-vault-secrets / Microsoft.KeyVault/vaults/secrets / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [ ] `unsupported-api-version`: pending
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-sku`: pending
- [x] `invalid-secret-name`: captured HTTP 404; cleanup verified

### key-vault-secrets / Microsoft.KeyVault/vaults/secrets / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### key-vault-secrets / Microsoft.KeyVault/vaults/secrets / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### key-vault-secrets / Microsoft.KeyVault/vaults/secrets / Delete

- [x] `not-found`: captured HTTP 405; cleanup verified

### key-vault-keys / Microsoft.KeyVault/vaults / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 200; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified

### key-vault-keys / Microsoft.KeyVault/vaults / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### key-vault-keys / Microsoft.KeyVault/vaults / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### key-vault-keys / Microsoft.KeyVault/vaults / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### key-vault-keys / Microsoft.KeyVault/vaults/keys / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [ ] `unsupported-api-version`: pending
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-sku`: pending

### key-vault-keys / Microsoft.KeyVault/vaults/keys / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### key-vault-keys / Microsoft.KeyVault/vaults/keys / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### key-vault-keys / Microsoft.KeyVault/vaults/keys / Delete

- [x] `not-found`: captured HTTP 405; cleanup verified

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 202; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified
- [x] `missing-admin-login`: captured HTTP 400; cleanup verified
- [x] `missing-admin-password`: captured HTTP 404; cleanup verified
- [x] `weak-admin-password`: captured HTTP 404; cleanup verified
- [x] `invalid-version`: captured HTTP 404; cleanup verified
- [x] `invalid-server-name`: captured HTTP 400; cleanup verified

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/databases / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `missing-charset`: captured HTTP 404; cleanup verified
- [x] `missing-collation`: captured HTTP 404; cleanup verified
- [x] `invalid-database-name`: captured HTTP 400; cleanup verified

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/databases / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/databases / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/databases / Delete

- [x] `not-found`: captured HTTP 404; cleanup verified

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/firewallRules / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-sku`: pending

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/firewallRules / Get

- [ ] `not-found`: pending

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/firewallRules / ListByResourceGroup

- [ ] `empty-list`: pending

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/firewallRules / Delete

- [ ] `not-found`: pending

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/configurations / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-sku`: pending

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/configurations / Get

- [ ] `not-found`: pending

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/configurations / ListByResourceGroup

- [ ] `empty-list`: pending

### postgresql-flexible-server / Microsoft.DBforPostgreSQL/flexibleServers/configurations / Delete

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 200; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/tables / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `mismatched-resource-id`: pending
- [ ] `invalid-throughput`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/tables / Get

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/tables / ListByResourceGroup

- [ ] `empty-list`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/tables / Delete

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `mismatched-resource-id`: captured HTTP 404; cleanup verified
- [x] `invalid-throughput`: captured HTTP 404; cleanup verified

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases / Get

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases / ListByResourceGroup

- [ ] `empty-list`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases / Delete

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `mismatched-resource-id`: captured HTTP 404; cleanup verified
- [x] `missing-partition-key-paths`: captured HTTP 404; cleanup verified
- [x] `invalid-partition-key-kind`: captured HTTP 404; cleanup verified
- [x] `invalid-throughput`: captured HTTP 404; cleanup verified

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers / Get

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers / ListByResourceGroup

- [ ] `empty-list`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers / Delete

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/storedProcedures / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/storedProcedures / Get

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/storedProcedures / ListByResourceGroup

- [ ] `empty-list`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/storedProcedures / Delete

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/userDefinedFunctions / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/userDefinedFunctions / Get

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/userDefinedFunctions / ListByResourceGroup

- [ ] `empty-list`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/userDefinedFunctions / Delete

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/triggers / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/triggers / Get

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/triggers / ListByResourceGroup

- [ ] `empty-list`: pending

### cosmos-nosql-table / Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers/triggers / Delete

- [ ] `not-found`: pending

### cosmos-nosql-table / Microsoft.Storage/storageAccounts/tableServices/tables / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified

### cosmos-nosql-table / Microsoft.Storage/storageAccounts/tableServices/tables / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### cosmos-nosql-table / Microsoft.Storage/storageAccounts/tableServices/tables / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### cosmos-nosql-table / Microsoft.Storage/storageAccounts/tableServices/tables / Delete

- [x] `not-found`: captured HTTP 404; cleanup verified

### service-bus-topics / Microsoft.ServiceBus/namespaces / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 201; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 201; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified

### service-bus-topics / Microsoft.ServiceBus/namespaces / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### service-bus-topics / Microsoft.ServiceBus/namespaces / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### service-bus-topics / Microsoft.ServiceBus/namespaces / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-max-size`: captured HTTP 404; cleanup verified
- [x] `invalid-default-message-ttl`: captured HTTP 404; cleanup verified

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics / Delete

- [x] `not-found`: captured HTTP 404; cleanup verified

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/subscriptions / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-max-delivery-count`: captured HTTP 404; cleanup verified

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/subscriptions / Get

- [ ] `not-found`: pending

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/subscriptions / ListByResourceGroup

- [ ] `empty-list`: pending

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/subscriptions / Delete

- [ ] `not-found`: pending

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/subscriptions/rules / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/subscriptions/rules / Get

- [ ] `not-found`: pending

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/subscriptions/rules / ListByResourceGroup

- [ ] `empty-list`: pending

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/subscriptions/rules / Delete

- [ ] `not-found`: pending

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/authorizationRules / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-sku`: pending

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/authorizationRules / Get

- [ ] `not-found`: pending

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/authorizationRules / ListByResourceGroup

- [ ] `empty-list`: pending

### service-bus-topics / Microsoft.ServiceBus/namespaces/topics/authorizationRules / Delete

- [ ] `not-found`: pending

### event-grid / Microsoft.EventGrid/topics / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 201; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 201; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-input-schema`: captured HTTP 400; cleanup verified

### event-grid / Microsoft.EventGrid/topics / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### event-grid / Microsoft.EventGrid/topics / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### event-grid / Microsoft.EventGrid/topics / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### event-grid / Microsoft.EventGrid/eventSubscriptions / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### event-grid / Microsoft.EventGrid/eventSubscriptions / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### event-grid / Microsoft.EventGrid/eventSubscriptions / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### event-grid / Microsoft.EventGrid/eventSubscriptions / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### event-grid / Microsoft.EventGrid/systemTopics/eventSubscriptions / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### event-grid / Microsoft.EventGrid/systemTopics/eventSubscriptions / Get

- [ ] `not-found`: pending

### event-grid / Microsoft.EventGrid/systemTopics/eventSubscriptions / ListByResourceGroup

- [ ] `empty-list`: pending

### event-grid / Microsoft.EventGrid/systemTopics/eventSubscriptions / Delete

- [ ] `not-found`: pending

### container-registry / Microsoft.ContainerRegistry/registries / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-registry-name`: captured HTTP 400; cleanup verified

### container-registry / Microsoft.ContainerRegistry/registries / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### container-registry / Microsoft.ContainerRegistry/registries / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### container-registry / Microsoft.ContainerRegistry/registries / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### container-registry / Microsoft.ContainerRegistry/registries/scopeMaps / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### container-registry / Microsoft.ContainerRegistry/registries/scopeMaps / Get

- [ ] `not-found`: pending

### container-registry / Microsoft.ContainerRegistry/registries/scopeMaps / ListByResourceGroup

- [ ] `empty-list`: pending

### container-registry / Microsoft.ContainerRegistry/registries/scopeMaps / Delete

- [ ] `not-found`: pending

### container-registry / Microsoft.ContainerRegistry/registries/replications / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### container-registry / Microsoft.ContainerRegistry/registries/replications / Get

- [ ] `not-found`: pending

### container-registry / Microsoft.ContainerRegistry/registries/replications / ListByResourceGroup

- [ ] `empty-list`: pending

### container-registry / Microsoft.ContainerRegistry/registries/replications / Delete

- [ ] `not-found`: pending

### container-registry / Microsoft.ContainerRegistry/registries/webhooks / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### container-registry / Microsoft.ContainerRegistry/registries/webhooks / Get

- [ ] `not-found`: pending

### container-registry / Microsoft.ContainerRegistry/registries/webhooks / ListByResourceGroup

- [ ] `empty-list`: pending

### container-registry / Microsoft.ContainerRegistry/registries/webhooks / Delete

- [ ] `not-found`: pending

### aks-metadata / Microsoft.ContainerService/managedClusters / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-cluster-name`: captured HTTP 400; cleanup verified

### aks-metadata / Microsoft.ContainerService/managedClusters / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### aks-metadata / Microsoft.ContainerService/managedClusters / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### aks-metadata / Microsoft.ContainerService/managedClusters / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### aks-metadata / Microsoft.ContainerService/managedClusters/maintenanceConfigurations / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### aks-metadata / Microsoft.ContainerService/managedClusters/maintenanceConfigurations / Get

- [ ] `not-found`: pending

### aks-metadata / Microsoft.ContainerService/managedClusters/maintenanceConfigurations / ListByResourceGroup

- [ ] `empty-list`: pending

### aks-metadata / Microsoft.ContainerService/managedClusters/maintenanceConfigurations / Delete

- [ ] `not-found`: pending

### aks-metadata / Microsoft.ContainerService/managedClusters/agentPools / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### aks-metadata / Microsoft.ContainerService/managedClusters/agentPools / Get

- [ ] `not-found`: pending

### aks-metadata / Microsoft.ContainerService/managedClusters/agentPools / ListByResourceGroup

- [ ] `empty-list`: pending

### aks-metadata / Microsoft.ContainerService/managedClusters/agentPools / Delete

- [ ] `not-found`: pending

### monitor-logs / Microsoft.OperationalInsights/workspaces / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 201; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 201; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 201; cleanup verified

### monitor-logs / Microsoft.OperationalInsights/workspaces / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### monitor-logs / Microsoft.OperationalInsights/workspaces / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### monitor-logs / Microsoft.OperationalInsights/workspaces / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### monitor-logs / Microsoft.OperationalInsights/workspaces/savedSearches / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-sku`: pending

### monitor-logs / Microsoft.OperationalInsights/workspaces/savedSearches / Get

- [ ] `not-found`: pending

### monitor-logs / Microsoft.OperationalInsights/workspaces/savedSearches / ListByResourceGroup

- [ ] `empty-list`: pending

### monitor-logs / Microsoft.OperationalInsights/workspaces/savedSearches / Delete

- [ ] `not-found`: pending

### monitor-logs / Microsoft.Insights/components / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### monitor-logs / Microsoft.Insights/components / Get

- [ ] `not-found`: pending

### monitor-logs / Microsoft.Insights/components / ListByResourceGroup

- [ ] `empty-list`: pending

### monitor-logs / Microsoft.Insights/components / Delete

- [ ] `not-found`: pending

### monitor-logs / Microsoft.Insights/diagnosticSettings / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [ ] `unsupported-api-version`: pending
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-logs-shape`: pending

### monitor-logs / Microsoft.Insights/diagnosticSettings / Get

- [x] `not-found`: captured HTTP 400; cleanup verified

### monitor-logs / Microsoft.Insights/diagnosticSettings / ListByResourceGroup

- [x] `empty-list`: captured HTTP 400; cleanup verified

### monitor-logs / Microsoft.Insights/diagnosticSettings / Delete

- [x] `not-found`: captured HTTP 400; cleanup verified

### monitor-metrics-alerts / Microsoft.Insights/metricAlerts / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### monitor-metrics-alerts / Microsoft.Insights/metricAlerts / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### monitor-metrics-alerts / Microsoft.Insights/metricAlerts / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### monitor-metrics-alerts / Microsoft.Insights/metricAlerts / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### monitor-metrics-alerts / Microsoft.Insights/actionGroups / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-group-short-name`: captured HTTP 400; cleanup verified

### monitor-metrics-alerts / Microsoft.Insights/actionGroups / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### monitor-metrics-alerts / Microsoft.Insights/actionGroups / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### monitor-metrics-alerts / Microsoft.Insights/actionGroups / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### monitor-metrics-alerts / Microsoft.Insights/activityLogAlerts / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### monitor-metrics-alerts / Microsoft.Insights/activityLogAlerts / Get

- [ ] `not-found`: pending

### monitor-metrics-alerts / Microsoft.Insights/activityLogAlerts / ListByResourceGroup

- [ ] `empty-list`: pending

### monitor-metrics-alerts / Microsoft.Insights/activityLogAlerts / Delete

- [ ] `not-found`: pending

### monitor-metrics-alerts / Microsoft.Insights/privateLinkScopes / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### monitor-metrics-alerts / Microsoft.Insights/privateLinkScopes / Get

- [ ] `not-found`: pending

### monitor-metrics-alerts / Microsoft.Insights/privateLinkScopes / ListByResourceGroup

- [ ] `empty-list`: pending

### monitor-metrics-alerts / Microsoft.Insights/privateLinkScopes / Delete

- [ ] `not-found`: pending

### monitor-metrics-alerts / Microsoft.Insights/privateLinkScopes/scopedResources / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### monitor-metrics-alerts / Microsoft.Insights/privateLinkScopes/scopedResources / Get

- [ ] `not-found`: pending

### monitor-metrics-alerts / Microsoft.Insights/privateLinkScopes/scopedResources / ListByResourceGroup

- [ ] `empty-list`: pending

### monitor-metrics-alerts / Microsoft.Insights/privateLinkScopes/scopedResources / Delete

- [ ] `not-found`: pending

### virtual-network / Microsoft.Network/virtualNetworks / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 201; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `missing-address-space`: captured HTTP 400; cleanup verified
- [x] `invalid-address-prefix`: captured HTTP 400; cleanup verified
- [x] `invalid-subnet-prefix`: captured HTTP 400; cleanup verified
- [x] `missing-subnet-prefix`: captured HTTP 400; cleanup verified

### virtual-network / Microsoft.Network/virtualNetworks / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### virtual-network / Microsoft.Network/virtualNetworks / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### virtual-network / Microsoft.Network/virtualNetworks / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### virtual-network / Microsoft.Network/virtualNetworkGateways / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### virtual-network / Microsoft.Network/virtualNetworkGateways / Get

- [ ] `not-found`: pending

### virtual-network / Microsoft.Network/virtualNetworkGateways / ListByResourceGroup

- [ ] `empty-list`: pending

### virtual-network / Microsoft.Network/virtualNetworkGateways / Delete

- [ ] `not-found`: pending

### virtual-network / Microsoft.Network/virtualNetworks/virtualNetworkPeerings / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### virtual-network / Microsoft.Network/virtualNetworks/virtualNetworkPeerings / Get

- [ ] `not-found`: pending

### virtual-network / Microsoft.Network/virtualNetworks/virtualNetworkPeerings / ListByResourceGroup

- [ ] `empty-list`: pending

### virtual-network / Microsoft.Network/virtualNetworks/virtualNetworkPeerings / Delete

- [ ] `not-found`: pending

### virtual-network / Microsoft.Network/privateEndpoints / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `missing-location`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `missing-private-link-connections`: captured HTTP 404; cleanup verified
- [x] `missing-subnet-id`: captured HTTP 404; cleanup verified
- [x] `missing-group-ids`: captured HTTP 404; cleanup verified
- [x] `missing-private-link-service-id`: captured HTTP 404; cleanup verified

### virtual-network / Microsoft.Network/privateEndpoints / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### virtual-network / Microsoft.Network/privateEndpoints / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### virtual-network / Microsoft.Network/privateEndpoints / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### virtual-network / Microsoft.Network/privateEndpoints/privateDnsZoneGroups / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### virtual-network / Microsoft.Network/privateEndpoints/privateDnsZoneGroups / Get

- [ ] `not-found`: pending

### virtual-network / Microsoft.Network/privateEndpoints/privateDnsZoneGroups / ListByResourceGroup

- [ ] `empty-list`: pending

### virtual-network / Microsoft.Network/privateEndpoints/privateDnsZoneGroups / Delete

- [ ] `not-found`: pending

### virtual-network / Microsoft.Network/privateDnsZones / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 202; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 202; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### virtual-network / Microsoft.Network/privateDnsZones / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### virtual-network / Microsoft.Network/privateDnsZones / ListByResourceGroup

- [x] `empty-list`: captured HTTP 400; cleanup verified

### virtual-network / Microsoft.Network/privateDnsZones / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

## Tier 2

### controlled-sql-egress / Microsoft.Network/natGateways / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 201; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified

### controlled-sql-egress / Microsoft.Network/natGateways / Get

- [ ] `not-found`: pending

### controlled-sql-egress / Microsoft.Network/natGateways / ListByResourceGroup

- [ ] `empty-list`: pending

### controlled-sql-egress / Microsoft.Network/natGateways / Delete

- [ ] `not-found`: pending

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [ ] `unsupported-api-version`: pending
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [x] `invalid-sku`: captured HTTP 400; cleanup verified
- [x] `invalid-server-name`: captured HTTP 400; cleanup verified

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers/firewallRules / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-sku`: pending

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers/firewallRules / Get

- [ ] `not-found`: pending

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers/firewallRules / ListByResourceGroup

- [ ] `empty-list`: pending

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers/firewallRules / Delete

- [ ] `not-found`: pending

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers/databases / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [ ] `unsupported-api-version`: pending
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-database-name`: pending

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers/databases / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers/databases / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### mysql-flexible-server / Microsoft.DBforMySQL/flexibleServers/databases / Delete

- [x] `not-found`: captured HTTP 404; cleanup verified

### queue-storage / Microsoft.Storage/storageAccounts/queueServices/queues / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 409; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 409; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### queue-storage / Microsoft.Storage/storageAccounts/queueServices/queues / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### queue-storage / Microsoft.Storage/storageAccounts/queueServices/queues / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### queue-storage / Microsoft.Storage/storageAccounts/queueServices/queues / Delete

- [x] `not-found`: captured HTTP 404; cleanup verified

### queue-storage / Microsoft.ServiceBus/namespaces/queues / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [ ] `unsupported-api-version`: pending
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [x] `invalid-max-delivery-count`: captured HTTP 429; cleanup verified

### queue-storage / Microsoft.ServiceBus/namespaces/queues / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### queue-storage / Microsoft.ServiceBus/namespaces/queues / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### queue-storage / Microsoft.ServiceBus/namespaces/queues / Delete

- [x] `not-found`: captured HTTP 404; cleanup verified

### queue-storage / Microsoft.ServiceBus/namespaces/queues/authorizationRules / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### queue-storage / Microsoft.ServiceBus/namespaces/queues/authorizationRules / Get

- [ ] `not-found`: pending

### queue-storage / Microsoft.ServiceBus/namespaces/queues/authorizationRules / ListByResourceGroup

- [ ] `empty-list`: pending

### queue-storage / Microsoft.ServiceBus/namespaces/queues/authorizationRules / Delete

- [ ] `not-found`: pending

### redis-cache / Microsoft.Cache/redis / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified
- [x] `invalid-resource-name`: captured HTTP 400; cleanup verified

### redis-cache / Microsoft.Cache/redis / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### redis-cache / Microsoft.Cache/redis / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### redis-cache / Microsoft.Cache/redis / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### redis-cache / Microsoft.Cache/redis/firewallRules / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### redis-cache / Microsoft.Cache/redis/firewallRules / Get

- [ ] `not-found`: pending

### redis-cache / Microsoft.Cache/redis/firewallRules / ListByResourceGroup

- [ ] `empty-list`: pending

### redis-cache / Microsoft.Cache/redis/firewallRules / Delete

- [ ] `not-found`: pending

### redis-cache / Microsoft.Cache/redisEnterprise / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified

### redis-cache / Microsoft.Cache/redisEnterprise / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### redis-cache / Microsoft.Cache/redisEnterprise / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### redis-cache / Microsoft.Cache/redisEnterprise / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### logic-workflows / Microsoft.Logic/workflows / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 409; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 409; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-state`: captured HTTP 409; cleanup verified

### logic-workflows / Microsoft.Logic/workflows / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### logic-workflows / Microsoft.Logic/workflows / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### logic-workflows / Microsoft.Logic/workflows / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### logic-workflows / Microsoft.Web/sites / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### logic-workflows / Microsoft.Web/sites / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### logic-workflows / Microsoft.Web/sites / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### logic-workflows / Microsoft.Web/sites / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### dns-zones / Microsoft.Network/dnsZones / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 201; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [ ] `unsupported-api-version`: pending
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### dns-zones / Microsoft.Network/dnsZones / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/dnsZones / ListByResourceGroup

- [x] `empty-list`: captured HTTP 400; cleanup verified

### dns-zones / Microsoft.Network/dnsZones / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### dns-zones / Microsoft.Network/dnsZones/A / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-a-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/dnsZones/A / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/A / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/dnsZones/A / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/AAAA / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-aaaa-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/dnsZones/AAAA / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/AAAA / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/dnsZones/AAAA / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/CAA / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-caa-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/dnsZones/CAA / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/CAA / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/dnsZones/CAA / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/CNAME / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `missing-cname`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/dnsZones/CNAME / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/CNAME / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/dnsZones/CNAME / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/MX / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-mx-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/dnsZones/MX / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/MX / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/dnsZones/MX / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/NS / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-ns-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/dnsZones/NS / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/NS / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/dnsZones/NS / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/PTR / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-ptr-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/dnsZones/PTR / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/PTR / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/dnsZones/PTR / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/SOA / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-soa-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/dnsZones/SOA / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/SOA / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/dnsZones/SOA / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/SRV / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-srv-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/dnsZones/SRV / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/SRV / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/dnsZones/SRV / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/TXT / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-txt-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/dnsZones/TXT / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/dnsZones/TXT / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/dnsZones/TXT / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 202; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [ ] `unsupported-api-version`: pending
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### dns-zones / Microsoft.Network/privateDnsZones / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones / ListByResourceGroup

- [x] `empty-list`: captured HTTP 400; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones/A / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-a-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones/A / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/A / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/privateDnsZones/A / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/AAAA / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-aaaa-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones/AAAA / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/AAAA / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/privateDnsZones/AAAA / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/CNAME / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `missing-cname`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones/CNAME / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/CNAME / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/privateDnsZones/CNAME / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/MX / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-mx-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones/MX / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/MX / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/privateDnsZones/MX / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/PTR / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-ptr-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones/PTR / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/PTR / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/privateDnsZones/PTR / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/SOA / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-soa-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones/SOA / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/SOA / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/privateDnsZones/SOA / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/SRV / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-srv-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones/SRV / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/SRV / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/privateDnsZones/SRV / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/TXT / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-txt-record`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones/TXT / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/TXT / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/privateDnsZones/TXT / Delete

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/virtualNetworkLinks / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `missing-location`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `missing-virtual-network-id`: captured HTTP 404; cleanup verified
- [x] `invalid-registration-enabled-type`: captured HTTP 404; cleanup verified

### dns-zones / Microsoft.Network/privateDnsZones/virtualNetworkLinks / Get

- [ ] `not-found`: pending

### dns-zones / Microsoft.Network/privateDnsZones/virtualNetworkLinks / ListByResourceGroup

- [ ] `empty-list`: pending

### dns-zones / Microsoft.Network/privateDnsZones/virtualNetworkLinks / Delete

- [ ] `not-found`: pending

### load-balancing / Microsoft.Network/applicationGateways / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified

### load-balancing / Microsoft.Network/applicationGateways / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### load-balancing / Microsoft.Network/applicationGateways / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### load-balancing / Microsoft.Network/applicationGateways / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### load-balancing / Microsoft.Network/loadBalancers / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 201; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified

### load-balancing / Microsoft.Network/loadBalancers / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### load-balancing / Microsoft.Network/loadBalancers / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### load-balancing / Microsoft.Network/loadBalancers / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### load-balancing / Microsoft.Network/publicIPAddresses / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified
- [x] `invalid-ip-version`: captured HTTP 400; cleanup verified

### load-balancing / Microsoft.Network/publicIPAddresses / Get

- [ ] `not-found`: pending

### load-balancing / Microsoft.Network/publicIPAddresses / ListByResourceGroup

- [ ] `empty-list`: pending

### load-balancing / Microsoft.Network/publicIPAddresses / Delete

- [ ] `not-found`: pending

### front-door-cdn / Microsoft.Cdn/profiles / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified
- [x] `invalid-profile-name`: captured HTTP 400; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles/afdEndpoints / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles/afdEndpoints / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles/afdEndpoints / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles/afdEndpoints / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles/endpoints / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles/endpoints / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles/endpoints / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles/endpoints / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### front-door-cdn / Microsoft.Cdn/profiles/originGroups / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `missing-location`: captured HTTP 404; cleanup verified
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### front-door-cdn / Microsoft.Cdn/profiles/originGroups / Get

- [ ] `not-found`: pending

### front-door-cdn / Microsoft.Cdn/profiles/originGroups / ListByResourceGroup

- [ ] `empty-list`: pending

### front-door-cdn / Microsoft.Cdn/profiles/originGroups / Delete

- [ ] `not-found`: pending

### front-door-cdn / Microsoft.Cdn/profiles/originGroups/origins / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### front-door-cdn / Microsoft.Cdn/profiles/originGroups/origins / Get

- [ ] `not-found`: pending

### front-door-cdn / Microsoft.Cdn/profiles/originGroups/origins / ListByResourceGroup

- [ ] `empty-list`: pending

### front-door-cdn / Microsoft.Cdn/profiles/originGroups/origins / Delete

- [ ] `not-found`: pending

### front-door-cdn / Microsoft.Cdn/profiles/afdEndpoints/routes / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### front-door-cdn / Microsoft.Cdn/profiles/afdEndpoints/routes / Get

- [ ] `not-found`: pending

### front-door-cdn / Microsoft.Cdn/profiles/afdEndpoints/routes / ListByResourceGroup

- [ ] `empty-list`: pending

### front-door-cdn / Microsoft.Cdn/profiles/afdEndpoints/routes / Delete

- [ ] `not-found`: pending

### waf-policy / Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 201; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-policy-mode`: captured HTTP 400; cleanup verified

### waf-policy / Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### waf-policy / Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### waf-policy / Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### waf-policy / Microsoft.Network/FrontDoorWebApplicationFirewallPolicies / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified

### waf-policy / Microsoft.Network/FrontDoorWebApplicationFirewallPolicies / Get

- [ ] `not-found`: pending

### waf-policy / Microsoft.Network/FrontDoorWebApplicationFirewallPolicies / ListByResourceGroup

- [ ] `empty-list`: pending

### waf-policy / Microsoft.Network/FrontDoorWebApplicationFirewallPolicies / Delete

- [ ] `not-found`: pending

### waf-policy / Microsoft.Cdn/profiles/securityPolicies / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### waf-policy / Microsoft.Cdn/profiles/securityPolicies / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### waf-policy / Microsoft.Cdn/profiles/securityPolicies / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### waf-policy / Microsoft.Cdn/profiles/securityPolicies / Delete

- [x] `not-found`: captured HTTP 404; cleanup verified

### activity-log-audit / Microsoft.Insights/diagnosticSettings / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-logs-shape`: captured HTTP 400; cleanup verified

### activity-log-audit / Microsoft.Insights/diagnosticSettings / Get

- [x] `not-found`: captured HTTP 400; cleanup verified

### activity-log-audit / Microsoft.Insights/diagnosticSettings / ListByResourceGroup

- [x] `empty-list`: captured HTTP 400; cleanup verified

### activity-log-audit / Microsoft.Insights/diagnosticSettings / Delete

- [x] `not-found`: captured HTTP 400; cleanup verified

### activity-log-audit / Microsoft.EventGrid/systemTopics / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### activity-log-audit / Microsoft.EventGrid/systemTopics / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### activity-log-audit / Microsoft.EventGrid/systemTopics / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### activity-log-audit / Microsoft.EventGrid/systemTopics / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### azure-files / Microsoft.Storage/storageAccounts/fileServices/shares / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [x] `invalid-share-quota`: captured HTTP 409; cleanup verified
- [x] `invalid-enabled-protocols`: captured HTTP 409; cleanup verified

### azure-files / Microsoft.Storage/storageAccounts/fileServices/shares / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### azure-files / Microsoft.Storage/storageAccounts/fileServices/shares / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### azure-files / Microsoft.Storage/storageAccounts/fileServices/shares / Delete

- [x] `not-found`: captured HTTP 404; cleanup verified

### azure-files / Microsoft.NetApp/netAppAccounts/capacityPools/volumes / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [ ] `unsupported-api-version`: pending
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### azure-files / Microsoft.NetApp/netAppAccounts/capacityPools/volumes / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### azure-files / Microsoft.NetApp/netAppAccounts/capacityPools/volumes / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### azure-files / Microsoft.NetApp/netAppAccounts/capacityPools/volumes / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### event-hubs-streams / Microsoft.EventHub/namespaces / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 201; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 201; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-sku`: captured HTTP 400; cleanup verified
- [x] `invalid-capacity`: captured HTTP 400; cleanup verified
- [x] `invalid-capacity-type`: captured HTTP 400; cleanup verified
- [x] `invalid-namespace-name`: captured HTTP 400; cleanup verified

### event-hubs-streams / Microsoft.EventHub/namespaces / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### event-hubs-streams / Microsoft.EventHub/namespaces / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### event-hubs-streams / Microsoft.EventHub/namespaces / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### event-hubs-streams / Microsoft.EventHub/namespaces/authorizationRules / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-sku`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/authorizationRules / Get

- [ ] `not-found`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/authorizationRules / ListByResourceGroup

- [ ] `empty-list`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/authorizationRules / Delete

- [ ] `not-found`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `invalid-partition-count`: captured HTTP 404; cleanup verified
- [x] `invalid-partition-count-type`: captured HTTP 404; cleanup verified
- [x] `invalid-message-retention`: captured HTTP 404; cleanup verified
- [x] `invalid-message-retention-type`: captured HTTP 404; cleanup verified
- [x] `invalid-eventhub-name`: captured HTTP 404; cleanup verified

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs / Delete

- [x] `not-found`: captured HTTP 404; cleanup verified

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs/consumergroups / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs/consumergroups / Get

- [ ] `not-found`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs/consumergroups / ListByResourceGroup

- [ ] `empty-list`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs/consumergroups / Delete

- [ ] `not-found`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs/authorizationRules / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs/authorizationRules / Get

- [ ] `not-found`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs/authorizationRules / ListByResourceGroup

- [ ] `empty-list`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/eventhubs/authorizationRules / Delete

- [ ] `not-found`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/networkRuleSets / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-sku`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/networkRuleSets / Get

- [ ] `not-found`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/networkRuleSets / ListByResourceGroup

- [ ] `empty-list`: pending

### event-hubs-streams / Microsoft.EventHub/namespaces/networkRuleSets / Delete

- [ ] `not-found`: pending

### synapse-warehouse / Microsoft.Synapse/workspaces / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-workspace-name`: captured HTTP 400; cleanup verified

### synapse-warehouse / Microsoft.Synapse/workspaces / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### synapse-warehouse / Microsoft.Synapse/workspaces / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### synapse-warehouse / Microsoft.Synapse/workspaces / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### synapse-warehouse / Microsoft.Synapse/workspaces/sqlPools / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### synapse-warehouse / Microsoft.Synapse/workspaces/sqlPools / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### synapse-warehouse / Microsoft.Synapse/workspaces/sqlPools / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### synapse-warehouse / Microsoft.Synapse/workspaces/sqlPools / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### app-configuration-parameters / Microsoft.AppConfiguration/configurationStores / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 201; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [x] `invalid-sku`: captured HTTP 400; cleanup verified
- [x] `invalid-disable-local-auth-type`: captured HTTP 400; cleanup verified
- [x] `invalid-public-network-access`: captured HTTP 400; cleanup verified

### app-configuration-parameters / Microsoft.AppConfiguration/configurationStores / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### app-configuration-parameters / Microsoft.AppConfiguration/configurationStores / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### app-configuration-parameters / Microsoft.AppConfiguration/configurationStores / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### app-configuration-parameters / Microsoft.KeyVault/vaults/secrets / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [ ] `unsupported-api-version`: pending
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending
- [ ] `invalid-sku`: pending
- [ ] `invalid-secret-name`: pending

### app-configuration-parameters / Microsoft.KeyVault/vaults/secrets / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### app-configuration-parameters / Microsoft.KeyVault/vaults/secrets / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### app-configuration-parameters / Microsoft.KeyVault/vaults/secrets / Delete

- [x] `not-found`: captured HTTP 405; cleanup verified

### database-migration-service / Microsoft.DataMigration/services / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 400; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 400; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified

### database-migration-service / Microsoft.DataMigration/services / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### database-migration-service / Microsoft.DataMigration/services / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### database-migration-service / Microsoft.DataMigration/services / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### database-migration-service / Microsoft.DataMigration/services/projects / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 400; cleanup verified
- [x] `invalid-location`: captured HTTP 400; cleanup verified
- [x] `empty-body`: captured HTTP 400; cleanup verified
- [x] `missing-location`: captured HTTP 400; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 400; cleanup verified
- [x] `invalid-source-platform`: captured HTTP 404; cleanup verified

### database-migration-service / Microsoft.DataMigration/services/projects / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### database-migration-service / Microsoft.DataMigration/services/projects / ListByResourceGroup

- [x] `empty-list`: captured HTTP 404; cleanup verified

### database-migration-service / Microsoft.DataMigration/services/projects / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### database-migration-service / Microsoft.DataMigration/services/projects/tasks / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### database-migration-service / Microsoft.DataMigration/services/projects/tasks / Get

- [ ] `not-found`: pending

### database-migration-service / Microsoft.DataMigration/services/projects/tasks / ListByResourceGroup

- [ ] `empty-list`: pending

### database-migration-service / Microsoft.DataMigration/services/projects/tasks / Delete

- [ ] `not-found`: pending

### service-discovery / Microsoft.Network/privateDnsZones / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `missing-location`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified

### service-discovery / Microsoft.Network/privateDnsZones / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### service-discovery / Microsoft.Network/privateDnsZones / ListByResourceGroup

- [x] `empty-list`: captured HTTP 400; cleanup verified

### service-discovery / Microsoft.Network/privateDnsZones / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### service-discovery / Microsoft.App/managedEnvironments / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `missing-location`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified

### service-discovery / Microsoft.App/managedEnvironments / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### service-discovery / Microsoft.App/managedEnvironments / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### service-discovery / Microsoft.App/managedEnvironments / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### service-discovery / Microsoft.App/managedEnvironments/daprComponents / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### service-discovery / Microsoft.App/managedEnvironments/daprComponents / Get

- [ ] `not-found`: pending

### service-discovery / Microsoft.App/managedEnvironments/daprComponents / ListByResourceGroup

- [ ] `empty-list`: pending

### service-discovery / Microsoft.App/managedEnvironments/daprComponents / Delete

- [ ] `not-found`: pending

### service-discovery / Microsoft.App/managedEnvironments/storages / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### service-discovery / Microsoft.App/managedEnvironments/storages / Get

- [ ] `not-found`: pending

### service-discovery / Microsoft.App/managedEnvironments/storages / ListByResourceGroup

- [ ] `empty-list`: pending

### service-discovery / Microsoft.App/managedEnvironments/storages / Delete

- [ ] `not-found`: pending

### service-discovery / Microsoft.App/containerApps / CreateOrUpdate

- [x] `valid-minimal`: captured HTTP 404; cleanup verified
- [x] `missing-api-version`: captured HTTP 400; cleanup verified
- [x] `unsupported-api-version`: captured HTTP 404; cleanup verified
- [x] `invalid-location`: captured HTTP 404; cleanup verified
- [x] `empty-body`: captured HTTP 404; cleanup verified
- [x] `missing-location`: captured HTTP 404; cleanup verified
- [x] `null-properties`: captured HTTP 404; cleanup verified
- [x] `invalid-tags-shape`: captured HTTP 404; cleanup verified
- [x] `missing-managed-environment-id`: captured HTTP 404; cleanup verified
- [x] `missing-managed-environment-reference`: captured HTTP 404; cleanup verified
- [x] `missing-containers`: captured HTTP 404; cleanup verified
- [x] `invalid-scale`: captured HTTP 404; cleanup verified

### service-discovery / Microsoft.App/containerApps / Get

- [x] `not-found`: captured HTTP 404; cleanup verified

### service-discovery / Microsoft.App/containerApps / ListByResourceGroup

- [x] `empty-list`: captured HTTP 200; cleanup verified

### service-discovery / Microsoft.App/containerApps / Delete

- [x] `not-found`: captured HTTP 204; cleanup verified

### service-discovery / Microsoft.App/containerApps/authConfigs / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### service-discovery / Microsoft.App/containerApps/authConfigs / Get

- [ ] `not-found`: pending

### service-discovery / Microsoft.App/containerApps/authConfigs / ListByResourceGroup

- [ ] `empty-list`: pending

### service-discovery / Microsoft.App/containerApps/authConfigs / Delete

- [ ] `not-found`: pending

### service-discovery / Microsoft.App/jobs / CreateOrUpdate

- [ ] `valid-minimal`: pending
- [ ] `missing-api-version`: pending
- [ ] `unsupported-api-version`: pending
- [ ] `invalid-location`: pending
- [ ] `empty-body`: pending
- [ ] `missing-location`: pending
- [ ] `null-properties`: pending
- [ ] `invalid-tags-shape`: pending

### service-discovery / Microsoft.App/jobs / Get

- [ ] `not-found`: pending

### service-discovery / Microsoft.App/jobs / ListByResourceGroup

- [ ] `empty-list`: pending

### service-discovery / Microsoft.App/jobs / Delete

- [ ] `not-found`: pending

