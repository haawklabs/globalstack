import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { listBuiltinRoles } from '../../azure-control-plane/src/builtin-role-definitions.mjs';
import { createArmAuthorizer } from '../../azure-control-plane/src/arm-authorization.mjs';
import { dataOperations, mayOperate } from '../../azure-data-plane/src/role-access.mjs';
import { TypedInventory } from '../../core/src/group-inventory.mjs';

const subscription = '00000000-0000-0000-0000-000000000000', group = `/subscriptions/${subscription}/resourceGroups/roles`;
const definition = guid => `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${guid}`;
const principal = randomUUID(), scope = `${group}/providers/Microsoft.Storage/storageAccounts/rolesdata`;
const names = new Map(listBuiltinRoles().map(role => [role.roleName, role.id]));
const assignment = (guid, at = scope, extra = {}) => ({ type: 'Microsoft.Authorization/roleAssignments', properties: { scope: at, principalId: principal, roleDefinitionId: definition(guid), ...extra } });
const storeOf = entries => { const resources = new TypedInventory(); for (const [key, value] of entries) resources.set(key, value); return { resources }; };
const store = (assignments, roles = []) => storeOf([...roles.map(({ entry }) => entry), ...assignments.map((item, index) => [String(index), item])]);
const may = (operation, ...assignments) => mayOperate({ store: store(assignments), principal, scope, operations: [operation] });

// What Azure decides, by the permissions that Microsoft Learn lists for each operation and the published role definitions.
const everything = ['Owner', 'Contributor'];
const readers = [...everything, 'App Compliance Automation Administrator', 'App Compliance Automation Reader', 'Azure Resilience Management Drills Target Resource Administrator',
  'Azure Resilience Management Drills Target Resource Contributor', 'Log Analytics Contributor', 'Log Analytics Reader', 'Managed Application Contributor Role', 'Managed Application Operator Role',
  'Managed Application Publisher Operator', 'Monitoring Contributor', 'Monitoring Policy Contributor', 'Monitoring Reader', 'Reader', 'Resource Policy Contributor', 'Role Based Access Control Administrator', 'User Access Administrator'];
const accountOwners = ['Avere Contributor', 'Azure AI Administrator', 'Azure Local Migrate Owner', 'Azure Migrate Owner', 'Storage Account Contributor'];
const accountWriters = [...accountOwners, 'Azure Local Migrate Execute Expert', 'Azure Migrate Decide and Plan Expert', 'Azure Migrate Execute Expert'];
const sap = ['Azure Center for SAP solutions reader', 'Azure Center for SAP solutions service role'], sapAdministrator = 'Azure Center for SAP solutions administrator';
const migration = ['SqlMI Migration Role', 'SqlVM Migration Role'], registry = 'Azure Red Hat OpenShift Image Registry Operator', compliance = 'App Compliance Automation Administrator';
const blobOwners = ['Storage Blob Data Owner', 'Avere Operator', 'VM Restore Operator', registry];
const blobWriters = [...blobOwners, 'CosmosDB Fleet Analytics Storage Data Writer', 'Storage Blob Data Contributor', 'Storage Actions Blob Data Operator'];
const blobReaders = [...blobWriters, 'Storage Blob Data Reader', 'Defender Sensitive Data Discovery', 'Defender Storage Malware Data Scanner', 'Defender for Storage Data Scanner', 'Storage Connector Contributor', 'Storage DataShare Contributor'];
const queues = 'Storage Queue Data Contributor', processor = 'Storage Queue Data Message Processor', tables = 'Storage Table Data Contributor';
const vaultOwners = ['Key Vault Administrator', 'Key Vault Secrets Officer'], secretReaders = [...vaultOwners, 'Key Vault Certificate User', 'Key Vault Secrets User'];
const searchService = ['Search Service Contributor'], searchIndexes = [...searchService, 'Azure AI Administrator'], documents = ['Search Index Data Contributor'], bus = 'Azure Service Bus Data Owner';
const cognitive = ['Cognitive Services User', 'Cognitive Services Data Contributor (Preview)', 'Foundry User'], safety = [...cognitive, 'Azure AI Developer'];
const openAi = [...safety, 'Cognitive Services OpenAI Contributor', 'Cognitive Services OpenAI User'], cognitiveReader = 'Cognitive Services Data Reader';
const insights = [...readers, 'Data Purger'];
const twinsOwner = ['Azure Digital Twins Data Owner'], twinsReaders = [...twinsOwner, 'Azure Digital Twins Data Reader'];
const expected = {
  ...Object.fromEntries(['models', 'digitaltwins', 'digitaltwins/relationships'].flatMap(collection =>
    ['read', 'write', 'delete'].map(verb => [`twins.${collection}.${verb}`, verb === 'read' ? twinsReaders : twinsOwner]))),
  'twins.query': twinsReaders,
  'eventhub.send': ['Azure Event Hubs Data Owner', 'Azure Event Hubs Data Sender'],
  'databricks.workspace.admit': [...everything, 'Defender Databricks Operator'],
  'durable.hello': ['Durable Task Data Contributor', 'Durable Task Data Reader', 'Durable Task Worker'],
  'durable.read': ['Durable Task Data Contributor', 'Durable Task Data Reader'],
  'durable.metadata.read': ['Durable Task Data Contributor', 'Durable Task Data Reader'],
  'durable.write': ['Durable Task Data Contributor'],
  'durable.delete': ['Durable Task Data Contributor'],
  'durable.execute': ['Durable Task Data Contributor', 'Durable Task Worker'],
  'insights.app.query': [...insights, 'Issue Contributor', 'Application Insights Snapshot Debugger', 'Application Insights Component Contributor', 'Website Contributor', 'Azure AI Administrator'],
  'insights.workspace.query': [...insights, 'Defender Unified RBAC Scoped Reader', 'Defender Unified RBAC Data Manager', 'Defender Unified RBAC Reader',
    'Defender Unified RBAC Responder', 'Defender Unified RBAC Contributor and Responder', 'Security Reader', 'Security Admin', 'Microsoft Sentinel Reader',
    'Microsoft Sentinel Responder', 'Microsoft Sentinel Contributor'],
  'blob.service.read': [...readers, ...accountWriters, ...sap, sapAdministrator, ...migration, registry, 'Defender Storage Automated Malware Remediation', 'Defender for Storage Data Scanner', 'Defender for Storage Scanner Operator',
    'Storage Account Backup Contributor', 'Storage Actions Task Assignment Contributor', 'Storage Connector Contributor', 'Storage DataShare Contributor'],
  'blob.service.write': [...everything, ...accountWriters, ...migration, compliance, 'Defender Storage Automated Malware Remediation', 'Defender for Storage Scanner Operator', 'Storage Account Backup Contributor'],
  'blob.container.read': [...readers, ...accountWriters, ...blobReaders, ...sap, sapAdministrator, ...migration, 'Defender Storage Malware Operator', 'Storage Account Backup Contributor'],
  'blob.container.write': [...everything, ...accountWriters, ...blobWriters, compliance, 'Storage Account Backup Contributor', 'Storage Connector Contributor'],
  'blob.container.delete': [...everything, ...accountOwners, ...blobOwners, 'Storage Blob Data Contributor'],
  'blob.read': [...blobReaders, 'Avere Contributor', sapAdministrator],
  'blob.write': [...blobWriters, 'Avere Contributor', 'Storage Connector Contributor'],
  'blob.create': [...blobWriters, 'Avere Contributor', 'Storage Connector Contributor'],
  'blob.delete': [...blobWriters, 'Avere Contributor', 'Defender Storage Automated Malware Remediation', 'Defender for Storage Data Scanner'],
  'blob.version.delete': ['Storage Blob Data Owner'],
  'queue.read': [...readers, ...accountWriters, queues, 'Storage Queue Data Reader'],
  'queue.write': [...everything, ...accountWriters, queues],
  'queue.delete': [...everything, ...accountOwners, queues],
  'queue.message.add': [queues, 'Storage Queue Data Message Sender'],
  'queue.message.peek': [queues, processor, 'Storage Queue Data Reader'],
  'queue.message.get': [queues, processor],
  'queue.message.update': [queues],
  'queue.message.delete': [queues, processor],
  'queue.message.clear': [queues],
  'table.service.read': [...readers, ...accountWriters],
  'table.read': [...readers, ...accountWriters, tables, 'Storage Table Data Reader'],
  'table.write': [...everything, ...accountWriters, tables],
  'table.delete': [...everything, ...accountOwners, tables],
  'table.entity.read': [tables, 'Storage Table Data Reader'],
  'table.entity.insert': [tables], 'table.entity.update': [tables], 'table.entity.upsert': [tables], 'table.entity.delete': [tables], 'table.batch': [tables],
  'secret.list': [...secretReaders, 'Key Vault Reader'],
  'secret.get': secretReaders,
  'secret.set': [...vaultOwners, 'Operator Nexus Key Vault Writer Service Role (Preview)'],
  'secret.update': vaultOwners, 'secret.delete': vaultOwners,
  // Microsoft Learn: Owner and Contributor can list search objects, but not create or change them with a token.
  'search.index.read': [...readers, ...searchIndexes], 'search.index.write': searchIndexes, 'search.index.delete': searchIndexes,
  'search.datasource.read': [...readers, ...searchService], 'search.datasource.write': searchService, 'search.datasource.delete': searchService,
  'search.indexer.read': [...readers, ...searchService], 'search.indexer.write': searchService, 'search.indexer.delete': searchService,
  'search.document.read': [...documents, 'Search Index Data Reader'], 'search.document.write': documents, 'search.document.delete': documents, 'search.document.batch': documents,
  'servicebus.send': [bus, 'Azure Service Bus Data Sender'], 'servicebus.receive': [bus, 'Azure Service Bus Data Receiver'],
  'servicebus.connect': [bus, 'Azure Service Bus Data Sender', 'Azure Service Bus Data Receiver'],
  'openai.chat/completions': openAi, 'openai.embeddings': openAi, 'openai.responses.write': openAi, 'openai.responses.read': [...openAi, cognitiveReader], 'openai.responses.delete': openAi,
  'safety.analyze': safety, 'safety.shieldPrompt': safety, 'safety.blocklist.read': [...safety, cognitiveReader], 'safety.blocklist.write': safety, 'safety.blocklist.delete': safety, 'safety.blocklist.items': [...safety, cognitiveReader],
  'language.analyze': [...cognitive, 'Cognitive Services Language Owner', 'Cognitive Services Language Reader', 'Cognitive Services Language Writer'],
};

// The roles that each operation accepted in 0.1.10, when every service had a list of its own.
const blobData = ['Storage Blob Data Contributor', 'Storage Blob Data Owner'], before = operation => {
  if (operation === 'eventhub.send') return expected[operation];
  if (operation.startsWith('durable.')) return ['Durable Task Data Contributor'];
  if (operation === 'databricks.workspace.admit') return everything;
  if (operation.startsWith('insights.')) return [...everything, 'Reader', 'Monitoring Reader', 'Monitoring Contributor', 'Log Analytics Reader', 'Log Analytics Contributor'];
  if (operation === 'blob.service.write') return ['Storage Account Contributor', ...everything];
  if (operation.startsWith('blob.')) return operation.endsWith('read') ? [...blobData, 'Storage Blob Data Reader'] : blobData;
  if (operation.startsWith('queue.')) return [queues];
  if (operation.startsWith('table.')) return [tables];
  if (operation.startsWith('secret.')) return ['secret.list', 'secret.get'].includes(operation) ? ['Key Vault Secrets Officer', 'Key Vault Certificate User', 'Key Vault Secrets User'] : ['Key Vault Secrets Officer'];
  if (operation.startsWith('search.document.')) return operation.endsWith('read') ? [...documents, 'Search Index Data Reader'] : documents;
  if (operation.startsWith('search.')) return searchService;
  if (operation.startsWith('servicebus.') || operation.startsWith('twins.')) return expected[operation];
  if (operation.startsWith('openai.')) return ['Cognitive Services OpenAI Contributor', 'Cognitive Services OpenAI User', 'Cognitive Services User'];
  return operation === 'language.analyze' ? ['Cognitive Services User', 'Cognitive Services Language Owner', 'Cognitive Services Language Reader', 'Cognitive Services Language Writer'] : ['Cognitive Services User'];
};

test('catalog grants cover the mapped operations and exclude conditional data grants', () => {
  assert.deepEqual(Object.keys(expected).sort(), Object.keys(dataOperations).sort());
  const removed = {};
  for (const [operation, roles] of Object.entries(expected)) {
    for (const name of roles) assert.ok(names.has(name), name);
    const permitted = [...names].filter(([, guid]) => may(operation, assignment(guid))).map(([name]) => name);
    assert.deepEqual(permitted.sort(), [...new Set(roles)].sort(), operation);
    const lost = before(operation).filter(name => !permitted.includes(name));
    if (lost.length) removed[operation] = lost.sort();
  }
  // Blob and Table data roles do not read service properties, and of the blob roles only Owner deletes a version.
  assert.deepEqual(removed, { 'blob.service.read': ['Storage Blob Data Contributor', 'Storage Blob Data Owner', 'Storage Blob Data Reader'], 'blob.version.delete': ['Storage Blob Data Contributor'],
    'table.service.read': [tables] });
});

function custom(permissions, assignableScopes = [group]) {
  const guid = randomUUID(), id = definition(guid);
  return { guid, entry: [id.toLowerCase(), { id, type: 'Microsoft.Authorization/roleDefinitions', properties: { assignableScopes, permissions } }] };
}
const queueAdd = 'Microsoft.Storage/storageAccounts/queueServices/queues/messages/add/action', queueRead = 'Microsoft.Storage/storageAccounts/queueServices/queues/messages/read', queueDelete = 'Microsoft.Storage/storageAccounts/queueServices/queues/messages/delete';
const decide = (operation, roles, assignments = roles.map(({ guid }) => assignment(guid))) => mayOperate({ store: store(assignments, roles), principal, scope, operations: [operation] });

test('a custom role grants its data actions inside its assignable scopes, minus its exclusions', () => {
  const granted = custom([{ dataActions: [queueAdd] }]);
  assert.equal(decide('queue.message.add', [granted]), true);
  assert.equal(decide('queue.message.peek', [granted]), false);
  assert.equal(decide('queue.message.add', [custom([{ dataActions: [queueAdd] }], [`${group}-other`])]), false, 'outside the assignable scopes');
  assert.equal(decide('queue.message.add', [custom([{ actions: ['*'] }])]), false, 'a management wildcard grants no data action');
  assert.equal(decide('queue.read', [custom([{ dataActions: ['*'] }])]), false, 'a data wildcard grants no management action');
  const wide = ['Microsoft.Storage/*'];
  assert.equal(decide('queue.message.add', [custom([{ dataActions: wide, notDataActions: [queueAdd, queueAdd.replace('add/action', 'write')] }])]), false);
  assert.equal(decide('queue.message.add', [custom([{ dataActions: wide, notDataActions: wide }, { dataActions: [queueAdd] }])]), true, 'an exclusion counts in its own block');
  const excluded = custom([{ dataActions: wide, notDataActions: wide }]);
  assert.equal(decide('queue.message.add', [excluded, granted]), true, 'an exclusion does not take away what another assignment grants');
});

test('an operation without a known permission is refused', () => {
  for (const operation of ['blob.unknown', 'constructor', '']) assert.equal(may(operation, assignment(names.get('Storage Blob Data Owner'))), false, operation);
});

test('permissions needed together can come from two assignments', () => {
  const read = custom([{ dataActions: [queueRead] }]), remove = custom([{ dataActions: [queueDelete] }]);
  assert.deepEqual([[read], [remove], [read, remove]].map(roles => decide('queue.message.get', roles)), [false, false, true]);
});

test('an assignment with a condition, of another principal, or below the scope grants nothing', () => {
  const owner = names.get('Storage Blob Data Owner');
  assert.equal(may('blob.read', assignment(owner)), true);
  for (const extra of [{ condition: '@Resource[x] StringEquals \'y\'', conditionVersion: '2.0' }, { conditionVersion: '2.0' }, { condition: false }, { condition: 0 }, { condition: {} }, { conditionVersion: false }, { principalId: randomUUID() },
    { scope: `${scope}/blobServices/default/containers/a` }, { scope: scope.slice(0, -1) }]) assert.equal(may('blob.read', assignment(owner, scope, extra)), false, JSON.stringify(extra));
});

test('a built-in role is the same for management and data whatever subscription its ID names, and a custom role is not', () => {
  const elsewhere = guid => ({ roleDefinitionId: definition(guid).replace(subscription, randomUUID()) }), action = 'Microsoft.Storage/storageAccounts/read';
  const manages = at => createArmAuthorizer({ store: at, subscriptionId: () => subscription }).allowed({ principal }, scope, action);
  for (const [operation, roles] of Object.entries(expected)) assert.equal(may(operation, assignment('', scope, elsewhere(names.get(roles[0])))), true, operation);
  const reader = names.get('Reader'), foreign = store([assignment('', scope, elsewhere(reader))]);
  const reads = (at, who, target) => mayOperate({ store: at, principal: who, scope: target, operations: ['blob.service.read'] });
  assert.deepEqual([manages(foreign), reads(foreign, principal, `${scope.toUpperCase()}/blobServices/default`)], [true, true]);
  assert.deepEqual([[randomUUID(), scope], [undefined, scope], [principal, `${scope}2`], [principal, group]]
    .map(([who, at]) => reads(foreign, who, at)), Array(4).fill(false));
  assert.equal(mayOperate({ store: foreign, principal, scope, operations: ['blob.service.write'] }), false);
  assert.equal(reads(store([assignment(reader, scope, { condition: 'x' })]), principal, scope), false);
  const own = custom([{ actions: [action], dataActions: [queueAdd] }]);
  for (const [extra, held] of [[{}, true], [elsewhere(own.guid), false]]) {
    const assignments = [assignment(own.guid, scope, extra)];
    assert.deepEqual([manages(store(assignments, [own])), decide('queue.message.add', [own], assignments)], [held, held]);
  }
});
