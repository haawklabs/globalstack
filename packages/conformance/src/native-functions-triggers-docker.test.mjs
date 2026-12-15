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
const group = `/subscriptions/${sub}/resourceGroups/rg-native-triggers`;
// The Functions base image the scenario images are built on, so nothing is pulled. The test is skipped without it.
const base = 'mcr.microsoft.com/azure-functions/node@sha256:a1c70141a33b87448ac5ccc665272d612a84bd5225e4e04bfbd5593503fc2c87';
const image = 'gs-native-triggers-function:test';
const fixtures = fileURLToPath(new URL('../../../fixtures/native-triggers/', import.meta.url));
const roles = { blobOwner: 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b', queueContributor: '974c5e8b-45b9-4653-ba55-5f855dd0fb88', tableContributor: '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3',
  accountContributor: '17d1049b-9a84-46fb-8f53-869881c3d3ab' };

function call(port, method, path, { body, host, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host: '127.0.0.1', port, method, path, headers: { authorization: 'Bearer globalstack-local-token', ...(host ? { host } : {}), ...headers,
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
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16000); });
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

test('a native Function App fires queue, blob, timer and Event Grid triggers and writes queue and blob outputs',
  { skip: process.env.GLOBALSTACK_TEST_DOCKER !== '1', timeout: 900000 }, async t => {
    try { await exec('docker', ['image', 'inspect', base, '--format', '{{.Id}}']); }
    catch { t.skip(`The base image ${base} is not present locally`); return; }
    const site = `${group}/providers/Microsoft.Web/sites/gs-nt-fn`;
    const owned = async () => (await exec('docker', ['ps', '-aq', '--filter', `label=globalstack.resource-id=${site.toLowerCase()}`])).stdout.trim().split('\n').filter(Boolean);
    t.after(async () => {
      const left = await owned();
      if (left.length) await exec('docker', ['rm', '-f', ...left]).catch(() => {});
      await exec('docker', ['rmi', image]).catch(() => {});
    });
    await exec('docker', ['build', '-q', '-t', image, '-f', `${fixtures}Dockerfile`, '--build-arg', `BASE=${base}`, fixtures], { timeout: 180000 });

    const emulator = await startEmulator(t, { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' });
    const { ports } = emulator;
    const put = async (path, version, body) => {
      const response = await call(ports.arm, 'PUT', `${path}?api-version=${version}`, { body });
      assert.ok(response.status < 300, `${path}: ${response.status} ${JSON.stringify(response.body)}`);
      return response.body?.id ? response.body : (await call(ports.arm, 'GET', `${path}?api-version=${version}`)).body;
    };
    const location = 'eastus';
    await put(group, '2021-04-01', { location });
    const identity = await put(`${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/gs-nt-id`, '2023-01-31', { location });
    const storage = { location, kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: { allowSharedKeyAccess: false } };
    const host = await put(`${group}/providers/Microsoft.Storage/storageAccounts/gsnthost`, '2023-05-01', storage);
    const data = await put(`${group}/providers/Microsoft.Storage/storageAccounts/gsntdata`, '2023-05-01', storage);
    for (const container of ['uploads', 'results']) await put(`${data.id}/blobServices/default/containers/${container}`, '2023-05-01', { properties: {} });
    await put(`${host.id}/queueServices/default/queues/orders`, '2023-05-01', { properties: {} });
    await put(`${data.id}/queueServices/default/queues/processed`, '2023-05-01', { properties: {} });
    let assignment = 0;
    for (const [scope, role] of [[host.id, roles.blobOwner], [host.id, roles.queueContributor], [host.id, roles.tableContributor], [data.id, roles.blobOwner], [data.id, roles.queueContributor],
      // The blob trigger turns on Blob service write logging through host storage, which no data role may do.
      [host.id, roles.accountContributor]]) {
      await put(`${scope}/providers/Microsoft.Authorization/roleAssignments/00000000-0000-0000-0000-0000000000b${assignment += 1}`, '2022-04-01',
        { properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${role}` } });
    }
    const clientId = identity.properties.clientId;
    await put(site, '2024-11-01', { location, kind: 'functionapp,linux,container', identity: { type: 'UserAssigned', userAssignedIdentities: { [identity.id]: {} } },
      properties: { siteConfig: { linuxFxVersion: `DOCKER|${image}`, appSettings: [
        { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' }, { name: 'FUNCTIONS_WORKER_RUNTIME', value: 'node' }, { name: 'AZURE_CLIENT_ID', value: clientId },
        { name: 'AzureWebJobsStorage__accountName', value: 'gsnthost' }, { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' },
        { name: 'AzureWebJobsStorage__clientId', value: clientId },
        { name: 'AppStorage__accountName', value: 'gsntdata' }, { name: 'AppStorage__credential', value: 'managedidentity' },
        { name: 'AppStorage__clientId', value: clientId }] } } });

    const functionHost = 'gs-nt-fn.azurewebsites.net';
    const result = name => call(ports.functions, 'GET', `/api/result/${name}`, { host: functionHost });
    async function until(label, read, accept = response => response.status === 200) {
      let last;
      for (let attempt = 0; attempt < 360; attempt += 1) {
        last = await read().catch(error => ({ status: 0, body: error.message }));
        if (accept(last)) return last;
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      assert.fail(`${label} did not happen: ${JSON.stringify(last)}\n${emulator.stderr()}`);
    }
    await until('Function App start', () => result('none'), response => response.status === 404);

    // Timer: the host fires it every five seconds and writes a blob through its output binding.
    assert.equal((await until('timer trigger', () => result('timer'))).body, 'timer ran');

    // An HTTP function writes a queue message and a blob through output bindings; both start triggered functions.
    assert.equal((await call(ports.functions, 'POST', '/api/seed?name=order-7', { host: functionHost, body: {} })).status, 202);
    assert.equal((await until('queue trigger', () => result('queue-order-7'))).body, 'queue order-7');
    assert.equal((await until('queue output and second queue trigger', () => result('processed-order-7'))).body, 'from processed queue processed-order-7');
    assert.equal((await until('blob trigger', () => result('blob-order-7'))).body, 'UPLOADED ORDER-7');

    // Event Grid: a custom topic delivers to the function through the host's Event Grid webhook.
    const topic = await put(`${group}/providers/Microsoft.EventGrid/topics/gs-nt-topic`, '2022-06-15', { location, properties: {} });
    await put(`${topic.id}/providers/Microsoft.EventGrid/eventSubscriptions/to-function`, '2022-06-15', { properties: {
      destination: { endpointType: 'AzureFunction', properties: { resourceId: `${site}/functions/gridIn` } } } });
    const keys = await call(ports.arm, 'POST', `${topic.id}/listKeys?api-version=2022-06-15`);
    assert.equal(keys.status, 200, JSON.stringify(keys.body));
    const published = await call(ports.eventGrid, 'POST', '/api/events?api-version=2018-01-01', { host: new URL(topic.properties.endpoint).host,
      headers: { 'aeg-sas-key': keys.body.key1 }, body: [{ id: 'evt-1', subject: 'orders/7', eventType: 'Order.Created', eventTime: new Date().toISOString(), dataVersion: '1', data: { order: 7 } }] });
    assert.equal(published.status, 200, JSON.stringify(published.body));
    assert.equal((await until('Event Grid trigger', () => result('grid'))).body, 'grid orders/7');

    assert.doesNotMatch(emulator.stderr(), /will not run/);
    await emulator.stop();
    assert.deepEqual(await owned(), []);
  });
