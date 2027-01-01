import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import https from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { answersFor, listenerFor, localHost } from '../../../apps/emulator/azure-proxy.mjs';
import { createLocalCertificate, ensureLocalCertificate, issueHostCertificate, localCertificateNames, localCertificateUsable } from '../../core/src/local-certificate.mjs';
import { azureCliSetup, azureDeveloperCliSetup, azurePowerShellSetup, containerClientSetup, main, parseCli, startEnvironment, startFailureMessage, UsageError } from '../../../apps/emulator/cli.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';


const subscriptionId = '00000000-0000-0000-0000-000000000000';
const server = fileURLToPath(new URL('../../../apps/emulator/server.mjs', import.meta.url));

async function start(t, extra = {}) {
  const child = fork(server, [], { silent: true, env: { PATH: process.env.PATH, HOME: process.env.HOME,
    ...startEnvironment({ 'random-ports': true }, {}), GLOBALSTACK_IOTHUB_MQTT_PORT: 'off', ...extra } });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.stdout.resume();
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
  const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(([code]) => ({ type: 'exit', code }))]);
  return { ...ready, stderr: () => stderr };
}

// node:https keeps the Host header as given and takes the certificate to trust.
const secure = ({ port, ca, method = 'GET', path, host = `localhost:${port}`, body, token = 'globalstack-local-token' }) => new Promise((resolve, reject) => {
  const request = https.request({ host: '127.0.0.1', port, method, path, ca, servername: host.split(':')[0],
    headers: { host, authorization: `Bearer ${token}`, 'content-type': 'application/json' } }, response => {
    let text = '';
    response.on('data', chunk => { text += chunk; });
    response.on('end', () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null }));
  });
  request.on('error', reject);
  request.end(body ? JSON.stringify(body) : undefined);
});

async function cli(argv) {
  let stdout = '', stderr = '';
  const code = await main(argv, { stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } } });
  return { code, stdout, stderr };
}

test('the local certificate is its own trust anchor and covers loopback and local service hostnames', () => {
  const { cert, key } = createLocalCertificate();
  const parsed = new X509Certificate(cert);
  assert.equal(parsed.ca, true);
  assert.equal(parsed.verify(parsed.publicKey), true);
  assert.equal(parsed.checkIssued(parsed), true);
  for (const name of ['localhost', 'account.blob.localhost', 'account.queue.localhost', 'account.table.localhost', 'kv.vault.localhost']) {
    assert.ok(parsed.checkHost(name), name);
  }
  assert.equal(parsed.checkIP('127.0.0.1'), '127.0.0.1');
  assert.equal(parsed.checkIP('::1'), '::1');
  assert.equal(parsed.checkHost('example.com'), undefined);
  assert.match(key, /BEGIN PRIVATE KEY/);
  assert.equal(localCertificateUsable(cert), true);
  assert.equal(localCertificateUsable(cert, { names: [...localCertificateNames, '*.search.localhost'] }), false);
  assert.equal(localCertificateUsable(createLocalCertificate({ days: 10 }).cert), false);
  assert.equal(localCertificateUsable('not a certificate'), false);
});

test('the certificate is created once and reused', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await ensureLocalCertificate(join(directory, 'tls'));
  assert.equal(first.created, true);
  assert.equal((await stat(first.keyFile)).mode & 0o077, 0);
  const second = await ensureLocalCertificate(join(directory, 'tls'));
  assert.equal(second.created, false);
  assert.equal(second.cert, first.cert);
  // A key that others can read is closed, also when a new one is written into its file.
  for (const cert of [first.cert, 'expired']) {
    await writeFile(first.certFile, cert);
    await chmod(first.keyFile, 0o644);
    await ensureLocalCertificate(join(directory, 'tls'));
    assert.equal((await stat(first.keyFile)).mode & 0o077, 0);
  }
  // A file of another user stands for a key whose mode cannot be changed.
  if (process.getuid?.()) {
    await rm(first.keyFile);
    await symlink('/etc/passwd', first.keyFile);
    await assert.rejects(ensureLocalCertificate(join(directory, 'tls')), /Other users can read/);
  }
});

test('the HTTPS listener serves the management API, the routes Azure CLI sign-in needs and local service hostnames', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const started = await start(t, { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory });
  assert.equal(started.type, 'ready', started.stderr());
  assert.equal(started.tls.certificateFile, join(directory, 'globalstack-local.crt'));
  const ca = await readFile(started.tls.certificateFile);
  const port = started.tls.port;

  const health = await (await fetch(`http://127.0.0.1:${started.ports.arm}/_globalstack/health`)).json();
  assert.deepEqual(health.tls, started.tls);
  assert.equal((await secure({ port, ca, path: '/_globalstack/health' })).body.status, 'ok');
  await assert.rejects(secure({ port, path: '/_globalstack/health' }), /self.signed|unable to verify/i);

  const metadata = await secure({ port, ca, path: '/metadata/endpoints?api-version=2022-09-01' });
  assert.equal(metadata.body.resourceManager, `https://localhost:${port}/`);
  assert.equal(metadata.body.authentication.loginEndpoint, `https://localhost:${port}/`);

  const subscriptions = await secure({ port, ca, path: '/subscriptions?api-version=2022-12-01' });
  assert.deepEqual(subscriptions.body, { value: [{ id: `/subscriptions/${subscriptionId}`, authorizationSource: 'RoleBased', managedByTenants: [],
    subscriptionId, tenantId: subscriptionId, displayName: 'GlobalStack Local Subscription', state: 'Enabled',
    subscriptionPolicies: { locationPlacementId: 'Public_2014-09-01', quotaId: 'PayAsYouGo_2014-09-01', spendingLimit: 'Off' } }], count: { type: 'Total', value: 1 } });
  assert.deepEqual((await secure({ port, ca, path: `/subscriptions/${subscriptionId}?api-version=2022-12-01` })).body, subscriptions.body.value[0]);
  assert.deepEqual((await secure({ port, ca, path: '/tenants?api-version=2022-12-01' })).body,
    { value: [{ id: `/tenants/${subscriptionId}`, tenantId: subscriptionId, tenantCategory: 'Home' }] });

  assert.equal(metadata.body.microsoftGraphResourceId, metadata.body.resourceManager);
  const principals = '/v1.0/servicePrincipals';
  const appId = '11111111-1111-1111-1111-111111111111';
  const token = (await secure({ port, ca, method: 'POST', path: '/common/oauth2/token',
    body: { client_id: appId, client_secret: 'globalstack', grant_type: 'client_credentials' } })).body.access_token;
  const { oid: id } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  const lookup = (filter, bearer = token) => secure({ port, ca, token: bearer, path: `${principals}?$filter=${encodeURIComponent(filter)}` });
  assert.equal((await lookup(`appId eq '${appId}'`, 'invalid')).status, 401);
  const principal = { id, appId, displayName: 'GlobalStack local identity', servicePrincipalNames: [appId] };
  assert.deepEqual((await lookup(`servicePrincipalNames/any(c:c eq '${appId}')`)).body.value, [principal]);
  assert.deepEqual((await lookup(`appId eq '${appId}'`)).body.value, [principal]);
  assert.deepEqual((await secure({ port, ca, path: `${principals}/${id}` })).body, principal);
  for (const any of ['(x:x', ' ( c : c']) assert.deepEqual((await lookup(`servicePrincipalNames/any${any} eq '${appId}' )`)).body.value, [principal]);
  for (const any of ['x:y', 'c:C']) assert.equal((await lookup(`servicePrincipalNames/any(${any} eq '${appId}')`)).status, 501);
  for (const name of ['missing', "O''Brien"]) assert.deepEqual((await lookup(`servicePrincipalNames/any(c:c eq '${name}')`)).body.value, []);
  assert.equal((await lookup("displayName eq 'other'")).status, 501);

  const base = `/subscriptions/${subscriptionId}`;
  const check = name => secure({ port, ca, method: 'POST', path: `${base}/providers/Microsoft.Storage/checkNameAvailability?api-version=2023-05-01`,
    body: { name, type: 'Microsoft.Storage/storageAccounts' } });
  assert.deepEqual((await check('clicloud01')).body, { nameAvailable: true });
  assert.deepEqual((await check('Bad_Name')).body, { nameAvailable: false, reason: 'AccountNameInvalid',
    message: 'Bad_Name is not a valid storage account name. Storage account name must be between 3 and 24 characters in length and use numbers and lower-case letters only.' });
  const untyped = await secure({ port, ca, method: 'POST', path: `${base}/providers/Microsoft.Storage/checkNameAvailability?api-version=2023-05-01`, body: { name: 'x' } });
  assert.equal(untyped.status, 400);
  assert.equal(untyped.body.error.code, 'CheckNameAvailabilityInvalidType');

  for (const name of ['cli-one', 'cli-two']) {
    assert.equal((await secure({ port, ca, method: 'PUT', path: `${base}/resourcegroups/${name}?api-version=2022-09-01`, body: { location: 'eastus' } })).status, 201);
  }
  const account = `${base}/resourceGroups/cli-one/providers/Microsoft.Storage/storageAccounts/clicloud01`;
  assert.ok((await secure({ port, ca, method: 'PUT', path: `${account}?api-version=2023-05-01`,
    body: { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } } })).status < 300);
  assert.ok((await secure({ port, ca, method: 'PUT', path: `${base}/resourceGroups/cli-two/providers/Microsoft.KeyVault/vaults/kv-cli-cloud01?api-version=2023-07-01`,
    body: { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } } })).status < 300);
  assert.deepEqual((await check('clicloud01')).body, { nameAvailable: false, reason: 'AlreadyExists', message: 'The storage account named clicloud01 is already taken.' });

  for (let round = 0; round < 6; round += 1) await secure({ port, ca, path: `${account}?api-version=2023-05-01` });
  const list = query => secure({ port, ca, path: `${base}/resources?${query}&api-version=2024-11-01` });
  const expanded = await list(`$filter=${encodeURIComponent("resourceGroup eq 'cli-one'")}&$expand=createdTime%2CchangedTime%2CprovisioningState`);
  assert.equal(expanded.status, 200);
  assert.deepEqual(expanded.body.value.map(item => item.name), ['clicloud01']);
  const [listed] = expanded.body.value;
  assert.equal(listed.provisioningState, 'Succeeded');
  assert.match(listed.createdTime, /^\d{4}-\d\d-\d\dT/);
  assert.ok(listed.changedTime >= listed.createdTime);
  assert.equal('properties' in listed, false);
  const named = await list(`$filter=${encodeURIComponent("resourceType eq 'Microsoft.KeyVault/vaults' and name eq 'kv-cli-cloud01'")}`);
  assert.deepEqual(named.body.value.map(item => item.id.split('/')[4]), ['cli-two']);
  assert.equal('createdTime' in named.body.value[0], false);
  const filtered = filter => list(`$filter=${encodeURIComponent(filter)}`);
  const storage = "(resourceType eq 'Microsoft.Storage/storageAccounts' or resourceType eq 'Microsoft.ClassicStorage/storageAccounts')";
  assert.deepEqual((await filtered("name eq 'a and b'")).body, { value: [] });
  for (const filter of ["name eq 'a and b'", storage]) {
    const path = `${base}/resourceGroups/cli-one/resources?$filter=${encodeURIComponent(filter)}&api-version=2024-11-01`;
    assert.equal((await secure({ port, ca, path })).status, 501, filter);
  }
  assert.deepEqual((await filtered(`${storage} and (resourceType eq 'a' or resourceType eq 'b')`)).body, { value: [] });
  assert.deepEqual((await filtered(storage)).body.value.map(item => item.name), ['clicloud01']);
  assert.deepEqual((await filtered(`name eq 'x' and ${storage}`)).body, { value: [] });
  assert.deepEqual((await filtered(`name eq 'clicloud01' and ${storage}`)).body.value.map(item => item.name), ['clicloud01']);
  const types = "(resourceType eq 'a and (b or c)' or resourceType eq 'Microsoft.KeyVault/vaults' or resourceType eq 'Microsoft.Storage%2FstorageAccounts')";
  assert.deepEqual((await filtered(`${storage} and ${types}`)).body.value.map(item => item.name), ['clicloud01']);
  assert.deepEqual((await filtered(`${types} and resourceGroup eq 'cli-two'`)).body.value.map(item => item.name), ['kv-cli-cloud01']);
  assert.deepEqual((await filtered(`name eq 'clicloud01' and ${storage} and resourceGroup eq 'cli-two'`)).body, { value: [] });
  const before = (await list('')).body;
  for (const filter of [storage.slice(1, -1), "(resourceType eq 'a' or name eq 'b')", "(resourceType eq 'a')",
    `(${storage})`, `resourceType eq 'a' and ${storage}`, `${storage} and resourceType eq 'a'`]) {
    assert.equal((await filtered(filter)).status, 501, filter);
  }
  assert.deepEqual((await list('')).body, before);
  assert.equal((await list(`$filter=${encodeURIComponent("location eq 'eastus'")}`)).status, 501);
  assert.equal((await list('$expand=zones')).status, 501);

  // Storage and vault hostnames under .localhost are served on the same listener and certificate.
  const vaultSecrets = await secure({ port, ca, host: `kv-cli-cloud01.vault.localhost:${port}`, path: '/secrets?api-version=7.4' });
  assert.equal(vaultSecrets.status, 200);

  const setup = await cli(['env', '--tool', 'az', '--endpoint', `http://127.0.0.1:${started.ports.arm}`]);
  assert.equal(setup.code, 0, setup.stderr);
  assert.ok(setup.stdout.includes(`az cloud register --name GlobalStack --endpoint-resource-manager 'https://localhost:${port}'`));
  assert.ok(setup.stdout.includes(`export REQUESTS_CA_BUNDLE='${started.tls.trustFile}'`));
  assert.ok((await readFile(started.tls.trustFile, 'utf8')).includes((await readFile(started.tls.certificateFile, 'utf8')).trim()));
});

test('env --tool az explains what is missing when HTTPS is off or the tool is unknown', { timeout: 60000 }, async t => {
  const started = await start(t);
  assert.equal(started.type, 'ready', started.stderr());
  assert.equal(started.tls, null);
  const endpoint = ['--endpoint', `http://127.0.0.1:${started.ports.arm}`];
  const off = await cli(['env', '--tool', 'az', ...endpoint]);
  assert.deepEqual([off.code, off.stdout, off.stderr], [1, '', 'The Azure CLI needs HTTPS. Restart GlobalStack with "globalstack start --tls".\n']);
  const unknown = await cli(['env', '--tool', 'gcloud', ...endpoint]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown tool "gcloud"\. Use az, pwsh or azd\./);
  const pwshOff = await cli(['env', '--tool', 'pwsh', ...endpoint]);
  assert.deepEqual([pwshOff.code, pwshOff.stderr], [1, 'Azure PowerShell needs HTTPS. Restart GlobalStack with "globalstack start --tls".\n']);
  const down = await cli(['env', '--tool', 'az', '--endpoint', 'http://127.0.0.1:1']);
  assert.equal(down.code, 1);
  assert.match(down.stderr, /not reachable/);
});

test('an invalid HTTPS port stops the start', { timeout: 30000 }, async t => {
  const started = await start(t, { GLOBALSTACK_TLS_PORT: 'https' });
  assert.equal(started.type, 'exit');
  assert.match(started.stderr(), /GLOBALSTACK_TLS_PORT must be a port number or "off"/);
});

test('the Azure CLI setup is a script for either shell and keeps its own configuration directory', () => {
  const identity = { clientId: '11111111-1111-1111-1111-111111111111', clientSecret: "it's", tenantId: subscriptionId };
  const posix = azureCliSetup({ endpoint: 'https://localhost:4771', certificateFile: '/data/.globalstack/tls/globalstack-local.crt', identity, home: '/data' }).split('\n');
  assert.deepEqual(posix.slice(2), [
    "export AZURE_CONFIG_DIR='/data/.globalstack/azure-cli'",
    "export REQUESTS_CA_BUNDLE='/data/.globalstack/tls/globalstack-local.crt'",
    "export AZURE_CORE_COLLECT_TELEMETRY='no'",
    "az cloud register --name GlobalStack --endpoint-resource-manager 'https://localhost:4771' 2>/dev/null || az cloud update --name GlobalStack --endpoint-resource-manager 'https://localhost:4771'",
    'az cloud set --name GlobalStack',
    'az config set core.instance_discovery=false --only-show-errors',
    `az login --service-principal --username '11111111-1111-1111-1111-111111111111' --password 'it'\\''s' --tenant '${subscriptionId}' --output none`,
  ]);
  const powershell = azureCliSetup({ endpoint: 'https://localhost:4771', certificateFile: 'C:\\tls\\gs.crt', identity, shell: 'powershell', home: 'C:\\data' });
  assert.ok(powershell.includes("$env:REQUESTS_CA_BUNDLE = 'C:\\tls\\gs.crt'"));
  assert.ok(powershell.includes("--password 'it''s'"));
  assert.ok(powershell.includes('2>$null; if (-not $?) { az cloud update'));
});

test('--tls turns the HTTPS listener on without overriding a configured port', () => {
  assert.deepEqual(startEnvironment({ tls: true }, {}), { GLOBALSTACK_TLS_PORT: '4771' });
  assert.deepEqual(startEnvironment({ tls: true }, { GLOBALSTACK_TLS_PORT: '9443' }), {});
  assert.equal(startEnvironment({ tls: true, 'random-ports': true }, {}).GLOBALSTACK_TLS_PORT, '0');
  assert.equal(startEnvironment({}, {}).GLOBALSTACK_TLS_PORT, undefined);
  assert.equal(startFailureMessage(Object.assign(new Error('busy'), { code: 'EADDRINUSE', port: 4771, address: '127.0.0.1', globalstackTls: true })),
    'Unable to start GlobalStack: port 4771 on 127.0.0.1 (Management API over HTTPS) is already in use.\nSet GLOBALSTACK_TLS_PORT to another port.');
});

async function arm(t) {
  const server = createArmServer({ store: new ResourceStore() });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return async (method, path, body, userAgent = 'test') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json', 'user-agent': userAgent } });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : null };
  };
}
const base = `/subscriptions/${subscriptionId}`;

test('tags of a resource group and a resource are read, replaced, merged and deleted at their scope', async t => {
  const call = await arm(t);
  await call('PUT', `${base}/resourcegroups/tag-rg?api-version=2022-09-01`, { location: 'eastus', tags: { purpose: 'test' } });
  const scope = `${base}/resourceGroups/tag-rg/providers/Microsoft.Resources/tags/default?api-version=2024-11-01`;
  assert.deepEqual((await call('GET', scope)).body, { id: `${base}/resourceGroups/tag-rg/providers/Microsoft.Resources/tags/default`, name: 'default',
    type: 'Microsoft.Resources/tags', properties: { tags: { purpose: 'test' } } });
  assert.deepEqual((await call('PUT', scope, { properties: { tags: { env: 'dev' } } })).body.properties.tags, { env: 'dev' });
  const patch = async (operation, tags, expected) => {
    const { status, body } = await call('PATCH', scope, { operation, properties: { tags } });
    assert.equal(status, 200);
    assert.deepEqual(body.properties.tags, expected);
  };
  await patch('Merge', { team: 'a' }, { env: 'dev', team: 'a' });
  await patch('Delete', { ENV: null }, { team: 'a' });
  for (const team of ['dev', 'A', '']) await patch('Delete', { team }, { team: 'a' });
  await patch('Merge', { Team: 'b' }, { team: 'b' });
  for (const [method, operation] of [['PATCH', 'Replace'], ['PATCH', 'Merge'], ['PUT', 'Delete']]) {
    assert.equal((await call(method, scope, { operation, properties: { tags: { team: null } } })).status, 400);
    assert.deepEqual((await call('GET', scope)).body.properties.tags, { team: 'b' });
  }
  for (const [operation, tags] of [[['Delete'], { team: null }], [{ toString: 0 }, null], [{ toString: 0 }, {}]]) {
    assert.equal((await call('PATCH', scope, { operation, properties: { tags } })).status, 400);
    assert.deepEqual((await call('GET', scope)).body.properties.tags, { team: 'b' });
  }
  await patch('Merge', { blank: '' }, { team: 'b', blank: '' });
  await patch('Delete', { BLANK: '', TEAM: 'B' }, { team: 'b' });
  assert.deepEqual((await call('GET', `${base}/resourcegroups/tag-rg?api-version=2022-09-01`)).body.tags, { team: 'b' });
  assert.equal((await call('PATCH', scope, { operation: 'Shuffle', properties: { tags: {} } })).status, 400);
  assert.equal((await call('PUT', scope, { properties: { tags: { n: 1 } } })).status, 400);
  assert.equal((await call('DELETE', scope)).status, 200);
  assert.deepEqual((await call('GET', scope)).body.properties.tags, {});
  assert.equal((await call('GET', `${base}/resourceGroups/missing/providers/Microsoft.Resources/tags/default?api-version=2024-11-01`)).body.error.code, 'ResourceGroupNotFound');

  const account = `${base}/resourceGroups/tag-rg/providers/Microsoft.Storage/storageAccounts/tagacct01`;
  await call('PUT', `${account}?api-version=2023-05-01`, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } });
  assert.deepEqual((await call('PUT', `${account}/providers/Microsoft.Resources/tags/default?api-version=2024-11-01`, { properties: { tags: { tier: 'hot' } } })).body.properties.tags, { tier: 'hot' });
  assert.deepEqual((await call('GET', `${account}?api-version=2023-05-01`)).body.tags, { tier: 'hot' });
});

test('the Azure CLI gets local storage and vault endpoints, default network rules and the lists it asks for', async t => {
  const call = await arm(t);
  const cli = 'AZURECLI/2.92.0 azsdk-python-core/1.38.0';
  await call('PUT', `${base}/resourcegroups/cli-rg?api-version=2022-09-01`, { location: 'eastus' });
  const account = `${base}/resourceGroups/cli-rg/providers/Microsoft.Storage/storageAccounts/cliacct01?api-version=2023-05-01`;
  await call('PUT', account, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } });
  const asCli = (await call('GET', account, undefined, cli)).body, plain = (await call('GET', account)).body;
  assert.match(asCli.properties.primaryEndpoints.blob, /^http:\/\/cliacct01\.blob\.localhost:\d+\/$/);
  assert.equal(plain.properties.primaryEndpoints.blob, 'https://cliacct01.blob.core.windows.net/');
  assert.deepEqual(plain.properties.networkAcls, { bypass: 'AzureServices', defaultAction: 'Allow', ipRules: [], ipv6Rules: [], virtualNetworkRules: [] });
  const vault = `${base}/resourceGroups/cli-rg/providers/Microsoft.KeyVault/vaults/kv-cli-ua01?api-version=2023-07-01`;
  await call('PUT', vault, { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  assert.match((await call('GET', vault, undefined, cli)).body.properties.vaultUri, /^http:\/\/kv-cli-ua01\.vault\.localhost:\d+\/$/);
  assert.equal((await call('GET', vault)).body.properties.vaultUri, 'https://kv-cli-ua01.vault.azure.net/');
  assert.match((await call('GET', '/metadata/endpoints?api-version=2022-09-01')).body.suffixes.keyVaultDns, /^vault\.localhost:\d+$/);

  assert.deepEqual((await call('GET', `${base}/resourcegroups/cli-rg/providers/Microsoft.Resources/deployments/?api-version=2024-11-01`)).body, { value: [] });
  assert.equal((await call('GET', `${base}/resourcegroups/none/providers/Microsoft.Resources/deployments/?api-version=2024-11-01`)).status, 404);
  assert.deepEqual((await call('GET', `${base}/providers/Microsoft.KeyVault/deletedManagedHSMs?api-version=2026-02-01`)).body, { value: [] });
  const regions = (await call('GET', `${base}/providers/Microsoft.Web/geoRegions?api-version=2025-05-01&sku=Dynamic`)).body.value;
  assert.deepEqual(regions.find(region => region.name === 'East US').properties.displayName, 'East US');
  const listed = (await call('GET', `${base}/locations?api-version=2022-12-01`)).body.value;
  const physical = listed.filter(({ metadata }) => metadata.regionType === 'Physical');
  assert.deepEqual(regions.map(region => region.name), physical.map(region => region.displayName));
  const app = (await call('GET', `${base}/providers/Microsoft.App?api-version=2022-09-01`)).body;
  const { locations } = app.resourceTypes.find(({ resourceType }) => resourceType === 'managedEnvironments');
  assert.deepEqual(locations, regions.map(region => region.name));
  assert.ok(locations.includes('North Europe'));
  for (const [catalog, names] of [['webAppStacks', ['dotnet', 'node', 'python', 'php', 'java', 'javacontainers']], ['functionAppStacks', ['dotnet', 'node', 'python', 'go', 'rust', 'java', 'powershell', 'custom']]]) {
    assert.deepEqual((await call('GET', `/providers/Microsoft.Web/${catalog}?api-version=2025-05-01`)).body.value.map(stack => stack.name), names);
  }
});

test('plans accept any SKU case, a Function App without a plan gets a consumption plan, and a site has a publishing profile', async t => {
  const call = await arm(t);
  await call('PUT', `${base}/resourcegroups/web-rg?api-version=2022-09-01`, { location: 'eastus' });
  const web = `${base}/resourceGroups/web-rg/providers/Microsoft.Web`;
  const plan = await call('PUT', `${web}/serverfarms/plan-b1?api-version=2025-05-01`, { location: 'eastus', properties: { perSiteScaling: false, reserved: true }, sku: { capacity: 1, name: 'B1', tier: 'BASIC' } });
  assert.equal(plan.status, 200, plan.text);
  assert.deepEqual(plan.body.sku, { capacity: 1, name: 'B1', tier: 'Basic', size: 'B1', family: 'B' });
  assert.equal(plan.body.kind, 'linux');

  const site = await call('PUT', `${web}/sites/fn-implicit01?api-version=2025-05-01`, { location: 'eastus', kind: 'functionapp,linux', properties: { reserved: true, siteConfig: { linuxFxVersion: 'Node|22' } } });
  assert.equal(site.status, 200, site.text);
  assert.equal(site.body.properties.serverFarmId, `${web}/serverfarms/EastUSLinuxDynamicPlan`);
  assert.equal(site.body.properties.sku, 'Dynamic');
  assert.equal(site.body.properties.resourceGroup, 'web-rg');
  const implicit = (await call('GET', `${web}/serverfarms/EastUSLinuxDynamicPlan?api-version=2025-05-01`)).body;
  assert.equal(implicit.kind, 'functionapp');
  assert.deepEqual(implicit.sku, { name: 'Y1', tier: 'Dynamic', size: 'Y1', family: 'Y', capacity: 0 });

  const profile = await call('POST', `${web}/sites/fn-implicit01/publishxml?api-version=2025-05-01`);
  assert.equal(profile.status, 200);
  assert.equal(profile.headers.get('content-type'), 'application/xml');
  assert.match(profile.text, /^<publishData><publishProfile profileName="fn-implicit01 - Web Deploy" publishMethod="MSDeploy" publishUrl="fn-implicit01\.scm\.azurewebsites\.net:443" msdeploySite="fn-implicit01" userName="\$fn-implicit01"/);
  assert.equal((profile.text.match(/<publishProfile /g) ?? []).length, 3);
  assert.equal((await call('POST', `${web}/sites/none/publishxml?api-version=2025-05-01`)).status, 404);
});

test('a Service Bus namespace has its root authorization rule and its create answer points at the namespace', async t => {
  const call = await arm(t);
  await call('PUT', `${base}/resourcegroups/sb-rg?api-version=2022-09-01`, { location: 'eastus' });
  const namespace = `${base}/resourceGroups/sb-rg/providers/Microsoft.ServiceBus/namespaces/sb-cli-ns01`;
  const created = await call('PUT', `${namespace}?api-version=2022-10-01-preview`, { location: 'eastus', sku: { name: 'Standard', tier: 'Standard' } });
  assert.ok(created.status < 300, created.text);
  const location = new URL(created.headers.get('location'));
  assert.equal(location.pathname, namespace);
  assert.equal((await call('GET', `${location.pathname}${location.search}`)).body.name, 'sb-cli-ns01');
  const rules = (await call('GET', `${namespace}/AuthorizationRules?api-version=2022-10-01-preview`)).body.value;
  assert.deepEqual(rules.map(rule => [rule.name, rule.properties.rights]), [['RootManageSharedAccessKey', ['Listen', 'Manage', 'Send']]]);
  assert.equal((await call('POST', `${namespace}/AuthorizationRules/RootManageSharedAccessKey/listKeys?api-version=2022-10-01-preview`)).body.keyName, 'RootManageSharedAccessKey');
  const listed = (await call('GET', `${base}/resourceGroups/sb-rg/resources?api-version=2022-09-01`)).body.value;
  assert.deepEqual(listed.map(resource => resource.type), ['Microsoft.ServiceBus/namespaces']);
});

test('env --tool pwsh registers an Azure PowerShell environment and needs a tenant ID that is not all zeros', { timeout: 60000 }, async t => {
  const tenant = '22222222-2222-2222-2222-222222222222';
  const tlsDirectory = await mkdtemp(join(tmpdir(), 'globalstack-pwsh-'));
  t.after(() => rm(tlsDirectory, { recursive: true, force: true }));
  const zero = await start(t, { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: tlsDirectory });
  assert.equal(zero.type, 'ready', zero.stderr());
  const refused = await cli(['env', '--tool', 'pwsh', '--endpoint', `http://127.0.0.1:${zero.ports.arm}`]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^Azure PowerShell does not accept a tenant ID of all zeros\./);
  assert.equal(refused.stdout, '');

  const started = await start(t, { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: tlsDirectory, GLOBALSTACK_AZURE_TENANT_ID: tenant });
  assert.equal(started.type, 'ready', started.stderr());
  const setup = await cli(['env', '--tool', 'pwsh', '--endpoint', `http://127.0.0.1:${started.ports.arm}`]);
  assert.equal(setup.code, 0, setup.stderr);
  const port = started.tls.port;
  assert.ok(setup.stdout.includes(`Add-AzEnvironment -Name GlobalStack -ResourceManagerEndpoint 'https://localhost:${port}/' -ActiveDirectoryEndpoint 'https://localhost:${port}/'`));
  assert.ok(setup.stdout.includes(`-StorageEndpoint 'localhost:${port}' -AzureKeyVaultDnsSuffix 'vault.localhost:${port}'`));
  assert.ok(setup.stdout.includes(`-Tenant '${tenant}' -Subscription '${subscriptionId}' -Environment GlobalStack`));
  assert.ok(setup.stdout.includes(`SSL_CERT_FILE='${started.tls.certificateFile}' pwsh`));
  assert.ok(setup.stdout.includes('Disable-AzContextAutosave -Scope Process'));
});

test('Azure PowerShell setup quotes values for PowerShell', () => {
  const text = azurePowerShellSetup({ endpoint: 'https://localhost:4771', certificateFile: "/data/it's/local.crt",
    identity: { clientId: 'client', clientSecret: "se'cret", tenantId: 'tenant', subscriptionId: 'subscription' } });
  assert.ok(text.includes("SSL_CERT_FILE='/data/it''s/local.crt' pwsh"));
  assert.ok(text.includes("(ConvertTo-SecureString 'se''cret' -AsPlainText -Force)"));
  assert.equal(text.split('\n').filter(line => !line.startsWith('#')).length, 4);
});

test('Azure PowerShell gets local endpoints, the full region list and inventory filters with an encoded slash', async t => {
  const call = await arm(t);
  const powershell = 'AzurePowershell/v15.0.0 PSVersion/v7.5.13 Az.Storage/9.8.0';
  await call('PUT', `${base}/resourcegroups/ps-rg?api-version=2022-09-01`, { location: 'eastus' });
  const account = `${base}/resourceGroups/ps-rg/providers/Microsoft.Storage/storageAccounts/psacct01?api-version=2023-05-01`;
  await call('PUT', account, { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' } });
  assert.match((await call('GET', account, undefined, powershell)).body.properties.primaryEndpoints.table, /^http:\/\/psacct01\.table\.localhost:\d+\/$/);
  const filtered = await call('GET', `${base}/resourceGroups/ps-rg/resources?$filter=${encodeURIComponent("resourceType eq 'Microsoft.Storage%2FstorageAccounts'")}&api-version=2016-09-01`);
  assert.deepEqual(filtered.body.value.map(resource => resource.name), ['psacct01']);

  const locations = (await call('GET', `${base}/locations?api-version=2022-12-01`)).body.value;
  assert.ok(locations.length > 60);
  assert.deepEqual(locations.find(location => location.name === 'eastus'), { id: `${base}/locations/eastus`, name: 'eastus', type: 'Region', displayName: 'East US',
    regionalDisplayName: '(US) East US', metadata: { regionType: 'Physical', regionCategory: 'Recommended', geography: 'United States', geographyGroup: 'US',
      longitude: '-79.8164', latitude: '37.3719', physicalLocation: 'Virginia', pairedRegion: [{ name: 'westus', id: `${base}/locations/westus` }] },
    availabilityZoneMappings: [1, 2, 3].map(zone => ({ logicalZone: String(zone), physicalZone: `eastus-az${zone}` })) });
  assert.ok(locations.every(location => location.id === `${base}/locations/${location.name}` && location.metadata.regionType));
});

test('a host certificate is issued by the local certificate for one name and is not an authority', () => {
  const root = createLocalCertificate();
  const leaf = new X509Certificate(issueHostCertificate({ host: 'management.azure.com', signingKey: root.key }).cert);
  const authority = new X509Certificate(root.cert);
  assert.equal(leaf.verify(authority.publicKey), true);
  assert.equal(leaf.checkIssued(authority), true);
  assert.equal(leaf.ca, false);
  assert.equal(leaf.subjectAltName, 'DNS:management.azure.com');
  assert.ok(new Date(leaf.validTo).getTime() - Date.now() < 31 * 86400_000);
  assert.equal(leaf.verify(new X509Certificate(createLocalCertificate().cert).publicKey), false);
});

test('the proxy answers for Azure service hostnames only and maps storage and vault names to their local form', () => {
  for (const host of ['management.azure.com', 'login.microsoftonline.com', 'graph.microsoft.com', 'acct.blob.core.windows.net', 'kv-one.vault.azure.net', 'app.scm.azurewebsites.net']) {
    assert.equal(answersFor(host), true, host);
  }
  for (const host of ['downloads.bicep.azure.com', 'github.com', 'aka.ms', 'azure.com', 'evilmanagement.azure.com', 'management.azure.com.example.org', 'microsoft.com']) {
    assert.equal(answersFor(host), false, host);
  }
  assert.equal(localHost('Acct01.blob.core.windows.net', 4770), 'acct01.blob.localhost:4770');
  assert.equal(localHost('kv-one.vault.azure.net:443', 4770), 'kv-one.vault.localhost:4770');
  assert.equal(localHost('management.azure.com', 4770), 'management.azure.com');
});

test('with the proxy on, a CONNECT to an Azure hostname reaches the emulator over TLS the local certificate verifies', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-proxy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const started = await start(t, { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory, GLOBALSTACK_AZURE_PROXY: 'on' });
  assert.equal(started.type, 'ready', started.stderr());
  assert.deepEqual(started.tls.proxy, { port: started.ports.arm, trustFile: join(directory, 'globalstack-proxy-roots.crt') });
  const roots = await readFile(started.tls.proxy.trustFile, 'utf8');
  const ca = await readFile(started.tls.certificateFile, 'utf8');
  assert.ok(roots.endsWith(ca) && roots.split('-----BEGIN CERTIFICATE-----').length > 50);

  const tunnel = target => new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port: started.ports.arm, method: 'CONNECT', path: target });
    request.on('connect', (response, socket) => resolve({ status: response.statusCode, socket }));
    request.on('error', reject);
    request.end();
  });
  const through = async (host, path, headers = {}) => {
    const { status, socket } = await tunnel(`${host}:443`);
    assert.equal(status, 200);
    const secure = tlsConnect({ socket, servername: host, ca });
    await once(secure, 'secureConnect');
    assert.equal(secure.authorized, true);
    assert.equal(secure.getPeerCertificate().subject.CN, host);
    secure.write(`GET ${path} HTTP/1.1\r\nhost: ${host}\r\nconnection: close\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`);
    let text = '';
    for await (const chunk of secure) text += chunk;
    return text;
  };
  const subscriptions = await through('management.azure.com', '/subscriptions?api-version=2022-12-01', { authorization: 'Bearer globalstack-local-token' });
  assert.match(subscriptions, /^HTTP\/1\.1 200 /);
  assert.match(subscriptions, /GlobalStack Local Subscription/);
  const openid = await through('login.microsoftonline.com', `/${subscriptionId}/v2.0/.well-known/openid-configuration`);
  assert.match(openid, /"token_endpoint":\s*"https:\/\/login\.microsoftonline\.com\//);

  const group = `/subscriptions/${subscriptionId}/resourceGroups/proxy`;
  const put = (path, body, host) => secure({ port: started.tls.port, ca, method: 'PUT', path, host, body });
  await put(group + '?api-version=2022-09-01', { location: 'eastus' });
  const vault = await put(group + '/providers/Microsoft.KeyVault/vaults/kv-proxy01?api-version=2023-07-01',
    { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  assert.ok(vault.status < 300);
  const host = 'kv-proxy01.vault.azure.net';
  const local = `kv-proxy01.vault.localhost:${started.tls.port}`;
  const value = `https://${host}/secrets/literal`;
  const path = '/secrets/example?api-version=7.4';
  const written = await put(path, { value, tags: { id: value } }, local);
  assert.equal(written.body.value, value);
  assert.equal(written.body.tags.id, value);
  assert.ok(written.body.id.startsWith(`https://${local}/secrets/example/`));
  const read = async url => {
    const reply = await through(url.hostname, url.pathname + '?api-version=7.4', { authorization: 'Bearer globalstack-local-token' });
    assert.match(reply, /^HTTP\/1\.1 200 /);
    return JSON.parse(reply.split('\r\n\r\n')[1]);
  };
  const secret = await read(new URL(`https://${host}${path}`));
  assert.ok(secret.id.startsWith(`https://${host}/secrets/example/`));
  assert.deepEqual(await read(new URL(secret.id)), secret);

  const refused = await tunnel('management.azure.com:80');
  assert.equal(refused.status, 403);
  refused.socket.destroy();

  const setup = await cli(['env', '--tool', 'azd', '--endpoint', `http://127.0.0.1:${started.ports.arm}`]);
  assert.equal(setup.code, 0, setup.stderr);
  assert.ok(setup.stdout.includes(`export HTTPS_PROXY='http://127.0.0.1:${started.ports.arm}'`));
  assert.ok(setup.stdout.includes(`export SSL_CERT_FILE='${started.tls.proxy.trustFile}'`));
  assert.match(setup.stdout, /\nazd auth login --client-id '[^']+' --client-secret '[^']+' --tenant-id '[^']+'\n$/);
});

test('the proxy is off unless asked for, and env --tool azd says how to turn it on', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-proxy-off-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const started = await start(t, { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory });
  assert.equal(started.type, 'ready', started.stderr());
  assert.equal(started.tls.proxy, undefined);
  const refused = await new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port: started.ports.arm, method: 'CONNECT', path: 'management.azure.com:443' });
    request.on('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    request.on('response', response => { response.resume(); resolve(response.statusCode); });
    request.on('error', () => resolve('closed'));
    request.end();
  });
  assert.notEqual(refused, 200);
  const setup = await cli(['env', '--tool', 'azd', '--endpoint', `http://127.0.0.1:${started.ports.arm}`]);
  assert.deepEqual([setup.code, setup.stdout, setup.stderr], [1, '', 'The Azure Developer CLI needs the proxy for Azure hostnames. Restart GlobalStack with "globalstack start --proxy".\n']);
  assert.deepEqual(startEnvironment({ proxy: true }, {}), { GLOBALSTACK_TLS_PORT: '4771', GLOBALSTACK_AZURE_PROXY: 'on' });
  const powershell = azureDeveloperCliSetup({ proxy: 'http://127.0.0.1:4770', trustFile: 'C:\\data\\roots.crt', shell: 'powershell', home: 'C:\\data',
    identity: { clientId: 'client', clientSecret: "se'cret", tenantId: 'tenant', subscriptionId: 'subscription' } });
  assert.ok(powershell.includes("$env:HTTPS_PROXY = 'http://127.0.0.1:4770'"));
  assert.ok(powershell.includes("--client-secret 'se''cret'"));
});

const connectStatus = (port, target, host) => new Promise((resolve, reject) => {
  const request = httpRequest({ host: '127.0.0.1', port, method: 'CONNECT', path: target, ...(host ? { headers: { host } } : {}) });
  request.on('connect', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
  request.on('error', reject);
  request.end();
});
const plain = (port, path, host) => new Promise((resolve, reject) => {
  const request = httpRequest({ host: '127.0.0.1', port, path, headers: { host } }, response => {
    let text = '';
    response.on('data', chunk => { text += chunk; });
    response.on('end', () => resolve({ status: response.statusCode, type: response.headers['content-type'], text }));
  });
  request.on('error', reject);
  request.end();
});

test('data-plane hostnames outside storage and Key Vault go to their own listener', () => {
  for (const [host, listener] of [['store.azconfig.io', 'appConfiguration'], ['app.scm.azurewebsites.net', 'functions'], ['gw.azure-api.net', 'apiManagement'],
    ['find.search.windows.net', 'search'], ['topic.eastus-1.eventgrid.azure.net', 'eventGrid'], ['ai.cognitiveservices.azure.com', 'cognitive'],
    ['ai.openai.azure.com', 'cognitive'], ['hub.azure-devices.net', 'iotHub'], ['adb-1.2.azuredatabricks.net', 'databricks']]) {
    assert.equal(answersFor(host), true, host);
    assert.equal(listenerFor(host), listener, host);
  }
  for (const host of ['management.azure.com', 'acct.blob.core.windows.net', 'kv-one.vault.azure.net', 'reg.azurecr.io']) assert.equal(listenerFor(host), null, host);
  for (const host of ['ns.servicebus.windows.net', 'acct.documents.azure.com', 'search.windows.net']) assert.equal(answersFor(host), false, host);
});

test('the strict proxy refuses every host it does not answer for, serves the certificate without the key and routes data-plane hostnames', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-strict-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const started = await start(t, { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory, GLOBALSTACK_AZURE_PROXY: 'strict', GLOBALSTACK_ALLOWED_HOSTS: 'emulator' });
  assert.equal(started.type, 'ready', started.stderr());
  const port = started.ports.arm;
  assert.deepEqual(started.tls.proxy, { port, trustFile: join(directory, 'globalstack-proxy-roots.crt'), passThrough: false });

  // The caller is on loopback, which the default mode would tunnel for.
  assert.equal(await connectStatus(port, 'example.com:443'), 403);
  assert.equal(await connectStatus(port, '192.0.2.1:443'), 403);
  assert.equal(await connectStatus(port, 'ns.servicebus.windows.net:443'), 403);
  // CONNECT is not subject to the Host allowlist, so a proxy URL under any container name works.
  assert.equal(await connectStatus(port, 'management.azure.com:443', 'some-container:4770'), 200);

  const ca = await readFile(started.tls.certificateFile, 'utf8');
  const served = await plain(port, '/_globalstack/tls/certificate', 'emulator:4770');
  assert.deepEqual([served.status, served.type, served.text], [200, 'application/x-pem-file', ca]);
  assert.equal(served.text.split('-----BEGIN ').length, 2);
  assert.doesNotMatch(served.text, /PRIVATE KEY/);
  assert.equal(new X509Certificate(served.text).ca, true);
  assert.equal((await plain(port, '/_globalstack/tls/certificate', 'other-container:4770')).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${port}/_globalstack/tls/certificate`, { method: 'POST' })).status === 200, false);
  assert.equal((await fetch(`http://127.0.0.1:${port}/_globalstack/tls/key`)).status === 200, false);

  const through = (host, path, headers = {}) => new Promise((resolve, reject) => {
    const connect = httpRequest({ host: '127.0.0.1', port, method: 'CONNECT', path: `${host}:443` });
    connect.on('error', reject);
    connect.on('connect', (_response, socket) => {
      const request = https.request({ host, path, ca, createConnection: () => tlsConnect({ socket, servername: host, ca }), headers }, response => {
        let text = '';
        response.on('data', chunk => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, text }));
      });
      request.on('error', reject);
      request.end();
    });
    connect.end();
  });
  const subscriptions = await through('management.azure.com', '/subscriptions?api-version=2022-12-01', { authorization: 'Bearer globalstack-local-token' });
  assert.equal(subscriptions.status, 200);
  const keyValues = await through('store.azconfig.io', '/kv?api-version=1.0');
  assert.equal(keyValues.status, 401);
  assert.equal(JSON.parse(keyValues.text).type, 'https://azconfig.io/errors');
  const search = await through('find.search.windows.net', '/indexes?api-version=1900-01-01', { 'api-key': 'none' });
  assert.match(search.text, /Azure AI Search/);

  const setup = await cli(['env', '--for-container', 'emulator', '--endpoint', `http://127.0.0.1:${port}`]);
  assert.equal(setup.code, 0, setup.stderr);
  for (const line of [`export HTTPS_PROXY='http://emulator:${port}'`, "export NO_PROXY='emulator,localhost,127.0.0.1'", "export NODE_EXTRA_CA_CERTS='/tmp/globalstack-ca.crt'",
    "export REQUESTS_CA_BUNDLE='/tmp/globalstack-ca.crt'", "export SSL_CERT_FILE='/tmp/globalstack-ca.crt'", `export AZURE_TENANT_ID='${subscriptionId}'`,
    `#   curl -fsS http://emulator:${port}/_globalstack/tls/certificate -o /tmp/globalstack-ca.crt`]) {
    assert.ok(setup.stdout.includes(`${line}\n`), line);
  }
  assert.doesNotMatch(setup.stdout, /passes other hosts through|ALL_PROXY/);
});

test('without the HTTPS listener there is no certificate route answer and env --for-container says what to set', { timeout: 60000 }, async t => {
  const started = await start(t);
  assert.equal(started.type, 'ready', started.stderr());
  const response = await fetch(`http://127.0.0.1:${started.ports.arm}/_globalstack/tls/certificate`);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, 'TlsNotEnabled');
  const setup = await cli(['env', '--for-container', 'emulator', '--endpoint', `http://127.0.0.1:${started.ports.arm}`]);
  assert.deepEqual([setup.code, setup.stdout, setup.stderr],
    [1, '', 'A client in another container needs the proxy for Azure hostnames. Start it with GLOBALSTACK_TLS_PORT=4771 and GLOBALSTACK_AZURE_PROXY=strict.\n']);
});

test('env --for-container takes a host name or address, a certificate path and either shell', () => {
  const identity = { clientId: 'client', clientSecret: "se'cret", tenantId: 'tenant', subscriptionId: 'subscription' };
  const posix = containerClientSetup({ host: 'globalstack', port: 4770, identity, passThrough: true });
  assert.ok(posix.includes("export HTTPS_PROXY='http://globalstack:4770'\n"));
  assert.ok(posix.includes("export NODE_USE_ENV_PROXY='1'\n"));
  assert.ok(posix.includes("export AZURE_CLIENT_SECRET='se'\\''cret'\n"));
  assert.match(posix, /# This instance passes other hosts through/);
  const powershell = containerClientSetup({ host: '10.0.0.5', port: 14770, caFile: '/certs/ca.crt', identity, shell: 'powershell' });
  assert.ok(powershell.includes("$env:HTTPS_PROXY = 'http://10.0.0.5:14770'\n"));
  assert.ok(powershell.includes("$env:SSL_CERT_FILE = '/certs/ca.crt'\n"));
  assert.ok(powershell.includes('curl -fsS http://10.0.0.5:14770/_globalstack/tls/certificate -o /certs/ca.crt\n'));
  assert.deepEqual(parseCli(['env', '--for-container', 'globalstack', '--ca-file', '/certs/ca.crt']).values, { 'for-container': 'globalstack', 'ca-file': '/certs/ca.crt' });
  for (const argv of [['env', '--for-container', "x'; rm -rf /"], ['env', '--for-container', 'http://emulator'], ['env', '--for-container', 'emulator', '--tool', 'az'], ['env', '--ca-file', '/x']]) {
    assert.throws(() => parseCli(argv), UsageError, argv.join(' '));
  }
});

test('a deployment keeps its tags, lists the resources it created, and appears in the subscription deployment list', async t => {
  const call = await arm(t);
  const deployments = `${base}/providers/Microsoft.Resources/deployments`;
  assert.deepEqual((await call('GET', `${deployments}?api-version=2021-04-01`)).body, { value: [] });
  const template = { $schema: 'https://schema.management.azure.com/schemas/2018-05-01/subscriptionDeploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: [{ type: 'Microsoft.Resources/resourceGroups', apiVersion: '2022-09-01', name: 'rg-tagged', location: 'eastus' }] };
  const put = await call('PUT', `${deployments}/env-1?api-version=2021-04-01`, { location: 'eastus', tags: { 'azd-env-name': 'env' }, properties: { mode: 'Incremental', template } });
  assert.ok(put.status < 300, put.text);
  const listed = (await call('GET', `${deployments}?api-version=2021-04-01`)).body.value;
  assert.deepEqual(listed.map(deployment => [deployment.name, deployment.tags, deployment.properties.outputResources]),
    [['env-1', { 'azd-env-name': 'env' }, [{ id: `${base}/resourceGroups/rg-tagged` }]]]);
  assert.deepEqual(listed[0].properties.providers, [{ namespace: 'Microsoft.Resources', resourceTypes: [{ resourceType: 'resourceGroups' }] }]);
  const rule = { type: 'Microsoft.Authorization/policyDefinitions', apiVersion: '2023-04-01', name: 'sample',
    properties: { mode: 'All', policyRule: { if: { field: 'location', equals: 'nowhere' }, then: { effect: 'deny' } } } };
  const governed = await call('PUT', `${deployments}/rules?api-version=2021-04-01`, { location: 'eastus', properties: { mode: 'Incremental', template: { ...template, resources: [rule] } } });
  assert.deepEqual(governed.body.properties.providers, [{ namespace: 'Microsoft.Authorization', resourceTypes: [{ resourceType: 'policyDefinitions' }] }], governed.text);
  const network = '/providers/Microsoft.Network/networkSecurityGroups', id = `${base}/resourceGroups/rg-tagged/providers/Microsoft.Resources/deployments/two`;
  const resources = ['a', 'b'].map(name => ({ type: network.slice(11), apiVersion: '2023-09-01', name, location: 'eastus', properties: {} }));
  const wrote = await call('PUT', `${id}?api-version=2021-04-01`, { properties: { mode: 'Incremental', template: { ...template, resources } } });
  assert.deepEqual(wrote.body.properties.providers, [{ namespace: 'Microsoft.Network', resourceTypes: [{ resourceType: 'networkSecurityGroups' }] }]);
});
