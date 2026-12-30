import { createReplayTransport } from './arm-replay-transport.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { validateWebPlan } from '../../azure-control-plane/src/web-plan-validation.mjs';

const subscription = '00000000-0000-0000-0000-000000000000';
const group = 'async-plans';
const body = value => ({ location: 'westus2', kind: 'linux', sku: { name: 'P0v3', tier: 'PremiumV3', capacity: 1 },
  properties: { reserved: true, maximumElasticWorkerCount: 1, asyncScalingEnabled: value } });

test('async scaling metadata accepts only booleans without enabling unsupported plan shapes', () => {
  for (const value of [undefined, true, false]) assert.equal(validateWebPlan(body(value)), null);
  for (const value of ['true', 1, null, {}]) assert.equal(validateWebPlan(body(value)).status, 501);
  const changed = body(true); changed.properties.zoneRedundant = true;
  assert.equal(validateWebPlan(changed).status, 501);
});

test('ARM create update and read preserve async scaling metadata without a compute-capacity claim', async t => {
  const store = new ResourceStore(); store.putResourceGroup(subscription, group, { location: 'westus2' });
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const path = `/subscriptions/${subscription}/resourceGroups/${group}/providers/Microsoft.Web/serverfarms/worker?api-version=2024-11-01`;
  const origin = `http://127.0.0.1:${server.address().port}`;
  const send = async (method, supplied) => {
    const response = await fetch(origin + path, { method,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(supplied ? { body: JSON.stringify(supplied) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  for (const value of [true, false]) {
    const created = await send('PUT', body(value));
    assert.ok([200, 201, 202].includes(created.status));
    let observed;
    for (let i = 0; i < 8; i++) { observed = await send('GET'); if (observed.body.properties.provisioningState === 'Succeeded') break; }
    assert.equal(observed.status, 200); assert.equal(observed.body.properties.asyncScalingEnabled, value);
    assert.equal(observed.body.sku.capacity, 1);
  }
});

test('asynchronous scaling rejects implicit and explicit elastic scaling without inventing an Azure error envelope', () => {
  const implicit = body(true); implicit.kind = 'elastic'; implicit.sku = { name: 'EP1', tier: 'ElasticPremium', capacity: 1 };
  const explicit = body(true); explicit.properties.elasticScaleEnabled = true;
  for (const supplied of [implicit, explicit]) {
    const result = validateWebPlan(supplied);
    assert.equal(result.status, 501);
    assert.equal(result.body.error.code, 'GlobalStackUnsupportedAsyncElasticScaling');
  }
  for (const value of [undefined, false]) {
    implicit.properties.asyncScalingEnabled = value;
    assert.equal(validateWebPlan(implicit), null);
  }
});

test('Linux consumption plans retain false scaling flags', async () => {
  const call = createReplayTransport(), base = `/subscriptions/${subscription}/resourceGroups/${group}`;
  const location = 'northeurope';
  await call('PUT', base + '?api-version=2022-09-01', { location });
  for (const [name, tier] of [['Y1', 'Dynamic'], ['FC1', 'FlexConsumption']]) {
    const path = `${base}/providers/Microsoft.Web/serverFarms/${name}?api-version=2024-11-01`;
    const properties = { elasticScaleEnabled: false, hyperV: false, perSiteScaling: false, reserved: true, zoneRedundant: false };
    const put = flags => call('PUT', path, { location, properties: flags, sku: { name }, tags: null });
    assert.ok((await put(properties)).status < 300);
    assert.equal((await put({ ...properties, hyperV: true })).status, 501);
    const saved = (await call('GET', path)).body;
    assert.equal(saved.sku.tier, tier);
    assert.equal(saved.kind, name === 'Y1' ? 'functionapp' : 'linux');
    for (const [key, value] of Object.entries(properties)) assert.equal(saved.properties[key], value);
  }
});
