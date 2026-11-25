import assert from 'node:assert/strict';
import test from 'node:test';
import { recoverScheduledDocumentNetwork } from './document-network-delete-recovery.mjs';

function fixture() {
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/pilot';
  const network = `${group}/providers/Microsoft.Network/virtualNetworks/owned`, subnet = `${network}/subnets/apps`;
  const environment = `${group}/providers/Microsoft.App/managedEnvironments/owned`;
  const managedGroup = `${group}-managed`, nat = `${group}/providers/Microsoft.Network/natGateways/owned`, ip = `${group}/providers/Microsoft.Network/publicIPAddresses/owned`;
  const tags = { project: 'globalstack-production-scenarios', run: '012345abcdef' };
  const state = new Map([[environment, { id: environment, tags, properties: { provisioningState: 'ScheduledForDelete',
    vnetConfiguration: { infrastructureSubnetId: subnet } } }], [network, { id: network, tags, properties: {
    virtualNetworkPeerings: [], subnets: [{ id: subnet, properties: { natGateway: { id: nat },
      ipConfigurations: [{ id: `${managedGroup}/providers/Microsoft.Network/networkInterfaces/owned/ipConfigurations/owned` }] } }] } }]]);
  let clock = 0;
  const mutations = [], scope = { group, c: { environment }, egress: { network, subnet, managedGroup, nat, ip }, versions: {} };
  const options = { manifest: { runId: tags.run }, scope, deadline: 10000, now: () => clock,
    sleep: async ms => { clock += ms; }, verifyAssociation: async () => {},
    request: async (method, path) => {
      const id = new URL(path, 'https://management.azure.com').pathname;
      if (method === 'DELETE') { mutations.push(id); state.delete(id); return { status: 202 }; }
      if (id === `${group}/resources`) return { status: 200, body: { value: [environment, network, nat, ip].map(id => ({ id })) } };
      return state.has(id) ? { status: 200, body: state.get(id) } : { status: 404 };
    } };
  return { options, state, mutations };
}

test('scheduled deletion recovers only the associated owned VNet, then reissues environment deletion', async () => {
  const f = fixture(), result = await recoverScheduledDocumentNetwork(f.options);
  assert.deepEqual(result, { attempted: true, networkAbsent: true, environmentDeleteRequested: true });
  assert.deepEqual(f.mutations, [f.options.scope.egress.network, f.options.scope.c.environment]);
});

test('unexpected peerings, attachments, tags or remaining resources prevent all recovery mutations', async () => {
  for (const change of [
    f => { f.state.get(f.options.scope.egress.network).properties.virtualNetworkPeerings = { length: 0 }; },
    f => { f.state.get(f.options.scope.egress.network).properties.virtualNetworkPeerings = [{ id: 'foreign' }]; },
    f => { f.state.get(f.options.scope.egress.network).properties.subnets[0].properties.routeTable = { id: '/subscriptions/foreign/resourceGroups/foreign/providers/Microsoft.Network/routeTables/foreign' }; },
    f => { f.state.get(f.options.scope.egress.network).tags = { project: 'foreign', run: 'foreign' }; },
    f => { const request = f.options.request; f.options.request = async (method, path) => {
      const response = await request(method, path);
      if (path.includes('/resources?')) response.body.value.push({ id: 'foreign' }); return response;
    }; },
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(recoverScheduledDocumentNetwork(f.options), { code: 'GLOBALSTACK_NETWORK_RECOVERY_BLOCKED' });
    assert.deepEqual(f.mutations, []);
  }
});

test('dependency rejection is retained without deleting or detaching any additional resource', async () => {
  const f = fixture(), request = f.options.request;
  f.options.request = (method, path) => method === 'DELETE' ? Promise.resolve({ status: 409 }) : request(method, path);
  await assert.rejects(recoverScheduledDocumentNetwork(f.options), { code: 'GLOBALSTACK_NETWORK_RECOVERY_BLOCKED' });
  assert.deepEqual(f.mutations, []); assert.equal(f.state.size, 2);
});

test('missing association information leaves ordinary cleanup responsible for convergence', async () => {
  const f = fixture(); delete f.state.get(f.options.scope.c.environment).properties.vnetConfiguration;
  assert.deepEqual(await recoverScheduledDocumentNetwork(f.options), { attempted: false });
  assert.deepEqual(f.mutations, []);
});


test('a retained Azure subnet association defers recovery without claiming deletion or bypassing guards', async () => {
  const f = fixture(), original = f.options.request;
  f.options.request = async (method, path) => method === 'DELETE' && path.startsWith(f.options.scope.egress.network + '?')
    ? { status: 400, body: { error: { code: 'InUseSubnetCannotBeDeleted' } } } : original(method, path);
  assert.deepEqual(await recoverScheduledDocumentNetwork(f.options), { attempted: false, waitingForAzureAssociation: true, networkAbsent: false });
  assert.deepEqual(f.mutations, []); assert.ok(f.state.has(f.options.scope.egress.network));
  f.options.request = async (method, path) => method === 'DELETE' ? { status: 400, body: { error: { code: 'OtherError' } } } : original(method, path);
  await assert.rejects(recoverScheduledDocumentNetwork(f.options), error => error.code === 'GLOBALSTACK_NETWORK_RECOVERY_BLOCKED');
});
