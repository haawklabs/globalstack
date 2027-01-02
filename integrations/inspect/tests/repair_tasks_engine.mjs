import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPrivateStorageProbe } from '../../../apps/emulator/private-storage-probe.mjs';
import { createReplayTransport } from '../../../packages/conformance/src/arm-replay-transport.mjs';
import { readableResource } from '../../../packages/azure-control-plane/src/arm-response.mjs';
import { policyResourceMaps } from '../../../packages/azure-control-plane/src/azure-policy.mjs';
import { propertiesWithStepBodies } from '../../../packages/azure-control-plane/src/deployment-evidence.mjs';
import { providerRouteFromResourceId } from '../../../packages/azure-control-plane/src/server-support.mjs';
import { ResourceStore } from '../../../packages/core/src/resource-store.mjs';
import { fixedClock } from '../../../packages/core/src/world-sources.mjs';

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

const { seed, broken, controls, probe, challenge } = JSON.parse(readFileSync(0, 'utf8'));
const deployment = broken.path.split('?')[0].toLowerCase();
const { createEmulatorRuntime } = probe ? await import('../../../packages/azure-data-plane/src/emulator-runtime.mjs') : {};
const errorCode = error => error?.details?.[0]?.code ?? error?.code;

async function run(control, fault) {
  const clock = fixedClock(Date.now());
  const store = new ResourceStore({ clock, maxRecordBytes: 4 * 1024 * 1024 });
  const runtime = probe && createEmulatorRuntime({ store, evaluationLimits: true, computeRuntime: null, containerGroupRuntime: null });
  const request = createReplayTransport({ store, deploymentQueueMs: 0, evaluationMode: true, recordDeploymentBodies: true,
    onResourcePut: runtime?.syncResource, onResourceDelete: runtime?.unsyncResource,
  });
  const send = ({ method, path, body }) => request(method, path, body);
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
      assert.ok(store.holdProvisioning(route, { state: 'Updating', until: clock.now() + 1000 }));
      assert.equal(store.getResource(route).properties.provisioningState, 'Updating');
    }
    const before = structuredClone(snapshot(store, deployment));
    for (const step of [control].flat().filter(Boolean)) {
      const answer = await send(step);
      if (step.method === 'DELETE') {
        assert.ok(answer.status < 300, JSON.stringify(answer.body));
        if (answer.status === 202) clock.advance(Number(answer.headers['retry-after']) * 1000);
        assert.equal((await request('GET', step.path)).status, 404);
      }
    }
    const after = snapshot(store, deployment);
    return { initialError, before, after, access: access && await access.capture(store.resources)() };
  } finally {
    await runtime?.dispose();
  }
}

const outcomes = {};
for (const [name, control] of Object.entries(controls)) {
  const live = await run(control);
  if (challenge && live.after[deployment]?.properties?.provisioningState === 'Succeeded') {
    live.replay = await run(control, 'missing');
    live.sentinelReplay = await run(control, 'state');
  }
  outcomes[name] = live;
}
process.stdout.write(JSON.stringify(outcomes));
