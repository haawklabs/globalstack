import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { main, parseCli, UsageError } from '../../../apps/emulator/cli.mjs';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { createPortalServer } from '../../azure-data-plane/src/portal-router.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { looksSecret, securityFindings } from '../../core/src/security-rules.mjs';

const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000', group = `${subscription}/resourceGroups/rg-check`;
const provider = path => `${group}/providers/${path}`;
const tenantId = randomUUID();

async function fixture(t) {
  const store = new ResourceStore();
  const listen = async server => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const origin = await listen(createArmServer({ store })), portal = await listen(createPortalServer({ store }));
  const call = async (method, path, version, body) => {
    const response = await fetch(`${origin}${path}?api-version=${version}`, { method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
    return text && JSON.parse(text);
  };
  const put = (path, version, body) => call('PUT', provider(path), version, body);
  const cli = async (...args) => {
    let stdout = '', stderr = '';
    const code = await main(['check', '--endpoint', origin, ...args], { stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } } });
    return { code, stdout, stderr };
  };
  /** The [rule, property] pairs that the command reports for one resource. */
  const found = async path => JSON.parse((await cli('--json')).stdout).findings
    .filter(({ resourceId }) => resourceId.toLowerCase() === provider(path).toLowerCase()).map(({ ruleId, property }) => [ruleId, property]);
  await call('PUT', group, '2022-09-01', { location: 'eastus' });
  return { store, origin, portal, call, put, cli, found };
}

const account = properties => ({ location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties });
const vault = properties => ({ location: 'eastus', properties: { tenantId, sku: { family: 'A', name: 'standard' }, accessPolicies: [], ...properties } });
const safeAccount = { allowBlobPublicAccess: false, allowSharedKeyAccess: false, minimumTlsVersion: 'TLS1_2' };
const safeVault = { enablePurgeProtection: true, publicNetworkAccess: 'Disabled', enableRbacAuthorization: true };

const template = resources => ({ properties: { mode: 'Incremental', template: {
  $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0', resources } } });

test('storage rules pass and fail, and judge the default of an absent property', async t => {
  const { put, found } = await fixture(t), path = 'Microsoft.Storage/storageAccounts/checkaccount1';
  const rules = { allowBlobPublicAccess: ['storage.public-blob-access', true], allowSharedKeyAccess: ['storage.shared-key-access', true], minimumTlsVersion: ['storage.minimum-tls', 'TLS1_1'] };
  await put(path, '2023-05-01', account(safeAccount));
  assert.deepEqual(await found(path), []);
  for (const [property, [rule, value]] of Object.entries(rules)) {
    await put(path, '2023-05-01', account({ ...safeAccount, [property]: value }));
    assert.deepEqual(await found(path), [[rule, `properties.${property}`]]);
  }
  await put('Microsoft.Storage/storageAccounts/checkaccount2', '2023-05-01', account({}));
  assert.deepEqual((await found('Microsoft.Storage/storageAccounts/checkaccount2')).map(([rule]) => rule), ['storage.shared-key-access', 'storage.minimum-tls']);
});

test('Key Vault rules pass and fail, and judge the default of an absent property', async t => {
  const { put, found } = await fixture(t);
  const vaults = {
    safe: [safeVault, []],
    firewalled: [{ ...safeVault, publicNetworkAccess: 'Enabled', networkAcls: { defaultAction: 'Deny', bypass: 'AzureServices' } }, []],
    purge: [{ ...safeVault, enablePurgeProtection: undefined }, ['key-vault.purge-protection']],
    public: [{ ...safeVault, publicNetworkAccess: 'Enabled' }, ['key-vault.public-network-access']],
    policies: [{ ...safeVault, enableRbacAuthorization: false }, ['key-vault.permission-model']],
    defaults: [{}, ['key-vault.purge-protection', 'key-vault.public-network-access', 'key-vault.permission-model']],
  };
  for (const [name, [properties, expected]] of Object.entries(vaults)) {
    const path = `Microsoft.KeyVault/vaults/check-${name}`;
    await put(path, '2023-07-01', vault(properties));
    assert.deepEqual((await found(path)).map(([rule]) => rule), expected, name);
  }
});

test('a vault created with API version 2026-02-01 or later uses Azure roles, and an existing vault keeps its model', async t => {
  const { store, call, put, found } = await fixture(t);
  const model = async name => (await call('GET', provider(`Microsoft.KeyVault/vaults/${name}`), '2023-07-01')).properties.enableRbacAuthorization;
  const properties = { ...safeVault, enableRbacAuthorization: undefined };
  const create = (name, version, more) => put(`Microsoft.KeyVault/vaults/${name}`, version, vault({ ...properties, ...more }));
  assert.equal((await create('check-new', '2026-02-01')).properties.enableRbacAuthorization, true);
  assert.equal(await model('check-new'), true);
  assert.deepEqual(await found('Microsoft.KeyVault/vaults/check-new'), []);
  await create('check-null', '2026-05-15', { enableRbacAuthorization: null });
  await create('check-false', '2026-02-01', { enableRbacAuthorization: false });
  await create('check-old', '2025-05-01');
  const { accessPolicies: _none, ...bare } = vault(properties).properties;
  await put('Microsoft.Resources/deployments/vaults', '2022-09-01', template(['2025-05-01', '2026-02-01'].map(apiVersion => (
    { type: 'Microsoft.KeyVault/vaults', apiVersion, name: `check-t${apiVersion.slice(0, 4)}`, ...vault(properties), ...(apiVersion > '2026' ? { properties: bare } : {}) }))));
  const models = { 'check-null': true, 'check-false': false, 'check-old': undefined, 'check-t2025': undefined, 'check-t2026': true };
  for (const [name, expected] of Object.entries(models)) assert.equal(await model(name), expected, name);
  // Neither an update nor a recovery with a newer version creates a vault.
  await create('check-old', '2026-02-01');
  await call('PATCH', provider('Microsoft.KeyVault/vaults/check-old'), '2026-02-01', { tags: { team: 'ops' } });
  assert.equal(await model('check-old'), undefined);
  await create('check-new', '2023-07-01');
  assert.equal(await model('check-new'), true);
  await call('DELETE', provider('Microsoft.KeyVault/vaults/check-old'), '2026-02-01');
  assert.ok(store.deletedVaults.has('check-old'));
  await create('check-old', '2026-02-01', { createMode: 'recover' });
  assert.equal(await model('check-old'), undefined);
  assert.deepEqual((await found('Microsoft.KeyVault/vaults/check-old')).map(([rule]) => rule), ['key-vault.permission-model']);
});

const secret = () => `${randomBytes(9).toString('hex')}a1`;
const list = settings => Object.entries(settings).map(([name, value]) => ({ name, value }));
const site = (kind, siteConfig) => ({ location: 'eastus', kind, properties: { serverFarmId: provider('Microsoft.Web/serverfarms/check-plan'), siteConfig } });
const plan = ['Microsoft.Web/serverfarms/check-plan', '2023-12-01', { location: 'eastus', sku: { name: 'B1' } }];

test('a credential in a text that looks like a reference is found wherever it stands', () => {
  const forms = ['@Microsoft.KeyVault(*)', '@Microsoft.KeyVault(SecretUri=*)', '@Microsoft.KeyVault(SecretUri=https://a.vault.azure.net/secrets/db?*)', '@Microsoft.KeyVault(VaultName=vault-a;SecretName=*)', '@Microsoft.KeyVault(VaultName=vault-a;SecretName=db;*)',
    '@Microsoft.AppConfiguration(*)', '@Microsoft.AppConfiguration(Endpoint=*)', ...['', ';Extra=x', ';Label=b'].flatMap(rest => [`@Microsoft.AppConfiguration(Endpoint=https://a.azconfig.io;Key=*${rest})`, `@Microsoft.AppConfiguration(Endpoint=https://a.azconfig.io;Key=a;Label=*${rest})`])];
  for (const form of forms) {
    for (const before of ['', ...' ;,?&(=:/|\'"[{<>!#%+*@$~^)]}', 'a ', 'Server=b;', '@Microsoft.KeyVault(']) {
      for (const name of ['Password', 'pwd', 'AccountKey', 'SharedAccessKey', 'sig']) {
        const text = form.replaceAll('*', () => `${before}${name}=sample`);
        assert.equal(looksSecret('NOTE', text), true, text);
      }
    }
  }
  // These only end like the name of a credential.
  for (const text of ['reset-password=on', 'https://a.example/?design=blue', 'no_password=true', 'login.password=disabled', '-Dlogging.level.org.springframework.security.crypto.password=DEBUG']) assert.equal(looksSecret('NOTE', text), false, text);
});

test('a secret in an app setting is reported by name and never by value', async t => {
  const { put, cli, found, portal } = await fixture(t);
  const word = secret(), key = randomBytes(64).toString('base64'), digits = '4'.repeat(12);
  const secrets = {
    DB_PASSWORD: 'correct-horse', AzureWebJobsStorage: `DefaultEndpointsProtocol=https;AccountName=a;AccountKey=${key};EndpointSuffix=core.windows.net`, COSMOS_KEY: key,
    BusConnection: `Endpoint=sb://a.servicebus.windows.net/;SharedAccessKeyName=Root;SharedAccessKey=${key}`, CACHE: `a.redis.cache.windows.net:6380,password=${word},ssl=True`,
    DATABASE_URL: `postgres://app:${word}@db.example.com/app`, FEED: `https://a.blob.core.windows.net/feed?sp=r&sig=${word}`, SIGNING: `-----BEGIN ${'PRIVATE'} KEY-----\n${word}`,
    PAYMENT_SECRET_KEY: word, SECRET_KEY: word, WEATHER_KEY: word, Jwt__SigningKey: word, 'Jwt:Key': word, apikey: word, DB_PASS: word, DB_PASSWORD_PROD: word, WEBHOOK_SECRET1: word, PIN_PASSWORD: digits,
    SECRET_KEY_BASE: word, API_KEYS: word, ApiKeys__0: word, GITHUB_PAT: word, SIGNINGKEY: word, SUBSCRIPTIONKEY: word, DB_PASSPHRASE: word, DB_CREDENTIALS: word, OdbcConnection: `Driver=x;Pwd={${word}};`,
    FIRST_IN: `@Microsoft.KeyVault(Password=${word})`, WRAPPED_KEY: `@Microsoft.KeyVault(${word})`, WRAPPED: `@Microsoft.KeyVault(Server=a;Password=${word})`, LABELLED: `@Microsoft.AppConfiguration(Endpoint=https://a.azconfig.io;Key=a;Label=b,Password=${word})`,
  };
  const plain = {
    REF_PASSWORD: '@Microsoft.KeyVault(SecretUri=https://a.vault.azure.net/secrets/db)', PLAIN_PASSWORD: '@Microsoft.KeyVault(SecretUri=http://kv-one.vault.localhost:4443/secrets/db)', PERCENT_PASSWORD: '@Microsoft.AppConfiguration(Endpoint=https://a.azconfig.io;Key=Discount%)', DEPLOYED_PASSWORD: '@Microsoft.KeyVault(SecretUri=https://a.vault.azure.net/secrets/db/globalstack-version)', LOCAL_PASSWORD: '@Microsoft.KeyVault(SecretUri=https://kv-one.vault.localhost:4443/secrets/db)', NAMED_PASSWORD: '@Microsoft.KeyVault(VaultName=vault-a; SecretName=db)', STORE_PASSWORD: '@Microsoft.AppConfiguration(Endpoint=https://a.azconfig.io; Key=db; Label=prod)', MAX_TOKEN: '4096', EMPTY_SECRET: '', LONG_SECRET: ' '.repeat(200_000), TOKEN: 'https://login.example.com/token', FUNCTIONS_WORKER_RUNTIME: 'node',
    Sql: 'Server=a.database.windows.net;Database=app;Authentication=Active Directory Default', Bus__fullyQualifiedNamespace: 'a.servicebus.windows.net',
    APPLICATIONINSIGHTS_CONNECTION_STRING: `InstrumentationKey=${randomUUID()};IngestionEndpoint=https://eastus.in.applicationinsights.azure.com/`, RUN_ID: randomUUID(),
    PACKAGE_SHA: randomBytes(32).toString('base64'), CSRF_TOKEN: 'X-CSRF', KV_SECRET: 'my-secret-name', PARTITION_KEY: 'tenantId', PUBLIC_KEY: word, PASSWORD_POLICY: 'strong', CLIENT_SECRET_NAME: 'client', BYPASS: 'on', DEFAULT_PWD: '/home/site',
    ENABLE_PASSWORD: 'enabled', ONE_PASS: '2', PORTAL_SQL: 'Server=a;Password={your_password};', SHELL_SQL: 'Server=a;Password=${DB_PASSWORD};', PIPELINE_CACHE: 'a:6380,password=$(REDIS_PW)', SHELL_URL: 'postgres://app:${DB_PASSWORD}@db/app', DOCS_FEED: 'https://a/feed?sig=<signature>',
  };
  const reported = (settings, at) => Object.keys(settings).map(name => ['app-settings.plain-secret', at(name)]).sort(([, a], [, b]) => (a < b ? -1 : 1));
  const expected = reported(secrets, name => `properties.siteConfig.appSettings[${name}]`);
  await put(...plan);
  await put('Microsoft.Web/sites/check-plain', '2023-12-01', site('app', { appSettings: list(plain) }));
  assert.deepEqual(await found('Microsoft.Web/sites/check-plain'), []);
  await put('Microsoft.Web/sites/check-inline', '2023-12-01', site('functionapp', { appSettings: list({ ...plain, ...secrets }) }));
  assert.deepEqual(await found('Microsoft.Web/sites/check-inline'), expected);
  // The settings of a web app that are written as a document of their own end in its record.
  await put('Microsoft.Web/sites/check-plain/config/appsettings', '2023-12-01', { properties: secrets });
  assert.deepEqual(await found('Microsoft.Web/sites/check-plain'), expected);
  // So do those of a Function App, once.
  await put('Microsoft.Web/sites/check-functions', '2023-12-01', site('functionapp', { appSettings: list(plain) }));
  await put('Microsoft.Web/sites/check-functions/config/appsettings', '2023-12-01', { properties: { ...plain, DB_PASSWORD: word } });
  assert.deepEqual(await found('Microsoft.Web/sites/check-functions/config/appsettings'), []);
  assert.deepEqual(await found('Microsoft.Web/sites/check-functions'), [['app-settings.plain-secret', 'properties.siteConfig.appSettings[DB_PASSWORD]']]);
  const outputs = [(await cli()).stdout, (await cli('--json')).stdout, await (await fetch(`${portal}/api/check`)).text()];
  for (const output of outputs) {
    assert.match(output, /DB_PASSWORD/);
    for (const value of [word, key, digits, 'correct-horse']) assert.equal(output.includes(value), false);
  }
});

test('connection strings and container variables are checked like app settings', async t => {
  const { put, found } = await fixture(t), word = secret(), open = `Server=a;Password=${word}`, closed = 'Server=a;Authentication=Active Directory Default';
  await put(...plan);
  for (const kind of ['app', 'functionapp']) {
    const path = `Microsoft.Web/sites/check-${kind}`;
    await put(path, '2023-12-01', site(kind, { connectionStrings: [{ name: 'open', connectionString: open, type: 'SQLAzure' }, { name: 'closed', connectionString: closed, type: 'SQLAzure' }] }));
    assert.deepEqual(await found(path), [['app-settings.plain-secret', 'properties.siteConfig.connectionStrings[open]']]);
    await put(path, '2023-12-01', site(kind, { connectionStrings: [] }));
    assert.deepEqual(await found(path), []);
    await put(`${path}/config/connectionstrings`, '2023-12-01', { properties: { later: { value: open, type: 'SQLAzure' }, closed: { value: closed, type: 'SQLAzure' } } });
    assert.deepEqual(await found(path), [['app-settings.plain-secret', 'properties.siteConfig.connectionStrings[later]']]);
  }
  await put('Microsoft.App/managedEnvironments/check-env', '2024-03-01', { location: 'eastus', properties: {} });
  const environmentId = provider('Microsoft.App/managedEnvironments/check-env');
  const template = env => ({ containers: [{ name: 'main', image: 'example.com/app:1', env }], initContainers: [{ name: 'first', image: 'example.com/app:1', env }] });
  const configuration = { secrets: [{ name: 'db', value: word }] }, safe = [{ name: 'DB_PASSWORD', secretRef: 'db' }, { name: 'MODE', value: 'fast' }];
  const apps = { 'Microsoft.App/containerApps/check-app': { managedEnvironmentId: environmentId, configuration },
    'Microsoft.App/jobs/check-job': { environmentId, configuration: { ...configuration, triggerType: 'Manual', replicaTimeout: 60, manualTriggerConfig: { parallelism: 1, replicaCompletionCount: 1 } } } };
  for (const [path, properties] of Object.entries(apps)) {
    await put(path, '2024-03-01', { location: 'eastus', properties: { ...properties, template: template(safe) } });
    assert.deepEqual(await found(path), [], path);
    await put(path, '2024-03-01', { location: 'eastus', properties: { ...properties, template: template([...safe, { name: 'API_KEY', value: word }]) } });
    assert.deepEqual(await found(path), ['containers[main]', 'initContainers[first]'].map(at => ['app-settings.plain-secret', `properties.template.${at}.env[API_KEY]`]), path);
  }
});

test('a setting name cannot write a control character or a build command to the log', async t => {
  const { put, cli } = await fixture(t);
  await put(...plan);
  await put('Microsoft.Web/sites/check-log', '2023-12-01', site('app', { appSettings: list({ 'a\n::error::forged\u001b[31m\u2028##vso[task.complete]##[error]_PASSWORD': secret() }) }));
  const { stdout } = await cli(), json = (await cli('--json')).stdout;
  assert.match(stdout, /appSettings\[a\\u000a::error::forged\\u001b\[31m\\u2028#\\u0023vso\[/);
  for (const text of [stdout, json]) assert.doesNotMatch(text, /^\s*::|##|\u001b/m);
  assert.match(JSON.parse(json).findings[0].property, /##vso\[/);
});

test('network rules that open management ports to any source are reported', async t => {
  const { put, found } = await fixture(t), path = 'Microsoft.Network/networkSecurityGroups/check-nsg';
  const rule = (name, priority, more) => ({ name, properties: { priority, direction: 'Inbound', access: 'Allow', protocol: 'Tcp', sourcePortRange: '*', destinationAddressPrefix: '*',
    sourceAddressPrefix: '*', destinationPortRange: '22', ...more } });
  const open = [rule('ssh', 100), rule('all', 110, { protocol: '*', destinationPortRange: '*', sourceAddressPrefix: 'Internet' }), rule('range', 120, { destinationPortRange: '3000-4000', sourceAddressPrefix: '0.0.0.0/0' }),
    rule('lists', 130, { destinationPortRange: undefined, destinationPortRanges: ['443', '5986'], sourceAddressPrefix: undefined, sourceAddressPrefixes: ['10.0.0.0/8', '0.0.0.0/0'] }),
    rule('halves', 140, { sourceAddressPrefix: undefined, sourceAddressPrefixes: ['0.0.0.0/1', '128.0.0.0/1'] })];
  const closed = [rule('web', 200, { destinationPortRange: '443' }), rule('office', 210, { sourceAddressPrefix: '203.0.113.0/24' }), rule('network', 220, { sourceAddressPrefix: 'VirtualNetwork' }),
    rule('deny', 230, { access: 'Deny' }), rule('half', 260, { sourceAddressPrefix: '0.0.0.0/1' }), rule('out', 240, { direction: 'Outbound' }), rule('ping', 250, { protocol: 'Icmp', destinationPortRange: '*' })];
  await put(path, '2024-05-01', { location: 'eastus', properties: { securityRules: closed } });
  assert.deepEqual(await found(path), []);
  await put(path, '2024-05-01', { location: 'eastus', properties: { securityRules: [...closed, ...open] } });
  assert.deepEqual(await found(path), ['all', 'halves', 'lists', 'range', 'ssh'].map(name => ['network.open-management-port', `properties.securityRules[${name}]`]));
});

test('database firewall rules that admit every address are reported for SQL, PostgreSQL and MySQL', async t => {
  const { put, found } = await fixture(t), administratorLoginPassword = `${randomBytes(9).toString('hex')}Aa1!`;
  const servers = {
    'Microsoft.Sql/servers/check-sql': ['2023-08-01', { location: 'eastus', properties: { administratorLogin: 'appadmin', administratorLoginPassword } }],
    'Microsoft.DBforPostgreSQL/flexibleServers/check-pg': ['2024-08-01', { location: 'eastus', sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: { administratorLogin: 'appadmin', administratorLoginPassword, version: '16', storage: { storageSizeGB: 32 } } }],
    'Microsoft.DBforMySQL/flexibleServers/check-mysql': ['2023-12-30', { location: 'eastus', sku: { name: 'Standard_B1ms', tier: 'Burstable' },
      properties: { administratorLogin: 'appadmin', administratorLoginPassword, version: '8.0.21', storage: { storageSizeGB: 32 } } }],
  };
  for (const [server, [version, body]] of Object.entries(servers)) {
    await put(server, version, body);
    for (const [name, startIpAddress, endIpAddress, open] of [['all', '0.0.0.0', '255.255.255.255', true], ['nearly', '0.0.0.1', '255.255.255.254', true],
      ['azure', '0.0.0.0', '0.0.0.0', false], ['office', '203.0.113.1', '203.0.113.9', false]]) {
      const path = `${server}/firewallRules/${name}`;
      await put(path, version, { properties: { startIpAddress, endIpAddress } });
      assert.deepEqual(await found(path), open ? [['database.open-firewall', 'properties.endIpAddress']] : [], path);
    }
  }
});

test('Synapse firewall findings include the open range and omit the narrow range', () => {
  const store = new ResourceStore(), type = 'Microsoft.Synapse/workspaces/firewallRules';
  const workspace = provider('Microsoft.Synapse/workspaces/check-synapse');
  const open = `${workspace}/firewallRules/all`, narrow = `${workspace}/firewallRules/office`;
  store.resources.set(open.toLowerCase(), { id: open, type, properties: { startIpAddress: '0.0.0.0', endIpAddress: '255.255.255.255' } });
  store.resources.set(narrow.toLowerCase(), { id: narrow, type, properties: { startIpAddress: '203.0.113.1', endIpAddress: '203.0.113.9' } });
  assert.deepEqual(securityFindings(store).map(({ ruleId, severity, resourceId, property }) => [ruleId, severity, resourceId, property]),
    [['database.open-firewall', 'high', open, 'properties.endIpAddress']]);
});

test('a template deployment reports in a stable order, and --fail-on sets the exit code', async t => {
  const { put, cli, origin, portal } = await fixture(t);
  assert.deepEqual(await cli('--fail-on', 'low'), { code: 0, stdout: '0 high, 0 medium, 0 low.\n', stderr: '' });
  const resources = [
    { type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: 'checksample', ...account({ ...safeAccount, allowSharedKeyAccess: true }) },
    { type: 'Microsoft.KeyVault/vaults', apiVersion: '2023-07-01', name: 'check-b', ...vault({ ...safeVault, enableRbacAuthorization: false }) },
    { type: 'Microsoft.KeyVault/vaults', apiVersion: '2023-07-01', name: 'check-a', ...vault() },
  ];
  await put('Microsoft.Resources/deployments/first', '2022-09-01', template([resources[1]]));
  assert.deepEqual([(await cli('--fail-on', 'low')).code, (await cli('--fail-on', 'medium')).code, (await cli()).code], [1, 0, 0]);
  await put('Microsoft.Resources/deployments/second', '2022-09-01', template(resources));
  const report = JSON.parse((await cli('--json')).stdout);
  assert.deepEqual(report.findings.map(({ resourceId, ruleId, severity }) => [resourceId.split('/').at(-1), ruleId, severity]), [
    ['check-a', 'key-vault.purge-protection', 'medium'], ['check-a', 'key-vault.public-network-access', 'medium'], ['check-a', 'key-vault.permission-model', 'low'],
    ['check-b', 'key-vault.permission-model', 'low'], ['checksample', 'storage.shared-key-access', 'medium']]);
  for (const finding of report.findings) assert.ok(finding.property && finding.fix);
  // The same resources written in another order give the same report.
  const other = await fixture(t);
  await other.put('Microsoft.Resources/deployments/second', '2022-09-01', template([...resources].reverse()));
  assert.deepEqual(JSON.parse((await other.cli('--json')).stdout), report);
  // The portal gets the fix of a rule once, and the most severe findings first.
  const view = await (await fetch(`${portal}/api/check`)).json();
  const bySeverity = [...report.findings].sort((a, b) => a.severity === b.severity ? 0 : a.severity === 'medium' ? -1 : 1);
  assert.deepEqual(view.findings.map(finding => ({ ...finding, fix: view.fixes[finding.ruleId] })), bySeverity);
  assert.equal(view.findings.some(finding => 'fix' in finding), false);

  assert.deepEqual([(await cli('--fail-on', 'medium')).code, (await cli('--fail-on', 'high')).code, (await cli()).code], [1, 0, 0]);
  await put('Microsoft.Storage/storageAccounts/checksample', '2023-05-01', account({ ...safeAccount, allowBlobPublicAccess: true }));
  const text = await cli();
  assert.equal(text.code, 1);
  assert.match(text.stdout, /^HIGH {4}storage\.public-blob-access\n {8}\/subscriptions\/.+\/checksample\n {8}properties\.allowBlobPublicAccess\n {8}Fix: Set allowBlobPublicAccess to false\.$/m);
  assert.match(text.stdout, /\n1 high, 2 medium, 2 low\.\n$/);

  // The route reads only.
  for (const method of ['PUT', 'POST', 'DELETE']) assert.ok((await fetch(`${origin}/_globalstack/check`, { method, headers: { authorization: 'Bearer globalstack-local-token' } })).status >= 400, method);
  assert.deepEqual(JSON.parse((await cli('--json')).stdout).findings.length, 5);
});

test('the portal gets at most 300 findings, the most severe ones, and their number', async t => {
  const { store, put, portal } = await fixture(t), path = 'Microsoft.Storage/storageAccounts/checkaccount0';
  await put(path, '2023-05-01', account({}));
  const first = store.resources.get(provider(path).toLowerCase());
  for (let index = 1; index <= 200; index += 1) {
    const id = `${first.id}${index}`;
    store.resources.set(id.toLowerCase(), { ...first, id, properties: { ...first.properties, allowBlobPublicAccess: index === 200 } });
  }
  const view = await (await fetch(`${portal}/api/check`)).json();
  assert.deepEqual([view.findings.length, view.count, view.findings[0].ruleId], [300, 403, 'storage.public-blob-access']);
});

test('a check that cannot run is told apart from a finding', async t => {
  assert.throws(() => parseCli(['check', '--fail-on', 'critical']), UsageError);
  const older = createServer((_req, res) => res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"No such route."}}'));
  await new Promise(resolve => older.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { older.closeAllConnections(); older.close(resolve); }));
  for (const [port, reason] of [[older.address().port, /^Check failed: No such route\.$/m], [1, /^GlobalStack is not reachable at /]]) {
    let stderr = '';
    assert.equal(await main(['check', '--endpoint', `http://127.0.0.1:${port}`], { stdout: { write() {} }, stderr: { write: text => { stderr += text; } } }), 2);
    assert.match(stderr, reason);
  }
});
