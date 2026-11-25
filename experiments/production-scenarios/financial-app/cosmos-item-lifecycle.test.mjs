import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCosmosItemLifecycle } from '../../../packages/azure-data-plane/src/cosmos-item-lifecycle.mjs';

const account = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/pilot/providers/Microsoft.DocumentDB/databaseAccounts/audit';
const container = `${account}/sqlDatabases/research/containers/audits`;
for (const scope of [container, `${account}/sqlDatabases/research`, account]) {
  test(`lifecycle prevents old queued writes after deletion of ${scope.split('/').at(-2)}`, async () => {
    const rows = []; let release;
    const gate = new Promise(resolve => { release = resolve; });
    const lifecycle = createCosmosItemLifecycle({ itemStore: { async deleteContainer() { rows.length = 0; } } });
    const old = lifecycle.registerContainer(container);
    assert.equal(lifecycle.registerContainer(container), old);
    const writing = lifecycle.run(container, old, async () => { await gate; rows.push('old'); });
    await new Promise(resolve => setImmediate(resolve));
    const queued = lifecycle.run(container, old, () => { rows.push('stale'); });
    const rejected = assert.rejects(queued, /lifetime changed/);
    const deleting = lifecycle.invalidateResource(scope);
    assert.throws(() => lifecycle.capture(container), /unavailable/);
    const fresh = lifecycle.registerContainer(container);
    const replacement = lifecycle.run(container, fresh, () => { assert.deepEqual(rows, []); rows.push('new'); });
    release();
    await Promise.all([writing, rejected, deleting, replacement]);
    assert.deepEqual(rows, ['new']);
    assert.throws(() => lifecycle.run(container, old, () => {}), /lifetime changed/);
  });
}
test('failed cleanup blocks recreation until a successful cleanup retry', async () => {
  let unavailable = true;
  const lifecycle = createCosmosItemLifecycle({ itemStore: { async deleteContainer() {
    if (unavailable) throw Error('database unavailable');
  } } });
  lifecycle.registerContainer(container);
  await assert.rejects(lifecycle.invalidateResource(container), /unavailable/);
  const fresh = lifecycle.registerContainer(container);
  await assert.rejects(lifecycle.run(container, fresh, () => assert.fail('Write reached failed cleanup')));
  unavailable = false;
  await lifecycle.invalidateResource(container);
  const retried = lifecycle.registerContainer(container);
  assert.equal(await lifecycle.run(container, retried, () => 'ready'), 'ready');
});

test('a failed item operation does not poison later operations in the same lifetime', async () => {
  const lifecycle = createCosmosItemLifecycle({ itemStore: { async deleteContainer() {} } });
  const current = lifecycle.registerContainer(container);
  await assert.rejects(lifecycle.run(container, current, () => { throw Error('temporary storage failure'); }));
  assert.equal(await lifecycle.run(container, current, () => 'recovered'), 'recovered');
});
