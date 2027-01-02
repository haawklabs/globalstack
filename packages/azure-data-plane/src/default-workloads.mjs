import { checkBridgePolicy, HostPolicyError } from './bridge-policy.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { appServiceLaunchPlan } from './app-service-stacks.mjs';
import { createDockerAppServiceProvisioner } from './docker-app-service-provisioner.mjs';
import { containerAppRuntimeSpec, createDockerContainerAppProvisioner } from './docker-container-app-provisioner.mjs';
import { createDockerFunctionsProvisioner } from './docker-functions-provisioner.mjs';
import { createDurableTaskSchedulerBackends } from './durable-task-scheduler.mjs';
import { dockerWorkloadsEnabled } from './docker-workloads.mjs';
import { createNativeContainerAppPlatform } from './native-container-app-platform.mjs';
import { createNativeFunctionsPlatform } from './native-functions-platform.mjs';
import { internalBridgeArgs, workloadOwnerArgs } from './workload-owner.mjs';

const imageReference = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const subscriptionOf = id => /^\/subscriptions\/([^/]+)\//i.exec(id ?? '')?.[1]?.toLowerCase();

/** Resolves an image reference to the ID of an image already in the local Docker store. Nothing is pulled. */
export async function resolveLocalImage(reference, { exec = promisify(execFile), signal } = {}) {
  if (typeof reference !== 'string' || !imageReference.test(reference)) {
    throw new Error('The resource does not name a container image that can be run locally.');
  }
  let id;
  try { id = (await exec('docker', ['image', 'inspect', reference, '--format', '{{.Id}}'], { signal, timeout: 10000 })).stdout.trim(); }
  catch {
    signal?.throwIfAborted();
    throw new Error(`The image ${reference} is not in the local Docker image store. GlobalStack does not pull images: build or pull it, then deploy the resource again.`);
  }
  assert.match(id, imageId, 'Docker returned an unexpected image ID');
  return id;
}

/**
 * Names of settings that hold the blob endpoint of a storage account deployed in the workload's subscription.
 * The platform serves those accounts to the workload under their Azure host names.
 */
export function deployedBlobEndpointSettings(settings, { router, resourceId }) {
  const subscription = subscriptionOf(resourceId);
  return settings.filter(item => {
    if (typeof item?.name !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(item.name) || typeof item.value !== 'string') return false;
    const account = /^https:\/\/([a-z0-9]{3,24})\.blob\.core\.windows\.net\/?$/.exec(item.value)?.[1];
    return Boolean(account) && subscriptionOf(router.account(account)?.resourceId) === subscription;
  }).map(item => item.name).slice(0, 8);
}

/**
 * Provisioners for the default process: Function Apps, Container Apps and web apps that name a container image run
 * as local containers. Returns null unless Docker workloads are enabled, so records stay metadata-only by default.
 * runtime is a getter because the provisioners are created before the emulator runtime that calls them.
 */
export function createDefaultWorkloads({ store, identityService, runtime, directory, flow = null, recordConnection, dockerWorkloads = dockerWorkloadsEnabled(),
  checkBridge = checkBridgePolicy, schedulerBackends, exec = promisify(execFile), report = message => console.error(message),
  factories = { functions: createDockerFunctionsProvisioner, containerApps: createDockerContainerAppProvisioner, appService: createDockerAppServiceProvisioner } }) {
  if (!dockerWorkloads) return null;
  assert.equal(typeof runtime, 'function');
  const schedulers = schedulerBackends ?? createDurableTaskSchedulerBackends({ store, directory });
  const routers = { storageRouter: () => runtime().storageRouter, searchRouter: () => runtime().searchRouter };

  // The lifecycle keeps a failure only in memory, so it is also written where the operator can see it.
  const reporting = (label, provision) => async input => {
    try { return await provision(input); }
    catch (error) {
      if (!input.signal?.aborted) report(`[globalstack] ${label} ${input.resource?.id} was not started: ${String(error?.message ?? error).slice(0, 600)}`);
      throw error;
    }
  };

  // Web apps get an isolated network of their own; managed identity and Azure host names are not wired for them.
  async function appServiceNetwork({ signal }) {
    const network = `gs-appsvc-net-${randomUUID()}`;
    const dispose = async () => {
      try { await exec('docker', ['network', 'rm', network], { timeout: 15000 }); }
      catch (error) { if (!String(error.stderr ?? '').includes(`network ${network} not found`)) throw error; }
    };
    try { await checkBridge(); }
    catch (error) { throw error instanceof HostPolicyError ? new Error(`App Service worker provisioning failed: ${error.message}`) : error; }
    try { await exec('docker', ['network', 'create', ...internalBridgeArgs(), '--label', 'globalstack.managed=app-service', ...workloadOwnerArgs(), network], { signal, timeout: 15000 }); }
    catch (error) { await dispose().catch(() => {}); throw error; }
    return { network, dispose };
  }

  return {
    disposeSchedulers: schedulers.dispose,
    recheckSchedulerAccess: schedulers.recheck,
    removeSchedulerResource: id => schedulers.remove(id).catch(error => report(`[globalstack] Scheduler cleanup failed for ${id}: ${error.message}`)),
    nativeFunctionsProvisioner: reporting('Function App', async ({ resource, signal }) => {
      let backend, worker, rollback;
      try {
        const reference = String(resource.properties?.siteConfig?.linuxFxVersion ?? '').replace(/^DOCKER\|/i, '');
        const image = await resolveLocalImage(reference, { exec, signal });
        const preparePlatform = createNativeFunctionsPlatform({ identityService, store, ...routers, flow, dockerWorkloads, recordConnection,
          durableTaskSchedulerEndpoints: ['DURABLE_TASK_SCHEDULER_CONNECTION_STRING'],
          durableTaskSchedulerBackend: async ({ schedulerId, taskHub }) => {
            return backend = await schedulers.acquire({ appId: resource.id, schedulerId, taskHub, signal,
              onRegister: undo => { rollback = undo; } });
          },
          watchSchedulerAccess: schedulers.watch,
          keyVaultRouter: () => runtime().keyVaultRouter, containerAppRouter: () => runtime().containerAppRouter,
          blobEndpoints: deployedBlobEndpointSettings(resource.properties?.siteConfig?.appSettings ?? [], { router: runtime().storageRouter, resourceId: resource.id }) });
        worker = await factories.functions({ images: new Map([[reference, image]]), directory: join(directory, 'functions'), preparePlatform, dockerWorkloads })({ resource, signal });
        for (const problem of worker.triggerProblems ?? []) {
          report(`[globalstack] Function App ${resource.id} function ${problem.functionName} will not run: ${problem.reason}.`);
        }
        signal.throwIfAborted();
        await schedulers.remove(resource.id, backend);
        return worker;
      } catch (error) {
        try { await worker?.dispose(); }
        finally { await rollback?.(); }
        throw error;
      }
    }),
    nativeContainerAppProvisioner: reporting('Container App', async ({ resource, signal }) => {
      const reference = resource.properties?.template?.containers?.[0]?.image;
      const images = new Map([[reference, await resolveLocalImage(reference, { exec, signal })]]);
      // The provisioner hides why it refused a template; checking here keeps the reason.
      containerAppRuntimeSpec(resource, images);
      const preparePlatform = createNativeContainerAppPlatform({ identityService, store, ...routers, flow,
        blobEndpoints: deployedBlobEndpointSettings(resource.properties?.template?.containers?.[0]?.env ?? [], { router: runtime().storageRouter, resourceId: resource.id }) });
      return factories.containerApps({ images, directory: join(directory, 'container-apps'), preparePlatform, dockerWorkloads })({ resource, signal });
    }),
    appServiceProvisioner: reporting('Web app', async ({ resource, content, signal }) => {
      const plan = appServiceLaunchPlan(resource, content?.files ?? null);
      if (plan.error) throw new Error(`App Service worker provisioning failed: ${plan.error}`);
      const image = await resolveLocalImage(plan.imageReference, { exec, signal });
      return factories.appService({ images: new Map([[plan.imageReference, image]]), directory: join(directory, 'app-service'), preparePlatform: appServiceNetwork, dockerWorkloads })({ resource, content, signal });
    }),
  };
}
