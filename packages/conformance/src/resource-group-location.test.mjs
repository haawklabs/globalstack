import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

test('resource group location is canonical and rejected writes leave tags intact', async t => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/subscriptions/${store.subscriptionId}/resourceGroups/rg-check?api-version=2022-09-01`;
  const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
  const request = async (method, body) => {
    const response = await fetch(url, {
      method, body: JSON.stringify(body),
      headers,
    });
    return [response.status, await response.json()];
  };
  assert.equal((await request('PUT', {}))[0], 400);
  assert.equal((await request('GET'))[0], 404);
  const [created, group] = await request('PUT', { location: 'West US 2' });
  assert.equal(created, 201);
  assert.equal(group.location, 'westus2');
  assert.equal((await request('PUT', { location: 'westus2' }))[0], 200);
  const saved = await request('PATCH', { tags: { stage: 'original' } });
  assert.equal(saved[0], 200);
  assert.equal(saved[1].tags.stage, 'original');
  for (const [location, status, code] of [
    ['eastus', 409, 'InvalidResourceGroupLocation'],
    [undefined, 400, 'LocationRequired'],
    ['west_us', 400, 'InvalidResourceLocation'],
  ]) {
    const [actual, error] = await request('PUT', { location, tags: { stage: 'changed' } });
    assert.equal(actual, status);
    assert.equal(error.error.code, code);
    assert.deepEqual(await request('GET'), saved);
  }
  for (const [method, path] of [
    ['DELETE', 'rg-check'], ['PUT', 'rg-check'], ['PATCH', 'rg-check'],
    ['GET', 'rg-check'], ['HEAD', 'rg-check'], ['GET', '.'], ['PUT', 'rg-new'], ['PUT', 'rg-new?api-version='],
  ]) {
    const body = ['PUT', 'PATCH'].includes(method) ? JSON.stringify({ location: 'westus2', tags: { stage: 'changed' } }) : undefined;
    const response = await fetch(new URL(path, url), { method, headers, body });
    assert.equal(response.status, 400, method);
    if (method !== 'HEAD') assert.equal((await response.json()).error.code, 'MissingApiVersionParameter');
    assert.deepEqual(await request('GET'), saved);
  }
  assert.equal((await fetch(new URL('rg-new?api-version=2022-09-01', url), { headers })).status, 404);
  const deleted = await fetch(url, { method: 'DELETE', headers });
  assert.equal(deleted.status, 202);
  const receipt = new URL(deleted.headers.get('location'));
  assert.equal(receipt.origin, new URL(url).origin);
  assert.equal((await request('GET'))[0], 404);
  assert.equal((await request('DELETE'))[0], 404);
  assert.equal((await request('PUT', { location: 'eastus' }))[0], 201);
  assert.equal((await fetch(receipt, { headers })).status, 204);
  const [, recreated] = await request('GET');
  assert.equal(recreated.location, 'eastus');
  assert.deepEqual(recreated.tags, {});
});

test('by-ID paths retain the subscription and the 2025 group delete poll completes with 200', async t => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const path = `/subscriptions/${store.subscriptionId}/resourceGroups/rg-sdk?api-version=2025-04-01`;
  const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
  const created = await fetch(origin + '/' + path, { method: 'PUT', headers, body: JSON.stringify({ location: 'eastus' }) });
  assert.equal(created.status, 201);
  const deleted = await fetch(origin + path, { method: 'DELETE', headers });
  assert.equal(deleted.status, 202);
  const receipt = new URL(deleted.headers.get('location'));
  assert.equal(receipt.origin, origin);
  assert.equal((await fetch(receipt, { headers })).status, 200);
  assert.equal((await fetch(origin + path, { headers })).status, 404);
});
