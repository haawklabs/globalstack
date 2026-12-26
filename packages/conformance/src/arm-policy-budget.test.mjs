import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startTemplateWrites, step, withPolicyMeter, withRemediationMeter, withRequestBudget } from '../../azure-control-plane/src/arm-expression-meter.mjs';
import { assign, authorization, group, isGroup, networkGroup, start, template } from './arm-limits-fixture.mjs';

const identityType = 'Microsoft.ManagedIdentity/userAssignedIdentities', isIdentity = { field: 'type', equals: identityType };
const cause = (name, more) => ({ type: identityType, apiVersion: '2023-01-31', name, location: 'eastus', ...more });
const remedy = (sections, parameters, details) => ({ effect: 'deployIfNotExists', details: { type: 'Microsoft.Storage/storageAccounts', roleDefinitionIds: ['/x'], ...details,
  deployment: { properties: { mode: 'incremental', parameters, template: template(sections) } } } });
const remediations = async arm => (await arm('GET', '/_globalstack/policy/events')).body.value.filter(event => event.kind === 'deployIfNotExists')
  .map(event => [event.resourceId.split('/').at(-1), event.policyAssignmentId.split('/').at(-1), event.provisioningState, /Limit: '\d+'/.exec(event.error?.message)?.[0]]);
const spendsSteps = { value: "[length(map(range(0,10000),lambda('x',map(range(0,100),lambda('y',add(lambdaVariables('x'),length(field('name'))))))))]", equals: -1 };

test('the remediations of a request share the limits of one deployment, and one that does not fit is recorded and skipped', async t => {
  const { arm, deploy, grader } = await start(t);
  for (const [name, count] of [['a', 500], ['b', 500], ['c', 100]]) {
    await assign(arm, name, { if: isIdentity, then: remedy({ resources: [networkGroup(`[concat(parameters('n'),'${name}',copyIndex())]`, { copy: { name: 'c', count } })], parameters: { n: { type: 'string' } } }, { n: { value: "[field('name')]" } }) });
  }
  const answer = await deploy('causes', { resources: [cause("[concat('i',copyIndex(),'x')]", { copy: { name: 'c', count: 2 } })] });
  assert.equal(answer.body.properties.provisioningState, 'Succeeded');
  const count = async () => (await grader('resources')).value.filter(resource => /networkSecurityGroups/i.test(resource.type)).length;
  assert.equal(await count(), 700);
  const recorded = await remediations(arm);
  assert.deepEqual(recorded, [['i0x', 'a', 'Succeeded', undefined], ['i0x', 'b', 'Failed', "Limit: '800'"], ['i0x', 'c', 'Succeeded', undefined],
    ['i1x', 'a', 'Failed', "Limit: '800'"], ['i1x', 'b', 'Failed', "Limit: '800'"], ['i1x', 'c', 'Succeeded', undefined]]);
  assert.equal((await arm('GET', group)).status, 200);
  assert.equal(await count(), 700);
  assert.deepEqual(await remediations(arm), recorded);
});

test('a remediation that passes a limit does not stop the next one', async t => {
  const { arm, deploy } = await start(t);
  const long = "[padLeft('x',5000000)]", one = name => ({ resources: [networkGroup(name)] });
  await assign(arm, 'parameters', { if: isIdentity, then: remedy({ ...one('p'), parameters: { a: { type: 'string' } } }, { a: { value: long } }) });
  await assign(arm, 'existence', { if: isIdentity, then: remedy(one('e'), {}, { type: identityType, existenceCondition: { value: long, equals: 'a' } }) });
  await assign(arm, 'last', { if: isIdentity, then: remedy(one('l'), {}) });
  assert.equal((await deploy('cause', { resources: [cause('cause')] })).status, 201);
  assert.deepEqual(await remediations(arm), [['cause', 'parameters', 'Failed', "Limit: '4194304'"], ['cause', 'existence', 'Failed', "Limit: '4194304'"], ['cause', 'last', 'Succeeded', undefined]]);
});

test('what a remediation reads counts for its second pass, and one that fails there leaves room for the next', async t => {
  const { arm, deploy } = await start(t);
  const read = "[reference('source','2022-06-15','full').properties]";
  await assign(arm, 'reads', { if: isIdentity, then: remedy({ resources: [{ type: 'Microsoft.EventGrid/topics', apiVersion: '2022-06-15', name: 'source', location: 'eastus',
    properties: { a: 'x'.repeat(100000) } }],
    outputs: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`o${i}`, { type: 'object', value: read }])) }, {}) });
  await assign(arm, 'small', { if: isIdentity, then: remedy({ resources: [networkGroup('small')] }, {}) });
  assert.equal((await deploy('cause', { resources: [cause('cause')] })).status, 201);
  assert.deepEqual(await remediations(arm), [['cause', 'reads', 'Failed', "Limit: '4194304'"], ['cause', 'small', 'Succeeded', undefined]]);
});

test('a remediation leaves the policy steps of its request as they are', async () => {
  const spend = count => withPolicyMeter(() => step(count));
  for (const evaluationMode of [true, false]) {
    withRequestBudget(() => {
      spend(1500000);
      withRemediationMeter(() => startTemplateWrites(), evaluationMode);
      assert.throws(() => spend(1500000), /evaluation limit/);
    });
  }
});

test('a policy that is not enforced, or exempt, takes nothing from the one after it', async t => {
  const { arm, deploy } = await start(t);
  const storage = { if: { field: 'type', equals: 'Microsoft.Storage/storageAccounts' }, then: { effect: 'deny' } };
  await assign(arm, 'unenforced', { if: spendsSteps, then: { effect: 'audit' } }, { enforcementMode: 'DoNotEnforce' });
  await assign(arm, 'exempt', { if: { allOf: [isGroup, spendsSteps] }, then: { effect: 'deny' } });
  await assign(arm, 'storage', storage);
  const exemption = await arm('PUT', `${group}${authorization}policyExemptions/e`, { properties: { exemptionCategory: 'Waiver', policyAssignmentId: `${group}${authorization}policyAssignments/exempt` } });
  assert.equal(exemption.status, 201);
  const answer = await deploy('two', { resources: [networkGroup('a'), networkGroup('b')] });
  assert.equal(answer.body.properties?.provisioningState, 'Succeeded', JSON.stringify(answer.body.error));
  const states = await arm('POST', `${group}/providers/Microsoft.PolicyInsights/policyStates/latest/queryResults`);
  const of = name => states.body.value.filter(state => /networksecuritygroups/.test(state.resourceId) && state.policyAssignmentName === name).map(state => state.complianceState);
  assert.deepEqual([of('unenforced'), of('exempt'), of('storage')], [['Error', 'Error'], ['Exempt', 'Exempt'], []]);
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

test('the policies a remediation evaluates take nothing from the request that caused it', async t => {
  const { arm, deploy } = await start(t);
  for (const [i, { policyRule, parameters }] of smallPolicies(25).entries()) {
    await assign(arm, `small${i}`, { ...policyRule, if: { allOf: [isGroup, policyRule.if] } }, { parameters });
  }
  await assign(arm, 'remedy', { if: isIdentity, then: remedy({ resources: [networkGroup("[concat(parameters('n'),copyIndex())]", { tags: { env: 'a' }, copy: { name: 'c', count: 780 } })], parameters: { n: { type: 'string' } } }, { n: { value: "[field('name')]" } }) });
  const answer = await deploy('causes', { resources: [cause("[concat('i',copyIndex(),'x')]", { copy: { name: 'c', count: 3 } })] });
  assert.equal(answer.body.properties?.provisioningState, 'Succeeded', JSON.stringify(answer.body));
  assert.deepEqual(await remediations(arm), [['i0x', 'remedy', 'Succeeded', undefined], ['i1x', 'remedy', 'Failed', "Limit: '800'"], ['i2x', 'remedy', 'Failed', "Limit: '800'"]]);
});

test('a remediation whose policies pass their limit fails alone', async t => {
  const { arm, deploy } = await start(t);
  await assign(arm, 'heavy', { if: { allOf: [isGroup, spendsSteps] }, then: { effect: 'audit' } });
  await assign(arm, 'remedy', { if: isIdentity, then: remedy({ resources: [networkGroup('g')] }, {}) });
  const answer = await deploy('causes', { resources: [cause("[concat('i',copyIndex(),'x')]", { copy: { name: 'c', count: 2 } })] });
  assert.equal(answer.body.properties?.provisioningState, 'Succeeded', JSON.stringify(answer.body));
  assert.deepEqual((await remediations(arm)).map(([name, , state]) => [name, state]), [['i0x', 'Failed'], ['i1x', 'Failed']]);
});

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
