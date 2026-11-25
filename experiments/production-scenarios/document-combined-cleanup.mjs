import { recoverScheduledDocumentNetwork } from './document-network-delete-recovery.mjs';
import { maximumDocumentRunMilliseconds } from './document-run-window.mjs';
import { assertDocumentPilotGroup } from './document-pilot-group.mjs';
import assert from 'node:assert/strict';
import { access, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { workerPaths, cleanupWorker } from './worker-cleanup.mjs';
import { scannerPaths, cleanupScanner } from './scanner-cleanup.mjs';
import { pairedComponentManifests } from './worker-scanner-cleanup.mjs';
import { documentPaths, cleanupDocument } from './document-cleanup.mjs';
import { postgresScope, cleanupPostgres } from './document-postgres-cleanup.mjs';
import { documentSearchScope, cleanupDocumentSearch } from './document-search-cleanup.mjs';
import { ingressScope, cleanupIngress } from './document-ingress-cleanup.mjs';
import { azureToken } from './azure-session.mjs';
import { httpExchange } from './http-exchange.mjs';

const project = 'globalstack-production-scenarios';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const unique = values => [...new Set(values)];

export function combinedDocumentScope(m) {
  assertDocumentPilotGroup(m.group);
  const components = pairedComponentManifests(m);
  const w = workerPaths(components.worker), c = scannerPaths(components.scanner), d = documentPaths(m);
  const p = postgresScope(m), i = ingressScope(m);
  const searchManifest = { ...m, dataRoles: m.documentRoles.slice(0, 2) };
  const s = documentSearchScope(searchManifest);
  assert.ok(Array.isArray(m.failureRoles) && m.failureRoles.length === 2);
  m.failureRoles.forEach(id => assert.match(id, uuid));
  assert.ok(m.operatorFailureQueueRead === undefined || typeof m.operatorFailureQueueRead === 'boolean');
  if (m.operatorFailureQueueRead) assert.match(m.failureObserverRole, uuid);
  assert.ok(m.keyVaultRead === undefined || typeof m.keyVaultRead === 'boolean');
  if (m.keyVaultRead) assert.match(m.keyVaultReadRole, uuid);
  const vaultRoles = m.keyVaultRead ? [m.keyVaultReadRole] : [];
  const observerRoles = m.operatorFailureQueueRead ? [m.failureObserverRole] : [];
  const allRoles = [...m.roles, ...m.documentRoles, ...m.searchRoles, ...m.ingressRoles, ...m.failureRoles, ...observerRoles, ...vaultRoles];
  assert.equal(new Set(allRoles.map(id => id.toLowerCase())).size, allRoles.length, 'Role assignment names must be distinct across components');
  const namespace = `${w.group}/providers/Microsoft.ServiceBus/namespaces/${w.service}-failures`;
  const queue = `${namespace}/queues/document-failures`;
  const failureRoles = [...m.failureRoles, ...observerRoles].map(id => `${queue}/providers/Microsoft.Authorization/roleAssignments/${id}`);
  const failureObserverDeployment = m.operatorFailureQueueRead ? `${w.group}/providers/Microsoft.Resources/deployments/gs-failure-observer-${m.runId}` : null;
  const failureDeployment = `${w.group}/providers/Microsoft.Resources/deployments/gs-document-failures-${m.runId}`;
  const keyVault = m.keyVaultRead ? {
    vault: `${w.group}/providers/Microsoft.KeyVault/vaults/${w.service}-vault`,
    allowedSecret: `${w.group}/providers/Microsoft.KeyVault/vaults/${w.service}-vault/secrets/document-allowed`,
    deniedSecret: `${w.group}/providers/Microsoft.KeyVault/vaults/${w.service}-vault/secrets/document-denied`,
    role: `${w.group}/providers/Microsoft.KeyVault/vaults/${w.service}-vault/secrets/document-allowed/providers/Microsoft.Authorization/roleAssignments/${m.keyVaultReadRole}`,
    deployment: `${w.group}/providers/Microsoft.Resources/deployments/gs-document-vault-${m.runId}`,
  } : null;
  assert.ok(m.controlledEgress === undefined || typeof m.controlledEgress === 'boolean');
  const egress = m.controlledEgress ? {
    managedGroup: `/subscriptions/${m.subscription}/resourceGroups/${w.service}-managed`,
    network: `${w.group}/providers/Microsoft.Network/virtualNetworks/${w.service}-apps`,
    subnet: `${w.group}/providers/Microsoft.Network/virtualNetworks/${w.service}-apps/subnets/container-apps`,
    nat: `${w.group}/providers/Microsoft.Network/natGateways/${w.service}-egress`,
    ip: `${w.group}/providers/Microsoft.Network/publicIPAddresses/${w.service}-egress`,
    deployment: `${w.group}/providers/Microsoft.Resources/deployments/gs-document-egress-${m.runId}`,
  } : null;
  const deployments = unique([...w.deployments, ...c.deployments, ...d.deployments, p.deployment,
    ...s.deployments, ...i.deployments, failureDeployment, ...(failureObserverDeployment ? [failureObserverDeployment] : []), ...(egress ? [egress.deployment] : []), ...(keyVault ? [keyVault.deployment] : [])]);
  const firewalls = [p.firewall, ...Array.from({ length: 32 }, (_, index) => p.workerFirewall(index))];
  const postgresChildren = [...firewalls, `${p.server}/databases/documents`, `${p.server}/administrators/${m.publisher}`];
  const workerLogs = `${w.app}/config/logs`;
  const resources = unique([workerLogs, ...w.resources, ...c.resources, c.auth, ...d.resources, p.server, p.ingress,
    ...s.resources, ...i.owned.filter(id => !i.deployments.includes(id)), namespace, queue, ...failureRoles, ...postgresChildren, ...(keyVault ? [keyVault.vault, keyVault.allowedSecret, keyVault.deniedSecret, keyVault.role] : []),
    ...(egress ? [egress.network, egress.subnet, egress.nat, egress.ip] : [])]);
  const roles = unique([...w.roles, ...c.roles, ...d.roles, ...s.searchRoles, ...i.roles, ...failureRoles, ...(keyVault ? [keyVault.role] : [])]);
  const order = unique([d.diagnosticSubscription, d.eventSubscription,
    w.app, i.app, c.app, ...roles, ...(keyVault ? [keyVault.vault] : []), d.topic, s.search, namespace, p.server,
    c.environment, w.registry, d.account, w.storage, w.plan, p.ingress, c.scanner, w.identity,
    ...deployments.toReversed(), ...(egress ? [egress.network, egress.nat, egress.ip] : [])]);
  const versions = {
    [workerLogs]: '2024-11-01',
    ...(keyVault ? { ...Object.fromEntries([keyVault.vault, keyVault.allowedSecret, keyVault.deniedSecret].map(id => [id, '2023-07-01'])), [keyVault.role]: '2022-04-01' } : {}),
    ...Object.fromEntries(egress ? [egress.network, egress.subnet, egress.nat, egress.ip].map(id => [id, '2023-09-01']) : []), ...w.versions, ...c.versions, ...d.versions,
    [c.auth]: '2025-01-01', [p.server]: '2024-08-01', [p.workerFirewalls]: '2024-08-01',
    ...Object.fromEntries(postgresChildren.map(id => [id, '2024-08-01'])),
    ...Object.fromEntries(s.resources.map(id => [id, s.version(id)])),
    ...Object.fromEntries(i.owned.map(id => [id, i.version(id)])),
    [namespace]: '2024-01-01', [queue]: '2024-01-01',
    ...Object.fromEntries(failureRoles.map(id => [id, '2022-04-01'])),
    ...(egress ? { [egress.managedGroup]: '2022-09-01' } : {}),
    [w.group]: '2022-09-01', [`${w.group}/resources`]: '2021-04-01' };
  return { group: w.group, egress, keyVault, components, searchManifest, w, c, d, p, s, i, namespace, queue,
    failureRoles, failureDeployment, failureObserverDeployment, deployments, resources, order, versions };
}

export function verifyManagedInfrastructureGroup(manifest, environment) {
  const scope = combinedDocumentScope(manifest);
  if (!scope.egress) return;
  assert.equal(environment?.properties?.infrastructureResourceGroup?.toLowerCase(),
    scope.egress.managedGroup.split('/').at(-1).toLowerCase(),
    'Managed infrastructure group differs from the retained cleanup scope');
}

export async function retainManagedInfrastructureAssociation(manifest, environment) {
  const scope = combinedDocumentScope(manifest);
  verifyManagedInfrastructureGroup(manifest, environment);
  assert.ok(scope.egress && manifest.managedAssociationPath);
  assert.equal(environment.id?.toLowerCase(), scope.c.environment.toLowerCase());
  assert.equal(environment.tags?.project, project);
  assert.equal(environment.tags?.run, manifest.runId);
  assert.equal(environment.properties?.provisioningState, 'Succeeded');
  const evidence = { schemaVersion: 1, runId: manifest.runId, environmentId: scope.c.environment,
    managedGroupId: scope.egress.managedGroup, observedName: environment.properties.infrastructureResourceGroup,
    observedState: 'Succeeded', observedAt: new Date().toISOString() };
  const temporary = `${manifest.managedAssociationPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(evidence) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, manifest.managedAssociationPath);
  } finally { await rm(temporary, { force: true }); }
}

export async function verifyCleanupManagedInfrastructureGroup(manifest, environment) {
  const scope = combinedDocumentScope(manifest);
  const name = environment?.properties?.infrastructureResourceGroup;
  if (name !== undefined && name !== null) {
    verifyManagedInfrastructureGroup(manifest, environment);
    // A failed ARM deployment can leave a healthy environment. Retain its
    // verified association before teardown, even if the deployment hook never ran.
    if (environment.properties?.provisioningState === 'Succeeded' && manifest.managedAssociationPath) {
      await retainManagedInfrastructureAssociation(manifest, environment);
    }
    return;
  }
  // Azure omitted this field during observed ScheduledForDelete responses.
  // A watchdog must load evidence now, not when it first loads its manifest.
  assert.equal(environment?.properties?.provisioningState, 'ScheduledForDelete');
  assert.ok(scope.egress && manifest.managedAssociationPath, 'Retained managed association is required');
  assert.equal(environment.id?.toLowerCase(), scope.c.environment.toLowerCase());
  assert.equal(environment.tags?.project, project);
  assert.equal(environment.tags?.run, manifest.runId);
  const evidence = JSON.parse(await readFile(manifest.managedAssociationPath, 'utf8'));
  assert.equal(evidence.schemaVersion, 1);
  assert.equal(evidence.runId, manifest.runId);
  assert.equal(evidence.environmentId, scope.c.environment);
  assert.equal(evidence.managedGroupId, scope.egress.managedGroup);
  assert.equal(evidence.observedName?.toLowerCase(), scope.egress.managedGroup.split('/').at(-1).toLowerCase());
  assert.equal(evidence.observedState, 'Succeeded');
  assert.ok(Number.isFinite(Date.parse(evidence.observedAt)) && Date.parse(evidence.observedAt) <= Date.now());
}

export function combinedDocumentCleanupClient(m, observe = () => {}, exchange = httpExchange, refresh = azureToken) {
  const s = combinedDocumentScope(m);
  let token = m.token;
  return async (method, path, body) => {
    const url = new URL(path, 'https://management.azure.com');
    const allowed = method === 'GET' && [...s.resources, ...s.deployments, s.group, `${s.group}/resources`, s.p.workerFirewalls, ...(s.egress ? [s.egress.managedGroup] : [])].includes(url.pathname)
      || method === 'DELETE' && s.order.includes(url.pathname)
      || method === 'POST' && s.deployments.some(id => `${id}/cancel` === url.pathname);
    assert.ok(url.origin === 'https://management.azure.com' && !url.username && !url.password && !url.hash && allowed,
      'Combined document cleanup escaped its owned scope');
    const send = async attempt => {
      const result = await exchange(url.href, { method, body, timeoutMs: 60000, headers: { authorization: `Bearer ${token}` } });
      observe({ method, path, request: body, ...result, attempt }); return result;
    };
    let result = await send(1);
    if (result.status === 401 && result.body?.error?.code === 'ExpiredAuthenticationToken' && m.config) {
      token = refresh(m.config); result = await send(2);
    }
    return result;
  };
}

export async function cleanupCombinedDocument(m, request = combinedDocumentCleanupClient(m), {
  planOnly = false, timeoutMs = 3600000, sleep = ms => new Promise(done => setTimeout(done, ms)),
} = {}) {
  const s = combinedDocumentScope(m), deadline = Date.now() + timeoutMs;
  const remaining = () => { const value = deadline - Date.now(); assert.ok(value > 0, 'Combined cleanup deadline exceeded'); return value; };
  const get = async id => {
    for (let attempt = 0; ; attempt++) {
      remaining();
      const result = await request('GET', `${id}?api-version=${s.versions[id] ?? '2025-04-01'}`);
      if ([408, 429, 500, 502, 503, 504].includes(result.status) && attempt < 4) {
        await sleep(3000); continue;
      }
      assert.ok([200, 404].includes(result.status), 'Combined cleanup read failed'); return result;
    }
  };
  // Every component must pass read-only ownership checks before any component
  // mutates shared resources. The deletion order below owns shared teardown.
  for (const [cleaner, manifest, extra] of [
    [cleanupWorker, s.components.worker], [cleanupScanner, s.components.scanner],
    [cleanupDocument, m], [cleanupPostgres, { ...m, workerFirewallMode: true }],
    [cleanupIngress, m], [cleanupDocumentSearch, s.searchManifest, { siblingInventoryIds: s.resources }],
  ]) await cleaner(manifest, request, { planOnly: true, timeoutMs: remaining(), sleep, ...extra });
  if (s.egress) for (const id of [s.egress.network, s.egress.nat, s.egress.ip]) {
    const resource = await get(id);
    if (resource.status === 404) continue;
    assert.equal(resource.body?.tags?.project, project, 'Egress resource project mismatch');
    assert.equal(resource.body?.tags?.run, m.runId, 'Egress resource run mismatch');
    if (id === s.egress.network) {
      const subnets = resource.body?.properties?.subnets ?? [];
      assert.ok(Array.isArray(subnets) && subnets.every(subnet => subnet.name === 'container-apps'
        && (!subnet.id || subnet.id.toLowerCase() === s.egress.subnet.toLowerCase())),
      'Unexpected child subnet in owned egress network');
    }
  }
  const ns = await get(s.namespace), queue = await get(s.queue);
  if (ns.status === 200) {
    assert.equal(ns.body?.tags?.run, m.runId, 'Failure namespace run mismatch');
    assert.equal(ns.body?.tags?.project, project, 'Failure namespace project mismatch');
  }
  if (queue.status === 200) assert.equal(ns.status, 200, 'Failure queue lacks its owned namespace');
  const worker = await get(s.w.identity);
  for (const [index, id] of s.failureRoles.entries()) {
    const role = await get(id); if (role.status === 404) continue;
    assert.equal(ns.status, 200); assert.equal(queue.status, 200); assert.equal(worker.status, 200);
    const p = role.body?.properties;
    const observer = index === 2;
    assert.equal(p?.description, `${project}:${m.runId}${observer ? ':failure-observer' : ''}`, 'Failure role run mismatch');
    assert.equal(p?.scope?.toLowerCase(), s.queue.toLowerCase(), 'Failure role scope mismatch');
    assert.match(worker.body?.properties?.principalId ?? '', uuid);
    assert.equal(p?.principalId?.toLowerCase(), (observer ? m.publisher : worker.body.properties.principalId).toLowerCase(), 'Failure role principal mismatch');
    assert.equal(p?.roleDefinitionId?.toLowerCase(), `/subscriptions/${m.subscription}/providers/Microsoft.Authorization/roleDefinitions/${[
      '69a216fc-b8fb-44d8-bc22-1f3c2cd27a39', '4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0', '4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0'][index]}`.toLowerCase(), 'Failure role definition mismatch');
    assert.ok(!p.condition && !p.conditionVersion, 'Failure role has an unexpected condition');
  }
  if (s.keyVault) {
    const vault = await get(s.keyVault.vault), allowed = await get(s.keyVault.allowedSecret), denied = await get(s.keyVault.deniedSecret);
    if (vault.status === 200) {
      assert.equal(vault.body?.tags?.project, project, 'Key Vault project mismatch');
      assert.equal(vault.body?.tags?.run, m.runId, 'Key Vault run mismatch');
    }
    if (allowed.status === 200 || denied.status === 200) assert.equal(vault.status, 200, 'Secret lacks its owned vault');
    const role = await get(s.keyVault.role);
    if (role.status === 200) {
      assert.equal(vault.status, 200); assert.equal(allowed.status, 200); assert.equal(worker.status, 200);
      const properties = role.body?.properties;
      assert.equal(properties?.description, `${project}:${m.runId}`, 'Secret role run mismatch');
      assert.equal(properties?.scope?.toLowerCase(), s.keyVault.allowedSecret.toLowerCase(), 'Secret role scope mismatch');
      assert.match(worker.body?.properties?.principalId ?? '', uuid);
      assert.equal(properties?.principalId?.toLowerCase(), worker.body.properties.principalId.toLowerCase(), 'Secret role principal mismatch');
      assert.equal(properties?.roleDefinitionId?.toLowerCase(), `/subscriptions/${m.subscription}/providers/Microsoft.Authorization/roleDefinitions/4633458b-17de-408a-b874-0445c86b69e6`.toLowerCase(), 'Secret role definition mismatch');
      assert.ok(!properties.condition && !properties.conditionVersion, 'Secret role has an unexpected condition');
    }
  }
  const deploymentStates = new Map();
  for (const id of s.deployments) {
    const found = await get(id); if (found.status === 404) continue;
    assert.equal(found.body?.properties?.parameters?.runId?.value, m.runId, 'Combined deployment run mismatch');
    deploymentStates.set(id, found.body.properties.provisioningState);
  }
  if (planOnly) return { ownershipVerified: true };
  const terminal = state => ['Succeeded', 'Failed', 'Canceled'].includes(state);
  for (const [id, state] of deploymentStates) {
    if (terminal(state)) continue;
    assert.ok([200, 202, 204, 409].includes((await request('POST', `${id}/cancel?api-version=2025-04-01`)).status));
    for (;;) {
      await sleep(3000); const result = await get(id);
      if (result.status === 404 || terminal(result.body?.properties?.provisioningState)) break;
    }
  }
  // Cancellation can finish creating a resource after the first ownership read.
  // Validate the settled deployment before deleting any of its resources.
  await cleanupCombinedDocument(m, request, { planOnly: true, timeoutMs: remaining(), sleep });
  const failures = [];
  if (s.egress) {
    const environment = await get(s.c.environment);
    if (environment.status === 200) {
      try { await verifyCleanupManagedInfrastructureGroup(m, environment.body); }
      catch (error) {
        // Preserve the discrepancy even if another cleanup process sees an absent environment.
        assert.ok(m.cleanupMismatchPath, 'A private mismatch evidence path is required before deleting this environment');
        await writeFile(m.cleanupMismatchPath, JSON.stringify({ managedGroupMismatch: true,
          expected: s.egress.managedGroup, observedName: environment.body?.properties?.infrastructureResourceGroup ?? null }),
        { mode: 0o600 });
        failures.push(error);
      }
    }
  }
  for (const id of s.order) {
    try {
      if (id === s.egress?.network) {
        let recovered = false;
        while ((await get(s.c.environment)).status !== 404) {
          if (!recovered) {
            const recovery = await recoverScheduledDocumentNetwork({ manifest: m, scope: s, request,
              verifyAssociation: verifyCleanupManagedInfrastructureGroup, deadline, sleep });
            recovered = recovery.attempted;
            // Once the owned VNet is absent, release its unused NAT and IP.
            // The final resource pass still waits for environment absence.
            if (recovery.networkAbsent) break;
          }
          await sleep(3000);
        }
      }
      if ((await get(id)).status === 404) continue;
      assert.ok([200, 202, 204, 404].includes((await request('DELETE', `${id}?api-version=${s.versions[id] ?? '2025-04-01'}`)).status));
      // A slow environment deletion must not keep unrelated paid services alive.
      if (id === s.c.environment) continue;
      while ((await get(id)).status !== 404) await sleep(3000);
    } catch (error) {
      if (error.code === 'GLOBALSTACK_NETWORK_RECOVERY_BLOCKED') throw error;
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Combined document cleanup incomplete');
  for (const id of [...s.resources, ...s.deployments]) {
    while ((await get(id)).status !== 404) await sleep(3000);
  }
  for (;;) {
    const inventory = await get(`${s.group}/resources`);
    assert.equal(inventory.status, 200);
    assert.ok(Array.isArray(inventory.body?.value) && !inventory.body.nextLink, 'Incomplete combined cleanup inventory');
    if (!inventory.body.value.length) break;
    assert.ok(inventory.body.value.every(item => s.resources.some(id => id.toLowerCase() === item.id?.toLowerCase())),
      'Foreign resource appeared during combined cleanup');
    await sleep(3000);
  }
  // Azure owns this separate infrastructure group. Observe its removal, never delete it.
  if (s.egress) while ((await get(s.egress.managedGroup)).status !== 404) await sleep(3000);
  if (m.cleanupMismatchPath) {
    let mismatchPresent = false;
    try { await access(m.cleanupMismatchPath); mismatchPresent = true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    assert.equal(mismatchPresent, false, 'Unresolved managed infrastructure mismatch requires operator verification');
  }
  assert.equal((await get(s.group)).status, 200, 'Pilot group was removed');
  return { resourcesAbsent: true, deploymentsAbsent: true, groupEmpty: true, groupPreserved: true,
    ...(s.egress ? { managedInfrastructureGroupAbsent: true } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [manifestPath, donePath, resultPath] = process.argv.slice(2);
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  combinedDocumentScope(manifest);
  assert.ok(Number.isFinite(manifest.deadline) && manifest.deadline <= Date.now() + maximumDocumentRunMilliseconds);
  assert.ok(Number.isInteger(manifest.parentPid) && manifest.parentPid > 1);
  while (Date.now() < manifest.deadline) {
    try { await access(donePath); process.exit(0); } catch {}
    try { process.kill(manifest.parentPid, 0); } catch { break; }
    await new Promise(done => setTimeout(done, 2000));
  }
  try {
    manifest.token = azureToken(manifest.config);
    await writeFile(resultPath, JSON.stringify({ ...await cleanupCombinedDocument(manifest),
      watchdog: true, completedAt: new Date().toISOString() }), { mode: 0o600 });
  } catch {
    await writeFile(resultPath, JSON.stringify({ cleanupComplete: false, recoveryRequired: true,
      watchdog: true }), { mode: 0o600 });
    process.exitCode = 1;
  }
}
