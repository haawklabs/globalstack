import { checkBridgePolicy, HostPolicyError } from './bridge-policy.mjs';
import { internalBridgeArgs, workloadOwnerArgs } from './workload-owner.mjs';
import { retainBeforeContainerRemoval } from './native-log-retention.mjs';
import { DockerWorkloadsDisabledError, dockerWorkloadsEnabled, requireFreeDisk } from './docker-workloads.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const digest = /^sha256:[a-f0-9]{64}$/;

export const containerAppFailures = {
  CONTAINER_APP_IMAGE_UNAVAILABLE: 'The approved app image is not in the local Docker store. Build or pull the image, then run again.',
  CONTAINER_APP_EXITED: 'The app container stopped right after its start. Inspect the private run diagnostics and the app logs.',
  CONTAINER_APP_INSPECT_FAILED: 'The app container was started, but Docker did not describe it. Inspect the private run diagnostics and the Docker daemon.',
  CONTAINER_APP_START_FAILED: 'The app container could not be started. Inspect the private run diagnostics and the Docker daemon.',
  CONTAINER_APP_NOT_READY: 'The app did not pass its HTTP readiness probe before the deadline. Inspect the private run diagnostics and the app logs.',
};

export function containerAppRuntimeSpec(resource, images) {
  const p = resource.properties, template = p?.template, configuration = p?.configuration;
  assert.equal(configuration?.activeRevisionsMode, 'Single', 'Only single revisions are implemented');
  assert.equal(template?.containers?.length, 1, 'Exactly one container is required');
  assert.equal(template.scale?.minReplicas, 1); assert.equal(template.scale?.maxReplicas, 1);
  assert.ok(!template.initContainers?.length && !template.volumes?.length && !template.scale?.rules?.length,
    'Init containers, volumes and autoscaling are not implemented');
  const container = template.containers[0];
  assert.ok(!container.volumeMounts?.length && !container.command?.length && !container.args?.length,
    'Container command and volume overrides are not implemented');
  const image = images.get(container.image);
  assert.ok(digest.test(image ?? ''), 'The declared image must be operator-approved');
  const port = configuration.ingress?.targetPort;
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const cpu = container.resources?.cpu;
  const memory = /^(\d+(?:\.\d+)?)Gi$/.exec(container.resources?.memory ?? '');
  assert.ok(Number.isFinite(cpu) && cpu > 0 && cpu <= 2 && memory && Number(memory[1]) > 0 && Number(memory[1]) <= 4,
    'Declared CPU and memory must fit the local pilot limits');
  assert.ok((container.probes ?? []).every(probe => ['Readiness', 'Startup'].includes(probe.type)), 'Liveness restarts are not implemented');
  const probes = container.probes?.filter(probe => probe.type === 'Readiness') ?? [];
  assert.equal(probes.length, 1, 'An HTTP readiness probe is required');
  const probe = probes[0].httpGet;
  assert.ok(probe && probe.port === port && (!probe.scheme || probe.scheme === 'HTTP')
    && !probe.httpHeaders?.length && typeof probe.path === 'string' && /^\/[A-Za-z0-9/_-]*$/.test(probe.path),
    'Unsupported readiness probe');
  // secretRef resolves to a literal app secret; Key Vault-backed secrets are not implemented.
  const secrets = new Map((resource.properties?.configuration?.secrets ?? []).filter(item => typeof item?.value === 'string' && !item.keyVaultUrl)
    .map(item => [String(item.name).toLowerCase(), item.value]));
  const env = Object.create(null);
  for (const item of container.env ?? []) {
    const value = item.secretRef !== undefined && item.value === undefined ? secrets.get(String(item.secretRef).toLowerCase()) : item.secretRef === undefined ? item.value : undefined;
    assert.ok(/^[A-Za-z_][A-Za-z0-9_]*$/.test(item.name) && !Object.hasOwn(env, item.name)
      && typeof value === 'string' && !value.includes('\0') && value.length <= 65536,
      'Only unique literal environment settings and literal secret references are implemented');
    env[item.name] = value;
  }
  return { image, port, cpu, memory: `${Number(memory[1]) * 1024}m`, readinessPath: probe.path, env };
}

// ARM selects an approved image, never host paths, credentials or Docker flags.
// This runs one bounded replica. It does not emulate registry IAM or autoscaling.
export function createDockerContainerAppProvisioner({ images, directory, startupTimeoutMs = 120000,
  preparePlatform = null, retainLogs, dockerWorkloads = dockerWorkloadsEnabled(), execute = exec, checkBridge = checkBridgePolicy }) {
  assert.ok(images instanceof Map);
  assert.ok(retainLogs === undefined || typeof retainLogs === 'function');
  assert.ok(preparePlatform === null || typeof preparePlatform === 'function');
  assert.ok(Number.isInteger(startupTimeoutMs) && startupTimeoutMs >= 1000 && startupTimeoutMs <= 180000);
  const root = resolve(directory);
  return async ({ resource, signal }) => {
    if (!dockerWorkloads) throw new DockerWorkloadsDisabledError('Native Container Apps');
    const spec = containerAppRuntimeSpec(resource, images);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await requireFreeDisk(root);
    const name = `gs-container-app-${randomUUID()}`, network = `${name}-network`;
    let containerOwned = false, networkOwned = false, platform;
    async function dispose() {
      let logFailure;
      if (containerOwned) {
        logFailure = await retainBeforeContainerRemoval(retainLogs, { name, resource, image: spec.image });
        try { await execute('docker', ['rm', '-f', name], { timeout: 20000 }); }
        catch (error) { if (!String(error.stderr ?? '').includes(`No such container: ${name}`)) throw error; }
        containerOwned = false;
      }
      let platformError;
      try { await platform?.dispose?.(); } catch (error) { platformError = error; }
      platform = null;
      if (networkOwned) {
        try { await execute('docker', ['network', 'rm', network], { timeout: 20000 }); }
        catch (error) { if (!String(error.stderr ?? '').includes(`network ${network} not found`)) throw error; }
        networkOwned = false;
      }
      if (platformError || logFailure) throw new AggregateError([platformError, logFailure].filter(Boolean), 'Native platform disposal or runtime-log collection failed');
    }
    let failure = 'CONTAINER_APP_START_FAILED';
    try {
      signal.throwIfAborted();
      const inspected = await execute('docker', ['image', 'inspect', spec.image, '--format', '{{.Id}}'], { signal, timeout: 10000 })
        .catch(error => { if (/no such image/i.test(error.stderr)) failure = 'CONTAINER_APP_IMAGE_UNAVAILABLE'; throw error; });
      assert.equal(inspected.stdout.trim(), spec.image);
      await checkBridge({ platform: Boolean(preparePlatform) });
      networkOwned = true;
      await execute('docker', ['network', 'create', ...internalBridgeArgs({ platform: Boolean(preparePlatform) }), '--label', 'globalstack.managed=container-app', ...workloadOwnerArgs(), network], { signal, timeout: 20000 });
      if (preparePlatform) {
        const inspected = JSON.parse((await execute('docker', ['network', 'inspect', network], { signal, timeout: 10000 })).stdout)[0];
        const gateway = inspected.IPAM.Config[0].Gateway;
        platform = await preparePlatform({ resource, signal, directory: root, network, gateway });
        assert.ok(platform && typeof platform.dispose === 'function', 'Prepared Container App platform requires cleanup');
      }
      const platformEnv = platform?.env ?? {};
      assert.ok(Object.entries(platformEnv).every(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
        && typeof value === 'string' && !value.includes('\0')));
      const env = { ...spec.env, ...platformEnv };
      const hosts = platform?.extraHosts ?? [], mounts = platform?.mounts ?? [];
      assert.ok(Array.isArray(hosts) && hosts.every(value => /^[a-z0-9.-]+:(?:\d{1,3}\.){3}\d{1,3}$/.test(value)));
      assert.ok(Array.isArray(mounts) && mounts.every(value => typeof value === 'string' && value.endsWith(':ro')));
      containerOwned = true;
      await execute('docker', ['run', '-d', '--pull', 'never', '--name', name,
        ...(retainLogs ? ['--log-driver', 'json-file', '--log-opt', 'mode=blocking'] : []), '--network', network,
        '--label', 'globalstack.managed=container-app', '--label', `globalstack.resource-id=${resource.id.toLowerCase()}`, ...workloadOwnerArgs(), '--memory', spec.memory, '--cpus', String(spec.cpu), '--pids-limit', '128',
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=1073741824',
        ...hosts.flatMap(value => ['--add-host', value]), ...mounts.flatMap(value => ['-v', value]),
        ...Object.keys(env).flatMap(key => ['-e', key]), spec.image], { signal, timeout: 20000, env: { ...process.env, ...env } });
      failure = 'CONTAINER_APP_INSPECT_FAILED';
      const state = JSON.parse((await execute('docker', ['inspect', name], { signal, timeout: 10000 })).stdout)[0];
      if (state.State?.Running === false) {
        failure = 'CONTAINER_APP_EXITED';
        throw new Error(`Container App exited with code ${state.State.ExitCode}`);
      }
      const source = state.NetworkSettings.Networks[network].IPAddress;
      platform?.bindSource?.(source);
      const origin = `http://${source}:${spec.port}`;
      async function checkReady() {
        try {
          const response = await fetch(`${origin}${spec.readinessPath}`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
          const healthy = response.status >= 200 && response.status < 400; await response.body?.cancel(); return healthy;
        } catch { return false; }
      }
      const deadline = Date.now() + startupTimeoutMs;
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        try {
          const response = await fetch(`${origin}${spec.readinessPath}`, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) });
          const ready = response.status >= 200 && response.status < 400; await response.body?.cancel();
          if (ready) return { origin, dispose, ready: checkReady };
        } catch { signal.throwIfAborted(); }
        await new Promise(done => setTimeout(done, 500));
      }
      failure = 'CONTAINER_APP_NOT_READY';
      throw new Error('Container App readiness deadline exceeded');
    } catch (cause) {
      // Only a host refusal has a text that may be shown; other causes stay private.
      const refusal = cause instanceof HostPolicyError ? cause : null;
      const details = { code: refusal?.code ?? failure };
      try { await dispose(); }
      catch { throw Object.assign(new Error('Container App provisioning and cleanup failed', { cause }), details, { cleanup: dispose }); }
      throw Object.assign(new Error(`Container App provisioning failed${refusal ? `: ${refusal.message}` : ''}`, { cause }), details);
    }
  };
}
