import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, statfs as statFileSystem, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { appServiceLaunchPlan, wwwroot } from './app-service-stacks.mjs';
import { DockerWorkloadsDisabledError, dockerWorkloadsEnabled } from './docker-workloads.mjs';
import { workloadOwnerArgs } from './workload-owner.mjs';

const digest = /^sha256:[a-f0-9]{64}$/;
const wait = ms => new Promise(done => setTimeout(done, ms));

// WEBSITES_CONTAINER_START_TIME_LIMIT is in seconds (Azure default 230, maximum 1800).
function startupLimitMs(resource, fallback) {
  const value = (resource.properties?.siteConfig?.appSettings ?? []).find(item => item?.name === 'WEBSITES_CONTAINER_START_TIME_LIMIT')?.value;
  const seconds = Number.parseInt(value ?? '', 10);
  return Number.isInteger(seconds) && seconds > 0 ? Math.min(seconds, 1800) * 1000 : fallback;
}

/**
 * Starts one web app or slot container. Images, the Docker network and platform wiring are operator configuration:
 * images maps an image reference (DOCKER|<reference> or a stack image) to an approved local digest, and no ARM value
 * selects a host mount, network or executable, or triggers a pull. exec, probe and statfs are injectable for tests.
 */
export function createDockerAppServiceProvisioner({ images, directory, network, preparePlatform, startupTimeoutMs = 230000,
  dockerWorkloads = dockerWorkloadsEnabled(), exec = promisify(execFile), probe = defaultProbe, statfs = statFileSystem, minimumFreeBytes = 40 * 1024 ** 3 }) {
  assert.ok(images instanceof Map && images.size > 0);
  for (const [reference, image] of images) assert.ok(typeof reference === 'string' && digest.test(image));
  assert.ok(preparePlatform === undefined || typeof preparePlatform === 'function');
  assert.ok(preparePlatform || (typeof network === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(network)), 'A Docker network or platform is required');
  const root = resolve(directory);
  return async ({ resource, content, signal }) => {
    if (!dockerWorkloads) throw new DockerWorkloadsDisabledError('App Service web app workers');
    const plan = appServiceLaunchPlan(resource, content?.files ?? null);
    if (plan.error) throw new Error(`App Service worker provisioning failed: ${plan.error}`);
    const image = images.get(plan.imageReference);
    if (!image) throw new Error(`App Service worker provisioning failed: the image ${plan.imageReference} is not approved in the local image catalog`);
    signal.throwIfAborted();
    await mkdir(root, { recursive: true, mode: 0o700 });
    const space = await statfs(root);
    assert.ok(space.bavail * space.bsize >= minimumFreeBytes, '40 GiB free required');
    const name = `gs-appsvc-${randomUUID()}`;
    const work = await mkdtemp(join(root, 'site-'));
    let platform, allocated = false;
    async function dispose() {
      if (allocated) {
        try { await exec('docker', ['rm', '-f', name], { timeout: 20000 }); }
        catch (failure) { if (!String(failure.stderr ?? '').includes(`No such container: ${name}`)) throw failure; }
        allocated = false;
      }
      await platform?.dispose?.();
      await rm(work, { recursive: true, force: true });
    }
    try {
      const inspected = (await exec('docker', ['image', 'inspect', image, '--format', '{{.Id}}'], { signal, timeout: 10000 })).stdout.trim();
      assert.equal(inspected, image, 'App Service worker provisioning failed: the approved image digest is not present locally');
      const contentDirectory = join(work, 'wwwroot');
      if (plan.mountContent) {
        await mkdir(contentDirectory, { recursive: true, mode: 0o755 });
        await chmod(work, 0o755);
        for (const [file, data] of content.files) {
          const target = join(contentDirectory, file);
          assert.ok(target.startsWith(`${contentDirectory}/`));
          await mkdir(dirname(target), { recursive: true, mode: 0o755 });
          await writeFile(target, data, { mode: 0o644 });
        }
      }
      platform = preparePlatform ? await preparePlatform({ resource, signal, directory: work }) : { network };
      assert.ok(typeof platform.network === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(platform.network));
      const env = { ...plan.env, ...(platform.env ?? {}) };
      for (const [key, value] of Object.entries(env)) assert.ok(/^[A-Za-z_][A-Za-z0-9_.]*$/.test(key) && typeof value === 'string' && !value.includes('\0'));
      const args = ['run', '-d', '--pull', 'never', '--name', name, '--network', platform.network,
        '--label', 'globalstack.managed=app-service', '--label', `globalstack.resource-id=${resource.id.toLowerCase()}`, ...workloadOwnerArgs(),
        '--memory', '1g', '--cpus', '2', '--pids-limit', '512', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
      for (const host of platform.extraHosts ?? []) { assert.ok(typeof host === 'string' && !host.startsWith('-')); args.push('--add-host', host); }
      for (const mount of platform.mounts ?? []) { assert.ok(typeof mount === 'string' && mount.endsWith(':ro')); args.push('-v', mount); }
      if (plan.mountContent) args.push('-v', `${contentDirectory}:${wwwroot}:ro`, '-w', wwwroot);
      args.push(...Object.keys(env).flatMap(key => ['-e', key]), image, ...plan.command);
      signal.throwIfAborted();
      allocated = true;
      await exec('docker', args, { env: { ...process.env, ...env }, signal, timeout: 20000 });
      const container = JSON.parse((await exec('docker', ['inspect', name], { signal, timeout: 10000 })).stdout)[0];
      const address = container.NetworkSettings.Networks[platform.network].IPAddress;
      platform.bindSource?.(address);
      const deadline = Date.now() + Math.min(startupLimitMs(resource, startupTimeoutMs), 1800000);
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        for (const port of plan.ports) {
          const origin = `http://${address}:${port}`;
          if (await probe(origin, signal)) return { origin, dispose };
        }
        await wait(500);
      }
      throw new Error('App Service worker provisioning failed: the container did not respond to HTTP pings on its port');
    } catch (failure) {
      try { await dispose(); }
      catch { throw Object.assign(new Error('App Service worker provisioning and cleanup failed'), { cleanup: dispose }); }
      // Docker command failures may echo arguments and settings, so only local plan and readiness reasons are surfaced.
      const reason = String(failure?.message ?? '');
      throw new Error(/^App Service worker provisioning failed/.test(reason) ? reason.slice(0, 600) : 'App Service worker provisioning failed');
    }
  };
}

// App Service treats any HTTP response from the container port as started.
async function defaultProbe(origin, signal) {
  try {
    const response = await fetch(`${origin}/robots933456.txt`, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) });
    await response.body?.cancel();
    return true;
  } catch { signal.throwIfAborted(); return false; }
}
