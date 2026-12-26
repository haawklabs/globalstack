import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withPolicyMeter, withRequestBudget, withTemplateMeter } from '../../azure-control-plane/src/arm-expression-meter.mjs';
import { policyValue } from '../../azure-control-plane/src/policy-rules.mjs';
import { evaluateArmExpression } from '../../azure-control-plane/src/server-support.mjs';
import { answerWithin, assign, authorization, group, groupPath, isGroup, networkGroup, start, template } from './arm-limits-fixture.mjs';

test('policies have limits apart from those of a deployment', () => {
  const context = { parameters: {}, resource: {}, subscriptionId: 's' };
  assert.throws(() => policyValue("[padLeft('a', 250000000)]", context), /exceeds the size limit/);
  withRequestBudget(() => withTemplateMeter(() => {
    for (let i = 0; i < 12; i += 1) assert.equal(policyValue(`[length(padLeft('', ${4000000 - i}))]`, context), 4000000 - i);
    assert.throws(() => withPolicyMeter(() => { for (let i = 0; i < 12; i += 1) policyValue(`[length(padLeft('', ${3900000 - i}))]`, context); }), /too much intermediate data/);
    assert.equal(evaluateArmExpression("toUpper('a')", {}), 'A');
    assert.throws(() => { for (let i = 0; i < 12; i += 1) evaluateArmExpression("length(padLeft('', 4000000))", {}); }, /too much intermediate data/);
  }));
});

test('a policy expression is read in time proportional to its length', () => {
  const started = process.cpuUsage();
  for (const part of ["concat('" + 'a'.repeat(80000) + "','0')", 'a'.repeat(80000), 'concat(' + "field('a'),".repeat(7000) + "'0')", `concat(${'a '.repeat(40000)})`]) {
    try { policyValue(`[${part}]`, { parameters: {}, resource: { type: 'a/b' }, functionResource: { type: 'a/b' }, counts: [] }); } catch (error) { assert.ok(error.code, error.stack); }
  }
  const { user, system } = process.cpuUsage(started);
  assert.ok(user + system < 5e6, `${(user + system) / 1000} ms`);
});

const passesLimit = { allOf: [isGroup, { value: "[contains(string(field('tags')),'forbidden')]", equals: true }] };
// As text inside JSON each quote takes four bytes.
const longTags = { forbidden: '"'.repeat(1100000) };

test('a policy that passes a limit refuses the write as not evaluated, whatever its effect', async t => {
  const roleDefinitionIds = ['/x'];
  const effects = { deny: {}, audit: {}, modify: { details: { roleDefinitionIds, operations: [{ operation: 'add', field: "tags['a']", value: 'b' }] } }, append: { details: [{ field: "tags['a']", value: 'b' }] },
    auditIfNotExists: { details: { type: 'Microsoft.Storage/storageAccounts' } },
    deployIfNotExists: { details: { type: 'Microsoft.Storage/storageAccounts', roleDefinitionIds, deployment: { properties: { mode: 'incremental', template: template({}) } } } } };
  const { arm, deploy } = await start(t);
  for (const [effect, more] of Object.entries(effects)) {
    await assign(arm, `limit-${effect}`, { if: passesLimit, then: { effect, ...more } });
    const small = await arm('PUT', groupPath(`small${effect}`), { location: 'eastus', tags: { forbidden: 'x' } });
    assert.equal(small.status, effect === 'deny' ? 403 : 201, effect);
    const large = await arm('PUT', groupPath('large'), { location: 'eastus', tags: longTags });
    const reason = new RegExp(`^Resource 'large' was not written\\. The policy 'limit-${effect}' assigned by 'limit-${effect}' could not be evaluated within the limits of the emulator: .*Limit: '4194304' bytes\\.$`);
    assert.equal(large.status, 400, effect);
    assert.equal(large.body.error.code, 'GlobalStackPolicyEvaluationLimit');
    assert.match(large.body.error.message, reason);
    const deployed = await deploy('large', { resources: [networkGroup('large', { tags: longTags })] });
    assert.equal(deployed.status, 400);
    assert.equal(deployed.body.error.code, 'GlobalStackPolicyEvaluationLimit');
    assert.match(deployed.body.error.message, /^The template deployment 'large' was not started, because a policy could not be evaluated/);
    assert.deepEqual([deployed.body.error.details[0].code, deployed.body.error.details[0].target], ['GlobalStackPolicyEvaluationLimit', 'large']);
    assert.match(deployed.body.error.details[0].message, reason);
    assert.equal((await arm('GET', groupPath('large'))).status, 404);
    assert.equal((await arm('DELETE', `${group}${authorization}policyAssignments/limit-${effect}`)).status, 200);
  }
});

test('a limit in the details of a policy refuses the write, and one of an unenforced policy does not', async t => {
  const { arm } = await start(t);
  const value = "[string(field('tags'))]";
  await assign(arm, 'unenforced', { if: passesLimit, then: { effect: 'deny' } }, { enforcementMode: 'DoNotEnforce' });
  assert.equal((await arm('PUT', groupPath('a'), { location: 'eastus', tags: longTags })).status, 201);
  await assign(arm, 'details', { if: isGroup, then: { effect: 'append', details: [{ field: "tags['copy']", value }] } });
  const refused = await arm('PUT', groupPath('b'), { location: 'eastus', tags: longTags });
  assert.equal(refused.body.error.code, 'GlobalStackPolicyEvaluationLimit');
  assert.match(refused.body.error.message, /policy 'details'/);
});

test('the policies of a request share the steps, and an expression is checked before it is rewritten', async t => {
  const heavy = { value: "[length(map(range(0,10000),lambda('x',add(length(field('name')),lambdaVariables('x')))))]", equals: -1 };
  const long = { value: `[concat(${Array(60000).fill('utcNow()').join(',')})]`, equals: 'a' };
  const nestedField = { value: `[${'field('.repeat(1500)}'type'${')'.repeat(1500)}]`, equals: 'a' };
  for (const [name, condition, message] of [['many', { anyOf: Array(500).fill(heavy) }, /The policies of the request exceed the evaluation limit\. Limit: '2000000' steps/],
    ['long', long, /policy expression length limit exceeded\. Limit: '81920'/], ['nested', nestedField, /levels/]]) {
    const { arm } = await start(t);
    await assign(arm, name, { if: { allOf: [isGroup, condition] }, then: { effect: 'deny' } });
    const answer = await arm('PUT', groupPath('a'), { location: 'eastus' });
    assert.equal(answer.status, 400, name);
    assert.match(answer.body.error.message, message, name);
    assert.ok(answer.ms < answerWithin, `${name} took ${answer.ms} ms`);
  }
});
