import { workloadOwnerArgs } from './workload-owner.mjs';
import { retainBeforeContainerRemoval } from './native-log-retention.mjs';
import { HostPolicyError } from './bridge-policy.mjs';
import { DockerWorkloadsDisabledError, dockerWorkloadsEnabled, requireFreeDisk } from './docker-workloads.mjs';
import { nativeTriggerProblems } from './native-functions-triggers.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const digest = /^sha256:[a-f0-9]{64}$/;
const wait = ms => new Promise(done => setTimeout(done, ms));

// App Service accepts periods in settings such as AzureWebJobs.<function>.Disabled.
export function nativeFunctionsEnvironment(settings, platformEnvironment = {}) {
  assert.ok(Array.isArray(settings));
  const env = Object.create(null);
  for (const setting of settings) {
    assert.ok(typeof setting?.name === 'string' && /^[A-Za-z0-9_.]+$/.test(setting.name) && typeof setting.value === 'string');
    assert.ok(!Object.hasOwn(env, setting.name), 'Duplicate application setting');
    env[setting.name] = setting.value;
  }
  Object.assign(env, platformEnvironment);
  for (const [key, value] of Object.entries(env)) assert.ok(/^[A-Za-z0-9_.]+$/.test(key)
    && typeof value === 'string' && !value.includes('\0') && value.length <= 65536);
  return env;
}

function bundleVersion(text) {
  const match = /^(\d+)(?:\.(\d+|\*))?(?:\.(\d+|\*))?$/.exec(String(text).trim());
  if (!match) return null;
  return [1, 2, 3].map(index => (match[index] === undefined || match[index] === '*' ? 0 : Number(match[index])));
}

function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) if (left[index] !== right[index]) return left[index] - right[index];
  return 0;
}

// host.json uses NuGet interval notation, such as [4.*, 5.0.0). A bare version is a minimum.
export function extensionBundleRangeIncludes(range, version) {
  const candidate = bundleVersion(version);
  if (!candidate) return false;
  const interval = /^\s*([[(])\s*([^,\s]*)\s*,\s*([^\])\s]*)\s*([\])])\s*$/.exec(String(range));
  if (!interval) {
    const minimum = bundleVersion(range);
    return minimum !== null && compareVersions(candidate, minimum) >= 0;
  }
  const [, open, low, high, close] = interval;
  const lower = low ? bundleVersion(low) : null;
  const upper = high ? bundleVersion(high) : null;
  if ((low && !lower) || (high && !upper)) return false;
  if (lower && (open === '[' ? compareVersions(candidate, lower) < 0 : compareVersions(candidate, lower) <= 0)) return false;
  if (upper && (close === ']' ? compareVersions(candidate, upper) > 0 : compareVersions(candidate, upper) >= 0)) return false;
  return true;
}

function setting(env, key) {
  const match = Object.keys(env).find(name => name.toLowerCase() === key.toLowerCase());
  return match === undefined ? undefined : env[match];
}

// A local worker has no internet access, so the host cannot download a bundle the image lacks.
// It then never starts its script host and logs nothing, so report the cause directly.
export function extensionBundleProblem(found, env = {}) {
  if (!found?.id) return null;
  if (setting(env, 'AzureFunctionsJobHost__extensionBundle__downloadPath') !== undefined) return null;
  const range = setting(env, 'AzureFunctionsJobHost__extensionBundle__version') ?? found.version;
  if (typeof range !== 'string' || !range.trim()) return null;
  const versions = (found.versions ?? []).filter(version => bundleVersion(version));
  if (versions.some(version => extensionBundleRangeIncludes(range, version))) return null;
  return `extension bundle ${found.id} ${range} is not in the image (it has ${versions.length ? versions.join(', ') : 'none'}), `
    + 'and local workers cannot download bundles. Use a version range that includes a bundle in the image.';
}

const bundleScript = `const fs=require('fs'),path=require('path');
const root=process.env.AzureWebJobsScriptRoot||'/home/site/wwwroot';
let bundle;try{bundle=JSON.parse(fs.readFileSync(path.join(root,'host.json'),'utf8').replace(/^\\uFEFF/,'')).extensionBundle}catch{}
if(!bundle||typeof bundle.id!=='string'||!/^[A-Za-z0-9.]{1,128}$/.test(bundle.id)){process.stdout.write('{}');process.exit(0)}
const versions=[];for(const base of ['/FuncExtensionBundles','/home/data/Functions/ExtensionBundles']){try{versions.push(...fs.readdirSync(path.join(base,bundle.id)))}catch{}}
process.stdout.write(JSON.stringify({id:bundle.id,version:typeof bundle.version==='string'?bundle.version.slice(0,64):undefined,versions:versions.slice(0,50)}))`;

async function readExtensionBundles(name, signal) {
  try {
    const found = JSON.parse((await exec('docker', ['exec', name, 'node', '-e', bundleScript], { signal, timeout: 10000 })).stdout);
    return found && typeof found === 'object' ? found : null;
  } catch {
    signal.throwIfAborted();
    // Without a readable host.json or node in the image, the host reports its own startup state.
    return null;
  }
}

// Images and platform transport are operator configuration. No ARM value may
// select a host mount, Docker network or executable, or trigger an image pull.
export function createDockerFunctionsProvisioner({ images, directory, preparePlatform, retainLogs, startupTimeoutMs = 90000,
  dockerWorkloads = dockerWorkloadsEnabled() }) {
  assert.ok(images instanceof Map && images.size > 0);
  for (const [reference, image] of images) assert.ok(typeof reference === 'string' && digest.test(image));
  assert.equal(typeof preparePlatform, 'function');
  assert.ok(retainLogs === undefined || typeof retainLogs === 'function');
  assert.ok(Number.isInteger(startupTimeoutMs) && startupTimeoutMs >= 1000 && startupTimeoutMs <= 180000);
  const root = resolve(directory);
  return async ({ resource, signal }) => {
    if (!dockerWorkloads) throw new DockerWorkloadsDisabledError('Native Azure Functions workers');
    const reference = String(resource.properties?.siteConfig?.linuxFxVersion ?? '').replace(/^DOCKER\|/i, '');
    const image = images.get(reference);
    assert.ok(image, 'The declared image is not approved in the local image catalog');
    signal.throwIfAborted();
    await mkdir(root, { recursive: true, mode: 0o700 });
    await requireFreeDisk(root);
    const name = `gs-native-${randomUUID()}`;
    const work = await mkdtemp(join(root, 'worker-'));
    let platform, partialCleanup, allocated = false;
    async function dispose() {
      let logFailure;
      if (allocated) {
        logFailure = await retainBeforeContainerRemoval(retainLogs, { name, resource, image });
        // A failed removal must stay visible to the lifecycle controller.
        try { await exec('docker', ['rm', '-f', name], { timeout: 20000 }); }
        catch (error) {
          if (!String(error.stderr ?? '').includes(`No such container: ${name}`)) throw error;
        }
        allocated = false;
      }
      await platform?.dispose?.();
      await partialCleanup?.();
      await rm(work, { recursive: true, force: true });
      if (logFailure) throw logFailure;
    }
    try {
      const inspected = (await exec('docker', ['image', 'inspect', image, '--format', '{{.Id}}'], { signal, timeout: 10000 })).stdout.trim();
      assert.equal(inspected, image);
      platform = await preparePlatform({ resource, signal, directory: work });
      assert.ok(typeof platform.network === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(platform.network));
      assert.equal(typeof platform.dispose, 'function');
      const env = nativeFunctionsEnvironment(resource.properties?.siteConfig?.appSettings ?? [], platform.env ?? {});
      const unset = new Set((platform.unsetEnv ?? []).map(key => String(key).toLowerCase()));
      for (const key of Object.keys(env)) if (unset.has(key.toLowerCase())) delete env[key];
      const args = ['run', '-d', '--pull', 'never', '--name', name,
        ...(retainLogs ? ['--log-driver', 'json-file', '--log-opt', 'mode=blocking'] : []), '--network', platform.network,
        '--label', 'globalstack.managed=functions', '--label', `globalstack.resource-id=${resource.id.toLowerCase()}`, ...workloadOwnerArgs(), '--memory', '1g', '--cpus', '2', '--pids-limit', '256',
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
      for (const host of platform.extraHosts ?? []) { assert.ok(typeof host === 'string' && !host.startsWith('-')); args.push('--add-host', host); }
      for (const mount of platform.mounts ?? []) { assert.ok(typeof mount === 'string' && mount.endsWith(':ro')); args.push('-v', mount); }
      args.push(...Object.keys(env).flatMap(key => ['-e', key]), image);
      signal.throwIfAborted();
      // A timed-out Docker client can leave a successfully created container.
      allocated = true;
      await exec('docker', args, { env: { ...process.env, ...env }, signal, timeout: 20000 });
      const container = JSON.parse((await exec('docker', ['inspect', name], { signal, timeout: 10000 })).stdout)[0];
      const source = container.NetworkSettings.Networks[platform.network].IPAddress;
      platform.bindSource?.(source);
      const bundleProblem = extensionBundleProblem(await readExtensionBundles(name, signal), env);
      if (bundleProblem) throw new Error(`Native Functions host cannot start: ${bundleProblem}`);
      const origin = `http://${source}`;
      let masterKey;
      const deadline = Date.now() + startupTimeoutMs;
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        try {
          let fileKeys = [];
          try {
            const data = JSON.parse((await exec('docker', ['exec', name, 'node', '-e',
              "const fs=require('fs');for(const p of ['/azure-functions-host/Secrets/host.json','/home/data/Functions/secrets/host.json']){if(fs.existsSync(p)){process.stdout.write(fs.readFileSync(p));process.exit(0)}}process.exit(1)"],
            { signal, timeout: 5000 })).stdout.replace(/^\uFEFF/, ''));
            if (data.masterKey?.value && !data.masterKey.encrypted) fileKeys = [data.masterKey.value];
          } catch { signal.throwIfAborted(); }
          const candidates = [...new Set([...fileKeys, ...(platform.readHostMasterKeys?.() ?? [])])];
          for (const candidate of candidates) {
            if (!/^[A-Za-z0-9_+/=-]{16,256}$/.test(candidate)) continue;
            const response = await fetch(`${origin}/admin/host/status`, { headers: { 'x-functions-key': candidate },
              redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) });
            if (response.status === 200 && (await response.json()).state === 'Running') { masterKey = candidate; break; }
            await response.body?.cancel();
          }
          if (masterKey) break;
        } catch { signal.throwIfAborted(); }
        await wait(500);
      }
      assert.ok(masterKey, 'Native Functions host did not become ready');
      const masterKeyFile = join(work, 'master-key.private');
      await writeFile(masterKeyFile, masterKey, { mode: 0o600, flag: 'wx' });
      const response = await fetch(`${origin}/admin/functions`, { headers: { 'x-functions-key': masterKey },
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) });
      assert.equal(response.status, 200, 'Native function discovery failed');
      let bytes = 0; const chunks = [];
      for await (const chunk of response.body) { bytes += chunk.length; assert.ok(bytes <= 512 * 1024); chunks.push(chunk); }
      const functions = JSON.parse(Buffer.concat(chunks).toString());
      assert.ok(Array.isArray(functions) && functions.length <= 1000);
      const eventGridFunctions = functions.filter(item => item.config?.bindings?.some(binding => String(binding.type).toLowerCase() === 'eventgridtrigger')).map(item => item.name);
      assert.ok(eventGridFunctions.every(value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,127}$/.test(value)));
      // The host fires queue, blob, timer and Service Bus triggers itself; these are the ones it cannot reach here.
      const triggerProblems = platform.triggerConnections ? nativeTriggerProblems(functions, platform.triggerConnections) : [];
      return { origin, masterKeyFile, eventGridFunctions, triggerProblems, dispose };
    } catch (error) {
      if (typeof error.cleanup === 'function') partialCleanup = error.cleanup;
      // Never publish Docker arguments, application settings or native keys.
      // A host refusal has a fixed text and a code, also when the platform step wrapped it.
      const refusal = [error, error?.cause].find(item => item instanceof HostPolicyError);
      const details = refusal ? { code: refusal.code } : {};
      try { await dispose(); }
      catch { throw Object.assign(new Error('Native worker provisioning and cleanup failed', { cause: error }), details, { cleanup: dispose }); }
      if (refusal) throw Object.assign(new Error(`Native worker provisioning failed: ${refusal.message}`, { cause: error }), details);
      // Platform and readiness assertions are safe to surface; Docker command failures may echo arguments, so they are not.
      const reason = String(error?.message ?? '');
      throw new Error(process.env.GLOBALSTACK_NATIVE_DIAGNOSTICS === '1' || /^(Native platform preparation failed|Native Functions host|Native function discovery|The declared image)/.test(reason)
        ? `Native worker provisioning failed: ${reason.slice(0, 400)}${process.env.GLOBALSTACK_NATIVE_DIAGNOSTICS === '1' ? ` ${String(error?.stack ?? '').split('\n').slice(1, 4).join(' ')}` : ''}` : 'Native worker provisioning failed');
    }
  };
}
