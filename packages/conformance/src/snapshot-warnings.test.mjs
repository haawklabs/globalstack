import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseState } from '../../core/src/state-format.mjs';
import { createGrader, graderSettings } from '../../../apps/emulator/grader.mjs';

test('each restore reports capture losses until a clean snapshot replaces the old one', async t => {
  const token = 'x'.repeat(32);
  let restoreWarnings = [];
  let warnings = ['skipped state'];
  const { server } = createGrader({
    settings: graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token }),
    reset: { notReset: () => [] },
    snapshots: {
      captured: () => ['metric-history'],
      notCaptured: () => [],
      capture: () => ({ data: Buffer.alloc(1), resources: 0, warnings }),
      restore: async () => ({ warnings: restoreWarnings }),
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  async function request(method) {
    const path = '/grader/v1/snapshots/seed' + (method === 'POST' ? '/restore' : '');
    const response = await fetch('http://127.0.0.1:' + server.address().port + path, {
      method, headers: { authorization: 'Bearer ' + token },
    });
    assert.ok(response.ok, String(response.status));
    const receipt = await response.json();
    if (method === 'POST') {
      assert.equal(receipt.complete, receipt.warnings.length === 0);
      assert.deepEqual(receipt.captured, receipt.complete ? ['metric-history'] : []);
    }
    return receipt.warnings;
  }
  assert.deepEqual(await request('PUT'), warnings);
  warnings = [];
  assert.deepEqual(await request('POST'), ['skipped state']);
  restoreWarnings = ['restore warning'];
  for (let i = 0; i < 2; i++) assert.deepEqual(await request('POST'), ['skipped state', 'restore warning']);
  assert.deepEqual(await request('PUT'), []);
  assert.deepEqual(await request('POST'), ['restore warning']);
  restoreWarnings = [];
  assert.deepEqual(await request('POST'), []);
});

test('a snapshot that cannot be read is refused without a reset', async t => {
  const token = 'x'.repeat(32);
  const { server } = createGrader({
    settings: graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token }),
    reset: { notReset: () => [] },
    snapshots: {
      notCaptured: () => [],
      capture: () => ({ data: Buffer.alloc(1), resources: 1 }),
      restore: async () => parseState({ format: 'globalstack-state', version: 1, resources: [{ key: 'broken', value: { type: 7 } }] }),
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const call = (method, path) => fetch(`http://127.0.0.1:${server.address().port}/grader/v1/${path}`, { method, headers: { authorization: 'Bearer ' + token } });
  const { chainId } = await (await call('GET', 'summary')).json();
  assert.equal((await call('PUT', 'snapshots/seed')).status, 201);
  const refused = await call('POST', 'snapshots/seed/restore'), { error } = await refused.json();
  assert.deepEqual([refused.status, error.code], [409, 'InvalidSnapshot']);
  assert.match(error.message, /nothing was changed\. .*invalid entry 'broken'/);
  assert.equal((await (await call('GET', 'summary')).json()).chainId, chainId);
});
