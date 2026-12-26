import assert from 'node:assert/strict';
import { test } from 'node:test';
import { capabilityById } from '../../core/src/azure-tier1-capabilities.mjs';
import { deploy, group, send, startEnvironment } from './static-web-apps-support.mjs';

test('static-web-apps is registered as an extended capability with honest gaps', () => {
  const capability = capabilityById('static-web-apps');
  assert.ok(capability.resourceTypes.includes('Microsoft.Web/staticSites'));
  assert.equal(capability.tier, null);
  for (const gap of ['identity providers', 'CDN', 'enterprise', 'Build is not performed']) {
    assert.ok(capability.knownGaps.some(item => item.includes(gap)), gap);
  }
});

test('Static Web Apps ARM lifecycle covers sites, settings, secrets, domains, backends and environments', async t => {
  const env = await startEnvironment(t);
  const { armCall } = env;
  const id = `${group}/providers/Microsoft.Web/staticSites/portal`;

  assert.equal((await armCall('PUT', id, { location: 'westus2', sku: { name: 'Premium' }, properties: {} }, 400)).body.error.code, 'InvalidSku');
  assert.equal((await armCall('PUT', id, { sku: { name: 'Free' }, properties: {} }, 400)).body.error.code, 'LocationRequired');
  const created = (await armCall('PUT', id, { location: 'West US 2', sku: { name: 'free', tier: 'Free' },
    properties: { repositoryToken: 'secret', buildProperties: { appLocation: '/', outputLocation: 'dist' } } }, 200)).body;
  assert.equal(created.type, 'Microsoft.Web/staticSites');
  assert.equal(created.name, 'portal');
  assert.deepEqual(created.sku, { name: 'Free', tier: 'Free' });
  assert.match(created.properties.defaultHostname, /^[a-z]+-[a-z]+-0[0-9a-f]{8}\.azurestaticapps\.net$/);
  assert.equal(created.properties.provisioningState, 'Succeeded');
  assert.equal(created.properties.stagingEnvironmentPolicy, 'Enabled');
  assert.equal(created.properties.repositoryToken, undefined);
  assert.deepEqual(created.properties.buildProperties, { appLocation: '/', outputLocation: 'dist' });

  const again = (await armCall('PUT', id, { location: 'West US 2', sku: { name: 'Free' }, tags: { team: 'web' }, properties: {} }, 200)).body;
  assert.equal(again.properties.defaultHostname, created.properties.defaultHostname, 'hostname is stable across updates');
  const read = (await armCall('GET', id, undefined, 200)).body;
  assert.deepEqual([read.tags, read.properties.privateEndpointConnections], [{ team: 'web' }, []]);
  assert.deepEqual((await armCall('GET', `${group}/providers/Microsoft.Web/staticSites`, undefined, 200)).body.value.map(site => site.name), ['portal']);
  assert.equal((await armCall('GET', `${group}/providers/Microsoft.Web/staticSites/missing`, undefined, 404)).body.error.code, 'ResourceNotFound');

  const secret = (await armCall('POST', `${id}/listSecrets`, undefined, 200)).body.properties.apiKey;
  assert.match(secret, /^[0-9a-f]{64}-[0-9a-f]{8}$/);
  await armCall('POST', `${id}/resetapikey`, { properties: { resetPropertyName: 'apiKey' } }, 200);
  const rotated = (await armCall('POST', `${id}/listSecrets`, undefined, 200)).body.properties.apiKey;
  assert.notEqual(rotated, secret);

  const settings = (await armCall('PUT', `${id}/config/appsettings`, { properties: { API_URL: 'https://example.test', MODE: 'a' } }, 200)).body;
  assert.equal(settings.name, 'appsettings');
  await armCall('PUT', `${id}/config/appsettings`, { properties: { MODE: 'b' } }, 200);
  assert.deepEqual((await armCall('POST', `${id}/listAppSettings`, undefined, 200)).body.properties, { MODE: 'b' });
  assert.equal((await armCall('PUT', `${id}/config/appsettings`, { properties: { BAD: 1 } }, 400)).body.error.code, 'BadRequest');

  const domain = (await armCall('PUT', `${id}/customDomains/www.contoso.test`, { properties: { validationMethod: 'dns-txt-token' } }, 200)).body;
  assert.equal(domain.properties.domainName, 'www.contoso.test');
  assert.equal(domain.properties.status, 'Ready');
  assert.match(domain.properties.validationToken, /^[0-9a-f]{32}$/);
  await armCall('PUT', `${id}/customDomains/contoso.test`, { properties: {} }, 200);
  assert.equal((await armCall('PUT', `${id}/customDomains/third.contoso.test`, { properties: {} }, 400)).body.error.message.includes('at most 2'), true);
  assert.deepEqual((await armCall('GET', `${id}/customDomains`, undefined, 200)).body.value.map(item => item.name).sort(), ['contoso.test', 'www.contoso.test']);
  assert.deepEqual((await armCall('GET', id, undefined, 200)).body.properties.customDomains.sort(), ['contoso.test', 'www.contoso.test']);
  await armCall('DELETE', `${id}/customDomains/contoso.test`, undefined, 200);
  assert.deepEqual((await armCall('GET', id, undefined, 200)).body.properties.customDomains, ['www.contoso.test']);
  assert.equal((await armCall('PUT', `${id}/customDomains/not_a_domain`, { properties: {} }, 400)).status, 400);

  const functionApp = `${group}/providers/Microsoft.Web/sites/portal-api`;
  await armCall('PUT', `${group}/providers/Microsoft.Web/serverfarms/plan`, { location: 'westus2', sku: { name: 'Y1', tier: 'Dynamic' }, properties: {} });
  await armCall('PUT', functionApp, { location: 'westus2', kind: 'functionapp', properties: { serverFarmId: `${group}/providers/Microsoft.Web/serverfarms/plan` } });
  const backendId = `${id}/linkedBackends/api`;
  assert.match((await armCall('PUT', backendId, { properties: { backendResourceId: functionApp, region: 'westus2' } }, 400)).body.error.message, /Standard/);
  const upgraded = (await armCall('PATCH', id, { sku: { name: 'Standard' } }, 200)).body;
  assert.equal(upgraded.sku.name, 'Standard');
  assert.equal(upgraded.properties.defaultHostname, created.properties.defaultHostname);
  assert.deepEqual(upgraded.tags, { team: 'web' });
  assert.equal((await armCall('PUT', backendId, { properties: { backendResourceId: `${group}/providers/Microsoft.Web/sites/none` } }, 400)).status, 400);
  const backend = (await armCall('PUT', backendId, { properties: { backendResourceId: functionApp, region: 'westus2' } }, 200)).body;
  assert.equal(backend.properties.provisioningState, 'Succeeded');
  assert.equal((await armCall('PUT', `${id}/userProvidedFunctionApps/other`, { properties: { functionAppResourceId: functionApp } }, 409)).status, 409);
  assert.deepEqual((await armCall('GET', id, undefined, 200)).body.properties.linkedBackends.map(item => item.backendResourceId), [functionApp]);
  assert.equal((await armCall('PATCH', id, { sku: { name: 'Free' } }, 400)).status, 400);
  await armCall('DELETE', backendId, undefined, 200);
  assert.deepEqual((await armCall('GET', id, undefined, 200)).body.properties.linkedBackends, []);
  const legacy = (await armCall('PUT', `${id}/userProvidedFunctionApps/api`, { properties: { functionAppResourceId: functionApp } }, 200)).body;
  assert.equal(legacy.properties.functionAppResourceId, functionApp);

  assert.equal((await armCall('GET', `${id}/builds`, undefined, 200)).body.value.length, 0);
  assert.equal((await armCall('PUT', `${id}/builds/default`, { properties: {} }, 405)).status, 405);
  assert.equal((await deploy(env, id, { 'index.html': 'production' })).status, 200);
  assert.equal((await deploy(env, id, { 'index.html': 'preview' }, { environment: '42' })).status, 200);
  const builds = (await armCall('GET', `${id}/builds`, undefined, 200)).body.value;
  assert.deepEqual(builds.map(build => build.name).sort(), ['42', 'default']);
  const preview = builds.find(build => build.name === '42');
  assert.equal(preview.type, 'Microsoft.Web/staticSites/builds');
  assert.equal(preview.properties.status, 'Ready');
  assert.equal(preview.properties.hostname, created.properties.defaultHostname.replace(/^([^.]+)\./, '$1-42.westus2.'));
  await armCall('PUT', `${id}/builds/42/config/appsettings`, { properties: { PREVIEW: 'yes' } }, 200);
  assert.deepEqual((await armCall('POST', `${id}/builds/42/listAppSettings`, undefined, 200)).body.properties, { PREVIEW: 'yes' });
  assert.equal((await armCall('DELETE', `${id}/builds/default`, undefined, 400)).status, 400);
  await armCall('DELETE', `${id}/builds/42`, undefined, 200);
  await armCall('GET', `${id}/builds/42`, undefined, 404);
  assert.equal((await send(env.swa, { host: preview.properties.hostname })).status, 404, 'deleted environments stop serving');

  await armCall('DELETE', id, undefined, 200);
  await armCall('GET', id, undefined, 404);
  await armCall('GET', `${id}/customDomains/www.contoso.test`, undefined, 404);
  assert.equal((await deploy(env, id, { 'index.html': 'x' }, { token: rotated })).status, 401, 'the token dies with the site');
  await armCall('DELETE', id, undefined, 204);
  const recreated = (await armCall('PUT', id, { location: 'westus2', sku: { name: 'Free' } }, 200)).body;
  assert.notEqual((await armCall('POST', `${id}/listSecrets`, undefined, 200)).body.properties.apiKey, rotated);
  assert.equal((await send(env.swa, { host: recreated.properties.defaultHostname })).body.includes('waiting for your content'), true);
});

test('Static Web Apps deploy through ARM templates and record invitations', async t => {
  const env = await startEnvironment(t);
  const { armCall } = env;
  const deployment = await armCall('PUT', `${group}/providers/Microsoft.Resources/deployments/site`, { properties: { mode: 'Incremental', template: {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Web/staticSites', apiVersion: '2023-12-01', name: 'docs', location: 'eastus2', sku: { name: 'Standard', tier: 'Standard' }, properties: {} }],
    outputs: { host: { type: 'string', value: "[reference(resourceId('Microsoft.Web/staticSites', 'docs'), '2023-12-01').defaultHostname]" } },
  } } });
  assert.ok([200, 201].includes(deployment.status), JSON.stringify(deployment.body));
  const id = `${group}/providers/Microsoft.Web/staticSites/docs`;
  const site = (await armCall('GET', id, undefined, 200)).body;
  assert.equal(site.sku.name, 'Standard');

  const invite = { properties: { domain: site.properties.defaultHostname, provider: 'github', userDetails: 'octocat', roles: 'admin,editor', numHoursToExpiration: 1 } };
  const invitation = (await armCall('POST', `${id}/createUserInvitation`, invite, 200)).body;
  assert.match(invitation.properties.invitationUrl, new RegExp(`^https://${site.properties.defaultHostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.auth/`));
  assert.equal((await armCall('POST', `${id}/createUserInvitation`, { properties: { ...invite.properties, domain: 'other.test' } }, 400)).status, 400);
  const users = (await armCall('POST', `${id}/authproviders/all/listUsers`, undefined, 200)).body.value;
  assert.equal(users.length, 1);
  assert.equal(users[0].properties.roles, 'anonymous,authenticated,admin,editor');
  assert.equal(users[0].properties.displayName, 'octocat');
  const updated = (await armCall('PATCH', `${id}/authproviders/github/users/${users[0].name}`, { properties: { roles: 'editor' } }, 200)).body;
  assert.equal(updated.properties.roles, 'anonymous,authenticated,editor');
  assert.equal((await armCall('POST', `${id}/authproviders/aad/listUsers`, undefined, 200)).body.value.length, 0);
  await armCall('DELETE', `${id}/authproviders/github/users/${users[0].name}`, undefined, 200);
  assert.equal((await armCall('POST', `${id}/authproviders/all/listUsers`, undefined, 200)).body.value.length, 0);
  assert.equal((await armCall('GET', `${id}/unknownChild`, undefined, 501)).body.error.code, 'GlobalStackResourceTypeNotEmulated');
});
