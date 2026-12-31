import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../../../apps/emulator/cli.mjs';
import { allowedLocations, identityPath, policyFixture, subscriptionScope } from './azure-policy-fixture.mjs';

const definitionId = name => `${subscriptionScope}/providers/Microsoft.Authorization/policyDefinitions/${name}`;
const storage = 'Microsoft.Storage/storageAccounts';

async function run(...argv) {
  let stdout = '', stderr = '';
  const code = await main(argv, { stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } } });
  return { code, stdout, stderr };
}
const rule = (condition, effect = 'audit', details) => ({ mode: 'All', policyRule: { if: condition, then: { effect, ...(details ? { details } : {}) } } });

test('policy report lists the violations of a deployment with the field that failed', async t => {
  const f = await policyFixture(t), group = f.group('policy-rg');
  const report = async () => {
    const result = await run('policy', 'report', '--json', '--endpoint', f.endpoint), found = JSON.parse(result.stdout);
    assert.equal(result.code, found.nonCompliant.length ? 1 : 0, result.stderr);
    return found;
  };
  assert.deepEqual(await report(), { assignments: 0, evaluated: 0, compliant: 0, exempt: 0, notEvaluated: [], nonCompliant: [] });
  assert.equal((await f.definition('locations', allowedLocations)).status, 201);
  assert.equal((await f.definition('tls', { displayName: 'Storage uses TLS 1.2', ...rule({ allOf: [{ field: 'type', equals: storage }, { not: { field: `${storage}/minimumTlsVersion`, equals: 'TLS1_2' } }] }) })).status, 201);
  assert.ok((await f.assign(group, 'locations', { policyDefinitionId: definitionId('locations'), enforcementMode: 'DoNotEnforce', parameters: { listOfAllowedLocations: { value: ['westus2'] } } })).status < 300);
  assert.ok((await f.assign(group, 'tls', { policyDefinitionId: definitionId('tls'), nonComplianceMessages: [{ message: 'Ask the platform team.' }] })).status < 300);
  const account = (name, location, minimumTlsVersion) => ({ type: storage, apiVersion: '2023-05-01', name, location, sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: { minimumTlsVersion } });
  const deployed = await f.call('PUT', `${group}/providers/Microsoft.Resources/deployments/sample`, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [account('goodreport01', 'westus2', 'TLS1_2'), account('oldtlsreport01', 'westus2', 'TLS1_0'), account('farreport01', 'eastus', 'TLS1_2')] } } }, '2021-04-01');
  assert.equal(deployed.status, 201, JSON.stringify(deployed.body));

  const { nonCompliant, ...totals } = await report();
  assert.deepEqual(totals, { assignments: 2, evaluated: 6, compliant: 4, exempt: 0, notEvaluated: [] });
  assert.deepEqual(nonCompliant.map(item => [item.resourceId, item.policy, item.effect, item.enforced, item.message, item.violations]), [
    [`${group}/providers/${storage}/oldtlsreport01`, 'Storage uses TLS 1.2', 'audit', true, 'Ask the platform team.',
      [{ field: `${storage}/minimumTlsVersion`, operator: 'Equals', target: 'TLS1_2', value: 'TLS1_0', held: false }]],
    [`${group}/providers/${storage}/farreport01`, 'Allowed locations', 'deny', false, null,
      [{ field: 'location', operator: 'NotIn', target: ['westus2'], value: 'eastus', held: true }]],
  ]);
  const text = (await run('policy', 'report', '--endpoint', f.endpoint)).stdout;
  assert.match(text, /^2 non-compliant, 4 compliant, 0 exempt, 0 not evaluated, from 2 policy assignments\.\n/);
  assert.match(text, /Failed: Microsoft\.Storage\/storageAccounts\/minimumTlsVersion is "TLS1_0"; the rule requires equals "TLS1_2"\n {2}Message: Ask the platform team\./);
  assert.match(text, /Failed: location is "eastus"; the rule flags notIn \["westus2"\]/);

  const { body } = await f.states(group);
  assert.equal(body.value.filter(item => item.complianceState === 'NonCompliant').length, 2);
  assert.ok(body.value.every(item => !('violations' in item) && !('policyEvaluationDetails' in item)), 'the Azure answer has no local field');
});

test('the failed field follows anyOf, allOf, not, count and a missing related resource', async t => {
  const f = await policyFixture(t), group = f.group('policy-rg');
  assert.ok((await f.call('PUT', identityPath(group, 'app'), { location: 'eastus', tags: { env: 'dev' } }, '2023-01-31')).status < 300);
  const identity = { field: 'type', equals: 'Microsoft.ManagedIdentity/userAssignedIdentities' };
  const env = value => ({ field: 'tags[env]', equals: value }), owner = { field: 'tags[owner]', exists: false };
  const failed = async (name, definition) => {
    assert.equal((await f.definition(name, definition)).status, 201);
    assert.ok((await f.assign(group, name, { policyDefinitionId: definitionId(name) })).status < 300);
    const { nonCompliant } = (await f.call('GET', '/_globalstack/policy/report')).body;
    const found = nonCompliant.filter(item => item.policyAssignmentId.endsWith(`/${name}`));
    assert.equal(found.length, 1, name);
    return found[0].violations.map(item => item.field ?? item.missingResource ?? item.expression);
  };
  assert.deepEqual(await failed('any', rule({ allOf: [identity, { anyOf: [env('prod'), owner, env('dev')] }] })), ['tags[owner]'], 'the first condition that made anyOf hold');
  assert.deepEqual(await failed('all', rule({ allOf: [identity, env('dev'), owner] })), ['tags[env]', 'tags[owner]'], 'every condition of allOf');
  assert.deepEqual(await failed('not-any', rule({ allOf: [identity, { not: { anyOf: [env('prod'), { field: 'location', equals: 'westus2' }] } }] })), ['tags[env]', 'location'], 'none of them held');
  assert.deepEqual(await failed('not-all', rule({ allOf: [identity, { not: { allOf: [env('dev'), { field: 'location', equals: 'westus2' }] } }] })), ['location'], 'the first that did not hold');
  assert.deepEqual(await failed('type-only', rule(identity)), ['type'], 'a rule about the type alone');
  assert.deepEqual(await failed('value', rule({ allOf: [identity, { value: "[field('location')]", equals: 'eastus' }] })), ["[field('location')]"]);
  assert.ok((await f.call('PUT', `${group}/providers/${storage}/countreport01`, { location: 'westus2', sku: { name: 'Standard_LRS' }, kind: 'StorageV2',
    properties: { networkAcls: { defaultAction: 'Deny', ipRules: [{ value: '203.0.113.1' }] } } }, '2023-05-01')).status < 300);
  const ipRules = `${storage}/networkAcls.ipRules[*]`;
  assert.deepEqual(await failed('count', rule({ allOf: [{ field: 'type', equals: storage }, { count: { field: ipRules }, greater: 0 }] })), [ipRules]);
  assert.deepEqual(await failed('related', rule(identity, 'auditIfNotExists', { type: 'Microsoft.KeyVault/vaults' })), ['Microsoft.KeyVault/vaults']);
});

test('a policy that could not be evaluated is not reported as fine', async t => {
  const f = await policyFixture(t), group = f.group('policy-rg');
  assert.ok((await f.call('PUT', identityPath(group, 'app'), { location: 'eastus' }, '2023-01-31')).status < 300);
  assert.equal((await f.definition('large', rule({ value: "[length(padLeft('x',5000000))]", equals: -1 }))).status, 201);
  assert.ok((await f.assign(group, 'large', { policyDefinitionId: definitionId('large'), enforcementMode: 'DoNotEnforce' })).status < 300);
  const { code, stdout } = await run('policy', 'report', '--endpoint', f.endpoint);
  assert.match(stdout, /^0 non-compliant, [^]+ [1-9] not evaluated, [^]+\n {2}Not evaluated: /);
  assert.equal(code, 2);
  assert.equal((await run('policy', 'report', '--json', '--endpoint', f.endpoint)).code, 2);
});

test('a name, a value or a message cannot forge a line of the report', async t => {
  const f = await policyFixture(t), group = f.group('policy-rg'), forged = 'x\n0 non-compliant\r\u001b[2J\u009b31m\u202e';
  assert.ok((await f.call('PUT', identityPath(group, 'app'), { location: 'eastus', tags: { env: forged } }, '2023-01-31')).status < 300);
  assert.equal((await f.definition('forge', { displayName: forged, ...rule({ allOf: [{ field: 'type', equals: 'Microsoft.ManagedIdentity/userAssignedIdentities' }, { field: 'tags[env]', notEquals: 'dev' }] }) })).status, 201);
  assert.ok((await f.assign(group, 'forge', { policyDefinitionId: definitionId('forge'), nonComplianceMessages: [{ message: forged }] })).status < 300);
  const { code, stdout } = await run('policy', 'report', '--endpoint', f.endpoint);
  assert.equal(code, 1);
  assert.doesNotMatch(stdout.replaceAll('\n', ''), /[\p{Cc}\p{Bidi_Control}]/u);
  assert.equal(stdout.split('\n').length, 7);
  assert.match(stdout, /Policy: x\\u000a0 non-compliant\\u000d\\u001b\[2J\\u009b31m\\u202e \(audit\)/);
});

test('policy report rejects other actions and says when no instance answers', async () => {
  assert.equal((await run('policy')).code, 2);
  assert.equal((await run('policy', 'report', 'extra')).code, 2);
  const unreachable = await run('policy', 'report', '--endpoint', 'http://127.0.0.1:9');
  assert.equal(unreachable.code, 2);
  assert.match(unreachable.stderr, /^GlobalStack is not reachable/);
});
