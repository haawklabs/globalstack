import { readdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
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
  const server = createArmServer({ store, persist: false });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + server.address().port + path;
    const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
    const response = await fetch(url, { method: 'PUT', body: payload, headers, redirect: 'error' });
    const text = await response.text();
    const local = text ? JSON.parse(text) : null;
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
        observed[header] = Boolean(response.headers.get(header));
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
    const operation = response.headers.get('azure-asyncoperation');
    if (operation) {
      const pollUrl = new URL(operation, url);
      assert.equal(pollUrl.origin, new URL(url).origin);
      const poll = await fetch(pollUrl, { headers, redirect: 'error' });
      assert.equal(poll.status, 200);
      assert.equal((await poll.json()).status, item.asyncOperation?.finalState ?? 'Succeeded');
    }
    const final = await fetch(url, { headers, redirect: 'error' });
    assert.equal(final.status, 200);
    const resource = await final.json();
    assert.equal(normalize(resource.id), normalize(path.split('?')[0]));
    assert.equal(normalize(resource.type), normalize(item.resourceType));
    assert.equal(resource.properties.provisioningState, 'Succeeded');
    if (item.resourceType.toLowerCase() === 'microsoft.eventhub/namespaces') {
      assert.equal(resource.properties.status, 'Active');
    }
    const differences = Object.keys(expected).filter(k => expected[k] !== observed[k]);
    return { id: item.id, expected, observed, differences, polled: Boolean(operation), finalGet: final.status };
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}
