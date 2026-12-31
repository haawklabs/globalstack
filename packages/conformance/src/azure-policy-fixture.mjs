import assert from 'node:assert/strict';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { localIdentity } from '../../azure-control-plane/src/server-support.mjs';

export const sub = localIdentity.subscriptionId;
export const subscriptionScope = `/subscriptions/${sub}`;
export const policyApi = '2023-04-01';

/** An ARM server on a fresh store, with helpers for policy resources and their compliance. */
export async function policyFixture(t, groups = ['policy-rg']) {
  const store = new ResourceStore();
  const arm = createArmServer({ store });
  await new Promise(done => arm.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => arm.close(done)));
  const call = async (method, path, body, version = policyApi, query = '') => {
    const response = await fetch(`http://127.0.0.1:${arm.address().port}${path}${version === null ? '?' : `?api-version=${version}`}${query}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Bearer ${localIdentity.accessToken}`, 'content-type': 'application/json' },
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  };
  for (const group of groups) assert.ok((await call('PUT', `${subscriptionScope}/resourceGroups/${group}`, { location: 'westus2' }, '2021-04-01')).status < 300);
  const definition = (name, properties, scope = subscriptionScope) => call('PUT', `${scope}/providers/Microsoft.Authorization/policyDefinitions/${name}`, { properties });
  const assign = (scope, name, properties, extra = {}) => call('PUT', `${scope}/providers/Microsoft.Authorization/policyAssignments/${name}`, { properties, ...extra });
  const states = (scope, action = 'queryResults', query = '') => call('POST', `${scope}/providers/Microsoft.PolicyInsights/policyStates/latest/${action}`, undefined, '2019-10-01', query);
  const group = name => `${subscriptionScope}/resourceGroups/${name}`;
  return { store, endpoint: `http://127.0.0.1:${arm.address().port}`, call, definition, assign, states, group };
}

export const allowedLocations = {
  displayName: 'Allowed locations', mode: 'Indexed',
  parameters: { listOfAllowedLocations: { type: 'Array', metadata: { displayName: 'Allowed locations' } } },
  policyRule: { if: { field: 'location', notIn: "[parameters('listOfAllowedLocations')]" }, then: { effect: 'deny' } },
};

export const identityBody = (location = 'westus2', extra = {}) => ({ location, ...extra });
export const identityPath = (group, name) => `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${name}`;
