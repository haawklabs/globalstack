import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedLocations, identityPath, policyFixture, subscriptionScope } from './azure-policy-fixture.mjs';

const definitionId = name => `${subscriptionScope}/providers/Microsoft.Authorization/policyDefinitions/${name}`;
const identityApi = '2023-01-31';
const storageApi = '2023-05-01';
const filter = text => `&$filter=${encodeURIComponent(text)}`;

test('policy states report compliant, non-compliant and exempt resources for audit and DoNotEnforce assignments', async t => {
  const f = await policyFixture(t, ['policy-rg', 'excluded-rg']);
  const group = f.group('policy-rg');
  for (const [name, location] of [['west', 'westus2'], ['east', 'eastus'], ['north', 'northeurope']]) {
    assert.ok((await f.call('PUT', identityPath(group, name), { location }, identityApi)).status < 300);
  }
  assert.ok((await f.call('PUT', identityPath(f.group('excluded-rg'), 'east'), { location: 'eastus' }, identityApi)).status < 300);
  assert.equal((await f.definition('allowed-locations', allowedLocations)).status, 201);
  const assignment = (await f.assign(subscriptionScope, 'locations', { policyDefinitionId: definitionId('allowed-locations'), enforcementMode: 'DoNotEnforce',
    notScopes: [f.group('excluded-rg')], parameters: { listOfAllowedLocations: { value: ['westus2'] } } })).body;
  assert.equal((await f.definition('audit-identities', { mode: 'All', policyRule: { if: { allOf: [
    { field: 'type', equals: 'Microsoft.ManagedIdentity/userAssignedIdentities' }, { field: "tags['owner']", exists: false }] }, then: { effect: 'audit' } } })).status, 201);
  assert.equal((await f.assign(group, 'audit-owner', { policyDefinitionId: definitionId('audit-identities') })).status, 201);
  assert.equal((await f.call('PUT', `${identityPath(group, 'north')}/providers/Microsoft.Authorization/policyExemptions/north-waiver`,
    { properties: { policyAssignmentId: assignment.id, exemptionCategory: 'Waiver' } }, '2022-07-01-preview')).status, 201);

  const results = await f.states(subscriptionScope, 'queryResults', filter(`policyAssignmentId eq '${assignment.id}'`));
  assert.equal(results.status, 200);
  assert.equal(results.body['@odata.count'], 3, 'the excluded resource group is not evaluated');
  const byResource = Object.fromEntries(results.body.value.map(item => [item.resourceId.split('/').at(-1), item]));
  assert.equal(byResource.west.complianceState, 'Compliant');
  assert.equal(byResource.west.isCompliant, true);
  assert.equal(byResource.east.complianceState, 'NonCompliant', 'DoNotEnforce still reports compliance');
  assert.equal(byResource.north.complianceState, 'Exempt');
  assert.equal(byResource.east.policyDefinitionAction, 'deny');
  assert.equal(byResource.east.policyAssignmentId, assignment.id.toLowerCase());
  assert.equal(byResource.east.policyDefinitionId, definitionId('allowed-locations').toLowerCase());
  assert.equal(byResource.east.resourceType, 'microsoft.managedidentity/userassignedidentities');
  assert.equal(byResource.east.resourceGroup, 'policy-rg');
  assert.ok(byResource.east['@odata.context'].endsWith('#latest/$entity'));

  const nonCompliant = await f.states(group, 'queryResults', filter("ComplianceState eq 'NonCompliant'"));
  assert.deepEqual(nonCompliant.body.value.map(item => `${item.policyAssignmentName}:${item.resourceId.split('/').at(-1)}`).sort(),
    ['audit-owner:east', 'audit-owner:north', 'audit-owner:west', 'locations:east']);
  const top = await f.states(group, 'queryResults', `${filter("ComplianceState eq 'NonCompliant'")}&$top=1&$select=ResourceId,ComplianceState`);
  assert.equal(top.body.value.length, 1);
  assert.deepEqual(Object.keys(top.body.value[0]).sort(), ['@odata.context', '@odata.id', 'complianceState', 'resourceId']);

  const summary = await f.states(subscriptionScope, 'summarize');
  assert.equal(summary.status, 200);
  const results0 = summary.body.value[0].results;
  assert.equal(results0.nonCompliantResources, 3);
  assert.equal(results0.nonCompliantPolicies, 2);
  const assignments = Object.fromEntries(summary.body.value[0].policyAssignments.map(item => [item.policyAssignmentId.split('/').at(-1), item]));
  assert.equal(assignments.locations.results.nonCompliantResources, 1);
  assert.deepEqual(assignments.locations.results.resourceDetails.sort((a, b) => a.complianceState.localeCompare(b.complianceState)),
    [{ complianceState: 'compliant', count: 1 }, { complianceState: 'exempt', count: 1 }, { complianceState: 'noncompliant', count: 1 }]);
  assert.equal(assignments.locations.policyDefinitions[0].effect, 'deny');

  const forAssignment = await f.states(assignment.id, 'summarize');
  assert.deepEqual(forAssignment.body.value[0].policyAssignments.map(item => item.policyAssignmentId), [assignment.id.toLowerCase()]);

  assert.ok((await f.call('PUT', identityPath(group, 'east'), { location: 'eastus', tags: { owner: 'me' } }, identityApi)).status < 300);
  const fixed = await f.states(identityPath(group, 'east'), 'queryResults');
  assert.deepEqual(fixed.body.value.map(item => `${item.policyAssignmentName}:${item.complianceState}`).sort(), ['audit-owner:Compliant', 'locations:NonCompliant']);
  assert.equal((await f.states(subscriptionScope, 'queryResults', '&$apply=groupby((ResourceId))')).status, 501);
});

test('auditIfNotExists is compliant once the related resource exists, and resources outside the if are not applicable', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('logs-container', { mode: 'Indexed', policyRule: {
    if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts' },
    then: { effect: 'auditIfNotExists', details: { type: 'Microsoft.Storage/storageAccounts/blobServices/containers', name: 'logs',
      existenceCondition: { field: 'Microsoft.Storage/storageAccounts/blobServices/containers/publicAccess', notEquals: 'Blob' } } } } })).status, 201);
  const assignment = (await f.assign(subscriptionScope, 'logs-container', { policyDefinitionId: definitionId('logs-container') })).body;
  const account = `${f.group('policy-rg')}/providers/Microsoft.Storage/storageAccounts/audited01`;
  assert.ok((await f.call('PUT', account, { location: 'westus2', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} }, storageApi)).status < 300);
  assert.ok((await f.call('PUT', identityPath(f.group('policy-rg'), 'unrelated'), { location: 'westus2' }, identityApi)).status < 300);
  for (let attempt = 0; attempt < 5; attempt += 1) await f.call('GET', account, undefined, storageApi);
  const before = await f.states(assignment.id, 'queryResults');
  assert.deepEqual(before.body.value.map(item => [item.resourceId.split('/').at(-1), item.complianceState]), [['audited01', 'NonCompliant']]);
  assert.equal(before.body.value[0].policyDefinitionAction, 'auditifnotexists');
  assert.ok((await f.call('PUT', `${account}/blobServices/default/containers/logs`, { properties: { publicAccess: 'None' } }, storageApi)).status < 300);
  const after = await f.states(assignment.id, 'queryResults');
  assert.equal(after.body.value[0].complianceState, 'Compliant');
});

test('policy states for initiatives carry the set and reference IDs, and evaluation can be triggered', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('allowed-locations', allowedLocations)).status, 201);
  const setPath = `${subscriptionScope}/providers/Microsoft.Authorization/policySetDefinitions/baseline`;
  assert.equal((await f.call('PUT', setPath, { properties: { policyDefinitions: [{ policyDefinitionId: definitionId('allowed-locations'),
    policyDefinitionReferenceId: 'Locations', parameters: { listOfAllowedLocations: { value: ['westus2'] } } }] } })).status, 201);
  assert.equal((await f.assign(subscriptionScope, 'baseline', { policyDefinitionId: setPath, enforcementMode: 'DoNotEnforce' })).status, 201);
  assert.ok((await f.call('PUT', identityPath(f.group('policy-rg'), 'east'), { location: 'eastus' }, identityApi)).status < 300);
  const results = await f.states(setPath, 'queryResults');
  assert.equal(results.body.value.length, 1);
  assert.equal(results.body.value[0].policySetDefinitionId, setPath.toLowerCase());
  assert.equal(results.body.value[0].policyDefinitionReferenceId, 'locations');
  assert.equal(results.body.value[0].complianceState, 'NonCompliant');

  const trigger = await f.states(subscriptionScope, 'triggerEvaluation');
  assert.equal(trigger.status, 202);
  const location = new URL(trigger.headers.get('location'));
  const status = await f.call('GET', location.pathname, undefined, '2019-10-01');
  assert.equal(status.status, 200);
  assert.equal(status.body.status, 'Succeeded');
  assert.equal((await f.call('POST', `${subscriptionScope}/providers/Microsoft.PolicyInsights/policyEvents/default/queryResults`, undefined, '2019-10-01')).status, 501);
});
