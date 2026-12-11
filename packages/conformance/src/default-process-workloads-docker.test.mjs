import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';

const exec = promisify(execFile);
const sub = '00000000-0000-0000-0000-000000000000';
const group = `/subscriptions/${sub}/resourceGroups/rg-default-workloads`;
// The Functions base image the scenario images are built on, so nothing is pulled. The test is skipped without it.
const base = 'mcr.microsoft.com/azure-functions/node@sha256:6329bec044c109940eb45298e0315163670492be7492eef58908c6d43d958b58';
const images = { function: 'gs-default-workloads-function:test', app: 'gs-default-workloads-app:test' };
const fixtures = fileURLToPath(new URL('../../../fixtures/default-workloads/', import.meta.url));
const roles = { blobOwner: 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b', blobContributor: 'ba92f5b4-2d11-453d-a403-e96b0029c9fe', blobReader: '2a2b9908-6ea1-4ae2-8e65-a410df84e7d1',
  queueContributor: '974c5e8b-45b9-4653-ba55-5f855dd0fb88', tableContributor: '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3' };

function call(port, method, path, { body, host } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, method, path, headers: { authorization: 'Bearer globalstack-local-token', ...(host ? { host } : {}),
      ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => { let parsed = null; try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; } resolve({ status: res.statusCode, body: parsed }); });
    });
    req.setTimeout(30000, () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    req.end(payload);
  });
}

async function startEmulator(t, env = {}) {
  const child = fork(fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url)), [], { silent: true,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...Object.fromEntries(endpointDefinitions.map(definition => [definition.env, '0'])),
      GLOBALSTACK_IOTHUB_MQTT_PORT: 'off', ...env } });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
  child.stdout.resume();
  const exited = once(child, 'exit');
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode) return;
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 60000);
    try { await exited; } finally { clearTimeout(force); }
  };
  t.after(stop);
  const ready = await Promise.race([once(child, 'message').then(([message]) => message),
    exited.then(([code]) => { throw new Error(`Emulator exited before readiness (${code}): ${stderr}`); })]);
  return { ports: ready.ports, stop, stderr: () => stderr };
}

test('the default process without Docker workloads opens no Container Apps listener and runs nothing', { timeout: 60000 }, async t => {
  const { ports } = await startEmulator(t);
  assert.equal(ports.containerApps, undefined);
  assert.equal((await call(ports.arm, 'PUT', `${group}?api-version=2021-04-01`, { body: { location: 'eastus' } })).status, 201);
  const created = await call(ports.arm, 'PUT', `${group}/providers/Microsoft.Web/sites/gs-dw-off?api-version=2024-11-01`, { body: { location: 'eastus',
    kind: 'functionapp,linux,container', properties: { siteConfig: { linuxFxVersion: `DOCKER|${images.function}` } } } });
  assert.ok(created.status < 300, JSON.stringify(created.body));
  const answer = await call(ports.functions, 'GET', '/api/hello', { host: 'gs-dw-off.azurewebsites.net' });
  assert.equal(answer.status, 503);
  assert.equal(answer.body.error.code, 'NativeFunctionsWorkerNotProvisioned');
});

test('the default process runs a Function App, a Container App and a web app from local images, with managed identity',
  { skip: process.env.GLOBALSTACK_TEST_DOCKER !== '1', timeout: 600000 }, async t => {
    try { await exec('docker', ['image', 'inspect', base, '--format', '{{.Id}}']); }
    catch { t.skip(`The base image ${base} is not present locally`); return; }
    const resourceIds = ['Microsoft.Web/sites/gs-dw-fn', 'Microsoft.App/containerApps/gs-dw-api', 'Microsoft.Web/sites/gs-dw-web'].map(path => `${group}/providers/${path}`);
    const owned = async () => (await Promise.all(resourceIds.map(async id => (await exec('docker', ['ps', '-aq', '--filter', `label=globalstack.resource-id=${id.toLowerCase()}`])).stdout.trim())))
      .flatMap(text => text.split('\n').filter(Boolean));
    t.after(async () => {
      const left = await owned();
      if (left.length) await exec('docker', ['rm', '-f', ...left]).catch(() => {});
      await exec('docker', ['rmi', images.function, images.app]).catch(() => {});
    });
    await exec('docker', ['build', '-q', '-t', images.function, '-f', `${fixtures}Dockerfile.function`, '--build-arg', `BASE=${base}`, fixtures], { timeout: 180000 });
    await exec('docker', ['build', '-q', '-t', images.app, '-f', `${fixtures}Dockerfile.app`, '--build-arg', `BASE=${base}`, fixtures], { timeout: 180000 });

    const emulator = await startEmulator(t, { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' });
    const { ports } = emulator;
    assert.ok(ports.containerApps > 0);
    const put = async (path, version, body) => {
      const response = await call(ports.arm, 'PUT', `${path}?api-version=${version}`, { body });
      assert.ok(response.status < 300, `${path}: ${response.status} ${JSON.stringify(response.body)}`);
      // Some resource types accept the request and report the resource on a later read.
      return response.body?.id ? response.body : (await call(ports.arm, 'GET', `${path}?api-version=${version}`)).body;
    };
    const location = 'eastus';
    await put(group, '2021-04-01', { location });
    const identity = await put(`${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/gs-dw-id`, '2023-01-31', { location });
    const identityRef = { type: 'UserAssigned', userAssignedIdentities: { [identity.id]: {} } };
    const storage = { location, kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: { allowSharedKeyAccess: false } };
    const host = await put(`${group}/providers/Microsoft.Storage/storageAccounts/gsdwhost`, '2023-05-01', storage);
    const data = await put(`${group}/providers/Microsoft.Storage/storageAccounts/gsdwdata`, '2023-05-01', storage);
    const container = await put(`${data.id}/blobServices/default/containers/data`, '2023-05-01', { properties: {} });
    const grant = (scope, role, principalId, name) => put(`${scope}/providers/Microsoft.Authorization/roleAssignments/${name}`, '2022-04-01',
      { properties: { principalId, principalType: 'ServicePrincipal', roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${role}` } });
    await grant(host.id, roles.blobOwner, identity.properties.principalId, '00000000-0000-0000-0000-0000000000a1');
    await grant(host.id, roles.queueContributor, identity.properties.principalId, '00000000-0000-0000-0000-0000000000a2');
    await grant(host.id, roles.tableContributor, identity.properties.principalId, '00000000-0000-0000-0000-0000000000a3');
    // The Function App may only read the data container; the Container App has its own identity and may write it.
    await grant(container.id, roles.blobReader, identity.properties.principalId, '00000000-0000-0000-0000-0000000000a4');
    const writer = await put(`${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/gs-dw-writer`, '2023-01-31', { location });
    await grant(container.id, roles.blobContributor, writer.properties.principalId, '00000000-0000-0000-0000-0000000000a5');
    const blobEndpoint = 'https://gsdwdata.blob.core.windows.net/';

    await put(resourceIds[0], '2024-11-01', { location, kind: 'functionapp,linux,container', identity: identityRef, properties: { siteConfig: {
      linuxFxVersion: `DOCKER|${images.function}`, appSettings: [
        { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' }, { name: 'FUNCTIONS_WORKER_RUNTIME', value: 'node' },
        { name: 'AzureWebJobsStorage__accountName', value: 'gsdwhost' }, { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' },
        { name: 'AzureWebJobsStorage__clientId', value: identity.properties.clientId }, { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId },
        { name: 'BLOB_ENDPOINT', value: blobEndpoint }] } } });
    const environment = await put(`${group}/providers/Microsoft.App/managedEnvironments/gs-dw-env`, '2025-01-01', { location, properties: {} });
    const app = await put(resourceIds[1], '2025-01-01', { location, identity: { type: 'UserAssigned', userAssignedIdentities: { [writer.id]: {} } }, properties: {
      managedEnvironmentId: environment.id,
      configuration: { activeRevisionsMode: 'Single', ingress: { external: true, targetPort: 8080, transport: 'http' } },
      template: { containers: [{ name: 'api', image: images.app, resources: { cpu: 0.5, memory: '1Gi' },
        env: [{ name: 'PORT', value: '8080' }, { name: 'AZURE_CLIENT_ID', value: writer.properties.clientId }, { name: 'BLOB_ENDPOINT', value: blobEndpoint }],
        probes: [{ type: 'Readiness', httpGet: { path: '/healthz', port: 8080 } }] }], scale: { minReplicas: 1, maxReplicas: 1 } } } });
    const plan = await put(`${group}/providers/Microsoft.Web/serverfarms/gs-dw-plan`, '2024-11-01', { location, kind: 'linux', sku: { name: 'B1', tier: 'Basic' }, properties: { reserved: true } });
    await put(resourceIds[2], '2024-11-01', { location, kind: 'app,linux,container', properties: { serverFarmId: plan.id, httpsOnly: false, siteConfig: {
      linuxFxVersion: `DOCKER|${images.app}`, appSettings: [{ name: 'WEBSITES_PORT', value: '8080' }, { name: 'APP_NAME', value: 'gs-dw-web' }] } } });

    async function until(label, read) {
      let last;
      for (let attempt = 0; attempt < 360; attempt += 1) {
        last = await read().catch(error => ({ status: 0, body: error.message }));
        if (last.status === 200) return last;
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      assert.fail(`${label} did not answer: ${JSON.stringify(last)}\n${emulator.stderr()}`);
    }
    const fqdn = app.properties.configuration.ingress.fqdn;
    assert.deepEqual((await until('Container App', () => call(ports.containerApps, 'GET', '/healthz', { host: fqdn }))).body, { ok: true });
    assert.equal((await call(ports.containerApps, 'GET', '/seed', { host: fqdn })).body.status, 201);
    assert.deepEqual((await call(ports.containerApps, 'GET', '/read', { host: fqdn })).body, { status: 200, text: 'hello from blob' });

    const functionHost = 'gs-dw-fn.azurewebsites.net';
    assert.deepEqual((await until('Function App', () => call(ports.functions, 'GET', '/api/hello', { host: functionHost }))).body, { status: 200, text: 'hello from blob' });
    assert.equal((await call(ports.functions, 'GET', '/api/hello?write=1', { host: functionHost })).body.status, 403);

    assert.deepEqual((await until('Web app', () => call(ports.functions, 'GET', '/', { host: 'gs-dw-web.azurewebsites.net' }))).body, { app: 'gs-dw-web' });

    assert.equal((await owned()).length, 3);
    assert.equal((await call(ports.arm, 'DELETE', `${resourceIds[1]}?api-version=2025-01-01`)).status < 300, true);
    for (let attempt = 0; attempt < 60 && (await owned()).length !== 2; attempt += 1) await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal((await owned()).length, 2);
    assert.notEqual((await call(ports.containerApps, 'GET', '/healthz', { host: fqdn })).status, 200);
    await emulator.stop();
    assert.deepEqual(await owned(), []);
  });
