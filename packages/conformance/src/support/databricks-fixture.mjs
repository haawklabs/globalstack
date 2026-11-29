import assert from 'node:assert/strict';
import { request } from 'node:http';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { ResourceStore } from '../../../core/src/resource-store.mjs';
import { createArmServer } from '../../../azure-control-plane/src/server.mjs';
import { createDatabricksWorkspaceServer, createDatabricksWorkspaceService, databricksResourceAppId } from '../../../azure-data-plane/src/databricks-workspace.mjs';

export const sub = '00000000-0000-0000-0000-000000000000';
export const group = `/subscriptions/${sub}/resourceGroups/analytics`;
export const workspaceId = `${group}/providers/Microsoft.Databricks/workspaces/lakehouse`;
export const principal = '33333333-3333-4333-8333-333333333333';
export const clientId = '44444444-4444-4444-8444-444444444444';
const issuer = 'https://identity.globalstack.test/';

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return server.address().port;
}

export async function armFixture(t) {
  const store = new ResourceStore();
  const port = await listen(t, createArmServer({ store }));
  async function arm(method, path, body, version = '2024-05-01') {
    const response = await fetch(`http://127.0.0.1:${port}${path}${path.includes('?') ? '' : `?api-version=${version}`}`, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  assert.equal((await arm('PUT', group, { location: 'westeurope' }, '2022-09-01')).status, 201);
  return { store, arm };
}

export function workspaceBody(overrides = {}) {
  return { location: 'westeurope', sku: { name: 'premium' }, ...overrides,
    properties: { managedResourceGroupId: `/subscriptions/${sub}/resourceGroups/databricks-rg-lakehouse`, ...overrides.properties } };
}

// A deployed workspace, the workspace API on a loopback port, and an Entra signing key trusted for the Databricks audience.
export async function workspaceFixture(t, { sku = 'premium', ...options } = {}) {
  const { store, arm } = await armFixture(t);
  const created = await arm('PUT', workspaceId, workspaceBody({ sku: { name: sku } }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const host = created.body.properties.workspaceUrl;
  const pair = await generateKeyPair('RS256');
  const key = { ...await exportJWK(pair.publicKey), alg: 'RS256', use: 'sig', kid: 'entra' };
  const service = createDatabricksWorkspaceService({ store, trusts: [{ issuer, tenantId: sub, subscriptionIds: [sub], jwks: { keys: [key] } }], ...options });
  t.after(() => service.dispose());
  const port = await listen(t, createDatabricksWorkspaceServer(service));
  async function entraToken({ audience = databricksResourceAppId, oid = principal } = {}) {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ iss: issuer, aud: audience, tid: sub, oid, appid: clientId, idtyp: 'app', iat: now, nbf: now, exp: now + 600 })
      .setProtectedHeader({ alg: 'RS256', kid: 'entra' }).sign(pair.privateKey);
  }
  function grant(role = 'b24988ac-6180-42a0-ab88-20f7382dd24c', scope = workspaceId) {
    store.resources.set(`${scope.toLowerCase()}/providers/microsoft.authorization/roleassignments/${role}`, {
      id: `${scope}/providers/Microsoft.Authorization/roleAssignments/${role}`, type: 'Microsoft.Authorization/roleAssignments',
      properties: { scope, principalId: principal, principalType: 'ServicePrincipal',
        roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${role}` } });
  }
  function call(method, path, { body, token, headers = {}, raw = false, hostHeader = host } = {}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path, headers: { host: hostHeader,
        ...(token ? { authorization: `Bearer ${token}` } : {}), ...(payload ? { 'content-type': 'application/json' } : {}), ...headers } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, body: raw ? buffer : buffer.length ? JSON.parse(buffer.toString('utf8')) : null });
        });
      });
      req.on('error', reject);
      req.end(payload);
    });
  }
  const pat = service.createPersonalAccessToken({ workspaceResourceId: workspaceId, userName: 'dev@example.com', comment: 'bootstrap' }).token_value;
  const api = (method, path, body, options = {}) => call(method, path, { body, token: pat, ...options });
  return { store, arm, service, host, call, api, pat, entraToken, grant };
}

export const b64 = text => Buffer.from(text).toString('base64');
