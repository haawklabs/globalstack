import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { restoreState, serializeState } from '../../core/src/state-format.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { deploymentRecoverySnapshots, recoveryLimit, recoveryTarget, rememberDeployment } from '../../azure-control-plane/src/deployment-recovery.mjs';

const scope = { subscriptionId: '00000000-0000-0000-0000-000000000000', resourceGroupName: 'demo', deploymentName: 'candidate' };
const input = name => ({ mode: 'Incremental', template: { resources: [
  { type: 'Microsoft.Network/networkSecurityGroups', name, location: 'eastus', properties: {} },
] } });
function write(store, deploymentName, properties) {
  const record = store.putDeployment({ ...scope, deploymentName, body: {
    properties: { provisioningState: 'Succeeded', timestamp: '2026-01-01T00:00:00Z' },
  } });
  rememberDeployment(store, store.deployments.get(record.id.toLowerCase()), properties);
}
const select = store => recoveryTarget(store, scope, { ...input('candidate'), onErrorDeployment: { type: 'LastSuccessful' } });

test('only private restore rebinds the latest overwritten deployment despite tied timestamps', () => {
  const source = new ResourceStore();
  write(source, 'first', input('old'));
  write(source, 'second', input('other'));
  write(source, 'first', input('private-input'));
  const saved = structuredClone(deploymentRecoverySnapshots(source).captureSnapshot());
  const document = JSON.stringify(serializeState(source));
  assert.ok(!document.includes('private-input'));
  const next = new ResourceStore();
  restoreState(next, document);
  assert.equal(select(next), null);
  deploymentRecoverySnapshots(next).restoreSnapshot(saved);
  assert.equal(select(next).properties.template.resources[0].name, 'private-input');
  write(next, 'new', input('later'));
  assert.equal(select(next).name, 'new');
  write(next, 'unsupported', {});
  const copy = new ResourceStore();
  restoreState(copy, serializeState(next));
  deploymentRecoverySnapshots(copy).restoreSnapshot(deploymentRecoverySnapshots(next).captureSnapshot());
  assert.equal(select(copy), null);
  copy.deleteDeployment({ ...scope, deploymentName: 'first' });
  assert.throws(() => deploymentRecoverySnapshots(copy).restoreSnapshot(saved), /mismatch/);
});

test('with the grader on, the newest saved templates are kept and the older ones make room', () => {
  const large = name => { const properties = input(name); properties.template.resources[0].properties.note = 'x'.repeat(3 * 1024 * 1024); return properties; };
  const named = (store, deploymentName) => recoveryTarget(store, scope, { ...input('candidate'), onErrorDeployment: { type: 'SpecificDeployment', deploymentName } })?.name;
  for (const [maxRecordBytes, first] of [[1024 * 1024, undefined], [null, 'd0']]) {
    const store = new ResourceStore({ maxRecordBytes });
    for (const name of ['d0', 'd1', 'd2']) write(store, name, large(name));
    assert.deepEqual([named(store, 'd0'), named(store, 'd1'), select(store).name], [first, 'd1', 'd2']);
  }
});

test('deployment errors take precedence over unsupported recovery', async () => {
  const store = new ResourceStore();
  const request = createReplayTransport({ store, deploymentQueueMs: 0 });
  const group = `/subscriptions/${scope.subscriptionId}/resourceGroups/${scope.resourceGroupName}`;
  const deployment = name => `${group}/providers/Microsoft.Resources/deployments/${name}?api-version=2022-09-01`;
  store.putResourceGroup(scope.subscriptionId, scope.resourceGroupName, { location: 'eastus' });
  const properties = input('web');
  const [web] = properties.template.resources;
  web.apiVersion = '2023-09-01';
  web.properties.securityRules = [{ name: 'web', properties: { priority: 99, access: 'Allow', direction: 'Inbound',
    protocol: 'Tcp', sourceAddressPrefix: '*', destinationAddressPrefix: '*', sourcePortRange: '*', destinationPortRange: '8443' } }];
  const put = (name, options = {}) => request('PUT', deployment(name), { properties: { ...properties, ...options } });
  const recovery = { onErrorDeployment: { type: 'LastSuccessful' } };
  const invalid = await put('candidate');
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.details[0].code, 'SecurityRuleInvalidPriority');
  const withRecovery = await put('candidate', recovery);
  assert.equal(withRecovery.status, invalid.status);
  assert.deepEqual(withRecovery.body, invalid.body);
  assert.equal(store.resources.size, 0);

  web.properties.securityRules[0].properties.priority = 201;
  const missing = await put('candidate', recovery);
  assert.equal(missing.status, 501);
  assert.match(missing.body.error.message, /saved deployment/);
  web.apiVersion = '1900-01-01';
  assert.equal((await put('no-fallback', recovery)).status, 201);
  const noFallback = (await request('GET', deployment('no-fallback'))).body.properties;
  assert.equal(store.resources.size, 0);
  assert.equal(noFallback.onErrorDeployment, undefined);
  web.apiVersion = '2023-09-01';
  assert.equal((await put('stable')).status, 201);
  const unsupported = await put('candidate', { ...recovery, template: { resources: [] } });
  assert.equal(unsupported.status, 501);
  assert.match(unsupported.body.error.message, /this deployment/);

  web.apiVersion = '1900-01-01';
  const plain = await put('plain');
  assert.equal(plain.status, 201);
  const failure = (await request('GET', deployment('plain'))).body.properties.error;
  assert.equal(failure.details[0].code, 'NoRegisteredProviderFound');
  assert.deepEqual(noFallback.error, failure);
  assert.equal((await put('candidate', recovery)).status, 201);
  assert.deepEqual((await request('GET', deployment('candidate'))).body.properties.error, failure);
});

test('a refused recovery names the unsupported part, and spacing in an output does not matter', () => {
  const limit = (changes, option = { type: 'LastSuccessful' }, target = scope) =>
    recoveryLimit(target, { ...input('web'), onErrorDeployment: option, ...changes });
  const outputs = value => ({ template: { ...input('web').template, outputs: { state: { type: 'string', value } } } });
  const id = "resourceId('Microsoft.Network/networkSecurityGroups','web')";
  assert.equal(limit({}), null);
  assert.equal(limit(outputs(`[reference(${id},'2023-09-01').provisioningState]`)), null);
  assert.equal(limit(outputs(`[ reference ( ${id.replace('(', ' ( ')} , '2023-09-01' ) . provisioningState ]`)), null);
  assert.doesNotMatch(limit(outputs('[parameters(\'my-own-value\')]')), /my-own-value/);
  for (const [expected, reason] of [
    [/an output .*'2023-09-01'/, limit(outputs(`[reference(${id}).provisioningState]`))],
    [/mode/, limit({ mode: 'Complete' })],
    [/linked/, limit({ templateLink: { uri: 'https://example.com' } })],
    [/parameters, variables/, limit({ parameters: { name: { value: 'web' } } })],
    [/network security groups/, limit({ template: { resources: [] } })],
    [/onErrorDeployment/, limit({}, { type: 'LastSuccessful', deploymentName: 'stable' })],
    [/resource group/, limit({}, undefined, { ...scope, resourceGroupName: null })],
  ]) assert.match(reason, expected);
});
