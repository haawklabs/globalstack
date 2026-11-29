import assert from 'node:assert/strict';
import test from 'node:test';
import { connectionStringVariable, describeWebApp, isWebAppKind, swapSiteConfigs } from '../../core/src/app-service-sites.mjs';
import { appServiceLaunchPlan, appServicePorts, resolveStartCommand } from '../../azure-data-plane/src/app-service-stacks.mjs';
import { readZipEntries, ZipArchiveError } from '../../azure-data-plane/src/zip-archive.mjs';
import { subscriptionId, zip } from './app-service-fixture.mjs';

const site = (linuxFxVersion, { kind = 'app,linux', appSettings = [], ...config } = {}) => ({
  id: `/subscriptions/${subscriptionId}/resourceGroups/g/providers/Microsoft.Web/sites/web1`, name: 'web1', kind,
  properties: { defaultHostName: 'web1.azurewebsites.net', siteConfig: { linuxFxVersion, appSettings, ...config } } });
const files = entries => new Map(Object.entries(entries).map(([name, value]) => [name, Buffer.from(value)]));

test('web app kinds exclude function and workflow apps', () => {
  for (const kind of ['app', 'app,linux', 'app,linux,container', 'APP,Linux']) assert.equal(isWebAppKind(kind), true);
  for (const kind of ['functionapp', 'functionapp,linux,container', 'functionapp,workflowapp', 'linux', undefined]) assert.equal(isWebAppKind(kind), false);
});

test('linuxFxVersion maps to custom containers, built-in stacks or explicit record-only gaps', () => {
  assert.deepEqual(describeWebApp(site('DOCKER|registry.local/shop:1')), { mode: 'container', platform: 'linux', image: 'registry.local/shop:1' });
  const expected = { 'NODE|20-lts': ['node', 'node:20-bookworm-slim', 8080], 'node|22-lts': ['node', 'node:22-bookworm-slim', 8080],
    'PYTHON|3.12': ['python', 'python:3.12-slim-bookworm', 8000], 'DOTNETCORE|8.0': ['dotnet', 'mcr.microsoft.com/dotnet/aspnet:8.0', 8080],
    'JAVA|21-java21': ['java', 'eclipse-temurin:21-jre', 8080] };
  for (const [fx, [runtime, image, port]] of Object.entries(expected)) {
    const description = describeWebApp(site(fx));
    assert.equal(description.mode, 'stack'); assert.equal(description.runtime, runtime);
    assert.equal(description.image, image); assert.equal(description.port, port); assert.equal(description.stack, fx.toUpperCase());
  }
  const windows = describeWebApp(site(undefined, { kind: 'app' }));
  assert.equal(windows.mode, 'unsupported'); assert.match(windows.reason, /Windows web apps are stored as records only/);
  assert.match(describeWebApp(site('PHP|8.3')).reason, /PHP\|8\.3 runtime stack is stored as a record only/);
  assert.match(describeWebApp(site('COMPOSE|abc')).reason, /Multi-container/);
  assert.match(describeWebApp(site('')).reason, /needs siteConfig.linuxFxVersion/);
});

test('ports follow WEBSITES_PORT, otherwise 80 then 8080 for containers and the stack default for code', () => {
  assert.deepEqual(appServicePorts(site('DOCKER|img')), [80, 8080]);
  assert.deepEqual(appServicePorts(site('DOCKER|img', { appSettings: [{ name: 'WEBSITES_PORT', value: '3000' }] })), [3000]);
  assert.deepEqual(appServicePorts(site('PYTHON|3.12')), [8000]);
  assert.deepEqual(appServicePorts(site('NODE|22-lts', { appSettings: [{ name: 'WEBSITES_PORT', value: 'abc' }] })), [8080]);
});

test('start commands use appCommandLine, then WEBSITE_STARTUP, then stack detection', () => {
  assert.equal(resolveStartCommand(site('NODE|22-lts', { appCommandLine: 'node dist/main.js' }), files({ 'server.js': '' })), 'node dist/main.js');
  assert.equal(resolveStartCommand(site('NODE|22-lts', { appSettings: [{ name: 'WEBSITE_STARTUP', value: 'node boot.js' }] }), files({})), 'node boot.js');
  assert.equal(resolveStartCommand(site('NODE|22-lts'), files({ 'package.json': '{"scripts":{"start":"node a.js"}}' })), 'npm start');
  assert.equal(resolveStartCommand(site('NODE|20-lts'), files({ 'package.json': '{"main":"./lib/entry.js"}', 'lib/entry.js': '' })), "node 'lib/entry.js'");
  assert.equal(resolveStartCommand(site('NODE|20-lts'), files({ 'app.js': '', 'index.js': '' })), 'node app.js');
  assert.equal(resolveStartCommand(site('NODE|20-lts'), files({ 'readme.md': '' })), null);
  assert.equal(resolveStartCommand(site('PYTHON|3.12'), files({ 'mysite/wsgi.py': '', 'manage.py': '' })),
    'python -m gunicorn --bind=0.0.0.0:8000 --timeout 600 mysite.wsgi');
  assert.equal(resolveStartCommand(site('PYTHON|3.12'), files({ 'application.py': '' })), 'python -m gunicorn --bind=0.0.0.0:8000 --timeout 600 application:app');
  assert.equal(resolveStartCommand(site('DOTNETCORE|8.0'), files({ 'Shop.runtimeconfig.json': '{}', 'Shop.dll': '' })), "dotnet 'Shop.dll'");
  assert.equal(resolveStartCommand(site('JAVA|21-java21'), files({ 'shop-1.0.jar': '' })), "java -jar 'shop-1.0.jar'");
  assert.equal(resolveStartCommand(site('JAVA|21-java21'), files({ 'app.jar': '', 'other.jar': '' })), "java -jar 'app.jar'");
});

test('launch plans carry settings, connection strings and platform variables', () => {
  const resource = site('PYTHON|3.12', { appSettings: [{ name: 'GREETING', value: 'hej' }, { name: 'Bad-Name', value: 'x' }],
    connectionStrings: [{ name: 'Orders Db', connectionString: 'Server=db', type: 'SQLAzure' }, { name: 'cache', connectionString: 'redis', type: 'RedisCache' }] });
  const plan = appServiceLaunchPlan(resource, files({ 'app.py': '' }));
  assert.equal(plan.mode, 'stack'); assert.equal(plan.imageReference, 'python:3.12-slim-bookworm');
  assert.deepEqual(plan.command, ['sh', '-c', 'python -m gunicorn --bind=0.0.0.0:8000 --timeout 600 app:app']);
  assert.equal(plan.env.GREETING, 'hej'); assert.equal(plan.env['Bad-Name'], undefined);
  assert.equal(plan.env.SQLAZURECONNSTR_Orders_Db, 'Server=db'); assert.equal(plan.env.REDISCACHECONNSTR_cache, 'redis');
  assert.equal(plan.env.PORT, '8000'); assert.equal(plan.env.WEBSITE_SITE_NAME, 'web1'); assert.equal(plan.env.WEBSITE_HOSTNAME, 'web1.azurewebsites.net');
  assert.equal(plan.env.WEBSITE_RESOURCE_GROUP, 'g'); assert.match(plan.env.PYTHONPATH, /\/home\/site\/wwwroot/);
  assert.equal(appServiceLaunchPlan(site('DOTNETCORE|8.0'), files({ 'A.runtimeconfig.json': '', 'A.dll': '' })).env.ASPNETCORE_URLS, 'http://+:8080');
  assert.equal(appServiceLaunchPlan(site('JAVA|21-java21'), files({ 'app.jar': '' })).env.SERVER_PORT, '8080');
  const container = appServiceLaunchPlan(site('DOCKER|shop:1', { appCommandLine: 'serve --port 80' }));
  assert.deepEqual(container.command, ['serve', '--port', '80']); assert.equal(container.mountContent, false);
  assert.match(appServiceLaunchPlan(site('NODE|22-lts')).error, /No content has been deployed/);
  assert.match(appServiceLaunchPlan(site('NODE|22-lts'), files({ 'x.txt': '' })).error, /No start command was detected/);
  assert.match(appServiceLaunchPlan(site(undefined, { kind: 'app' })).error, /Windows/);
  assert.equal(connectionStringVariable('db', 'PostgreSQL'), 'POSTGRESQLCONNSTR_db');
  assert.equal(connectionStringVariable('db', 'MySql'), 'MYSQLCONNSTR_db');
  assert.equal(connectionStringVariable('db', 'SQLServer'), 'SQLCONNSTR_db');
  assert.equal(connectionStringVariable('db', 'Custom'), 'CUSTOMCONNSTR_db');
});

test('swap moves non-sticky settings and swappable configuration, and keeps sticky and slot-specific values', () => {
  const production = { linuxFxVersion: 'NODE|20-lts', alwaysOn: true, appCommandLine: 'node old.js',
    appSettings: [{ name: 'SHARED', value: 'prod' }, { name: 'ENVIRONMENT', value: 'production' }, { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~3' }],
    connectionStrings: [{ name: 'db', connectionString: 'prod-db', type: 'Custom' }, { name: 'cache', connectionString: 'prod-cache', type: 'Custom' }] };
  const staging = { linuxFxVersion: 'NODE|22-lts', alwaysOn: false, appCommandLine: 'node new.js',
    appSettings: [{ name: 'SHARED', value: 'staging' }, { name: 'ENVIRONMENT', value: 'staging' }, { name: 'FUNCTIONS_EXTENSION_VERSION', value: '~4' }],
    connectionStrings: [{ name: 'db', connectionString: 'staging-db', type: 'Custom' }, { name: 'cache', connectionString: 'staging-cache', type: 'Custom' }] };
  const result = swapSiteConfigs(staging, production, { appSettingNames: ['ENVIRONMENT'], connectionStringNames: ['db'] });
  const settings = config => Object.fromEntries(config.appSettings.map(item => [item.name, item.value]));
  const connections = config => Object.fromEntries(config.connectionStrings.map(item => [item.name, item.connectionString]));
  assert.equal(result.target.linuxFxVersion, 'NODE|22-lts'); assert.equal(result.target.appCommandLine, 'node new.js');
  assert.equal(result.target.alwaysOn, true); assert.equal(result.source.alwaysOn, false);
  assert.deepEqual(settings(result.target), { ENVIRONMENT: 'production', FUNCTIONS_EXTENSION_VERSION: '~3', SHARED: 'staging' });
  assert.deepEqual(settings(result.source), { ENVIRONMENT: 'staging', FUNCTIONS_EXTENSION_VERSION: '~4', SHARED: 'prod' });
  assert.deepEqual(connections(result.target), { db: 'prod-db', cache: 'staging-cache' });
  assert.deepEqual(connections(result.source), { db: 'staging-db', cache: 'prod-cache' });
});

test('zip packages are read safely', () => {
  const entries = readZipEntries(zip({ 'server.js': 'console.log(1)', 'lib/a.txt': 'a', 'empty.txt': '' }));
  assert.deepEqual(entries.map(item => [item.name, item.data.toString()]), [['server.js', 'console.log(1)'], ['lib/a.txt', 'a'], ['empty.txt', '']]);
  assert.equal(readZipEntries(zip({ 'a.txt': 'stored' }, { stored: true }))[0].data.toString(), 'stored');
  assert.throws(() => readZipEntries(zip({ '../escape.txt': 'x' })), ZipArchiveError);
  assert.throws(() => readZipEntries(zip({ '/abs.txt': 'x' })), ZipArchiveError);
  assert.throws(() => readZipEntries(Buffer.from('not a zip at all, definitely not')), ZipArchiveError);
  assert.throws(() => readZipEntries(zip({ 'a.txt': 'x'.repeat(100) }), { maxBytes: 10 }), /too large/);
});
