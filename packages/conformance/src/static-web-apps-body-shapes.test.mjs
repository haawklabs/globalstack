import assert from 'node:assert/strict';
import { test } from 'node:test';
import { group, startEnvironment } from './static-web-apps-support.mjs';

test('static site routes answer a request body that is not an object with 400', async t => {
  const { armCall } = await startEnvironment(t);
  const id = `${group}/providers/Microsoft.Web/staticSites/shapes`;
  const rejected = async (method, path, body) => {
    const result = await armCall(method, path, body);
    assert.equal(result.status, 400, `${method} ${path} ${JSON.stringify(body)}`);
    assert.equal(result.body.error.code, 'InvalidRequestContent', `${method} ${path} ${JSON.stringify(body)}`);
  };
  for (const body of [null, [], 'text', 5, true]) await rejected('PUT', id, body);
  assert.equal((await armCall('GET', id)).status, 404);
  const site = (await armCall('PUT', id, { location: 'eastus2', sku: { name: 'Standard' } }, 200)).body;

  await rejected('PATCH', id, null);
  await rejected('PUT', `${id}/config/appsettings`, null);
  await rejected('PUT', `${id}/customDomains/www.example.com`, null);
  await rejected('PUT', `${id}/linkedBackends/backend`, null);
  await rejected('POST', `${id}/createUserInvitation`, null);

  const invite = { properties: { domain: site.properties.defaultHostname, provider: 'github', userDetails: 'octocat', roles: 'editor' } };
  await armCall('POST', `${id}/createUserInvitation`, invite, 200);
  const [user] = (await armCall('POST', `${id}/authproviders/all/listUsers`, undefined, 200)).body.value;
  await rejected('PATCH', `${id}/authproviders/github/users/${user.name}`, null);
  const after = (await armCall('POST', `${id}/authproviders/all/listUsers`, undefined, 200)).body.value;
  assert.equal(after[0].properties.roles, user.properties.roles);
  assert.equal((await armCall('PUT', `${id}/config/appsettings`, { properties: { API: 'local' } })).status, 200);
});
