import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { appServicePlatformSettings, createNativeFunctionsPlatform } from '../../azure-data-plane/src/native-functions-platform.mjs';
import { createFlowRecorder } from '../../azure-data-plane/src/flow-recorder.mjs';
import { checkAppCalls } from './support/app-calls.mjs';
import { send } from './support/limited-emulator.mjs';

test('native Functions hosts receive the App Service host name and a per-site encryption key', () => {
  const site = { name: 'support-mcp', properties: {} };
  const first = appServicePlatformSettings(site), second = appServicePlatformSettings(site);
  assert.equal(first.WEBSITE_HOSTNAME, 'support-mcp.azurewebsites.net');
  assert.match(first.WEBSITE_AUTH_ENCRYPTION_KEY, /^[0-9A-F]{64}$/);
  assert.notEqual(first.WEBSITE_AUTH_ENCRYPTION_KEY, second.WEBSITE_AUTH_ENCRYPTION_KEY);
  assert.equal(appServicePlatformSettings({ name: 'x', properties: { defaultHostName: 'x.example.test' } }).WEBSITE_HOSTNAME, 'x.example.test');
});

const needsShell = { skip: process.platform === 'win32' && 'needs a shell script on PATH' };

/** Prepares the platform of the app `worker` with loopback in place of a Docker network. */
async function prepareWorker(t, options = {}, settings = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-functions-identity-')), { PATH } = process.env;
  t.after(async () => { process.env.PATH = PATH; await rm(directory, { recursive: true, force: true }); });
  // Stands in for Docker: every command succeeds, and the network it reports has loopback as its gateway.
  await writeFile(join(directory, 'docker'), `#!/bin/sh\necho '[{"IPAM":{"Config":[{"Gateway":"127.0.0.1"}]}}]'\n`, { mode: 0o755 });
  process.env.PATH = `${directory}${delimiter}${PATH}`;
  const group = '/subscriptions/11111111-1111-4111-8111-111111111111/resourceGroups/fixture/providers';
  const serve = () => (_req, res) => res.end();
  const prepare = createNativeFunctionsPlatform({ checkBridge: async () => {}, dockerWorkloads: true, store: { resources: new Map() }, ...options,
    identityService: { bind: () => ({ identityHeader: 'local-header', handler: (_req, res) => res.end('identity'), revoke() {} }) },
    storageRouter: () => ({ account: () => ({ resourceId: `${group}/Microsoft.Storage/storageAccounts/workerhost` }), blobHandler: serve, queueHandler: serve, tableHandler: serve }) });
  const platform = await prepare({ signal: new AbortController().signal, directory, resource: { id: `${group}/Microsoft.Web/sites/worker`, name: 'worker', properties: { siteConfig: { appSettings: [
    { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' }, { name: 'AzureWebJobsStorage__accountName', value: 'workerhost' }, ...Object.entries(settings).map(([name, value]) => ({ name, value }))] } } } });
  t.after(() => platform.dispose());
  return { platform, directory };
}

test('the identity endpoint of a Functions app checks Host and Origin', needsShell, async t => {
  const { platform } = await prepareWorker(t);
  const port = new URL(platform.env.IDENTITY_ENDPOINT).port;
  const ask = headers => send(port, 'GET', '/MSI/token', { headers });
  assert.equal((await ask({})).text, 'identity');
  assert.match((await ask({ host: 'rebind.attacker.example' })).text, /HostNotAllowed/);
  assert.match((await ask({ origin: 'https://evil.example' })).text, /OriginNotAllowed/);
});

test('the calls of a Functions app are recorded, and covered only for the hosts wired for it over HTTP', needsShell, async t => {
  const flow = createFlowRecorder();
  const { platform, directory } = await prepareWorker(t, { flow,
    serviceEndpoints: [{ setting: 'OPENAI_ENDPOINT', hostPattern: /^pilot\.openai\.azure\.com$/, handler: () => (_req, res) => res.end() }],
    tcpEndpoints: [{ setting: 'SQL_HOST', hostPattern: /^pilot\.database\.windows\.net$/, start: async () => ({ async dispose() {} }) }] },
  { OPENAI_ENDPOINT: 'https://pilot.openai.azure.com/', SQL_HOST: 'pilot.database.windows.net' });
  await checkAppCalls({ flow, platform, endpoint: platform.env.AzureWebJobsStorage__queueServiceUri, ca: await readFile(join(directory, 'platform-ca.pem')), app: 'worker.azurewebsites.net',
    covered: ['workerhost.queue.core.windows.net', 'workerhost.blob.core.windows.net', 'pilot.openai.azure.com'],
    uncovered: ['pilot.database.windows.net', 'workerhost.file.core.windows.net', 'other.queue.core.windows.net', 'api.example.com'] });
});
