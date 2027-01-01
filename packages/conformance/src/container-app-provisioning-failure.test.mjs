import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createNativeFunctionsPlatform } from '../../azure-data-plane/src/native-functions-platform.mjs';
import { HostPolicyError } from '../../azure-data-plane/src/bridge-policy.mjs';
import { createDockerContainerAppProvisioner } from '../../azure-data-plane/src/docker-container-app-provisioner.mjs';
import { createDockerFunctionsProvisioner } from '../../azure-data-plane/src/docker-functions-provisioner.mjs';
import { createNativeWorkloadLifecycle } from '../../azure-data-plane/src/native-workload-lifecycle.mjs';

const image = `sha256:${'a'.repeat(64)}`;
const resource = { id: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.App/containerApps/scanner', name: 'scanner', properties: {
  configuration: { activeRevisionsMode: 'Single', ingress: { targetPort: 8080 } },
  template: { scale: { minReplicas: 1, maxReplicas: 1 }, containers: [{ image: 'app:1', resources: { cpu: 0.5, memory: '1Gi' },
    probes: [{ type: 'Readiness', httpGet: { path: '/health', port: 8080 } }] }] } } };

async function provision(t, { failing, exited = false, bridge, cleanupFails = false, stderr = '', retainLogs = false }) {
  const directory = await mkdtemp(join(tmpdir(), 'gs-provision-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [];
  const execute = async (_file, args) => {
    const name = args[0] === 'network' ? `network ${args[1]}` : args[0] === 'image' ? 'image' : args[0];
    calls.push(name);
    if (name === failing || (cleanupFails && name === 'network rm')) throw Object.assign(new Error('private-output'), { stderr });
    if (name === 'inspect') {
      const network = args.at(-1) + '-network';
      return { stdout: JSON.stringify([{ State: { Running: !exited, ExitCode: exited ? 1 : 0 },
        NetworkSettings: { Networks: { [network]: { IPAddress: exited ? '' : '127.0.0.1' } } } }]) };
    }
    return { stdout: image };
  };
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('connection refused'); });
  const provisioner = createDockerContainerAppProvisioner({ images: new Map([['app:1', image]]), directory, dockerWorkloads: true,
    retainLogs: retainLogs ? async () => { calls.push('logs'); } : undefined, startupTimeoutMs: 1000, execute, checkBridge: async () => { if (bridge) throw bridge; } });
  const error = await provisioner({ resource, signal: new AbortController().signal }).then(() => assert.fail('expected a failure'), value => value);
  return { error, calls };
}

test('a failed Container App keeps a code for its step, a private cause and its cleanup', async t => {
  const absent = await provision(t, { failing: 'image', stderr: 'Error: No such image: app' });
  assert.equal(absent.error.code, 'CONTAINER_APP_IMAGE_UNAVAILABLE');
  for (const [failing, code, cleanup] of [['image', 'CONTAINER_APP_START_FAILED', []],
    ['network create', 'CONTAINER_APP_START_FAILED', ['network rm']],
    ['run', 'CONTAINER_APP_START_FAILED', ['rm', 'network rm']],
    ['inspect', 'CONTAINER_APP_INSPECT_FAILED', ['rm', 'network rm']],
    [undefined, 'CONTAINER_APP_NOT_READY', ['rm', 'network rm']]]) {
    const { error, calls } = await provision(t, { failing });
    assert.equal(error.code, code, String(failing));
    assert.equal(error.message, 'Container App provisioning failed');
    assert.ok(error.cause instanceof Error);
    assert.deepEqual(calls.filter(name => name === 'rm' || name === 'network rm'), cleanup, String(failing));
  }
});

test('an app that stops right after its start is not reported as an inspection or readiness failure', async t => {
  const { error, calls } = await provision(t, { exited: true });
  assert.equal(error.code, 'CONTAINER_APP_EXITED');
  assert.deepEqual(calls.slice(-2), ['rm', 'network rm']);
  assert.deepEqual((await provision(t, { exited: true, retainLogs: true })).calls.slice(-3), ['logs', 'rm', 'network rm']);
});

test('a host refusal keeps its code and fixed text, also when cleanup fails', async t => {
  const bridge = new HostPolicyError('WORKLOAD_POLICY_MISMATCH');
  const { error, calls } = await provision(t, { bridge });
  assert.equal(error.code, 'WORKLOAD_POLICY_MISMATCH');
  assert.equal(error.message, `Container App provisioning failed: ${bridge.message}`);
  assert.equal(error.cause, bridge);
  assert.deepEqual(calls, ['image']);
  const stuck = await provision(t, { failing: 'run', cleanupFails: true });
  assert.equal(stuck.error.code, 'CONTAINER_APP_START_FAILED');
  assert.equal(typeof stuck.error.cleanup, 'function');
});

test('the lifecycle keeps the failure of the current attempt only', async () => {
  const attempts = [];
  const lifecycle = createNativeWorkloadLifecycle({ router: { nativeWorkers: new Map() }, bind: () => new Map([[resource.id.toLowerCase(), {}]]),
    accepts: () => true, configuration: value => value.properties,
    provision: () => new Promise((resolve, reject) => attempts.push({ resolve, reject })) });
  const started = async count => { while (attempts.length < count) await new Promise(done => setImmediate(done)); };
  const put = revision => lifecycle.sync({ ...resource, properties: { revision } });
  const failure = code => Object.assign(new Error('failed'), { code });

  put(1); await started(1);
  attempts[0].reject(failure('CONTAINER_APP_NOT_READY'));
  await lifecycle.settle();
  assert.equal(lifecycle.failure(resource.id).code, 'CONTAINER_APP_NOT_READY');

  put(2);
  assert.equal(lifecycle.failure(resource.id), null, 'a new attempt starts without the old failure');
  await started(2);
  put(3);
  attempts[1].reject(failure('CONTAINER_APP_START_FAILED'));
  await started(3);
  assert.equal(lifecycle.failure(resource.id), null, 'a superseded attempt cannot set it');
  attempts[2].resolve({ origin: 'http://127.0.0.1:1', async dispose() {} });
  await lifecycle.settle();
  assert.equal(lifecycle.status(resource.id), 'running');
  assert.equal(lifecycle.failure(resource.id), null);
  await lifecycle.dispose();
});

test('a Function App keeps the code of a host refusal from its platform step', { skip: process.platform !== 'linux' && 'needs a shell script as docker' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-functions-'));
  const path = process.env.PATH;
  t.after(async () => { process.env.PATH = path; await rm(directory, { recursive: true, force: true }); });
  await writeFile(join(directory, 'docker'), `#!/bin/sh\necho ${image}\n`);
  await chmod(join(directory, 'docker'), 0o755);
  process.env.PATH = directory;
  const refusal = new HostPolicyError('WORKLOAD_POLICY_MISMATCH');
  const provisioner = createDockerFunctionsProvisioner({ images: new Map([['app:1', image]]), directory, dockerWorkloads: true,
    preparePlatform: async () => { throw new Error('Native platform preparation failed: wrapped', { cause: refusal }); } });
  const site = { id: '/sites/worker', properties: { siteConfig: { linuxFxVersion: 'DOCKER|app:1' } } };
  await assert.rejects(provisioner({ resource: site, signal: new AbortController().signal }),
    { code: 'WORKLOAD_POLICY_MISMATCH', message: `Native worker provisioning failed: ${refusal.message}` });
});

test('a failed platform cleanup keeps the error that started it', { skip: process.platform !== 'linux' && 'needs a shell script as docker' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-platform-'));
  const path = process.env.PATH;
  t.after(async () => { process.env.PATH = path; await rm(directory, { recursive: true, force: true }); });
  await writeFile(join(directory, 'docker'), `#!/bin/sh
case "$2" in
  inspect) echo '[{"IPAM":{"Config":[{"Gateway":"127.0.0.1"}]}}]' ;;
  rm) exit 1 ;;
esac
`);
  await chmod(join(directory, 'docker'), 0o755);
  process.env.PATH = directory;
  const first = new Error('identity unavailable');
  const site = '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Web/sites/worker';
  const platform = createNativeFunctionsPlatform({ dockerWorkloads: true, checkBridge: async () => {}, store: new ResourceStore(),
    storageRouter: () => ({ account: () => ({ resourceId: '/subscriptions/s/x' }) }), identityService: { bind: () => { throw first; } } });
  const settings = [{ name: 'AzureWebJobsStorage__credential', value: 'managedidentity' }, { name: 'AzureWebJobsStorage__accountName', value: 'account' }];
  await assert.rejects(platform({ resource: { id: site, name: 'worker', properties: { siteConfig: { appSettings: settings } } }, signal: new AbortController().signal, directory }),
    error => error.message === 'Native platform cleanup failed' && error.cause === first && typeof error.cleanup === 'function');
});
