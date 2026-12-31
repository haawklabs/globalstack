import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedLocations, identityPath, policyFixture, sub, subscriptionScope } from './azure-policy-fixture.mjs';

const definitionId = name => `${subscriptionScope}/providers/Microsoft.Authorization/policyDefinitions/${name}`;
const requireTag = {
  displayName: 'Require a tag', mode: 'Indexed',
  parameters: { tagName: { type: 'String' }, effect: { type: 'String', allowedValues: ['Audit', 'Deny', 'Disabled'], defaultValue: 'Audit' } },
  policyRule: { if: { field: "[concat('tags[', parameters('tagName'), ']')]", exists: 'false' }, then: { effect: "[parameters('effect')]" } },
};

test('policy definitions are created, read, listed and deleted with Azure response shapes', async t => {
  const f = await policyFixture(t);
  const created = await f.definition('allowed-locations', allowedLocations);
  assert.equal(created.status, 201);
  assert.equal(created.body.id, definitionId('allowed-locations'));
  assert.equal(created.body.type, 'Microsoft.Authorization/policyDefinitions');
  assert.equal(created.body.properties.policyType, 'Custom');
  assert.equal(created.body.properties.mode, 'Indexed');
  assert.ok(created.body.properties.metadata.createdOn);
  assert.ok(created.body.systemData.createdAt);
  assert.equal((await f.definition('allowed-locations', allowedLocations)).status, 200, 'an update returns 200');

  const builtIn = await f.definition('0a914e76-4921-4c19-b460-a2d36003525a', { ...allowedLocations, displayName: 'Audit resource location' }, '');
  assert.equal(builtIn.status, 201);
  assert.equal(builtIn.body.properties.policyType, 'BuiltIn');
  assert.equal(builtIn.body.id, '/providers/Microsoft.Authorization/policyDefinitions/0a914e76-4921-4c19-b460-a2d36003525a');

  const list = await f.call('GET', `${subscriptionScope}/providers/Microsoft.Authorization/policyDefinitions`);
  assert.deepEqual(list.body.value.map(item => item.name).sort(), ['0a914e76-4921-4c19-b460-a2d36003525a', 'allowed-locations']);
  const custom = await f.call('GET', `${subscriptionScope}/providers/Microsoft.Authorization/policyDefinitions`, undefined, undefined, `&$filter=${encodeURIComponent("policyType eq 'Custom'")}`);
  assert.deepEqual(custom.body.value.map(item => item.name), ['allowed-locations']);

  assert.equal((await f.call('GET', definitionId('allowed-locations'))).body.properties.displayName, 'Allowed locations');
  const missing = await f.call('GET', definitionId('nope'));
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'PolicyDefinitionNotFound');
  assert.equal((await f.call('DELETE', definitionId('allowed-locations'))).status, 200);
  assert.equal((await f.call('DELETE', definitionId('allowed-locations'))).status, 204);
  assert.equal((await f.call('PUT', definitionId('x'), { properties: allowedLocations }, null)).status, 400, 'api-version is required');
});

test('invalid policy rules, unknown effects and undefined parameters are rejected', async t => {
  const f = await policyFixture(t);
  const invalid = await f.definition('bad-rule', { policyRule: { if: { field: 'location', equal: 'eastus' }, then: { effect: 'deny' } } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, 'InvalidPolicyRule');
  assert.match(invalid.body.error.message, /Could not find member 'equal'/);
  const effect = await f.definition('bad-effect', { policyRule: { if: { field: 'location', equals: 'eastus' }, then: { effect: 'Block' } } });
  assert.equal(effect.status, 400);
  assert.equal(effect.body.error.code, 'InvalidPolicyRule');
  assert.match(effect.body.error.message, /Block/);
  const parameter = await f.definition('bad-parameter', { policyRule: { if: { field: 'location', in: "[parameters('allowed')]" }, then: { effect: 'deny' } } });
  assert.equal(parameter.status, 400);
  assert.equal(parameter.body.error.code, 'UndefinedPolicyParameter');
  const missingRule = await f.definition('no-rule', { displayName: 'x' });
  assert.equal(missingRule.status, 400);
  assert.equal(missingRule.body.error.code, 'InvalidPolicyRule');
  const mode = await f.definition('bad-mode', { ...allowedLocations, mode: 'Everything' });
  assert.equal(mode.body.error.code, 'InvalidPolicyMode');
  const details = await f.definition('bad-modify', { policyRule: { if: { field: 'location', equals: 'eastus' }, then: { effect: 'modify', details: { operations: [{ operation: 'merge', field: 'tags.x', value: 'y' }], roleDefinitionIds: ['x'] } } } });
  assert.equal(details.body.error.code, 'InvalidPolicyRuleEffectDetails');
});

test('assignments validate the definition and its parameters at each scope', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('require-tag', requireTag)).status, 201);
  const missingDefinition = await f.assign(subscriptionScope, 'orphan', { policyDefinitionId: definitionId('nope') });
  assert.equal(missingDefinition.status, 404);
  assert.equal(missingDefinition.body.error.code, 'PolicyDefinitionNotFound');
  const missingValue = await f.assign(subscriptionScope, 'tag', { policyDefinitionId: definitionId('require-tag') });
  assert.equal(missingValue.status, 400);
  assert.equal(missingValue.body.error.code, 'MissingPolicyParameter');
  assert.match(missingValue.body.error.message, /tagName/);
  const undefinedValue = await f.assign(subscriptionScope, 'tag', { policyDefinitionId: definitionId('require-tag'), parameters: { tagName: { value: 'env' }, extra: { value: 1 } } });
  assert.equal(undefinedValue.body.error.code, 'UndefinedPolicyParameter');
  const notAllowed = await f.assign(subscriptionScope, 'tag', { policyDefinitionId: definitionId('require-tag'), parameters: { tagName: { value: 'env' }, effect: { value: 'Modify' } } });
  assert.equal(notAllowed.body.error.code, 'InvalidPolicyParameters');
  const enforcement = await f.assign(subscriptionScope, 'tag', { policyDefinitionId: definitionId('require-tag'), parameters: { tagName: { value: 'env' } }, enforcementMode: 'Sometimes' });
  assert.equal(enforcement.body.error.code, 'InvalidRequestContent');

  const atSubscription = await f.assign(subscriptionScope, 'tag-sub', { displayName: 'Tag at subscription', policyDefinitionId: definitionId('require-tag'), parameters: { tagName: { value: 'env' } } });
  assert.equal(atSubscription.status, 201);
  assert.equal(atSubscription.body.properties.scope, subscriptionScope);
  assert.equal(atSubscription.body.properties.enforcementMode, 'Default');
  assert.deepEqual(atSubscription.body.properties.notScopes, []);
  assert.equal(atSubscription.body.type, 'Microsoft.Authorization/policyAssignments');
  const group = f.group('policy-rg');
  const atGroup = await f.assign(group, 'tag-rg', { policyDefinitionId: definitionId('require-tag'), parameters: { tagName: { value: 'owner' } }, enforcementMode: 'DoNotEnforce' });
  assert.equal(atGroup.status, 201);
  assert.equal(atGroup.body.id, `${group}/providers/Microsoft.Authorization/policyAssignments/tag-rg`);
  const identity = identityPath(group, 'scoped');
  assert.ok((await f.call('PUT', identity, { location: 'westus2', tags: { env: 'dev', owner: 'me' } }, '2023-01-31')).status < 300);
  const atResource = await f.assign(identity, 'tag-resource', { policyDefinitionId: definitionId('require-tag'), parameters: { tagName: { value: 'cost' } } });
  assert.equal(atResource.status, 201);
  assert.equal((await f.assign(`${group}-missing`, 'x', { policyDefinitionId: definitionId('require-tag'), parameters: { tagName: { value: 'x' } } })).body.error.code, 'ResourceGroupNotFound');

  const list = path => f.call('GET', `${path}/providers/Microsoft.Authorization/policyAssignments`).then(r => r.body.value.map(item => item.name).sort());
  const listFiltered = (path, filter) => f.call('GET', `${path}/providers/Microsoft.Authorization/policyAssignments`, undefined, undefined, `&$filter=${encodeURIComponent(filter)}`).then(r => r.body.value.map(item => item.name).sort());
  assert.deepEqual(await list(subscriptionScope), ['tag-resource', 'tag-rg', 'tag-sub']);
  assert.deepEqual(await listFiltered(group, 'atScope()'), ['tag-rg', 'tag-sub']);
  assert.deepEqual(await listFiltered(group, 'atExactScope()'), ['tag-rg']);
  assert.deepEqual(await list(identity), ['tag-resource', 'tag-rg', 'tag-sub']);

  const missing = await f.call('GET', `${subscriptionScope}/providers/Microsoft.Authorization/policyAssignments/nope`);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'PolicyAssignmentNotFound');
  const removed = await f.call('DELETE', `${group}/providers/Microsoft.Authorization/policyAssignments/tag-rg`);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.name, 'tag-rg');
  assert.equal((await f.call('DELETE', `${group}/providers/Microsoft.Authorization/policyAssignments/tag-rg`)).status, 204);
});

test('assignments of deployIfNotExists or modify policies require a managed identity', async t => {
  const f = await policyFixture(t);
  const modify = { mode: 'Indexed', policyRule: { if: { field: "tags['env']", exists: false }, then: { effect: 'modify',
    details: { roleDefinitionIds: ['/providers/Microsoft.Authorization/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c'], operations: [{ operation: 'add', field: "tags['env']", value: 'dev' }] } } } };
  assert.equal((await f.definition('add-env', modify)).status, 201);
  const without = await f.assign(subscriptionScope, 'add-env', { policyDefinitionId: definitionId('add-env') });
  assert.equal(without.status, 400);
  assert.equal(without.body.error.code, 'InvalidCreatePolicyAssignmentRequest');
  const withIdentity = await f.assign(subscriptionScope, 'add-env', { policyDefinitionId: definitionId('add-env') }, { location: 'westus2', identity: { type: 'SystemAssigned' } });
  assert.equal(withIdentity.status, 201);
  assert.equal(Object.hasOwn((await f.call('GET', withIdentity.body.id)).body.properties, 'parameters'), false);
  assert.equal(withIdentity.body.identity.type, 'SystemAssigned');
  assert.match(withIdentity.body.identity.principalId, /^[0-9a-f-]{36}$/);
  assert.equal(withIdentity.body.location, 'westus2');
});

test('policy set definitions reference member definitions and pass parameters through', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('require-tag', requireTag)).status, 201);
  assert.equal((await f.definition('allowed-locations', allowedLocations)).status, 201);
  const setPath = `${subscriptionScope}/providers/Microsoft.Authorization/policySetDefinitions/baseline`;
  const missingMember = await f.call('PUT', setPath, { properties: { policyDefinitions: [{ policyDefinitionId: definitionId('nope') }] } });
  assert.equal(missingMember.status, 404);
  assert.equal(missingMember.body.error.code, 'PolicyDefinitionNotFound');
  const missingValue = await f.call('PUT', setPath, { properties: { policyDefinitions: [{ policyDefinitionId: definitionId('require-tag') }] } });
  assert.equal(missingValue.body.error.code, 'MissingPolicyParameter');
  const created = await f.call('PUT', setPath, { properties: {
    displayName: 'Baseline', parameters: { locations: { type: 'Array' } },
    policyDefinitions: [
      { policyDefinitionId: definitionId('allowed-locations'), policyDefinitionReferenceId: 'locations', parameters: { listOfAllowedLocations: { value: "[parameters('locations')]" } } },
      { policyDefinitionId: definitionId('require-tag'), parameters: { tagName: { value: 'env' } } },
    ] } });
  assert.equal(created.status, 201);
  assert.equal(created.body.type, 'Microsoft.Authorization/policySetDefinitions');
  assert.equal(created.body.properties.policyDefinitions[0].policyDefinitionReferenceId, 'locations');
  assert.match(created.body.properties.policyDefinitions[1].policyDefinitionReferenceId, /^\d+$/, 'Azure generates a numeric reference ID');
  const undefinedReference = await f.call('PUT', setPath, { properties: { policyDefinitions: [
    { policyDefinitionId: definitionId('allowed-locations'), parameters: { listOfAllowedLocations: { value: "[parameters('nope')]" } } }] } });
  assert.equal(undefinedReference.body.error.code, 'UndefinedPolicyParameter');

  const inUse = await f.call('DELETE', definitionId('allowed-locations'));
  assert.equal(inUse.status, 400);
  assert.equal(inUse.body.error.code, 'PolicyDefinitionInUse');

  const assignment = await f.assign(subscriptionScope, 'baseline', { policyDefinitionId: setPath, parameters: { locations: { value: ['westus2'] } } });
  assert.equal(assignment.status, 201);
  const denied = await f.call('PUT', identityPath(f.group('policy-rg'), 'east'), { location: 'eastus' }, '2023-01-31');
  assert.equal(denied.status, 403);
  const info = denied.body.error.additionalInfo[0].info;
  assert.equal(info.policySetDefinitionId, setPath);
  assert.equal(info.policyDefinitionReferenceId, 'locations');
  assert.equal(info.policyDefinitionId, definitionId('allowed-locations'));
  assert.equal((await f.call('GET', `${subscriptionScope}/providers/Microsoft.Authorization/policySetDefinitions/nope`)).body.error.code, 'PolicySetDefinitionNotFound');
});

test('exemptions validate their category, assignment and scope', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('allowed-locations', allowedLocations)).status, 201);
  const group = f.group('policy-rg');
  const assignmentId = `${subscriptionScope}/providers/Microsoft.Authorization/policyAssignments/locations`;
  assert.equal((await f.assign(subscriptionScope, 'locations', { policyDefinitionId: definitionId('allowed-locations'), parameters: { listOfAllowedLocations: { value: ['westus2'] } } })).status, 201);
  const exemption = (scope, name, properties) => f.call('PUT', `${scope}/providers/Microsoft.Authorization/policyExemptions/${name}`, { properties }, '2022-07-01-preview');
  assert.equal((await exemption(group, 'e1', { policyAssignmentId: assignmentId, exemptionCategory: 'Forever' })).body.error.code, 'InvalidRequestContent');
  const orphan = await exemption(group, 'e1', { policyAssignmentId: `${subscriptionScope}/providers/Microsoft.Authorization/policyAssignments/nope`, exemptionCategory: 'Waiver' });
  assert.equal(orphan.status, 404);
  assert.equal(orphan.body.error.code, 'PolicyAssignmentNotFound');
  const groupAssignment = await f.assign(group, 'rg-locations', { policyDefinitionId: definitionId('allowed-locations'), parameters: { listOfAllowedLocations: { value: ['westus2'] } } });
  assert.equal(groupAssignment.status, 201);
  const above = await exemption(subscriptionScope, 'e2', { policyAssignmentId: groupAssignment.body.id, exemptionCategory: 'Waiver' });
  assert.equal(above.body.error.code, 'InvalidCreatePolicyExemptionRequest');
  const created = await exemption(group, 'e1', { policyAssignmentId: assignmentId, exemptionCategory: 'mitigated', displayName: 'Handled elsewhere' });
  assert.equal(created.status, 201);
  assert.equal(created.body.type, 'Microsoft.Authorization/policyExemptions');
  assert.equal(created.body.properties.exemptionCategory, 'Mitigated');
  assert.deepEqual(created.body.properties.policyDefinitionReferenceIds, []);
  const list = await f.call('GET', `${group}/providers/Microsoft.Authorization/policyExemptions`, undefined, '2022-07-01-preview');
  assert.deepEqual(list.body.value.map(item => item.name), ['e1']);
  assert.equal((await f.call('GET', `${group}/providers/Microsoft.Authorization/policyExemptions/nope`, undefined, '2022-07-01-preview')).body.error.code, 'PolicyExemptionNotFound');
  assert.equal((await f.call('DELETE', `${group}/providers/Microsoft.Authorization/policyExemptions/e1`, undefined, '2022-07-01-preview')).status, 200);
  assert.equal(sub.length, 36);
});

test('exemptions reject reference IDs that are not an array and leave later writes working', async t => {
  const f = await policyFixture(t);
  assert.equal((await f.definition('allowed-locations', allowedLocations)).status, 201);
  const group = f.group('policy-rg');
  const assigned = await f.assign(group, 'locations', { policyDefinitionId: definitionId('allowed-locations'), parameters: { listOfAllowedLocations: { value: ['westus2'] } } });
  assert.equal(assigned.status, 201);
  const exemptions = `${group}/providers/Microsoft.Authorization/policyExemptions`;
  for (const policyDefinitionReferenceIds of [0, 5, false, true, {}, '', 'member']) {
    const label = JSON.stringify(policyDefinitionReferenceIds);
    const rejected = await f.call('PUT', `${exemptions}/e1`, { properties: { policyAssignmentId: assigned.body.id, exemptionCategory: 'Waiver', policyDefinitionReferenceIds } }, '2022-07-01-preview');
    assert.equal(rejected.status, 400, label);
    assert.equal(rejected.body.error.code, 'InvalidRequestContent', label);
    // Every write in the assignment scope reads the stored exemptions.
    assert.ok((await f.call('PUT', identityPath(group, 'west'), { location: 'westus2' }, '2023-01-31')).status < 300, label);
  }
  assert.deepEqual((await f.call('GET', exemptions, undefined, '2022-07-01-preview')).body.value, []);
});

test('a subscription deployment creates policy definitions and assignments', async t => {
  const f = await policyFixture(t);
  const template = { $schema: 'https://schema.management.azure.com/schemas/2018-05-01/subscriptionDeploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [
      // A policy expression inside a template is escaped with '[[', or the template engine evaluates it.
      { type: 'Microsoft.Authorization/policyDefinitions', apiVersion: '2023-04-01', name: 'allowed-locations',
        properties: { ...allowedLocations, policyRule: { if: { field: 'location', notIn: "[[parameters('listOfAllowedLocations')]" }, then: { effect: 'deny' } } } },
      { type: 'Microsoft.Authorization/policyAssignments', apiVersion: '2023-04-01', name: 'locations',
        dependsOn: ["[subscriptionResourceId('Microsoft.Authorization/policyDefinitions', 'allowed-locations')]"],
        properties: { policyDefinitionId: "[subscriptionResourceId('Microsoft.Authorization/policyDefinitions', 'allowed-locations')]",
          parameters: { listOfAllowedLocations: { value: ['westus2'] } } } },
    ] };
  const deployment = await f.call('PUT', `${subscriptionScope}/providers/Microsoft.Resources/deployments/governance`, { location: 'westus2', properties: { mode: 'Incremental', template } }, '2021-04-01');
  assert.equal(deployment.status, 201, JSON.stringify(deployment.body));
  assert.equal(deployment.body.properties.provisioningState, 'Succeeded');
  const assignment = await f.call('GET', `${subscriptionScope}/providers/Microsoft.Authorization/policyAssignments/locations`);
  assert.equal(assignment.body.properties.policyDefinitionId, definitionId('allowed-locations'));
  assert.equal((await f.call('PUT', identityPath(f.group('policy-rg'), 'east'), { location: 'eastus' }, '2023-01-31')).status, 403);

  const path = `${subscriptionScope}/providers/Microsoft.Resources/deployments/invalid`;
  await f.call('PUT', path, { location: 'westus2', properties: { mode: 'Incremental', template: { ...template,
    resources: [{ type: 'Microsoft.Authorization/policyAssignments', apiVersion: '2023-04-01', name: 'orphan', properties: { policyDefinitionId: definitionId('nope') } }] } } }, '2021-04-01');
  const invalid = await f.call('GET', path, undefined, '2021-04-01');
  assert.equal(invalid.body.properties.provisioningState, 'Failed');
  assert.equal(invalid.body.properties.error.details[0].code, 'PolicyDefinitionNotFound');
});
