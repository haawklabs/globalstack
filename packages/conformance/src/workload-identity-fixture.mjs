import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createManagedIdentityService } from '../../azure-data-plane/src/managed-identity-service.mjs';

export const subscription = '00000000-0000-0000-0000-000000000000';

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return server.address().port;
}

// ARM server, a function app per workload name with a system identity, and a token broker for them.
export async function workloadIdentityFixture(t, { group = 'g', workloads = ['worker'], audiences, onResourcePut, onResourceDelete } = {}) {
  const store = new ResourceStore();
  const armPort = await listen(t, createArmServer({ store, onResourcePut: event => onResourcePut?.(event), onResourceDelete: event => onResourceDelete?.(event) }));
  async function arm(method, id, body, version = '2023-12-01') {
    const response = await fetch(`http://127.0.0.1:${armPort}${id}?api-version=${version}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  const groupId = `/subscriptions/${subscription}/resourceGroups/${group}`;
  assert.ok([200, 201].includes((await arm('PUT', groupId, { location: 'swedencentral' })).status));
  const planId = `${groupId}/providers/Microsoft.Web/serverfarms/plan`;
  await arm('PUT', planId, { location: 'swedencentral', sku: { name: 'Y1', tier: 'Dynamic' }, properties: {} });
  const identity = await createManagedIdentityService({ store, tenantId: subscription, subscriptionIds: [subscription], audiences });
  t.after(() => identity.dispose());
  const principals = {}, tokenPorts = {};
  for (const name of workloads) {
    const siteId = `${groupId}/providers/Microsoft.Web/sites/${name}`;
    const site = await arm('PUT', siteId, { location: 'swedencentral', kind: 'functionapp', identity: { type: 'SystemAssigned' }, properties: { serverFarmId: planId } });
    assert.ok([200, 201].includes(site.status), JSON.stringify(site.body));
    principals[name] = site.body.identity.principalId;
    const binding = identity.bind(siteId);
    tokenPorts[name] = { port: await listen(t, createServer((req, res) => binding.handler(req, res))), header: binding.identityHeader };
  }
  async function token(name, resource) {
    const { port, header } = tokenPorts[name];
    const response = await fetch(`http://127.0.0.1:${port}/MSI/token?resource=${encodeURIComponent(resource)}&api-version=2019-08-01`, { headers: { 'x-identity-header': header } });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.access_token;
  }
  return { store, arm, identity, groupId, principals, token };
}
