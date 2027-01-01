import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateArmValue, expandDeploymentTemplate } from '../../azure-control-plane/src/server-support.mjs';

test('ARM template expansion accepts languageVersion 2 symbolic resource objects and parent links', () => {
  const expanded = expandDeploymentTemplate({
    subscriptionId: '00000000-0000-0000-0000-000000000000',
    resourceGroupName: 'rg-symbolic',
    parameters: {
      location: { value: 'eastus' },
      storageAccountName: { value: 'gssymbolic001' },
      queueName: { value: 'jobs' },
    },
    template: {
      $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
      languageVersion: '2.0',
      contentVersion: '1.0.0.0',
      parameters: {
        location: { type: 'string' },
        storageAccountName: { type: 'string' },
        queueName: { type: 'string' },
      },
      resources: {
        account: {
          type: 'Microsoft.Storage/storageAccounts',
          apiVersion: '2023-01-01',
          name: "[parameters('storageAccountName')]",
          location: "[parameters('location')]",
          kind: 'StorageV2',
          sku: { name: 'Standard_LRS' },
          properties: { minimumTlsVersion: 'TLS1_2' },
        },
        queueService: {
          type: 'Microsoft.Storage/storageAccounts/queueServices',
          apiVersion: '2023-01-01',
          name: 'default',
          parent: 'account',
        },
        queue: {
          type: 'Microsoft.Storage/storageAccounts/queueServices/queues',
          apiVersion: '2023-01-01',
          name: "[parameters('queueName')]",
          parent: 'queueService',
          properties: {},
        },
      },
      outputs: {
        queueName: { type: 'string', value: "[parameters('queueName')]" },
      },
    },
  });

  const resourceTypePaths = expanded.operations
    .filter(operation => operation.kind === 'resource')
    .map(operation => operation.providerRoute.typePath);

  assert.deepEqual(resourceTypePaths, [
    'storageAccounts/gssymbolic001',
    'storageAccounts/gssymbolic001/queueServices/default',
    'storageAccounts/gssymbolic001/queueServices/default/queues/jobs',
  ]);
  assert.equal(expanded.outputs.queueName.value, 'jobs');
});

test('ARM template expansion accepts subscription nested deployments and child resources', () => {
  const expanded = expandDeploymentTemplate({
    subscriptionId: '00000000-0000-0000-0000-000000000000',
    parameters: {
      location: { value: 'eastus' },
      resourceGroupName: { value: 'rg-nested' },
      storageAccountName: { value: 'gsnested001' },
      containerName: { value: 'payloads' },
    },
    template: {
      $schema: 'https://schema.management.azure.com/schemas/2018-05-01/subscriptionDeploymentTemplate.json#',
      contentVersion: '1.0.0.0',
      parameters: {
        location: { type: 'string' },
        resourceGroupName: { type: 'string' },
        storageAccountName: { type: 'string' },
        containerName: { type: 'string' },
      },
      resources: [
        {
          type: 'Microsoft.Resources/resourceGroups',
          apiVersion: '2022-09-01',
          name: "[parameters('resourceGroupName')]",
          location: "[parameters('location')]",
        },
        {
          type: 'Microsoft.Resources/deployments',
          apiVersion: '2022-09-01',
          name: 'nested-workload',
          resourceGroup: "[parameters('resourceGroupName')]",
          properties: {
            mode: 'Incremental',
            parameters: {
              location: { value: "[parameters('location')]" },
              storageAccountName: { value: "[parameters('storageAccountName')]" },
              containerName: { value: "[parameters('containerName')]" },
            },
            template: {
              $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
              contentVersion: '1.0.0.0',
              parameters: {
                location: { type: 'string' },
                storageAccountName: { type: 'string' },
                containerName: { type: 'string' },
              },
              resources: [
                {
                  type: 'Microsoft.Storage/storageAccounts',
                  apiVersion: '2023-01-01',
                  name: "[parameters('storageAccountName')]",
                  location: "[parameters('location')]",
                  kind: 'StorageV2',
                  sku: { name: 'Standard_LRS' },
                  resources: [
                    {
                      type: 'blobServices',
                      apiVersion: '2023-01-01',
                      name: 'default',
                      resources: [
                        {
                          type: 'containers',
                          apiVersion: '2023-01-01',
                          name: "[parameters('containerName')]",
                          properties: { publicAccess: 'None' },
                        },
                      ],
                    },
                  ],
                },
              ],
              outputs: {
                containerName: { type: 'string', value: "[parameters('containerName')]" },
              },
            },
          },
        },
      ],
      outputs: {
        containerName: { type: 'string', value: "[parameters('containerName')]" },
      },
    },
  });

  const resourceTypePaths = expanded.operations
    .filter(operation => operation.kind === 'resource')
    .map(operation => operation.providerRoute.typePath);

  assert.deepEqual(resourceTypePaths, [
    'storageAccounts/gsnested001',
    'storageAccounts/gsnested001/blobServices/default',
    'storageAccounts/gsnested001/blobServices/default/containers/payloads',
  ]);
  assert.equal(expanded.deploymentOutputs['nested-workload'].containerName.value, 'payloads');
  assert.equal(expanded.outputs.containerName.value, 'payloads');
});

// Expected shapes follow the Azure ARM resource ID function documentation.
test('ARM resource ID functions include scope and interleave child resource names', () => {
  const context = { __subscriptionId: 'sub-local', __resourceGroupName: 'rg-local' };
  const cases = [
    ["[resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', 'identity')]", '/subscriptions/sub-local/resourceGroups/rg-local/providers/Microsoft.ManagedIdentity/userAssignedIdentities/identity'],
    ["[resourceId('rg-other', 'Microsoft.Storage/storageAccounts', 'store')]", '/subscriptions/sub-local/resourceGroups/rg-other/providers/Microsoft.Storage/storageAccounts/store'],
    ["[resourceId('sub-other', 'rg-other', 'Microsoft.Storage/storageAccounts/blobServices/containers', 'store', 'default', 'raw')]", '/subscriptions/sub-other/resourceGroups/rg-other/providers/Microsoft.Storage/storageAccounts/store/blobServices/default/containers/raw'],
    ["[subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'reader')]", '/subscriptions/sub-local/providers/Microsoft.Authorization/roleDefinitions/reader'],
    ["[subscriptionResourceId('sub-other', 'Microsoft.Authorization/roleDefinitions', 'reader')]", '/subscriptions/sub-other/providers/Microsoft.Authorization/roleDefinitions/reader'],
    ["[extensionResourceId('/subscriptions/sub-local/resourceGroups/rg-local', 'Microsoft.Authorization/locks', 'lock')]", '/subscriptions/sub-local/resourceGroups/rg-local/providers/Microsoft.Authorization/locks/lock'],
  ];
  for (const [expression, expected] of cases) assert.equal(evaluateArmValue(expression, context), expected);
  assert.throws(() => evaluateArmValue("[resourceId('Microsoft.Storage/storageAccounts/blobServices/containers', 'store')]", context), /one name/);
});


test('inner scope nested deployment defaults use the target resource group location', () => {
  const expanded = expandDeploymentTemplate({
    subscriptionId: 'sub-local', resourceGroupName: 'parent', resourceGroupLocation: 'eastus',
    resourceGroupLocations: { existing: 'westus' },
    template: {
      resources: [
        ...['existing', 'created'].map(name => ({
          type: 'Microsoft.Resources/deployments', name, resourceGroup: name,
          properties: { expressionEvaluationOptions: { scope: 'inner' }, template: {
            parameters: { location: { type: 'string', defaultValue: '[resourceGroup().location]' } },
            resources: [{ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', name: 'identity', apiVersion: '2023-01-31', location: "[parameters('location')]" }],
          } },
        })),
        { type: 'Microsoft.Resources/resourceGroups', name: 'created', location: 'northeurope', apiVersion: '2022-09-01' },
      ],
    },
  });
  const locations = Object.fromEntries(expanded.operations.filter(op => op.kind === 'resource').map(op => [op.providerRoute.resourceGroupName, op.body.location]));
  assert.deepEqual(locations, { existing: 'westus', created: 'northeurope' });
});
