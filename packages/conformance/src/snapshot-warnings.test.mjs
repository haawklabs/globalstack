import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGrader, graderSettings } from '../../../apps/emulator/grader.mjs';

test('each restore reports capture losses until a clean snapshot replaces the old one', async t => {
  const token = 'x'.repeat(32);
  let warnings = ['skipped state'];
  const { server } = createGrader({
    settings: graderSettings({ GLOBALSTACK_GRADER_PORT: '0', GLOBALSTACK_GRADER_TOKEN: token }),
    reset: { notReset: () => [] },
    snapshots: {
      notCaptured: () => [],
      capture: () => ({ data: Buffer.alloc(1), resources: 0, warnings }),
      restore: async () => ({ warnings: ['restore warning'] }),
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
    return (await response.json()).warnings;
  }
  assert.deepEqual(await request('PUT'), warnings);
  warnings = [];
  for (let i = 0; i < 2; i++) assert.deepEqual(await request('POST'), ['skipped state', 'restore warning']);
  assert.deepEqual(await request('PUT'), []);
  assert.deepEqual(await request('POST'), ['restore warning']);
});
