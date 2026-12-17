import { readdir, readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { createReplayTransport, operationPath } from './arm-replay-transport.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const root = new URL('../../../fixtures/azure-captures/', import.meta.url);
const subscription = '00000000-0000-0000-0000-000000000000';
const expand = value => value.replaceAll('<subscription-id>', subscription).replaceAll('{natGatewaysName}', 'sample-nat');
const normalize = value => typeof value === 'string' ? value.toLowerCase() : value;
const region = value => normalize(value)?.replaceAll(' ', '');
const shape = value => value == null ? 'empty' : value.id ? 'resource' : value.operation ? 'operation' : Object.keys(value).length === 0 ? 'empty object' : 'other';

export async function acceptedWrites() {
  const fixtures = [];
  for (const name of (await readdir(root)).filter(n => n.endsWith('.json')).sort()) {
    const item = JSON.parse(await readFile(new URL(name, root), 'utf8'));
    if (item.request.method === 'PUT' && item.response.status >= 200 && item.response.status < 300) fixtures.push(item);
  }
  return fixtures;
}

export async function replayWrite(item) {
  const path = expand(item.request.path);
  assert.doesNotMatch(path, /[{}]/, 'unresolved resource name');
  const group = path.match(/\/resourceGroups\/([^/]+)\//i)?.[1];
  assert.ok(group, item.id);
  const location = item.location ?? 'eastus';
  const payload = JSON.stringify(item.request.body).replaceAll('{location}', location)
    .replaceAll('{tenantId}', subscription).replaceAll('<redacted>', 'Synthetic-test-0nly');
  const store = new ResourceStore();
  store.putResourceGroup(subscription, group, { location });
  const send = createReplayTransport({ store });
  const response = await send('PUT', path, JSON.parse(payload));
  const local = response.body;
  const remote = item.response.body;
  const observed = { status: response.status, shape: shape(local) };
  const expected = { status: item.response.status, shape: shape(remote) };
  if (remote?.id) {
    expected.id = normalize(expand(remote.id));
    expected.name = normalize(expand(remote.name));
    expected.type = normalize(remote.type);
    expected.region = region(remote.location);
    observed.id = normalize(local?.id);
    observed.name = normalize(local?.name);
    observed.type = normalize(local?.type);
    observed.region = region(local?.location);
  }
  for (const header of ['location', 'azure-asyncoperation']) {
    if (item.response.headers?.[header]) {
      expected[header] = true;
      observed[header] = Boolean(response.headers[header]);
    }
  }
  if (remote?.properties?.provisioningState) {
    expected.state = remote.properties.provisioningState;
    observed.state = local?.properties?.provisioningState;
  }
  if (remote?.operation) {
    expected.operation = remote.operation;
    observed.operation = local?.operation;
    expected.validStart = true;
    observed.validStart = Number.isFinite(Date.parse(local?.startTime));
  }
  const operation = response.headers['azure-asyncoperation'];
  if (operation) {
    const poll = await send('GET', operationPath(operation));
    assert.equal(poll.status, 200);
    assert.equal(poll.body.status, item.asyncOperation?.finalState ?? 'Succeeded');
  }
  const final = await send('GET', path);
  assert.equal(final.status, 200);
  const resource = final.body;
  assert.equal(normalize(resource.id), normalize(path.split('?')[0]));
  assert.equal(normalize(resource.type), normalize(item.resourceType));
  assert.equal(resource.properties.provisioningState, 'Succeeded');
  if (item.resourceType.toLowerCase() === 'microsoft.eventhub/namespaces') {
    assert.equal(resource.properties.status, 'Active');
  }
  const differences = Object.keys(expected).filter(k => expected[k] !== observed[k]);
  return { id: item.id, expected, observed, differences, polled: Boolean(operation), finalGet: final.status };
}
