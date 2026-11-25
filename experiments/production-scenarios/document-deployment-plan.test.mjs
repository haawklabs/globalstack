import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { documentKeyVaultProbeValues } from './document-key-vault-probe.mjs';
import { documentDeploymentPlan } from './document-deployment-plan.mjs';
import { combinedDocumentScope } from './document-combined-cleanup.mjs';
const id = n => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;
const ids = (start, length) => Array.from({ length }, (_, i) => id(start + i));
const manifest = { subscription: '00000000-0000-0000-0000-000000000000', group: 'gs-conformance-pilot', runId: '123456abcdef', publisher: id(101),
  roles: ids(0, 7), documentRoles: ids(7, 3), searchRoles: ids(10, 5), ingressRoles: ids(15, 2), failureRoles: ids(17, 2) };
const config = { tenantId: id(102), scannerAudience: id(103), apiAudience: id(104), allowedClientId: id(105),
  allowedPrincipalId: id(106), location: 'westus2', administratorName: 'pilot' };
const plan = documentDeploymentPlan(manifest, config), scope = combinedDocumentScope(manifest);
const output = values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }]));
const outputs = {
  workerHost: output({ registryHost: `${scope.w.service}images.azurecr.io` }),
  scannerHost: output({ environmentId: scope.c.environment }),
  database: output({ databaseHost: `${scope.w.service}-db.postgres.database.azure.com`, databaseName: 'documents' }),
  data: output({ blobEndpoint: `https://${scope.w.service}docs.blob.core.windows.net/`, accountId: scope.d.account }),
  search: output({ searchEndpoint: `https://${scope.w.service}-search.search.windows.net` }),
  failures: output({ namespaceHost: `${scope.w.service}-failures.servicebus.windows.net`, queueName: 'document-failures' }),
  scannerApp: output({ hostname: 'scanner.example.invalid' }), scannerAuth: {}, workerApp: {}, ingressApp: {},
  ingressRegistry: {}, ingressStorage: {}, ingressAuth: {}, events: {},
};
const images = Object.fromEntries(['scanner', 'worker', 'ingress'].map(kind => [kind,
  `${scope.w.service}images.azurecr.io/${kind}@sha256:${'a'.repeat(64)}`]));

test('all planned deployments have cleanup coverage and satisfy their compiled parameter contracts', async () => {
  const completed = {};
  for (const step of plan) {
    assert.ok(scope.deployments.includes(step.id), `No cleanup coverage for ${step.stage}`);
    const parameters = step.parameters(completed, images);
    const template = JSON.parse(await readFile(new URL(`./document-infra/compiled/${step.file}.json`, import.meta.url)));
    assert.equal(parameters.runId.value, manifest.runId);
    for (const [key, contract] of Object.entries(template.parameters)) {
      if (!Object.hasOwn(contract, 'defaultValue')) assert.ok(Object.hasOwn(parameters, key), `Missing ${step.file}.${key}`);
    }
    for (const [key, supplied] of Object.entries(parameters)) {
      const contract = template.parameters[key];
      assert.ok(contract, `Unknown ${step.file}.${key}`);
      const type = Array.isArray(supplied.value) ? 'array' : typeof supplied.value === 'boolean' ? 'bool' : typeof supplied.value;
      assert.equal(type, contract.type);
    }
    completed[step.stage] = outputs[step.stage] ?? {};
  }
});

test('application settings use deployment outputs and carry no local-only certificate path', () => {
  const app = plan.find(step => step.stage === 'workerApp');
  const original = app.parameters(outputs, images);
  const changed = app.parameters({ ...outputs, database: output({ databaseHost: 'changed.example.invalid', databaseName: 'another' }) }, images);
  const settings = params => Object.fromEntries(params.applicationSettings.value.map(item => [item.name, item.value]));
  assert.equal(settings(changed).DB_HOST, 'changed.example.invalid');
  assert.equal(settings(changed).DB_NAME, 'another');
  assert.equal(settings(original).DB_USER, `${scope.w.service}_worker`);
  assert.ok(!Object.hasOwn(settings(original), 'PGSSLROOTCERT'));
  assert.equal(settings(original).STORAGE_RESOURCE_ID, scope.d.account);
  assert.equal(settings(original).DOCUMENT_EVENT_DIAGNOSTIC_ENABLED, 'true');
  assert.equal(settings(original).EVENT_DIAGNOSTICS_CONTAINER, 'event-diagnostics');
  const ingress = plan.find(step => step.stage === 'ingressApp').parameters(outputs, images);
  assert.ok(!Object.hasOwn(settings(ingress), 'DOCUMENT_EVENT_DIAGNOSTIC_ENABLED'));
});

test('the plan refuses missing dependencies, missing outputs and mutable or foreign images', () => {
  const app = plan.find(step => step.stage === 'scannerApp');
  assert.throws(() => app.parameters({}, images), /Missing dependency/);
  assert.throws(() => app.parameters({ ...outputs, scannerHost: {} }, images), /Missing scannerHost/);
  for (const scanner of [`${scope.w.service}images.azurecr.io/scanner:latest`, `foreign.azurecr.io/scanner@sha256:${'a'.repeat(64)}`]) {
    assert.throws(() => app.parameters(outputs, { ...images, scanner }), /digest-pinned/);
  }
});

for (const observerRead of [false, true]) for (const keyVaultRead of [false, true]) test(`combined templates deploy and clean up with observer ${observerRead} and Key Vault ${keyVaultRead}`, async t => {
  const activeManifest = { ...manifest, ...(keyVaultRead ? { keyVaultRead: true, keyVaultReadRole: id(112) } : {}), ...(observerRead ? { operatorFailureQueueRead: true, failureObserverRole: id(111) } : {}) };
  const activeScope = combinedDocumentScope(activeManifest);
  const activePlan = documentDeploymentPlan(activeManifest, config);
  const { createArmServer } = await import('../../packages/azure-control-plane/src/server.mjs');
  const { ResourceStore } = await import('../../packages/core/src/resource-store.mjs');
  const { httpExchange } = await import('./http-exchange.mjs');
  const { cleanupCombinedDocument } = await import('./document-combined-cleanup.mjs');
  const arm = createArmServer({ store: new ResourceStore({ subscriptionId: activeManifest.subscription }) });
  await new Promise(done => arm.listen(0, '127.0.0.1', done));
  t.after(async () => { arm.closeAllConnections(); await new Promise(done => arm.close(done)); });
  const request = (method, path, body) => httpExchange(`http://127.0.0.1:${arm.address().port}${path}`, {
    method, body, headers: { authorization: 'Bearer globalstack-local-token' },
  });
  assert.equal((await request('PUT', `${activeScope.group}?api-version=2022-09-01`, { location: config.location })).status, 201);
  const completed = {};
  for (const step of activePlan) {
    const template = JSON.parse(await readFile(new URL(`./document-infra/compiled/${step.file}.json`, import.meta.url)));
    const result = await request('PUT', `${step.id}?api-version=2025-04-01`, {
      properties: { mode: 'Incremental', template, parameters: step.parameters(completed, images) },
    });
    if (step.stage === 'events') {
      assert.equal(result.body?.error?.code, 'GlobalStackEventDeliveryNotImplemented');
      assert.ok(result.status >= 400);
      break;
    }
    assert.equal(result.body?.properties?.provisioningState, 'Succeeded', `${step.stage}: ${JSON.stringify(result.body?.error)}`);
    completed[step.stage] = result.body.properties.outputs;
    if (step.stage === 'keyVault') {
      for (const value of Object.values(documentKeyVaultProbeValues(activeManifest.runId))) {
        assert.ok(!JSON.stringify(result.body).includes(value), 'Secure deployment parameters must not be returned');
      }
    }
  }
  assert.equal(completed.database.databaseName.value, 'documents');
  assert.equal(completed.failures.queueName.value, 'document-failures');
  if (observerRead) {
    const observer = await request('GET', `${activeScope.failureRoles[2]}?api-version=2022-04-01`);
    assert.equal(observer.status, 200);
    assert.equal(observer.body.properties.principalId, activeManifest.publisher);
    assert.equal(observer.body.properties.scope.toLowerCase(), activeScope.queue.toLowerCase());
    assert.ok(observer.body.properties.roleDefinitionId.endsWith('/4f6d3b9b-027b-4f4c-9142-0e5a2a2247e0'));
  }
  const result = await cleanupCombinedDocument(activeManifest, request, { timeoutMs: 10000, sleep: async () => {} });
  assert.equal(result.groupEmpty, true);
});

test('controlled egress precedes the environment and uses its deployed subnet output', async () => {
  const enabled = { ...manifest, controlledEgress: true };
  const scoped = combinedDocumentScope(enabled), steps = documentDeploymentPlan(enabled, config);
  assert.equal(steps.length, plan.length + 1);
  assert.equal(steps[0].stage, 'egress');
  assert.ok(scoped.deployments.includes(steps[0].id));
  const host = steps.find(step => step.stage === 'scannerHost');
  assert.throws(() => host.parameters(outputs), /Missing dependency egress/);
  const parameters = host.parameters({ ...outputs, egress: output({ infrastructureSubnetId: scoped.egress.subnet }) });
  assert.equal(parameters.infrastructureSubnetId.value, scoped.egress.subnet);
  const compiled = JSON.parse(await readFile(new URL('./document-infra/compiled/scanner-host.json', import.meta.url)));
  assert.equal(compiled.parameters.infrastructureSubnetId.type, 'string');
});

test('an alternate placement changes only the common location parameter in the same deployment plan', () => {
  const alternate = documentDeploymentPlan(manifest, { ...config, location: 'eastus2' });
  assert.deepEqual(alternate.map(step => [step.stage, step.file, step.id]), plan.map(step => [step.stage, step.file, step.id]));
  for (let i = 0; i < plan.length; i++) {
    const original = plan[i].parameters(outputs, images), moved = alternate[i].parameters(outputs, images);
    if (original.location) { assert.equal(moved.location.value, 'eastus2'); moved.location.value = original.location.value; }
    assert.deepEqual(moved, original);
  }
});
