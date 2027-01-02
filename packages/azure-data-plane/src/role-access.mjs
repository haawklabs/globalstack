import { isBuiltinRole } from '../../azure-control-plane/src/builtin-role-definitions.mjs';
import { grants, roleGuid, rolePermissions } from '../../azure-control-plane/src/role-permissions.mjs';
import { heldOver, isUnconditional } from '../../core/src/group-inventory.mjs';

const lower = value => typeof value === 'string' ? value.toLowerCase() : '';
const provider = namespace => ({
  action: (name, extra) => ({ action: `${namespace}/${name}`, ...extra }),
  data: name => ({ action: `${namespace}/${name}`, data: true }),
});
const storage = provider('Microsoft.Storage/storageAccounts'), vault = provider('Microsoft.KeyVault/vaults/secrets');
const search = provider('Microsoft.Search/searchServices'), bus = provider('Microsoft.ServiceBus/namespaces/messages');
const cognitive = provider('Microsoft.CognitiveServices/accounts');
const orchestration = provider('Microsoft.DurableTask/schedulers/taskhubs/orchestrations');
const blob = 'blobServices/containers', queue = 'queueServices/queues', table = 'tableServices/tables';
const one = permission => [[permission]];
// Owner and Contributor hold Microsoft.Search/* through "*", but Azure does not let them change search objects with a token.
const searchChange = name => one(search.action(name, { named: true }));

/** Each operation lists alternative sets of permissions. Every permission in a set is required. */
export const dataOperations = Object.freeze({
  ...Object.fromEntries(['models', 'digitaltwins', 'digitaltwins/relationships'].flatMap(collection =>
    ['read', 'write', 'delete'].map(verb => [`twins.${collection}.${verb}`, one(provider('Microsoft.DigitalTwins').data(`${collection}/${verb}`))]))),
  'twins.query': one(provider('Microsoft.DigitalTwins').data('query/action')),
  'eventhub.send': one({ action: 'Microsoft.EventHub/namespaces/eventhubs/send/action', data: true }),
  'databricks.workspace.admit': one({ action: 'Microsoft.Databricks/workspaces/assignWorkspaceAdmin/action' }),
  // Hello precedes the RPC that identifies the caller's operation.
  'durable.hello': ['read', 'metadata/read', 'write', 'delete', 'execute/action'].map(name => [orchestration.data(name)]),
  'durable.read': one(orchestration.data('read')),
  'durable.metadata.read': one(orchestration.data('metadata/read')),
  'durable.write': one(orchestration.data('write')),
  'durable.delete': one(orchestration.data('delete')),
  'durable.execute': one(orchestration.data('execute/action')),
  'insights.app.query': one({ action: 'Microsoft.Insights/components/query/read' }),
  'insights.workspace.query': one({ action: 'Microsoft.OperationalInsights/workspaces/query/read' }),
  'blob.service.read': one(storage.action('blobServices/read')),
  'blob.service.write': one(storage.action('blobServices/write')),
  'blob.container.read': one(storage.action(`${blob}/read`)),
  'blob.container.write': one(storage.action(`${blob}/write`)),
  'blob.container.delete': one(storage.action(`${blob}/delete`)),
  'blob.read': one(storage.data(`${blob}/blobs/read`)),
  'blob.write': one(storage.data(`${blob}/blobs/write`)),
  'blob.create': [[storage.data(`${blob}/blobs/add/action`)], [storage.data(`${blob}/blobs/write`)]],
  'blob.delete': one(storage.data(`${blob}/blobs/delete`)),
  'blob.version.delete': one(storage.data(`${blob}/blobs/deleteBlobVersion/action`)),
  'queue.read': one(storage.action(`${queue}/read`)),
  'queue.write': one(storage.action(`${queue}/write`)),
  'queue.delete': one(storage.action(`${queue}/delete`)),
  'queue.message.add': [[storage.data(`${queue}/messages/add/action`)], [storage.data(`${queue}/messages/write`)]],
  'queue.message.peek': one(storage.data(`${queue}/messages/read`)),
  'queue.message.get': [[storage.data(`${queue}/messages/process/action`)], [storage.data(`${queue}/messages/delete`), storage.data(`${queue}/messages/read`)]],
  'queue.message.update': one(storage.data(`${queue}/messages/write`)),
  'queue.message.delete': [[storage.data(`${queue}/messages/process/action`)], [storage.data(`${queue}/messages/delete`)]],
  'queue.message.clear': one(storage.data(`${queue}/messages/delete`)),
  'table.service.read': one(storage.action('tableServices/read')),
  'table.read': one(storage.action(`${table}/read`)),
  'table.write': one(storage.action(`${table}/write`)),
  'table.delete': one(storage.action(`${table}/delete`)),
  'table.entity.read': one(storage.data(`${table}/entities/read`)),
  'table.entity.insert': [[storage.data(`${table}/entities/add/action`)], [storage.data(`${table}/entities/write`)]],
  'table.entity.update': [[storage.data(`${table}/entities/update/action`)], [storage.data(`${table}/entities/write`)]],
  'table.entity.upsert': [[storage.data(`${table}/entities/write`)], [storage.data(`${table}/entities/add/action`), storage.data(`${table}/entities/update/action`)]],
  'table.entity.delete': one(storage.data(`${table}/entities/delete`)),
  // A batch names its changes in the body, so any of their permissions lets the body be read.
  'table.batch': ['write', 'add/action', 'update/action', 'delete'].map(name => [storage.data(`${table}/entities/${name}`)]),
  'secret.list': one(vault.data('readMetadata/action')),
  'secret.get': one(vault.data('getSecret/action')),
  'secret.set': one(vault.data('setSecret/action')),
  'secret.update': one(vault.data('update/action')),
  'secret.delete': one(vault.data('delete')),
  'search.index.read': one(search.action('indexes/read')),
  'search.index.write': searchChange('indexes/write'),
  'search.index.delete': searchChange('indexes/delete'),
  'search.datasource.read': one(search.action('dataSources/read')),
  'search.datasource.write': searchChange('dataSources/write'),
  'search.datasource.delete': searchChange('dataSources/delete'),
  'search.indexer.read': one(search.action('indexers/read')),
  'search.indexer.write': searchChange('indexers/write'),
  'search.indexer.delete': searchChange('indexers/delete'),
  'search.document.read': one(search.data('indexes/documents/read')),
  'search.document.write': one(search.data('indexes/documents/write')),
  'search.document.delete': one(search.data('indexes/documents/delete')),
  // As for a table batch, the body says which of them are needed.
  'search.document.batch': [[search.data('indexes/documents/write')], [search.data('indexes/documents/delete')]],
  'servicebus.send': one(bus.data('send/action')),
  'servicebus.receive': one(bus.data('receive/action')),
  // A connection presents its token before it says what it will do, so either permission opens it.
  'servicebus.connect': [[bus.data('send/action')], [bus.data('receive/action')]],
  'openai.chat/completions': one(cognitive.data('OpenAI/deployments/chat/completions/action')),
  'openai.embeddings': one(cognitive.data('OpenAI/deployments/embeddings/action')),
  'openai.responses.write': one(cognitive.data('OpenAI/responses/write')),
  'openai.responses.read': one(cognitive.data('OpenAI/responses/read')),
  'openai.responses.delete': one(cognitive.data('OpenAI/responses/delete')),
  'safety.analyze': one(cognitive.data('ContentSafety/text:analyze/action')),
  'safety.shieldPrompt': one(cognitive.data('ContentSafety/text:shieldprompt/action')),
  'safety.blocklist.read': one(cognitive.data('ContentSafety/text/blocklists/read')),
  'safety.blocklist.write': one(cognitive.data('ContentSafety/text/blocklists/write')),
  'safety.blocklist.delete': one(cognitive.data('ContentSafety/text/blocklists/delete')),
  'safety.blocklist.items': one(cognitive.data('ContentSafety/text/blocklists/blockitems/read')),
  'language.analyze': one(cognitive.data('Language/analyze-text/action')),
});

/** Conditional assignments and conditional data permissions do not grant access. */
export function mayOperate({ store, principal, scope, operations }) {
  if (!store || !principal || !scope || !operations.length || !operations.every(operation => Object.hasOwn(dataOperations, operation))) return false;
  const roles = new Map();
  for (const { properties } of heldOver(store.resources, principal, lower(scope))) {
    if (!isUnconditional(properties)) continue;
    const key = `${lower(properties.roleDefinitionId)} ${lower(properties.scope)}`;
    if (!roles.has(key)) roles.set(key, { blocks: rolePermissions(store, properties.roleDefinitionId, properties.scope), builtin: isBuiltinRole(roleGuid(properties.roleDefinitionId)) });
  }
  const permissions = [...roles.values()];
  return operations.every(operation => dataOperations[operation].some(all => all.every(permission =>
    permissions.some(({ blocks, builtin }) => grants(blocks, { ...permission, named: builtin && permission.named }, permission.data ? null : { action: permission.action })))));
}
