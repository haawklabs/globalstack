import assert from 'node:assert/strict';
import { test } from 'node:test';
import { entraFixture } from './entra-fixture.mjs';

const absent = '99999999-9999-4999-8999-999999999999';

test('Graph checks read access before resolving directory objects', async t => {
  const f = await entraFixture(t);
  const worker = await f.confidentialApp('reader');
  const denied = await f.appToken(worker.app.appId, worker.secret);
  const user = (await f.admin('GET', '/users')).value[0];
  const group = await f.admin('POST', '/groups', {
    displayName: 'Reviewers', mailEnabled: false, mailNickname: 'reviewers', securityEnabled: true,
  });
  for (const [collection, id, relation] of [
    ['users', user.id, 'memberOf'], ['groups', group.id, 'members'],
    ['applications', worker.app.id, 'owners'], ['servicePrincipals', worker.sp.id, 'appRoleAssignments'],
  ]) {
    for (const key of [id, absent]) {
      for (const suffix of ['', '/' + relation]) {
        const result = await f.call(denied, 'GET', `/${collection}/${key}${suffix}`);
        assert.deepEqual([result.status, result.body.error.code], [403, 'Authorization_RequestDenied']);
      }
    }
    const missing = await f.call(await f.adminToken(), 'GET', `/${collection}/${absent}`);
    assert.deepEqual([missing.status, missing.body.error.code], [404, 'Request_ResourceNotFound']);
  }
  for (const collection of ['groups', 'applications', 'servicePrincipals']) {
    const result = await f.call(denied, 'GET', `/${collection}/not-a-guid`);
    assert.deepEqual([result.status, result.body.error.code], [400, 'Request_BadRequest']);
  }
});
