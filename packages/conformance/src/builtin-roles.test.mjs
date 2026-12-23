import assert from 'node:assert/strict';
import test from 'node:test';
import { builtinRoleDefinition, listRoleDefinitions } from '../../azure-control-plane/src/builtin-role-definitions.mjs';

test('catalog refresh keeps GUIDs unique and permissions separated by plane', () => {
  const subscriptionId = 'test';
  const roles = listRoleDefinitions({ subscriptionId });
  assert.equal(new Set(roles.map(role => role.name)).size, roles.length);
  const [reader] = listRoleDefinitions({ subscriptionId, filter: "roleName eq 'Storage Blob Metadata Reader'" });
  const [permission] = reader.properties.permissions;
  assert.deepEqual(permission.actions, []);
  assert.deepEqual(permission.dataActions, [
    'Microsoft.Storage/storageAccounts/blobServices/metadata/snapshot/read',
    'Microsoft.Storage/storageAccounts/blobServices/metadata/journal/read',
  ]);
  assert.deepEqual(builtinRoleDefinition(reader.name.toUpperCase(), subscriptionId), reader);
});

test('Quantum workspace role retains conditions on both delegation permissions', () => {
  const role = builtinRoleDefinition('30b3bcf2-670a-4bdc-8669-7e0ae0c0dfda', 'test');
  const delegation = role.properties.permissions.filter(p => p.actions.some(a => /roleAssignments\/(write|delete)$/i.test(a)));
  assert.equal(delegation.length, 2);
  for (const permission of delegation) {
    assert.match(permission.condition, /RoleDefinitionId/);
    assert.equal(permission.conditionVersion, '2.0');
  }
});
