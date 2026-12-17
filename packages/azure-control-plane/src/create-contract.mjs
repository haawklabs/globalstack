// The initial responses below come from fixtures/azure-captures. Use the
// standard resource-store lifecycle to drive polling after the initial PUT.
// Only the listed versions have recorded responses. A null sequence is synchronous.
const creating = { status: 201, sequence: ['Creating', 'Succeeded'] };
const updating = { status: 201, sequence: ['Updating', 'Succeeded'] };
const contracts = new Map([
  ['microsoft.apimanagement/service@2023-05-01-preview', { status: 201, sequence: ['Activating', 'Succeeded'] }],
  ['microsoft.app/managedenvironments@2023-05-01', { status: 201, sequence: ['Waiting', 'Succeeded'] }],
  ['microsoft.appconfiguration/configurationstores@2023-03-01', creating],
  ['microsoft.eventgrid/topics@2022-06-15', creating],
  ['microsoft.eventhub/namespaces@2024-01-01', creating],
  ['microsoft.operationalinsights/workspaces@2022-10-01', creating],
  ['microsoft.network/natgateways@2023-09-01', updating],
  ['microsoft.network/virtualnetworks@2023-09-01', updating],
  ['microsoft.network/applicationgatewaywebapplicationfirewallpolicies@2023-09-01', updating],
  ['microsoft.network/loadbalancers@2023-09-01', { status: 201, sequence: ['Succeeded'] }],
  ['microsoft.web/serverfarms@2023-12-01', { status: 200, sequence: null }],
  ['microsoft.managedidentity/userassignedidentities@2023-01-31', { status: 201, resourceLocation: true }],
  ['microsoft.keyvault/vaults@2023-07-01', { status: 200, sequence: ['RegisteringDns', 'Succeeded'] }],
  ['microsoft.network/privatednszones@2020-06-01', { status: 202, body: () => ({}) }],
  ['microsoft.dbforpostgresql/flexibleservers@2023-06-01-preview', {
    status: 202, sequence: ['Creating', 'Succeeded'],
    body: () => ({ operation: 'UpsertServerManagementOperationV2', startTime: new Date().toISOString() }),
  }],
]);

export function createContract(type, version, body) {
  // The synchronous plan captures cover Y1 with no plan settings. A configured
  // Functions plan already has a separate asynchronous client lifecycle.
  if (type.toLowerCase() === 'microsoft.web/serverfarms'
      && (body?.sku?.name !== 'Y1' || Object.keys(body.properties ?? {}).length !== 0)) return undefined;
  return contracts.get(`${type}@${version}`.toLowerCase());
}
