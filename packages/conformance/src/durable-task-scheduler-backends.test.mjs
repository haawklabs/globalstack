import test from 'node:test';
import assert from 'node:assert/strict';
import * as scheduler from '../../azure-data-plane/src/durable-task-scheduler.mjs';

function fixture() {
  const store = { resources: new Map() };
  const starts = [], stops = [];
  const add = (id, type) => { store.resources.set(id, { id, type }); return id; };
  const first = add('/schedulers/first', 'Microsoft.DurableTask/schedulers');
  const second = add('/schedulers/second', 'Microsoft.DurableTask/schedulers');
  const hub = (id, name) => add(`${id}/taskhubs/${name}`, 'Microsoft.DurableTask/schedulers/taskHubs');
  const alpha = hub(first, 'alpha');
  hub(second, 'alpha');
  const app = name => add(`/sites/${name}`, 'Microsoft.Web/sites');
  const manager = scheduler.createDurableTaskSchedulerBackends({ store, start: async ({ taskHubs }) => {
    const engine = { taskHubs, dispose: async () => stops.push(engine) };
    starts.push(engine);
    return engine;
  } });
  const acquire = (appId, schedulerId = first, taskHub = 'alpha') => manager.acquire({ appId, schedulerId, taskHub });
  return { store, starts, stops, first, second, alpha, hub, app, manager, acquire };
}

test('concurrent apps and worker replacements share an engine, with independent schedulers and hubs', async () => {
  const f = fixture();
  const one = f.app('one'), two = f.app('two');
  const [a, b] = await Promise.all([f.acquire(one), f.acquire(two, f.first.toUpperCase(), 'ALPHA')]);
  assert.equal(a, b);
  assert.equal(await f.acquire(one), a);
  const other = await f.acquire(f.app('other'), f.second);
  f.hub(f.first, 'beta');
  const beta = await f.acquire(f.app('beta'), f.first, 'beta');
  assert.deepEqual(f.starts, [a, other, beta]);
  assert.deepEqual(beta.taskHubs, ['beta']);
  assert.equal(await f.acquire(one), a);
  f.store.resources.delete(one);
  await f.manager.remove(one);
  assert.deepEqual(f.stops, []);
  f.store.resources.delete(two);
  await f.manager.remove(two);
  assert.deepEqual(f.stops, [a]);
  await f.manager.dispose();
  assert.deepEqual(f.stops, [a, other, beta]);
});

test('deleting a hub or scheduler retires only its engines', async () => {
  const f = fixture();
  const one = f.app('one'), two = f.app('two');
  const a = await f.acquire(one), b = await f.acquire(two, f.second);
  f.store.resources.delete(f.alpha);
  await f.manager.remove(f.alpha);
  await assert.rejects(f.acquire(one), /deployed task hub/);
  assert.deepEqual(f.stops, [a]);
  f.store.resources.delete(f.second);
  await f.manager.remove(f.second);
  assert.deepEqual(f.stops, [a, b]);
  await f.manager.dispose();
});

test('an engine start can be retried and shutdown waits for in-flight cleanup', async () => {
  const f = fixture();
  const appId = f.app('one');
  let attempts = 0, stopped = 0, partial = 0;
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const manager = scheduler.createDurableTaskSchedulerBackends({ store: f.store, start: async () => {
    if (++attempts === 1) throw Object.assign(new Error('start failed'), { cleanup: async () => partial++ });
    started.resolve();
    return pending.promise;
  } });
  const input = { appId, schedulerId: f.first, taskHub: 'alpha' };
  await assert.rejects(manager.acquire(input), /start failed/);
  const acquire = assert.rejects(manager.acquire(input), /no longer available/);
  await started.promise;
  const shutdown = manager.dispose();
  pending.resolve({ dispose: async () => stopped++ });
  await Promise.all([acquire, shutdown]);
  assert.equal(attempts, 2);
  assert.equal(stopped, 1);
  assert.equal(partial, 1);
  await assert.rejects(manager.acquire(input), /no longer available/);
});

test('the authorizer checks the current hub and role with a signed workload token', async () => {
  const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
  const sub = '00000000-0000-0000-0000-000000000000', oid = '22222222-2222-4222-8222-222222222222';
  const schedulerId = `/subscriptions/${sub}/resourceGroups/agents/providers/Microsoft.DurableTask/schedulers/tickets`;
  const hub = `${schedulerId}/taskHubs/alpha`.toLowerCase();
  const store = { resources: new Map([[schedulerId.toLowerCase(), { type: 'Microsoft.DurableTask/schedulers' }],
    [hub, { type: 'Microsoft.DurableTask/schedulers/taskHubs' }]]) };
  const issuer = 'https://identity.globalstack.test/', { privateKey, publicKey } = await generateKeyPair('RS256');
  const key = { ...await exportJWK(publicKey), alg: 'RS256', use: 'sig', kid: 'mi' };
  const check = scheduler.createDurableTaskSchedulerAuthorizer({ store, trusts: [{ issuer, tenantId: sub, subscriptionIds: [sub], jwks: { keys: [key] } }] });
  const token = await new SignJWT({ oid, tid: sub, idtyp: 'app' }).setIssuer(issuer).setAudience('https://durabletask.io')
    .setIssuedAt().setNotBefore('0s').setExpirationTime('5m').setProtectedHeader({ alg: 'RS256', kid: 'mi' }).sign(privateKey);
  const call = async () => (await check({ schedulerId, taskHub: 'alpha', method: '/TaskHubSidecarService/StartInstance', authorization: `Bearer ${token}` })).status;
  assert.equal(await call(), 'forbidden');
  const id = `${hub}/providers/microsoft.authorization/roleassignments/role`;
  store.resources.set(id, { id, type: 'Microsoft.Authorization/roleAssignments', properties: { scope: hub, principalId: oid,
    roleDefinitionId: `/subscriptions/${sub}/providers/Microsoft.Authorization/roleDefinitions/${scheduler.durableTaskDataContributorRole}` } });
  assert.equal(await call(), 'ok');
  store.resources.delete(id);
  assert.equal(await call(), 'forbidden');
  store.resources.delete(hub);
  assert.equal(await call(), 'not-found');
});

test('failed worker attempts undo only scheduler registrations they added', async () => {
  const f = fixture();
  const appId = f.app('one');
  const original = await f.acquire(appId);
  const rollback = [];
  const acquire = schedulerId => f.manager.acquire({ appId, schedulerId, taskHub: 'alpha',
    onRegister: undo => rollback.push(undo) });
  assert.equal(await acquire(f.first), original);
  const replacement = await acquire(f.second);
  await Promise.all(rollback.map(undo => undo()));
  assert.deepEqual(f.stops, [replacement]);
  assert.equal(await f.acquire(appId), original);
  await f.manager.dispose();
});
