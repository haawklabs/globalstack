import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateArmExpression, expandDeploymentTemplate, splitArmAccessChain } from './server-support.mjs';

test('string and collection template functions follow ARM semantics', () => {
  const parameters = { __parameters: {}, __variables: {} };
  const value = expression => evaluateArmExpression(expression, parameters);
  assert.equal(value("toLower('AbC')"), 'abc');
  assert.equal(value("toUpper('abc')"), 'ABC');
  assert.deepEqual(value("split('/subscriptions/s/resourceGroups/g', '/')"), ['', 'subscriptions', 's', 'resourceGroups', 'g']);
  assert.equal(value("last(split('a/b/c', '/'))"), 'c');
  assert.equal(value("first(createArray('x', 'y'))"), 'x');
  assert.deepEqual(value("union(createObject('a', 1, 'b', 1), createObject('b', 2))"), { a: 1, b: 2 });
  assert.deepEqual(value("union(createArray(1, 2), createArray(2, 3))"), [1, 2, 3]);
  assert.equal(value('not(equals(1, 2))'), true);
  assert.throws(() => value("union(createArray(1), createObject('a', 1))"), /arrays only or objects only/);
});

test('chained bracket and property access evaluates on any expression result', () => {
  const parameters = { __parameters: {}, __variables: { workloads: ['agent', 'orders'], grants: [{ who: 1, role: 'r' }], roles: { Reader: 'x' } }, __copyIndex: 0 };
  const value = expression => evaluateArmExpression(expression, parameters);
  assert.equal(value("variables('workloads')[variables('grants')[copyIndex()].who]"), 'orders');
  assert.equal(value("variables('grants')[0].role"), 'r');
  assert.equal(value("variables('roles').reader"), 'x');
  assert.equal(value("variables('roles')['READER']"), 'x');
  assert.equal(value("createObject('a', createArray(1, createObject('b', 'c')))['a'][1].b"), 'c');
  assert.equal(value("split('a]b', ']')[1]"), 'b');
  assert.equal(value('environment().suffixes.sqlServerHostname'), '.database.windows.net');
  assert.deepEqual(splitArmAccessChain("format('{0}[x]', 'a')"), null);
  assert.throws(() => value("variables('workloads')[5]"), /out of bounds/);
  assert.throws(() => value("variables('roles').missing"), /no property/);
});

test('resources whose condition is false are not deployed, per copy iteration', () => {
  const template = { parameters: { enabled: { type: 'bool' } }, variables: { names: ['a', 'b'] }, resources: [
    { condition: "[parameters('enabled')]", type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'gated', location: 'westus2' },
    { copy: { name: 'ids', count: 2 }, condition: "[equals(variables('names')[copyIndex()], 'b')]", type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31',
      name: "[variables('names')[copyIndex()]]", location: 'westus2' }] };
  const names = enabled => expandDeploymentTemplate({ template, parameters: { enabled: { value: enabled } }, subscriptionId: '00000000-0000-0000-0000-000000000000',
    resourceGroupName: 'g', resourceGroupLocation: 'westus2', deploymentName: 'd' }).operations.map(op => op.providerRoute?.typePath).filter(Boolean).sort();
  assert.deepEqual(names(false), ['userAssignedIdentities/b']);
  assert.deepEqual(names(true), ['userAssignedIdentities/b', 'userAssignedIdentities/gated']);
});
