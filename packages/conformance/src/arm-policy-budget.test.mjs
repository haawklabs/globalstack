import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assign, authorization, group, isGroup, nested, networkGroup, start, template } from './arm-limits-fixture.mjs';

test('one request deploys no more than 800 resources for policies, and the next one goes on', async t => {
  const { arm, deploy, grader } = await start(t);
  const identities = { resources: [networkGroup("[concat(parameters('n'),copyIndex())]", { copy: { name: 'c', count: 800 } })], parameters: { n: { type: 'string' } } };
  await assign(arm, 'remedy', { if: { field: 'type', equals: 'Microsoft.ManagedIdentity/userAssignedIdentities' }, then: { effect: 'deployIfNotExists', details: { type: 'Microsoft.Storage/storageAccounts',
    roleDefinitionIds: ['/x'], deployment: { properties: { mode: 'incremental', parameters: { n: { value: "[field('name')]" } }, template: template(identities) } } } } });
  const answer = await deploy('causes', { resources: [{ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: "[concat('i',copyIndex(),'x')]", location: 'eastus', copy: { name: 'c', count: 3 } }] });
  assert.equal(answer.status, 201);
  const events = async () => (await arm('GET', '/_globalstack/policy/events')).body.value.filter(event => event.kind === 'deployIfNotExists');
  const count = async () => (await grader('resources')).value.filter(resource => /networkSecurityGroups/i.test(resource.type)).length;
  let before = await count();
  assert.ok(before <= 800);
  for (let i = 0; i < 4 && before < 2400; i += 1) {
    assert.equal((await arm('GET', group)).status, 200);
    const now = await count();
    assert.ok(now > before && now - before <= 800, `${before} to ${now}`);
    before = now;
  }
  assert.equal(before, 2400);
  // What did not fit is recorded with its policy, resource and reason before the deployment that made up for it.
  const postponed = (await events()).filter(event => event.provisioningState === 'Postponed');
  assert.deepEqual([...new Set(postponed.map(event => event.resourceId.split('/').at(-1)))], ['i1x', 'i2x']);
  assert.ok(postponed.every(event => /policyAssignments\/remedy$/.test(event.policyAssignmentId) && /Limit: '800'/.test(event.error.message)));
  const last = new Map((await events()).map(event => [event.resourceId.split('/').at(-1), event.provisioningState]));
  assert.deepEqual([...last], [['i0x', 'Succeeded'], ['i1x', 'Succeeded'], ['i2x', 'Succeeded']]);
});

test('a remediation that has no room in a request of its own is recorded as failed', async t => {
  const { arm, deploy } = await start(t);
  await assign(arm, 'toomuch', { if: { field: 'type', equals: 'Microsoft.ManagedIdentity/userAssignedIdentities' }, then: { effect: 'deployIfNotExists', details: { type: 'Microsoft.Storage/storageAccounts', roleDefinitionIds: ['/x'], deployment: { properties: { mode: 'incremental',
    template: template({ resources: [1, 2].map(i => nested(`half${i}`, { resources: [networkGroup(`[concat('m${i}x',copyIndex())]`, { copy: { name: 'c', count: 401 } })] })) }) } } } } });
  assert.equal((await deploy('cause', { resources: [{ type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'cause', location: 'eastus' }] })).status, 201);
  const states = async () => (await arm('GET', '/_globalstack/policy/events')).body.value.map(event => [event.provisioningState, event.error?.code]);
  for (let i = 0; i < 2; i += 1) assert.deepEqual(await states(), [['Postponed', 'InvalidTemplate'], ['Failed', 'InvalidTemplate']]);
});

const smallPolicies = count => Array.from({ length: count }, (_, i) => [
  { parameters: { locations: { type: 'Array', defaultValue: ['eastus', `r${i}`] } }, policyRule: { if: { field: 'location', notIn: "[parameters('locations')]" }, then: { effect: 'deny' } } },
  { parameters: { tag: { type: 'String', defaultValue: 'env' } }, policyRule: { if: { field: "[concat('tags[', parameters('tag'), ']')]", exists: 'false' }, then: { effect: 'deny' } } },
  { policyRule: { if: { allOf: [isGroup, { value: `[contains(string(field('tags')),concat('forbidden','${i}'))]`, equals: true }] }, then: { effect: 'deny' } } },
  { policyRule: { if: { allOf: [isGroup, { count: { field: 'Microsoft.Network/networkSecurityGroups/securityRules[*]', where: { field: 'Microsoft.Network/networkSecurityGroups/securityRules[*].access', equals: 'Allow' } }, greater: 5 }] }, then: { effect: 'audit' } } },
  { policyRule: { if: { allOf: [{ field: 'type', equals: 'Microsoft.Storage/storageAccounts' }, { field: 'Microsoft.Storage/storageAccounts/supportsHttpsTrafficOnly', notEquals: 'true' }] }, then: { effect: 'deny' } } },
][i % 5]);

for (const evaluationMode of [true, false]) {
  test(`800 resources deploy under 25 small policies ${evaluationMode ? 'with' : 'without'} the grader`, async t => {
    const { arm, deploy } = await start(t, { evaluationMode });
    for (const [i, { policyRule, parameters }] of smallPolicies(25).entries()) await assign(arm, `small${i}`, policyRule, { parameters });
    const resources = [networkGroup("[concat('n',copyIndex())]", { tags: { env: 'a' }, copy: { name: 'c', count: 800 } })];
    const answer = await deploy('many', { resources });
    assert.equal(answer.body.properties?.provisioningState, 'Succeeded', JSON.stringify(answer.body.error));
    const denied = await deploy('denied', { resources: [networkGroup('d', { tags: { env: 'forbidden2' } })] });
    assert.equal(denied.body.error.details[0].code, 'RequestDisallowedByPolicy');
  });
}

test('without the grader each resource has the policy steps for itself', async t => {
  const heavy = { anyOf: Array(8).fill({ value: "[length(map(range(0,4000),lambda('x',add(length(field('name')),lambdaVariables('x')))))]", equals: -1 }) };
  const resources = [networkGroup("[concat('n',copyIndex())]", { copy: { name: 'c', count: 8 } })];
  for (const evaluationMode of [true, false]) {
    const { arm, deploy } = await start(t, { evaluationMode });
    await assign(arm, 'heavy', { if: { allOf: [isGroup, heavy] }, then: { effect: 'deny' } });
    const answer = await deploy('heavy', { resources });
    assert.equal(answer.status, evaluationMode ? 400 : 201);
    if (evaluationMode) assert.equal(answer.body.error.code, 'GlobalStackPolicyEvaluationLimit');
  }
});

test('a constant expression is evaluated again after a change of the policy and for every resource group', async t => {
  const { arm } = await start(t);
  const other = `${group}2`, inGroup = (scope, name) => `${scope}/providers/Microsoft.Network/networkSecurityGroups/${name}`;
  assert.equal((await arm('PUT', other, { location: 'westus' })).status, 201);
  const rule = expression => ({ if: { allOf: [isGroup, { field: 'location', notEquals: expression }] }, then: { effect: 'deny' } });
  const definition = `${group.split('/resourceGroups/')[0]}${authorization}policyDefinitions/place`;
  await assign(arm, 'place', rule('[resourceGroup().location]'));
  assert.equal((await arm('PUT', `${other}${authorization}policyAssignments/place`, { properties: { policyDefinitionId: definition } })).status, 201);
  assert.equal((await arm('PUT', inGroup(group, 'a'), { location: 'eastus' })).status, 201);
  assert.equal((await arm('PUT', inGroup(other, 'a'), { location: 'eastus' })).status, 403);
  assert.equal((await arm('PUT', inGroup(other, 'b'), { location: 'westus' })).status, 201);
  assert.equal((await arm('PUT', definition, { properties: { mode: 'All', policyRule: rule("[toLower('WESTUS')]") } })).status, 200);
  assert.equal((await arm('PUT', inGroup(group, 'b'), { location: 'eastus' })).status, 403);
});
