import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';

const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg';
const apiVersion = '2024-05-01';
const version = '?api-version=' + apiVersion;
const type = 'Microsoft.Network/virtualNetworks/virtualNetworkPeerings';

for (const [first, second] of [['app', 'shared'], ['shared', 'app']]) {
  for (const template of [false, true]) {
    test(`peering from ${first} connects on reciprocal ${template ? 'deployment' : 'PUT'}`, async () => {
      const store = new ResourceStore();
      let call = createReplayTransport({ store });
      const put = async (path, body) => {
        const result = await call('PUT', path, body);
        assert.ok(result.status < 300, JSON.stringify(result.body));
        return result.body;
      };
      const scope = name => !template && name === 'shared' ? group + 'Other' : group;
      const network = name => scope(name) + '/providers/Microsoft.Network/virtualNetworks/' + name;
      const path = name => network(name) + '/virtualNetworkPeerings/peer' + version;
      const properties = name => ({ remoteVirtualNetwork: { id: network(name).toUpperCase() } });
      for (const rg of new Set([scope(first), scope(second)])) {
        await put(rg + '?api-version=2022-09-01', { location: 'eastus' });
      }
      for (const [i, name] of [first, second].entries()) {
        await put(network(name) + version, { location: 'eastus',
          properties: { addressSpace: { addressPrefixes: [`10.${i}.0.0/16`] } } });
      }
      const forward = () => put(path(first), { properties: properties(second) });
      if (template) {
        const resources = [first, second].map(name => ({ type, apiVersion, name: name + '/peer',
          properties: properties(name === first ? second : first) }));
        await put(group + '/providers/Microsoft.Resources/deployments/net?api-version=2022-09-01',
          { properties: { mode: 'Incremental', template: {
            $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
            contentVersion: '1.0.0.0', resources,
          } } });
      } else {
        assert.equal((await forward()).properties.peeringState, 'Initiated');
        assert.equal((await forward()).properties.peeringState, 'Initiated');
        if (first === 'shared') {
          const restored = new ResourceStore();
          const self = path(first).replace('/peer?', '/self?');
          for (let i = 0; i < 2; i++) {
            assert.equal((await put(self, { properties: properties(first) })).properties.peeringState, 'Initiated');
          }
          const snapshot = serializeState(store);
          const saved = snapshot.resources.find(({ value }) => value.id.endsWith('/self')).value.properties;
          saved.remoteVirtualNetwork.id = { toString: 42 };
          saved.peeringState = 'Connected';
          restoreState(restored, snapshot);
          call = createReplayTransport({ store: restored });
          assert.equal((await call('GET', self)).body.properties.peeringState, 'Connected');
        }
        assert.equal((await put(path(second), { properties: properties(first) })).properties.peeringState, 'Connected');
      }
      for (const name of [first, second]) {
        assert.equal((await call('GET', path(name))).body.properties.peeringState, 'Connected');
      }
      assert.equal((await forward()).properties.peeringState, 'Connected');
    });
  }
}
