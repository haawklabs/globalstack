import { nativeWorkerBindings } from './native-functions-worker.mjs';
import { createNativeWorkloadLifecycle } from './native-workload-lifecycle.mjs';

const lower = value => String(value ?? '').toLowerCase();
export function isNativeFunction(resource) {
  return lower(resource?.kind).split(',').map(value => value.trim()).includes('functionapp')
    && /^DOCKER\|/i.test(resource?.properties?.siteConfig?.linuxFxVersion ?? '');
}

// App Service probes siteConfig.healthCheckPath; WEBSITE_HEALTHCHECK_MAXPINGFAILURES (2 to 10, default 10) sets the threshold.
export function functionHealthCheck(resource) {
  const path = resource?.properties?.siteConfig?.healthCheckPath;
  if (typeof path !== 'string' || !/^\/(?![/\\])/.test(path)) return null;
  const setting = (resource.properties.siteConfig.appSettings ?? []).find(item => item?.name === 'WEBSITE_HEALTHCHECK_MAXPINGFAILURES')?.value;
  const parsed = Number.parseInt(setting ?? '10', 10);
  return { path, maxFailures: Number.isInteger(parsed) ? Math.min(10, Math.max(2, parsed)) : 10 };
}

export function createNativeFunctionsLifecycle(options) {
  return createNativeWorkloadLifecycle({ healthCheck: functionHealthCheck, ...options, accepts: isNativeFunction, bind: nativeWorkerBindings,
    configuration: resource => ({ identity: resource.identity, siteConfig: resource.properties?.siteConfig,
      serverFarmId: resource.properties?.serverFarmId }) });
}
