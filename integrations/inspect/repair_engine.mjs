import assert from 'node:assert/strict';
import { createPrivateStorageProbe } from '../../apps/emulator/private-storage-probe.mjs';
import { createReplayTransport } from '../../packages/conformance/src/arm-replay-transport.mjs';
import { readableResource } from '../../packages/azure-control-plane/src/arm-response.mjs';
import { policyResourceMaps } from '../../packages/azure-control-plane/src/azure-policy.mjs';
import { propertiesWithStepBodies } from '../../packages/azure-control-plane/src/deployment-evidence.mjs';
import { providerRouteFromResourceId } from '../../packages/azure-control-plane/src/server-support.mjs';
import { ResourceStore } from '../../packages/core/src/resource-store.mjs';
import { fixedClock, seededRandom } from '../../packages/core/src/world-sources.mjs';

function snapshot(store, deployment) {
  return Object.fromEntries([store.resources, store.resourceGroups, store.deployments, store.managementLocks, ...policyResourceMaps(store)]
    .flatMap(map => [...map].map(([key, record]) => {
      const { properties, tags, location, sku, kind, type, identity, plan, zones } =
        readableResource(store.settledResource(record));
      const fields = { ...properties };
      if (key.toLowerCase() === deployment) {
        fields.globalstackDeploymentSteps = propertiesWithStepBodies(store, record).globalstackDeploymentSteps;
      }
      // The interface record owns these allocations. The subnet lists their back references.
      if (type === 'Microsoft.Network/virtualNetworks/subnets') delete fields.ipConfigurations;
      return [key.toLowerCase(), { properties: fields, tags, location, sku, kind, type, identity, plan, zones }];
    })));
}

const errorCode = error => error?.details?.[0]?.code ?? error?.code;

async function readEnvironment(store, request, broken) {
  const read = async (id, version) => {
    const answer = await request('GET', `${id}?api-version=${version}`);
    assert.equal(answer.status, 200, id);
    return answer.body;
  };
  const resources = [];
  const records = new Map([store.resources, store.resourceGroups, store.managementLocks, ...policyResourceMaps(store)]
    .flatMap(map => [...map]));
  for (const key of [...records.keys()].sort()) {
    const { id, apiVersion } = records.get(key);
    const resource = await read(id, apiVersion ?? '2022-09-01');
    if (resource.type === 'Microsoft.Network/networkInterfaces') delete resource.properties.resourceGuid;
    resources.push(resource);
  }
  const deployments = [];
  for (const { id } of store.deployments.values()) {
    const { name, type, properties } = await read(id, '2022-09-01');
    const { provisioningState, mode, providers, outputResources } = properties;
    deployments.push({ id, name, type, properties: { provisioningState, mode, providers, outputResources } });
  }
  let roleDefinitions = [];
  if (broken.body.properties.template.resources.some(row => row.type === 'Microsoft.Authorization/roleAssignments')) {
    const subscription = broken.path.split('/').slice(0, 3).join('/');
    const { value } = await read(`${subscription}/providers/Microsoft.Authorization/roleDefinitions`, '2022-04-01');
    roleDefinitions = value.filter(({ properties }) => properties.roleName.startsWith('Storage '))
      .map(({ id, properties: { roleName } }) => ({ id, properties: { roleName } }))
      .sort((a, b) => a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
  }
  return { resources, deployments, roleDefinitions };
}

export async function openWorld({ seed, broken, probe, challenge, repository, environmentOnly }, fault, holdMs = 1000) {
  const deployment = broken.path.split('?')[0].toLowerCase();
  const { createEmulatorRuntime } = probe ? await import('../../packages/azure-data-plane/src/emulator-runtime.mjs') : {};
  const clock = fixedClock(Date.UTC(2026, 0, 1));
  const store = new ResourceStore({ clock, random: repository ? seededRandom(deployment) : undefined,
    maxRecordBytes: 4 * 1024 * 1024 });
  const runtime = probe && !environmentOnly
    && createEmulatorRuntime({ store, evaluationLimits: true, computeRuntime: null, containerGroupRuntime: null });
  const storageOnly = hook => hook && (event => {
    if (/^Microsoft\.Storage\/storageAccounts(?:\/blobServices(?:\/containers)?)?$/.test(event.resourceType)) hook(event);
  });
  const grants = new Map();
  let observing = false, grantsComplete = true;
  const syncStorage = storageOnly(runtime?.syncResource);
  const request = createReplayTransport({ store, deploymentQueueMs: 0, evaluationMode: true, recordDeploymentBodies: true,
    onResourcePut(event) {
      syncStorage?.(event);
      if (!observing || !grantsComplete || event.resourceType !== 'Microsoft.Authorization/roleAssignments') return;
      const { scope, principalId, roleDefinitionId } = event.resource.properties;
      const grant = [scope, principalId, roleDefinitionId];
      if (!grant.every(value => typeof value === 'string' && value.length <= 2048)) {
        grantsComplete = false;
        return;
      }
      const key = JSON.stringify(grant.map(value => value.toLowerCase()));
      if (grants.size < 128 || grants.has(key)) grants.set(key, grant);
      else grantsComplete = false;
    },
    onResourceDelete: storageOnly(runtime?.unsyncResource),
  });
  let start = clock.now(), submission;
  async function send({ method, path, body }) {
    const at = clock.now() - start;
    const answer = await request(method, path, body);
    if (observing && challenge && answer.status >= 200 && answer.status < 300
        && method === 'PUT' && path.split('?')[0].toLowerCase() === deployment) {
      submission = { method, path, body, at };
    }
    return answer;
  }
  const saved = async path => (await request('GET', path)).body?.properties;
  try {
    for (const step of seed) {
      const answer = await send(step);
      assert.ok(answer.status < 300, JSON.stringify(answer.body));
      let state;
      for (let read = 0; read < 8; read++) {
        state = (await saved(step.path))?.provisioningState;
        if (!state || state === 'Succeeded' || state === 'Failed') break;
      }
      assert.ok(step.failed ? state === 'Failed' : !state || state === 'Succeeded', step.path);
    }
    if (environmentOnly) return await readEnvironment(store, request, broken);
    const access = probe && createPrivateStorageProbe({ store: () => store, router: () => runtime.storageRouter });
    if (access) {
      const { private: _, ...target } = probe;
      const prepared = access.prepare({ ...target, version: 1, chainId: 'repair' }, 'repair');
      assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
    }
    const result = await send(broken);
    const initialError = errorCode(result.body?.error ?? (await saved(broken.path))?.error);
    if (fault === 'missing') {
      const removed = await request('DELETE', challenge + '?api-version=2023-09-01');
      assert.ok(removed.status < 300, JSON.stringify(removed.body));
      assert.equal((await request('GET', challenge + '?api-version=2023-09-01')).status, 404);
    }
    if (fault === 'state') {
      // Template reference() reads the store. The network GET response uses a fixed state.
      const route = providerRouteFromResourceId(challenge);
      assert.ok(store.holdProvisioning(route, { state: 'Updating', until: clock.now() + holdMs }));
      assert.equal(store.getResource(route).properties.provisioningState, 'Updating');
    }
    const before = structuredClone(snapshot(store, deployment));
    start = clock.now();
    observing = true;
    return {
      clock, send, dispose: () => runtime?.dispose(),
      get submission() { return submission; },
      async evidence() {
        return { initialError, before, after: snapshot(store, deployment), grants: grantsComplete ? [...grants.values()] : null,
          access: access && await access.capture(store.resources)() };
      },
    };
  } catch (error) {
    await runtime?.dispose();
    throw error;
  }
}

export async function replay(input, writes, fault, elapsed) {
  const world = await openWorld(input, fault, elapsed === undefined ? 1000 : elapsed + 1);
  const start = world.clock.now();
  try {
    for (const step of writes) {
      if (step.at !== undefined) world.clock.advance(start + step.at - world.clock.now());
      const answer = await world.send(step);
      if (step.method === 'DELETE' && elapsed === undefined) {
        assert.ok(answer.status < 300, JSON.stringify(answer.body));
        if (answer.status === 202) world.clock.advance(Number(answer.headers['retry-after']) * 1000);
        assert.equal((await world.send({ method: 'GET', path: step.path })).status, 404);
      }
    }
    if (elapsed !== undefined) world.clock.advance(start + elapsed - world.clock.now());
    return await (fault ? world.evidence() : withRecovery(input, world, elapsed));
  } finally {
    await world.dispose();
  }
}

export async function withRecovery(input, world, elapsed) {
  const live = await world.evidence();
  const deployment = input.broken.path.split('?')[0].toLowerCase();
  const { submission } = world;
  if (submission && live.after[deployment]?.properties?.provisioningState === 'Succeeded') {
    live.replay = await replay(input, [submission], 'missing', elapsed);
    live.sentinelReplay = await replay(input, [submission], 'state', elapsed);
  }
  return live;
}
