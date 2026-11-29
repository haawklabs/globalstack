import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { createImdsServer } from '../../azure-data-plane/src/imds-server.mjs';
import { createManagedIdentityService } from '../../azure-data-plane/src/managed-identity-service.mjs';
import { computeFixture, group, scaleSetBody, sub, vmBody } from './compute-fixture.mjs';

const userId = `${group}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/app-identity`;

async function imdsFixture(t, { callerFor = () => null } = {}) {
  const f = await computeFixture(t);
  const user = await f.ok('PUT', userId, { location: 'westus2' }, '2023-01-31');
  await f.nic('nic1');
  await f.nic('nic2');
  const vm = await f.ok('PUT', f.vm('vm1'), { ...vmBody({ identity: { type: 'SystemAssigned, UserAssigned', userAssignedIdentities: { [userId]: {} } } }), tags: { env: 'dev', team: 'core' } });
  await f.ok('PUT', f.vm('plain'), vmBody({ nic: 'nic2' }));
  await f.ok('PUT', f.vmss('web'), scaleSetBody({ capacity: 1, identity: { type: 'SystemAssigned' } }));
  const identity = await createManagedIdentityService({ store: f.store, tenantId: sub, subscriptionIds: [sub],
    audiences: ['https://management.azure.com/', 'https://storage.azure.com'] });
  t.after(() => identity.dispose());
  const server = createImdsServer({ compute: f.compute, identity, callerFor });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  async function imds(path, { caller = vm.body.id, metadata = 'true', headers = {} } = {}) {
    const response = await fetch(`${endpoint}${path}`, { headers: { ...(metadata !== null ? { Metadata: metadata } : {}),
      ...(caller ? { 'x-globalstack-imds-caller': caller } : {}), ...headers } });
    const text = await response.text();
    let body = text;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, type: response.headers.get('content-type'), body };
  }
  return { ...f, identity, imds, vm: vm.body, user: user.body };
}

test('IMDS requires the Metadata header and a valid api-version, as Azure does', async t => {
  const f = await imdsFixture(t);
  const instance = '/metadata/instance?api-version=2021-02-01';
  const token = '/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://management.azure.com/';
  for (const metadata of [null, 'false']) {
    const missing = await f.imds(instance, { metadata });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, 'Bad request. Required metadata header not specified');
    const tokenMissing = await f.imds(token, { metadata });
    assert.equal(tokenMissing.status, 400);
    assert.deepEqual(tokenMissing.body, { error: 'invalid_request', error_description: 'Required metadata header not specified' });
  }
  assert.equal((await f.imds(instance, { metadata: 'True' })).status, 200);
  const noVersion = await f.imds('/metadata/instance');
  assert.equal(noVersion.status, 400);
  assert.match(noVersion.body.error, /api-version was not specified/);
  assert.ok(Array.isArray(noVersion.body['newest-versions']));
  assert.match((await f.imds('/metadata/instance?api-version=2099-01-01')).body.error, /api-version is invalid/);
  assert.equal((await f.imds('/metadata/identity/oauth2/token?resource=https://management.azure.com/')).body.error_description, "Required query variable 'api-version' is missing");
  assert.equal((await f.imds(instance, { headers: { 'x-forwarded-for': '10.0.0.9' } })).status, 400);
  assert.equal((await f.imds(instance, { caller: null })).status, 404);
  assert.equal((await f.imds('/metadata/attested/document?api-version=2021-02-01')).status, 404);
  assert.ok((await f.imds('/metadata/versions', { metadata: null })).body.apiVersions.includes('2021-02-01'));
});

test('IMDS describes the calling VM, its network and scale set instances', async t => {
  const f = await imdsFixture(t);
  const document = (await f.imds('/metadata/instance?api-version=2021-02-01')).body;
  assert.equal(document.compute.name, 'vm1');
  assert.equal(document.compute.vmId, f.vm.properties.vmId);
  assert.equal(document.compute.resourceId, f.vm.id);
  assert.equal(document.compute.subscriptionId, sub);
  assert.equal(document.compute.resourceGroupName, 'compute-tests');
  assert.equal(document.compute.location, 'westus2');
  assert.equal(document.compute.vmSize, 'Standard_B2s');
  assert.equal(document.compute.osType, 'Linux');
  assert.equal(document.compute.offer, '0001-com-ubuntu-server-jammy');
  assert.equal(document.compute.tags, 'env:dev;team:core');
  assert.deepEqual(document.compute.tagsList, [{ name: 'env', value: 'dev' }, { name: 'team', value: 'core' }]);
  assert.equal(document.compute.osProfile.adminUsername, 'azureuser');
  assert.equal(document.compute.customData, '');
  const [nic] = document.network.interface;
  assert.deepEqual(nic.ipv4.ipAddress, [{ privateIpAddress: '10.0.0.4', publicIpAddress: '' }]);
  assert.deepEqual(nic.ipv4.subnet, [{ address: '10.0.0.0', prefix: '24' }]);
  assert.match(nic.macAddress, /^000D3A[0-9A-F]{6}$/);

  const leaf = await f.imds('/metadata/instance/compute/vmId?api-version=2021-02-01&format=text');
  assert.equal(leaf.body, f.vm.properties.vmId);
  assert.match(leaf.type, /^text\/plain/);
  assert.equal((await f.imds('/metadata/instance/compute/vmId?api-version=2021-02-01')).status, 400, 'leaf nodes need format=text');
  assert.equal((await f.imds('/metadata/instance/network/interface/0/ipv4/ipAddress/0/privateIpAddress?api-version=2021-02-01&format=text')).body, '10.0.0.4');
  assert.equal((await f.imds('/metadata/instance/network?api-version=2021-02-01&format=text')).body, 'interface/');
  assert.equal((await f.imds('/metadata/instance/compute/missing?api-version=2021-02-01')).status, 404);

  const instance = (await f.imds('/metadata/instance?api-version=2021-02-01', { caller: `${f.vmss('web')}/virtualMachines/0` })).body;
  assert.equal(instance.compute.name, 'web_0');
  assert.equal(instance.compute.vmScaleSetName, 'web');
  assert.equal(instance.compute.osProfile.computerName, 'web000000');
  assert.equal(instance.network.interface[0].ipv4.ipAddress[0].privateIpAddress, '10.0.0.6');
});

test('IMDS issues managed identity tokens for the VM system and user-assigned identities', async t => {
  const f = await imdsFixture(t);
  const keys = createLocalJWKSet(f.identity.trust.jwks);
  const token = query => f.imds(`/metadata/identity/oauth2/token?api-version=2018-02-01&${query}`);
  const system = await token('resource=https://management.azure.com/');
  assert.equal(system.status, 200);
  assert.equal(system.body.token_type, 'Bearer');
  assert.equal(system.body.resource, 'https://management.azure.com/');
  assert.equal(typeof system.body.expires_in, 'string');
  assert.equal(typeof system.body.expires_on, 'string');
  const { payload } = await jwtVerify(system.body.access_token, keys, { issuer: f.identity.trust.issuer, audience: 'https://management.azure.com/' });
  assert.equal(payload.oid, f.vm.identity.principalId);
  assert.equal(payload.xms_mirid, f.vm.id);

  for (const query of [`client_id=${f.user.properties.clientId}`, `object_id=${f.user.properties.principalId}`, `msi_res_id=${encodeURIComponent(userId)}`]) {
    const user = await token(`resource=https://storage.azure.com&${query}`);
    assert.equal(user.status, 200, JSON.stringify(user.body));
    const claims = (await jwtVerify(user.body.access_token, keys, { audience: 'https://storage.azure.com' })).payload;
    assert.equal(claims.oid, f.user.properties.principalId);
    assert.equal(claims.xms_mirid, userId);
    assert.equal(user.body.client_id, f.user.properties.clientId);
  }

  assert.deepEqual((await token('')).body, { error: 'invalid_request', error_description: 'Required audience parameter not specified' });
  assert.equal((await token('resource=https://vault.azure.net')).body.error, 'invalid_resource');
  assert.equal((await token(`resource=https://storage.azure.com&client_id=${f.user.properties.clientId}&object_id=x`)).status, 400);
  assert.equal((await token('resource=https://storage.azure.com&client_id=00000000-0000-0000-0000-00000000dead')).body.error_description, 'Identity not found');
  const plain = await f.imds('/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://storage.azure.com', { caller: f.vm.id.replace('vm1', 'plain') });
  assert.deepEqual(plain.body, { error: 'invalid_request', error_description: 'Identity not found' });

  const scaleSet = await f.imds('/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https://storage.azure.com', { caller: `${f.vmss('web')}/virtualMachines/0` });
  assert.equal(scaleSet.status, 200);
  const scaleSetResource = await f.ok('GET', f.vmss('web'));
  assert.equal((await jwtVerify(scaleSet.body.access_token, keys)).payload.oid, scaleSetResource.body.identity.principalId);
});

test('IMDS resolves the caller from its source address through the runtime', async t => {
  let resolved;
  const f = await imdsFixture(t, { callerFor: address => { resolved = address; return `${group}/providers/Microsoft.Compute/virtualMachines/vm1`; } });
  const document = await f.imds('/metadata/instance/compute/name?api-version=2021-02-01&format=text', { caller: null });
  assert.equal(document.body, 'vm1');
  assert.match(resolved, /127\.0\.0\.1/);
});
