import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { createContainerAppRouter } from '../../azure-data-plane/src/container-app-router.mjs';
import { containerAppRuntimeSpec } from '../../azure-data-plane/src/docker-container-app-provisioner.mjs';

const image = `sha256:${'a'.repeat(64)}`;
const catalog = new Map([['approved', image]]);
const fixture = () => ({ properties: {
  configuration: { activeRevisionsMode: 'Single', ingress: { targetPort: 8080 } },
  template: { scale: { minReplicas: 1, maxReplicas: 1 }, containers: [{ name: 'worker', image: 'approved',
    resources: { cpu: 2, memory: '4Gi' }, env: [{ name: 'PORT', value: '8080' }],
    probes: [{ type: 'Readiness', httpGet: { path: '/health', port: 8080 } }] }] },
} });
test('Container Apps execution honors resource bounds and rejects unsupported deployment semantics', () => {
  const spec = containerAppRuntimeSpec(fixture(), catalog);
  assert.equal(spec.image, image); assert.equal(spec.memory, '4096m'); assert.equal(spec.env.PORT, '8080');
  for (const change of [
    r => { r.properties.template.containers[0].image = 'unapproved'; },
    r => { r.properties.template.containers[0].resources.memory = '16Gi'; },
    r => { r.properties.template.containers[0].resources.cpu = 8; },
    r => { r.properties.template.containers[0].env = [{ name: 'TOKEN', secretRef: 'secret' }]; },
    r => { r.properties.template.containers[0].env.push({ name: 'PORT', value: '9999' }); },
    r => { r.properties.template.containers[0].command = ['sh']; },
    r => { r.properties.template.containers[0].probes[0].httpGet.path = 'https://public.example/'; },
    r => { r.properties.template.containers[0].probes[0].httpGet.port = 9999; },
    r => { r.properties.template.scale.maxReplicas = 2; },
    r => { r.properties.template.volumes = [{ name: 'host' }]; },
    r => { r.properties.configuration.activeRevisionsMode = 'Multiple'; },
  ]) {
    const resource = fixture(); change(resource); assert.throws(() => containerAppRuntimeSpec(resource, catalog));
  }
});
test('Container Apps env secretRef resolves literal app secrets only', () => {
  const resource = fixture();
  resource.properties.configuration.secrets = [{ name: 'control-key', value: 'literal-secret' }, { name: 'vault', keyVaultUrl: 'https://v.vault.azure.net/secrets/x' }];
  resource.properties.template.containers[0].env.push({ name: 'CONTROL_KEY', secretRef: 'control-key' });
  assert.equal(containerAppRuntimeSpec(resource, catalog).env.CONTROL_KEY, 'literal-secret');
  resource.properties.template.containers[0].env.push({ name: 'VAULT', secretRef: 'vault' });
  assert.throws(() => containerAppRuntimeSpec(resource, catalog));
});

test('app secrets reach the worker on creation, restore and update', async () => {
  const store = new ResourceStore(), seen = [];
  const nextImage = `sha256:${'b'.repeat(64)}`;
  const images = new Map(catalog).set('next', nextImage);
  const subscription = '00000000-0000-0000-0000-000000000000';
  store.putResourceGroup(subscription, 'group');
  const base = `/subscriptions/${subscription}/resourceGroups/group/providers/Microsoft.App/`;
  const id = base + 'containerApps/api', key = id.toLowerCase(), version = '?api-version=2025-01-01';
  const app = { ...fixture(), location: 'eastus', id, type: 'Microsoft.App/containerApps', name: 'api' };
  app.properties.managedEnvironmentId = base + 'managedEnvironments/env';
  app.properties.configuration.ingress.external = true;
  app.properties.configuration.secrets = [{ name: 'key', value: 'first', keyVaultUrl: '' }, { name: 'missing', value: null }];
  app.properties.template.containers[0].env.push({ name: 'SETTING', secretRef: 'key' });
  const router = createContainerAppRouter({ store, provision: async ({ resource }) => {
    const spec = containerAppRuntimeSpec(resource, images);
    seen.push([spec.image, spec.env.SETTING]);
    return { origin: 'http://127.0.0.1:8080', dispose() {} };
  } });
  const call = createReplayTransport({ store, onResourcePut: ({ resource }) => {
    if (resource.id === id) router.sync(resource);
  } });
  await call('PUT', app.properties.managedEnvironmentId + version, { location: 'eastus', properties: {} });
  assert.equal((await call('PUT', id + version, { location: app.location, properties: app.properties })).status, 201);
  await router.lifecycle.settle();
  assert.deepEqual(seen.pop(), [image, 'first']);
  router.remove(app);
  await router.lifecycle.settle();
  const legacy = serializeState(store);
  delete legacy.appSecrets;
  legacy.resources.find(entry => entry.key === key).value = app;
  restoreState(store, legacy);
  assert.deepEqual(store.resources.get(key).properties.configuration.secrets, [{ name: 'key', keyVaultUrl: '' }, { name: 'missing' }]);
  restoreState(store, JSON.stringify(serializeState(store)));
  router.sync(store.resources.get(key));
  await router.lifecycle.settle();
  assert.deepEqual((await call('POST', id + '/listSecrets' + version)).body.value,
    [{ name: 'key', value: 'first' }, { name: 'missing' }]);
  const patch = async (secrets, template, ingress) => {
    const properties = { configuration: { secrets, ingress }, template };
    assert.equal((await call('PATCH', id + version, { properties })).status, 200);
    await router.lifecycle.settle();
  };
  assert.equal(router.lifecycle.status(id), 'running');
  const containers = [{ ...app.properties.template.containers[0], image: 'next' }];
  await patch([{ name: 'key', value: 'second' }], { containers });
  assert.equal(router.lifecycle.status(id), 'running');
  assert.deepEqual(seen, [[image, 'first'], [nextImage, 'second']]);
  await patch([{ name: 'key', value: 'third' }], { scale: { minReplicas: 1 } }, { targetPort: 8080 });
  assert.equal(store.resources.get(key).properties.configuration.ingress.external, true);
  assert.equal(router.lifecycle.status(id), 'running');
  assert.deepEqual(seen.at(-1), [nextImage, 'third']);
  await patch([]);
  await patch([{ name: 'key', value: null }]);
  assert.equal(router.lifecycle.status(id), 'failed');
  await patch([{ name: 'key', value: '' }]);
  await router.dispose();
  assert.deepEqual(seen.at(-1), [nextImage, '']);
});
