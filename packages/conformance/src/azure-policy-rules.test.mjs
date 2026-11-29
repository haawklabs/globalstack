import assert from 'node:assert/strict';
import test from 'node:test';
import { aliasPath } from '../../azure-control-plane/src/policy-aliases.mjs';
import { PolicyRequestError, applyOperator, evaluateCondition, policyResourceView, validatePolicyRule } from '../../azure-control-plane/src/policy-rules.mjs';

const account = policyResourceView({
  id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Storage/storageAccounts/data01', name: 'data01', type: 'Microsoft.Storage/storageAccounts',
  location: 'westus2', kind: 'StorageV2', tags: { Env: 'Prod' }, sku: { name: 'Standard_LRS' }, identity: { type: 'SystemAssigned' },
  properties: { minimumTlsVersion: 'TLS1_0', supportsHttpsTrafficOnly: true, encryption: { services: { blob: { enabled: true } } },
    networkAcls: { defaultAction: 'Allow', ipRules: [{ value: '10.0.0.0/8', action: 'Allow' }, { value: '0.0.0.0/0', action: 'Allow' }] } },
});
const evaluate = (condition, parameters = {}) => evaluateCondition(condition, { resource: account, functionResource: account, parameters, subscriptionId: 's', resourceGroupName: 'rg' });

test('aliases resolve by convention, through the override table, or not at all for another type', () => {
  assert.equal(aliasPath('Microsoft.Storage/storageAccounts/minimumTlsVersion', 'Microsoft.Storage/storageAccounts'), 'properties.minimumTlsVersion');
  assert.equal(aliasPath('Microsoft.Storage/storageAccounts/networkAcls.ipRules[*].value', 'Microsoft.Storage/storageAccounts'), 'properties.networkAcls.ipRules[*].value');
  assert.equal(aliasPath('Microsoft.Storage/storageAccounts/sku.name', 'Microsoft.Storage/storageAccounts'), 'sku.name');
  assert.equal(aliasPath('Microsoft.Storage/storageAccounts/enableBlobEncryption', 'Microsoft.Storage/storageAccounts'), 'properties.encryption.services.blob.enabled');
  assert.equal(aliasPath('Microsoft.KeyVault/vaults/sku.name', 'Microsoft.KeyVault/vaults'), 'properties.sku.name');
  assert.equal(aliasPath('Microsoft.Network/networkSecurityGroups/securityRules[*].destinationPortRange', 'Microsoft.Network/networkSecurityGroups'),
    'properties.securityRules[*].properties.destinationPortRange');
  assert.equal(aliasPath('Microsoft.Network/networkSecurityGroups/securityRules[*].name', 'Microsoft.Network/networkSecurityGroups'), 'properties.securityRules[*].name');
  assert.equal(aliasPath('Microsoft.Storage/storageAccounts/minimumTlsVersion', 'Microsoft.KeyVault/vaults'), null);
  assert.equal(aliasPath('Microsoft.Storage/storageAccounts/blobServices/deleteRetentionPolicy.enabled', 'Microsoft.Storage/storageAccounts'), null);
});

test('field conditions cover the documented operators with case-insensitive comparison', () => {
  assert.equal(evaluate({ field: 'type', equals: 'microsoft.storage/storageaccounts' }), true);
  assert.equal(evaluate({ field: 'location', in: ['eastus', 'WestUS2'] }), true);
  assert.equal(evaluate({ field: 'location', notIn: ['eastus'] }), true);
  assert.equal(evaluate({ field: 'name', like: 'data*' }), true);
  assert.equal(evaluate({ field: 'name', notLike: 'logs*' }), true);
  assert.equal(evaluate({ field: 'name', match: 'data##' }), true);
  assert.equal(evaluate({ field: 'name', match: 'DATA##' }), false);
  assert.equal(evaluate({ field: 'name', matchInsensitively: 'DATA##' }), true);
  assert.equal(evaluate({ field: 'name', notMatch: '????##' }), false);
  assert.equal(evaluate({ field: 'kind', contains: 'v2' }), true);
  assert.equal(evaluate({ field: 'kind', notContains: 'blob' }), true);
  assert.equal(evaluate({ field: 'tags', containsKey: 'env' }), true);
  assert.equal(evaluate({ field: 'tags', notContainsKey: 'owner' }), true);
  assert.equal(evaluate({ field: "tags['env']", equals: 'prod' }), true);
  assert.equal(evaluate({ field: 'tags.Env', exists: 'true' }), true);
  assert.equal(evaluate({ field: "tags['owner']", exists: false }), true);
  assert.equal(evaluate({ field: "tags['owner']", notEquals: 'x' }), true, 'a missing field is not equal to anything');
  assert.equal(evaluate({ field: 'identity.type', equals: 'SystemAssigned' }), true);
  assert.equal(evaluate({ field: 'Microsoft.Storage/storageAccounts/supportsHttpsTrafficOnly', equals: 'true' }), true, 'Azure compares scalars as strings');
  assert.equal(evaluate({ field: 'Microsoft.Storage/storageAccounts/minimumTlsVersion', less: 'TLS1_2' }), true);
  assert.equal(evaluate({ field: 'Microsoft.Storage/storageAccounts/minimumTlsVersion', greaterOrEquals: 'TLS1_2' }), false);
  assert.equal(evaluate({ field: 'Microsoft.Storage/storageAccounts/sku.name', equals: 'Standard_LRS' }), true);
  assert.equal(applyOperator('lessOrEquals', 3, 3), true);
  assert.equal(applyOperator('greater', '10', 9), true);
});

test('[*] field conditions require every member, and logical operators compose', () => {
  assert.equal(evaluate({ field: 'Microsoft.Storage/storageAccounts/networkAcls.ipRules[*].action', equals: 'Allow' }), true);
  assert.equal(evaluate({ field: 'Microsoft.Storage/storageAccounts/networkAcls.ipRules[*].value', notEquals: '0.0.0.0/0' }), false);
  assert.equal(evaluate({ allOf: [{ field: 'type', equals: 'Microsoft.Storage/storageAccounts' }, { not: { field: 'location', equals: 'eastus' } }] }), true);
  assert.equal(evaluate({ anyOf: [{ field: 'location', equals: 'eastus' }, { field: 'kind', equals: 'BlobStorage' }] }), false);
});

test('count with where, value count with current(), and template functions in rules', () => {
  const open = { count: { field: 'Microsoft.Storage/storageAccounts/networkAcls.ipRules[*]',
    where: { field: 'Microsoft.Storage/storageAccounts/networkAcls.ipRules[*].value', equals: '0.0.0.0/0' } }, greater: 0 };
  assert.equal(evaluate(open), true);
  assert.equal(evaluate({ count: { field: 'Microsoft.Storage/storageAccounts/networkAcls.ipRules[*]' }, equals: 2 }), true);
  assert.equal(evaluate({ count: { value: "[parameters('required')]", name: 'tag', where: { field: "[concat('tags[', current('tag'), ']')]", exists: false } }, equals: 0 },
    { required: ['env'] }), true);
  assert.equal(evaluate({ count: { value: ['env', 'owner'], name: 'tag', where: { value: "[contains(field('tags'), current('tag'))]", equals: false } }, greater: 0 }), true);
  assert.equal(evaluate({ value: "[toLower(field('location'))]", equals: "[parameters('loc')]" }, { loc: 'westus2' }), true);
  assert.equal(evaluate({ value: "[resourceGroup().name]", equals: 'rg' }), true);
  assert.equal(evaluate({ value: "[length(field('Microsoft.Storage/storageAccounts/networkAcls.ipRules[*].value'))]", equals: 2 }), true);
  assert.equal(evaluate({ value: "[ipRangeContains('10.0.0.0/8', '10.1.2.0/24')]", equals: true }), true);
});

test('rule validation rejects unknown members, unknown effects and undefined parameters', () => {
  const rule = (condition, then = { effect: 'deny' }) => ({ if: condition, then });
  assert.doesNotThrow(() => validatePolicyRule(rule({ field: 'location', notIn: "[parameters('allowed')]" }), { allowed: { type: 'Array' } }, 'd'));
  assert.throws(() => validatePolicyRule(rule({ field: 'location', equal: 'x' }), {}, 'd'), error => error instanceof PolicyRequestError && error.code === 'InvalidPolicyRule' && /equal/.test(error.message));
  assert.throws(() => validatePolicyRule(rule({ field: 'location', equals: 'x' }, { effect: 'block' }), {}, 'd'), error => error.code === 'InvalidPolicyRule' && /block/.test(error.message));
  assert.throws(() => validatePolicyRule(rule({ field: 'location', in: "[parameters('missing')]" }), {}, 'd'), error => error.code === 'UndefinedPolicyParameter');
  assert.throws(() => validatePolicyRule(rule({ field: 'sku.name', equals: 'x' }), {}, 'd'), error => error.code === 'InvalidPolicyAlias');
  assert.throws(() => validatePolicyRule(rule({ field: 'location', equals: 'x' }, { effect: 'modify', details: { operations: [] } }), {}, 'd'), error => error.code === 'InvalidPolicyRuleEffectDetails');
  assert.throws(() => validatePolicyRule(rule({ count: { field: 'Microsoft.Storage/storageAccounts/networkAcls.ipRules' }, greater: 0 }), {}, 'd'), error => error.code === 'InvalidPolicyRule');
});
