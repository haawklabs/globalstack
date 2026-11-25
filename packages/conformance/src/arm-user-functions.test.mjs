import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addTemplateVariables, evaluateArmValue, expandDeploymentTemplate } from '../../azure-control-plane/src/server-support.mjs';

const template = {
  functions: [{ namespace: '__bicep', members: {
    roleId: { parameters: [{ type: 'string', name: 'id' }], output: { type: 'string', value: "[concat('/roles/', parameters('id'))]" } },
    leak: { parameters: [], output: { type: 'string', value: "[parameters('secret')]" } },
  } }],
  variables: { roles: { acrPull: '7f951dda' }, pull: "[__bicep.roleId(variables('roles').acrPull)]" },
};

test('Bicep user-defined functions evaluate with their own parameters', () => {
  const context = addTemplateVariables(template, { secret: 'template-parameter' });
  assert.equal(context.__variables.pull, '/roles/7f951dda');
  assert.equal(evaluateArmValue("[__bicep.roleId('abc')]", context), '/roles/abc');
  assert.equal(evaluateArmValue("[__BICEP.ROLEID('abc')]", context), '/roles/abc');
});

test('user-defined functions cannot read template parameters and check their arity', () => {
  const context = addTemplateVariables(template, { secret: 'template-parameter' });
  assert.notEqual((() => { try { return evaluateArmValue('[__bicep.leak()]', context); } catch { return null; } })(), 'template-parameter');
  assert.throws(() => evaluateArmValue("[__bicep.roleId('a', 'b')]", context), { code: 'InvalidTemplate' });
  assert.throws(() => evaluateArmValue("[other.roleId('a')]", context), { code: 'GlobalStackTemplateExpressionNotImplemented' });
});

test('take and skip slice arrays and strings like ARM', () => {
  const context = { items: ['a', 'b', 'c'] };
  assert.deepEqual(evaluateArmValue("[take(parameters('items'), 2)]", context), ['a', 'b']);
  assert.deepEqual(evaluateArmValue("[skip(parameters('items'), 2)]", context), ['c']);
  assert.deepEqual(evaluateArmValue("[take(parameters('items'), 9)]", context), ['a', 'b', 'c']);
  assert.equal(evaluateArmValue("[take('abcdef', 3)]", {}), 'abc');
  assert.equal(evaluateArmValue("[length(take(parameters('items'), 2))]", context), 2);
  assert.equal(evaluateArmValue("[length(createArray('a', 'b'))]", {}), 2);
  assert.throws(() => evaluateArmValue("[take(parameters('items'))]", context), { code: 'InvalidTemplate' });
});

test('not, and and or evaluate booleans and refuse other values', () => {
  const context = { on: true, off: false };
  assert.equal(evaluateArmValue("[not(parameters('off'))]", context), true);
  assert.equal(evaluateArmValue("[and(parameters('on'), not(parameters('off')))]", context), true);
  assert.equal(evaluateArmValue("[or(parameters('off'), parameters('off'))]", context), false);
  assert.throws(() => evaluateArmValue("[not('yes')]", context), { code: 'InvalidTemplate' });
});

test('environment() describes the public Azure cloud', () => {
  assert.equal(evaluateArmValue("[format('privatelink.blob.{0}', environment().suffixes.storage)]", {}), 'privatelink.blob.core.windows.net');
  assert.equal(evaluateArmValue('[environment().name]', {}), 'AzureCloud');
});

test('resources whose condition is false are not deployed, including inside copy loops', () => {
  const template = {
    parameters: { private: { type: 'bool' }, name: { type: 'string' } },
    resources: [
      { type: 'Microsoft.Network/virtualNetworks', apiVersion: '2024-05-01', name: 'vnet', location: 'swedencentral', condition: "[parameters('private')]", properties: {} },
      { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: "[format('id-{0}', copyIndex())]", location: 'swedencentral',
        copy: { name: 'ids', count: 3 }, condition: '[not(equals(copyIndex(), 1))]' },
      { type: 'Microsoft.ManagedIdentity/userAssignedIdentities', apiVersion: '2023-01-31', name: 'bad', location: 'swedencentral', condition: "[parameters('name')]" },
    ],
  };
  const { operations } = expandDeploymentTemplate({ template, parameters: { private: { value: false }, name: { value: 'text' } }, subscriptionId: '00000000-0000-0000-0000-000000000000',
    resourceGroupName: 'conditions', resourceGroupLocations: new Map([['conditions', 'swedencentral']]) });
  assert.deepEqual(operations.filter(item => item.kind === 'resource').map(item => item.providerRoute.typePath).sort(), ['userAssignedIdentities/id-0', 'userAssignedIdentities/id-2']);
  assert.equal(operations.filter(item => item.kind === 'error')[0].code, 'InvalidTemplate');
});
