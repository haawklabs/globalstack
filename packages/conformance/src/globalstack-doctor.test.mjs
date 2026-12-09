import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checks, formatDoctor, runDoctor, systemContext } from '../../../apps/emulator/doctor.mjs';
import { createLocalCertificate } from '../../core/src/local-certificate.mjs';
import { globalstackVersion } from '../../core/src/version.mjs';
import { main } from '../../../apps/emulator/cli.mjs';

const context = (overrides = {}) => systemContext({ env: {}, nodeVersion: '22.23.0', home: '/data', health: async () => null, portFree: async () => true,
  run: async () => ({ code: 0, stdout: '29.0.0\n', stderr: '' }), read: async () => null, ...overrides });
const one = async (id, overrides) => (await runDoctor(context(overrides), checks.filter(check => check.id === id))).checks[0];
const healthy = async () => ({ status: 'ok', version: globalstackVersion });

test('every check has an id, a title and a result with a status and detail', async () => {
  const report = await runDoctor(context());
  assert.deepEqual(report.checks.map(check => check.id), ['node.version', 'emulator.running', 'ports.free', 'docker.daemon', 'docker.workloads', 'docker.images',
    'env.identity', 'env.hosts', 'tls.certificate', 'tools.terraform', 'tools.azure-cli', 'tools.pulumi']);
  for (const check of report.checks) {
    assert.ok(check.title && check.detail, check.id);
    assert.ok(['pass', 'warn', 'fail', 'skip'].includes(check.status), check.id);
    if (['warn', 'fail'].includes(check.status)) assert.ok(check.fix, `${check.id} has no fix`);
  }
  assert.equal(report.version, globalstackVersion);
  assert.equal(Object.values(report.summary).reduce((sum, value) => sum + value, 0), report.checks.length);
});

test('Node.js, the running emulator and ports pass and fail', async () => {
  assert.equal((await one('node.version')).status, 'pass');
  assert.equal((await one('node.version', { nodeVersion: '24.1.0' })).status, 'pass');
  const old = await one('node.version', { nodeVersion: '22.22.9' });
  assert.deepEqual([old.status, old.fix], ['fail', 'Install Node.js 22.23.0 or later.']);

  assert.equal((await one('emulator.running')).status, 'warn');
  assert.equal((await one('emulator.running', { health: async () => { throw new Error('refused'); } })).status, 'warn');
  assert.match((await one('emulator.running', { health: async () => ({ status: 'ok', version: globalstackVersion, tls: { port: 4771 } }) })).detail, /HTTPS on port 4771$/);
  assert.match((await one('emulator.running', { health: async () => ({ status: 'ok', version: '0.0.1' }) })).detail, /is running, but this command is version/);

  assert.equal((await one('ports.free')).status, 'pass');
  assert.equal((await one('ports.free', { health: healthy })).status, 'skip');
  const busy = await one('ports.free', { portFree: async port => port === 10000 ? 'EADDRINUSE' : true });
  assert.equal(busy.status, 'fail');
  assert.equal(busy.detail, 'Not available: 10000 (Blob storage, GLOBALSTACK_BLOB_PORT) is in use.');
  const moved = await one('ports.free', { env: { GLOBALSTACK_BLOB_PORT: '0', GLOBALSTACK_QUEUE_PORT: 'off', GLOBALSTACK_TABLE_PORT: 'table' }, portFree: async port => port === 10000 ? 'EADDRINUSE' : true });
  assert.equal(moved.detail, 'Not available: GLOBALSTACK_TABLE_PORT=table is not a port.');
});

test('Docker checks pass and fail', async () => {
  assert.deepEqual([(await one('docker.daemon')).status, (await one('docker.daemon')).detail], ['pass', 'Docker 29.0.0']);
  assert.equal((await one('docker.daemon', { run: async () => ({ code: 'ENOENT', stdout: '', stderr: '' }) })).status, 'warn');
  assert.equal((await one('docker.daemon', { run: async () => ({ code: 1, stdout: '', stderr: 'permission denied while trying to connect to the Docker daemon socket' }) })).status, 'fail');
  assert.equal((await one('docker.daemon', { run: async () => ({ code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }) })).status, 'warn');

  assert.equal((await one('docker.workloads')).status, 'pass');
  assert.equal((await one('docker.workloads', { env: { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1' } })).status, 'pass');
  assert.equal((await one('docker.workloads', { env: { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: 'true' }, run: async () => ({ code: 1, stdout: '', stderr: '' }) })).status, 'fail');

  const images = 'ghcr.io/haawklabs/globalstack/azure-emulator:local\nghcr.io/haawklabs/globalstack/azure-bicep:local\n';
  const present = await one('docker.images', { run: async (command, args) => ({ code: 0, stdout: args[0] === 'images' ? images : '29.0.0', stderr: '' }) });
  assert.deepEqual([present.status, present.detail.startsWith('2 local GlobalStack images: ')], ['pass', true]);
  assert.equal((await one('docker.images', { run: async (command, args) => ({ code: 0, stdout: args[0] === 'images' ? '' : '29.0.0', stderr: '' }) })).status, 'warn');
  assert.equal((await one('docker.images', { run: async () => ({ code: 1, stdout: '', stderr: '' }) })).status, 'skip');
});

test('a subscription variable that is not the local identity gets a warning that names it and hides its value', async () => {
  assert.equal((await one('env.identity')).status, 'pass');
  const other = '12345678-1234-1234-1234-123456789abc';
  const stray = await one('env.identity', { env: { ARM_SUBSCRIPTION_ID: other, AZURE_TENANT_ID: '00000000-0000-0000-0000-000000000000' } });
  assert.equal(stray.status, 'warn');
  assert.match(stray.detail, /^ARM_SUBSCRIPTION_ID is set to a value that is not the local identity\./);
  assert.equal(JSON.stringify(stray).includes(other), false);
  const two = await one('env.identity', { env: { ARM_SUBSCRIPTION_ID: other, AZURE_CLIENT_ID: other } });
  assert.match(two.detail, /^ARM_SUBSCRIPTION_ID, AZURE_CLIENT_ID are set/);
  const chosen = await one('env.identity', { env: { GLOBALSTACK_AZURE_SUBSCRIPTION_ID: other, ARM_SUBSCRIPTION_ID: other } });
  assert.deepEqual([chosen.status, chosen.detail], ['pass', 'Local identity overridden on purpose by GLOBALSTACK_AZURE_SUBSCRIPTION_ID.']);

  assert.equal((await one('env.hosts')).status, 'pass');
  const open = await one('env.hosts', { env: { GLOBALSTACK_HOST: '0.0.0.0', GLOBALSTACK_ALLOWED_HOSTS: 'globalstack-azure' } });
  assert.equal(open.status, 'warn');
  assert.match(open.detail, /Allowed hosts: globalstack-azure\.$/);
});

test('tool configuration checks pass and fail', async () => {
  assert.equal((await one('tools.terraform')).status, 'skip');
  assert.equal((await one('tools.terraform', { env: { ARM_CLIENT_ID: 'x', ARM_SUBSCRIPTION_ID: 'y' } })).status, 'warn');
  assert.equal((await one('tools.terraform', { env: { ARM_METADATA_HOSTNAME: 'localhost:4771' } })).status, 'pass');
  assert.equal((await one('tools.terraform', { env: { ARM_ENDPOINT: 'http://127.0.0.1:4770' } })).status, 'pass');
  assert.equal((await one('tools.terraform', { env: { ARM_METADATA_HOSTNAME: 'management.azure.com' } })).status, 'warn');

  assert.equal((await one('tools.azure-cli')).status, 'skip');
  const config = name => async file => file === '/data/.azure/config' ? `[core]\noutput = json\n\n[cloud]\nname = ${name}\n` : null;
  assert.equal((await one('tools.azure-cli', { read: config('GlobalStack') })).status, 'pass');
  const azure = await one('tools.azure-cli', { read: config('AzureCloud') });
  assert.deepEqual([azure.status, azure.detail], ['warn', 'The active cloud in /data/.azure is AzureCloud, so az commands in this shell go to Azure.']);
  assert.equal((await one('tools.azure-cli', { read: async () => '[core]\noutput = json\n' })).status, 'warn');
  assert.equal((await one('tools.azure-cli', { env: { AZURE_CONFIG_DIR: '/data/gs' }, read: async file => file === '/data/gs/config' ? '[cloud]\nname = GlobalStack\n' : null })).status, 'pass');

  assert.equal((await one('tools.pulumi')).status, 'skip');
  assert.equal((await one('tools.pulumi', { env: { PULUMI_BACKEND_URL: 'file:///data' } })).status, 'warn');
  assert.equal((await one('tools.pulumi', { env: { PULUMI_BACKEND_URL: 'file:///data', ARM_ENDPOINT: 'http://localhost:4770' } })).status, 'pass');

  assert.equal((await one('tls.certificate')).status, 'skip');
  assert.equal((await one('tls.certificate', { read: async () => createLocalCertificate().cert })).status, 'pass');
  assert.equal((await one('tls.certificate', { read: async () => createLocalCertificate({ days: 5 }).cert })).status, 'warn');
});

test('a check that throws is reported as failed and the rest still run', async () => {
  const report = await runDoctor(context(), [{ id: 'broken', title: 'Broken', run: async () => { throw new Error('boom'); } }, checks[0]]);
  assert.deepEqual(report.checks.map(check => check.status), ['fail', 'pass']);
  assert.equal(report.checks[0].detail, 'The check itself failed: boom');
  const text = formatDoctor(report);
  assert.match(text, /^FAIL {2}Broken: The check itself failed: boom\n {6}Fix: /m);
  assert.match(text, /\n1 ok, 0 warnings, 1 failed, 0 skipped\.$/);
});

test('globalstack doctor prints the report, and --json lists every check', async () => {
  const io = () => { const out = { text: '' }; return { out, streams: { stdout: { write: text => { out.text += text; } }, stderr: { write: () => {} } } }; };
  const human = io();
  const code = await main(['doctor', '--endpoint', 'http://127.0.0.1:1'], human.streams);
  assert.ok([0, 1].includes(code));
  assert.match(human.out.text, /^GlobalStack .+ doctor\n\n/);
  assert.match(human.out.text, /WARN {2}Running emulator: No GlobalStack answers at http:\/\/127\.0\.0\.1:1\./);
  const json = io();
  await main(['doctor', '--json', '--endpoint', 'http://127.0.0.1:1'], json.streams);
  const report = JSON.parse(json.out.text);
  assert.equal(report.checks.length, checks.length);
  assert.ok(report.checks.every(check => check.id && check.status && check.detail));
});
