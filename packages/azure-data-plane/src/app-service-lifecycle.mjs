import assert from 'node:assert/strict';
import { describeWebApp } from '../../core/src/app-service-sites.mjs';
import { functionHealthCheck } from './native-functions-lifecycle.mjs';
import { nativeWorkerOrigin } from './native-functions-worker.mjs';
import { createNativeWorkloadLifecycle } from './native-workload-lifecycle.mjs';

const siteId = /^\/subscriptions\/[0-9a-f-]{36}\/resourceGroups\/[^/]+\/providers\/Microsoft\.Web\/sites\/[^/]+(\/slots\/[^/]+)?$/i;

export function appServiceBindings(values = []) {
  const bindings = new Map();
  for (const value of values) {
    assert.match(String(value?.appResourceId ?? ''), siteId, 'A web app worker needs an ARM site or slot resource ID');
    const key = value.appResourceId.toLowerCase();
    assert.ok(!bindings.has(key), 'Duplicate web app worker binding');
    bindings.set(key, { origin: nativeWorkerOrigin(value.origin) });
  }
  return bindings;
}

// A runnable web app or slot that is not stopped; a built-in stack also needs deployed content.
export function wantsAppServiceWorker(resource, content) {
  const description = describeWebApp(resource);
  if (description.mode === 'unsupported' || resource?.properties?.state === 'Stopped' || resource?.properties?.enabled === false) return false;
  return description.mode === 'container' || Boolean(content);
}

/**
 * Runs web apps and slots through an operator provisioner: provision({ resource, content, signal }) returns
 * { origin, dispose }. A new deployment changes the configuration fingerprint, so it replaces the worker.
 */
export function createAppServiceLifecycle({ router, provision, ...options }) {
  assert.equal(typeof provision, 'function', 'An App Service worker provisioner is required');
  router.lifecycle = createNativeWorkloadLifecycle({ healthCheck: functionHealthCheck, ...options, router,
    accepts: resource => wantsAppServiceWorker(resource, router.activeContent(resource.id)),
    bind: appServiceBindings,
    provision: ({ resource, signal }) => provision({ resource, signal, content: router.activeContent(resource.id) }),
    configuration: resource => ({ kind: resource.kind, identity: resource.identity, siteConfig: resource.properties?.siteConfig,
      serverFarmId: resource.properties?.serverFarmId, deploymentId: describeWebApp(resource).mode === 'container' ? null : router.activeContent(resource.id)?.deploymentId ?? null }) });
  return router.lifecycle;
}
