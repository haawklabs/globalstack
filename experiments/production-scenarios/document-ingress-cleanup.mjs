import { assertDocumentPilotGroup } from './document-pilot-group.mjs';
import assert from 'node:assert/strict';
import { httpExchange } from './http-exchange.mjs';
import { azureToken } from './azure-session.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const project = 'globalstack-production-scenarios';

export function ingressScope(m) {
  assert.match(m.subscription ?? '', uuid);
  assertDocumentPilotGroup(m.group);
  assert.match(m.runId ?? '', /^[a-f0-9]{12}$/);
  assert.ok(Array.isArray(m.ingressRoles) && m.ingressRoles.length === 2 && new Set(m.ingressRoles).size === 2);
  m.ingressRoles.forEach(id => assert.match(id, uuid));
  const group = `/subscriptions/${m.subscription}/resourceGroups/${m.group}`, name = `gs${m.runId}`;
  const app = `${group}/providers/Microsoft.App/containerApps/${name}-ingress`;
  const identity = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${name}-ingress`;
  const registry = `${group}/providers/Microsoft.ContainerRegistry/registries/${name}images`;
  const storage = `${group}/providers/Microsoft.Storage/storageAccounts/${name}docs`;
  const landing = `${storage}/blobServices/default/containers/landing`;
  const roles = [registry, landing].map((scope, index) => `${scope}/providers/Microsoft.Authorization/roleAssignments/${m.ingressRoles[index]}`);
  const deployments = ['registry', 'storage', 'app', 'auth'].map(stage =>
    `${group}/providers/Microsoft.Resources/deployments/gs-document-ingress-${stage}-${m.runId}`);
  const auth = `${app}/authConfigs/current`;
  const owned = [app, auth, ...roles, ...deployments];
  const version = id => id === group ? '2022-09-01' : id === identity ? '2023-01-31'
    : id === registry ? '2023-07-01' : id === storage ? '2023-05-01'
    : roles.includes(id) ? '2022-04-01' : [app, auth].includes(id) ? '2025-01-01' : '2025-04-01';
  return { group, name, app, auth, identity, registry, storage, landing, roles, deployments, owned, version };
}

export function ingressCleanupClient(m, observe = () => {}, exchange = httpExchange, refresh = azureToken) {
  const s = ingressScope(m);
  let token = m.token;
  return async (method, path, body) => {
    const url = new URL(path, 'https://management.azure.com');
    const allowed = method === 'GET' && [...s.owned, s.group, s.identity, s.registry, s.storage].includes(url.pathname)
      || method === 'DELETE' && s.owned.includes(url.pathname)
      || method === 'POST' && s.deployments.some(id => `${id}/cancel` === url.pathname);
    assert.ok(url.origin === 'https://management.azure.com' && !url.username && !url.password && !url.hash && allowed,
      'Ingress cleanup request escaped its owned scope');
    const send = async attempt => {
      const result = await exchange(url.href, { method, body, timeoutMs: 60000, headers: { authorization: `Bearer ${token}` } });
      observe({ method, path, request: body, ...result, attempt });
      return result;
    };
    let result = await send(1);
    if (result.status === 401 && result.body?.error?.code === 'ExpiredAuthenticationToken' && m.config) {
      token = refresh(m.config); result = await send(2);
    }
    return result;
  };
}

export async function cleanupIngress(m, request = ingressCleanupClient(m), {
  planOnly = false, timeoutMs = 1800000, sleep = ms => new Promise(done => setTimeout(done, ms)),
} = {}) {
  const s = ingressScope(m), deadline = Date.now() + timeoutMs;
  const path = id => `${id}?api-version=${s.version(id)}`;
  const get = async id => {
    for (let attempt = 0; ; attempt++) {
      assert.ok(Date.now() < deadline, 'Ingress cleanup deadline exceeded');
      const result = await request('GET', path(id));
      if (![408, 429, 500, 502, 503, 504].includes(result.status) || attempt === 4) return result;
      await sleep(3000);
    }
  };
  const existing = new Map();
  assert.equal((await get(s.group)).status, 200, 'Preserved pilot group is unavailable');
  for (const id of s.deployments) {
    const found = await get(id);
    if (found.status === 404) continue;
    assert.equal(found.status, 200, 'Ingress deployment ownership lookup failed');
    assert.equal(found.body?.properties?.parameters?.runId?.value, m.runId, 'Ingress deployment run mismatch');
    existing.set(id, found.body);
  }
  for (const id of [s.app, s.identity, s.registry, s.storage]) {
    const found = await get(id);
    if (found.status === 404) continue;
    assert.equal(found.status, 200, 'Ingress resource ownership lookup failed');
    assert.equal(found.body?.tags?.project, project, 'Ingress resource project mismatch');
    assert.equal(found.body?.tags?.run, m.runId, 'Ingress resource run mismatch');
    existing.set(id, found.body);
  }
  const auth = await get(s.auth);
  assert.ok([200, 404].includes(auth.status));
  if (auth.status === 200) {
    assert.ok(existing.has(s.app), 'Ingress authentication exists without its owned app');
    existing.set(s.auth, auth.body);
  }
  const roleIds = ['7f951dda-4ed3-4680-a7ca-43fe172d538d', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'];
  for (const [index, id] of s.roles.entries()) {
    const found = await get(id);
    if (found.status === 404) continue;
    assert.equal(found.status, 200, 'Ingress role ownership lookup failed');
    const p = found.body?.properties, principal = existing.get(s.identity)?.properties?.principalId;
    assert.match(principal ?? '', uuid, 'Ingress identity is unavailable for role verification');
    assert.ok(existing.has(index === 0 ? s.registry : s.storage), 'Ingress role parent is unavailable');
    assert.equal(p?.description, `${project}:${m.runId}`, 'Ingress role run mismatch');
    assert.equal(p?.principalId?.toLowerCase(), principal.toLowerCase(), 'Ingress role principal mismatch');
    assert.equal(p?.scope?.toLowerCase(), [s.registry, s.landing][index].toLowerCase(), 'Ingress role scope mismatch');
    assert.equal(p?.roleDefinitionId?.toLowerCase(),
      `/subscriptions/${m.subscription}/providers/Microsoft.Authorization/roleDefinitions/${roleIds[index]}`.toLowerCase(), 'Ingress role definition mismatch');
    assert.ok(!p.condition && !p.conditionVersion, 'Ingress role has an unexpected condition');
    existing.set(id, found.body);
  }
  if (planOnly) return { ownershipVerified: true };
  const terminal = value => ['Succeeded', 'Failed', 'Canceled'].includes(value);
  for (const id of s.deployments) {
    if (!existing.has(id) || terminal(existing.get(id).properties?.provisioningState)) continue;
    assert.ok([200, 202, 204, 409].includes((await request('POST', `${id}/cancel?api-version=2025-04-01`)).status));
    for (;;) {
      await sleep(3000);
      const found = await get(id);
      assert.ok([200, 404].includes(found.status));
      if (found.status === 404 || terminal(found.body?.properties?.provisioningState)) break;
    }
  }
  // Shared identity, registry, storage and environment belong to later cleanup
  // stages. Remove the ingress app and scoped grants before those dependencies.
  for (const id of [s.app, s.auth, ...s.roles, ...s.deployments.toReversed()]) {
    if (existing.has(id)) {
      assert.ok([200, 202, 204, 404].includes((await request('DELETE', path(id))).status), 'Ingress deletion failed');
    }
    for (;;) {
      const found = await get(id);
      if (found.status === 404) break;
      assert.ok(existing.has(id), 'Ingress resource appeared after ownership preflight');
      assert.ok([200, 409].includes(found.status));
      await sleep(3000);
    }
  }
  assert.equal((await get(s.group)).status, 200, 'Pilot group was removed');
  return { resourcesAbsent: true, deploymentsAbsent: true, sharedResourcesPreserved: true, groupPreserved: true };
}
