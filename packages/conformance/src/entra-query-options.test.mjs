import assert from 'node:assert/strict';
import { test } from 'node:test';
import { entraFixture } from './entra-fixture.mjs';

test('Graph validates collection options after authentication and before granting reads', async t => {
  const f = await entraFixture(t);
  const worker = await f.confidentialApp('unprivileged');
  const denied = await f.appToken(worker.app.appId, worker.secret);
  const admin = await f.adminToken();
  for (const collection of ['users', 'groups', 'servicePrincipals', 'applications']) {
    const get = (token, query) => f.call(token, 'GET', `/${collection}?${query}`);
    assert.equal((await get(null, '$top=-1')).status, 401);
    for (const [query, code] of [
      ['$top=0', 'Request_UnsupportedQuery'], ['$top=1000', 'Request_UnsupportedQuery'],
      ['$top=-1', 'BadRequest'], ['$top=1.5', 'BadRequest'], ['$top=abc', 'BadRequest'],
      ['$select=id!', 'BadRequest'], ['$count=bogus', 'BadRequest'], ['$skip=1', 'Request_BadRequest'],
    ]) {
      for (const token of [denied, admin]) {
        const result = await get(token, query);
        assert.deepEqual([result.status, result.body.error?.code], [400, code], collection + query);
        assert.equal(result.body.value, undefined);
      }
    }
    for (const query of ['$top=1', '$top=999', '$count=false']) {
      assert.equal((await get(denied, query)).status, 403);
      assert.equal((await get(admin, query)).status, 200);
    }
  }
});
