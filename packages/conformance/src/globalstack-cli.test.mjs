import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { formatEnvironment, helpText, main, parseCli, startEnvironment, startFailureMessage, toolEnvironment, UsageError } from '../../../apps/emulator/cli.mjs';

const bin = fileURLToPath(new URL('../../../bin/globalstack.mjs', import.meta.url));
const { version } = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
const baseEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
const run = (args, env = {}) => promisify(execFile)(process.execPath, [bin, ...args], { env: { ...baseEnv, ...env }, timeout: 20000 })
  .then(result => ({ code: 0, ...result }), error => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }));

async function capture(argv) {
  let stdout = '', stderr = '';
  const code = await main(argv, { stdout: { write: text => { stdout += text; } }, stderr: { write: text => { stderr += text; } } });
  return { code, stdout, stderr };
}

async function startCli(args, env = {}) {
  const child = spawn(process.execPath, [bin, ...args], { env: { ...baseEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  let stdout = '', stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const stop = async signal => {
    if (child.exitCode === null && !child.signalCode) child.kill(signal);
    const force = setTimeout(() => child.kill('SIGKILL'), 5000);
    try { return await exit; } finally { clearTimeout(force); }
  };
  try {
    const endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Startup timed out: ${stderr}`)), 20000);
      child.stdout.on('data', chunk => {
        stdout += chunk;
        const match = stdout.match(/Health: (http:\/\/\S+)\/_globalstack\/health/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      exit.then(([code]) => { clearTimeout(timer); reject(new Error(`Startup exited with ${code}: ${stderr}`)); });
    });
    return { endpoint, banner: () => stdout, stderr: () => stderr, stop };
  } catch (error) {
    await stop('SIGKILL');
    throw error;
  }
}

test('arguments select a command, default to start and reject invalid input', () => {
  assert.deepEqual(parseCli([]), { command: 'start', named: false, values: {}, help: false, version: false });
  assert.deepEqual(parseCli(['--port', '4780', '--host', '0.0.0.0', '--random-ports']).values, { port: '4780', host: '0.0.0.0', 'random-ports': true });
  assert.deepEqual(parseCli(['start', '-p', '0']).values, { port: '0' });
  assert.equal(parseCli(['status', '--endpoint', 'http://127.0.0.1:1', '--json']).command, 'status');
  assert.equal(parseCli(['env', '--shell', 'powershell']).values.shell, 'powershell');
  assert.equal(parseCli(['status', '--help']).help, true);
  assert.equal(parseCli(['-v']).version, true);
  for (const argv of [['deploy'], ['--port', 'abc'], ['--port', '70000'], ['--port', '-1'], ['status', '--port', '1'], ['start', 'extra'], ['env', '--shell', 'csh'], ['--nope']]) {
    assert.throws(() => parseCli(argv), UsageError, argv.join(' '));
  }
});

test('flags override variables and random ports leave explicit ports alone', () => {
  assert.deepEqual(startEnvironment({}, {}), {});
  assert.deepEqual(startEnvironment({ port: '4780', host: '0.0.0.0' }, { GLOBALSTACK_ARM_PORT: '1' }),
    { GLOBALSTACK_HOST: '0.0.0.0', GLOBALSTACK_ARM_HOST: '0.0.0.0', GLOBALSTACK_IMDS_HOST: '0.0.0.0', GLOBALSTACK_ARM_PORT: '4780' });
  const random = startEnvironment({ port: '4780', 'random-ports': true }, { GLOBALSTACK_BLOB_PORT: '10000', GLOBALSTACK_IOTHUB_MQTT_PORT: 'off' });
  assert.equal(random.GLOBALSTACK_ARM_PORT, '4780');
  assert.equal(random.GLOBALSTACK_BLOB_PORT, undefined);
  assert.equal(random.GLOBALSTACK_IOTHUB_MQTT_PORT, undefined);
  assert.equal(random.GLOBALSTACK_QUEUE_PORT, '0');
  assert.equal(Object.keys(random).length, endpointDefinitions.length - 2);
});

test('version and help are printed without starting anything', async () => {
  assert.deepEqual(await run(['--version']), { code: 0, stdout: `${version}\n`, stderr: '' });
  const help = await run(['--help']);
  assert.equal(help.code, 0);
  for (const text of ['Usage: globalstack [command] [options]', 'start', 'status', 'env', '--version']) assert.ok(help.stdout.includes(text), text);
  const startHelp = await capture(['start', '--help']);
  assert.equal(startHelp.stdout, `${helpText('start')}\n`);
  for (const text of ['--port', '--host', '--random-ports', ...endpointDefinitions.map(definition => definition.env)]) assert.ok(startHelp.stdout.includes(text), text);
  assert.ok((await capture(['status', '--help'])).stdout.includes('--endpoint'));
  assert.ok((await capture(['env', '--help'])).stdout.includes('eval "$(globalstack env)"'));
  const unknown = await run(['deploy']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown command "deploy"/);
});

test('env output is safe to evaluate in each shell', () => {
  const variables = toolEnvironment(new URL('http://127.0.0.1:4780'), { blob: 'http://127.0.0.1:10000' },
    { subscriptionId: 'sub', tenantId: 'tenant', clientId: 'client', clientSecret: "it's", accessToken: 'token' });
  assert.equal(variables.ARM_ENDPOINT, 'http://127.0.0.1:4780');
  assert.equal(variables.ARM_RESOURCE_MANAGER_ENDPOINT, 'http://127.0.0.1:4780/');
  assert.equal(variables.ARM_METADATA_HOSTNAME, '127.0.0.1:4780');
  assert.equal(variables.AZURE_STORAGE_BLOB_ENDPOINT, 'http://127.0.0.1:10000');
  assert.equal(variables.AZURE_STORAGE_QUEUE_ENDPOINT, undefined);
  assert.ok(formatEnvironment(variables).includes("export ARM_CLIENT_SECRET='it'\\''s'"));
  assert.ok(formatEnvironment(variables, 'powershell').includes("$env:ARM_CLIENT_SECRET = 'it''s'"));
});

test('a start failure names the variable and flag that move a busy port', () => {
  const busy = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE', port: 10000, address: '127.0.0.1', globalstackEndpoint: 'blob' });
  assert.match(startFailureMessage(busy), /port 10000 on 127\.0\.0\.1 \(Blob storage\) is already in use/);
  assert.match(startFailureMessage(busy), /Set GLOBALSTACK_BLOB_PORT/);
  assert.doesNotMatch(startFailureMessage(busy), /--port/);
  assert.equal(startFailureMessage(new Error('boom')), 'Unable to start GlobalStack: boom');
});

test('status lists the Azure SQL listener and its port variable', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    status: 'ok', endpoints: { sql: { port: 1433, scheme: 'tds' } },
  }));
  const result = await capture(['status', '--endpoint', 'http://emulator.test:4770']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^  Azure SQL\s+tds:\/\/127\.0\.0\.1:1433\s+GLOBALSTACK_SQL_PORT$/m);
});

test('status lists a listener that this version of the CLI does not know', async t => {
  const health = { status: 'ok', version: '9.9.9', endpoints: { arm: { port: 4770, scheme: 'http' }, blob: { port: 10000, scheme: 'http' }, futureService: { port: 6380, scheme: 'https' } } };
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(health)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const result = await capture(['status', '--endpoint', `http://127.0.0.1:${server.address().port}`]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /GlobalStack 9\.9\.9 is running\./);
  assert.match(result.stdout, /Blob storage\s+http:\/\/127\.0\.0\.1:10000\s+GLOBALSTACK_BLOB_PORT/);
  assert.match(result.stdout, /^  futureService\s+https:\/\/127\.0\.0\.1:6380$/m);
  assert.doesNotMatch(result.stdout, /undefined/);
});

test('start on random ports, status, env and a clean shutdown', { timeout: 60000 }, async t => {
  const instance = await startCli(['start', '--random-ports']);
  t.after(() => instance.stop('SIGKILL'));
  assert.ok(instance.banner().includes(`GlobalStack ${version} is ready.`));
  for (const label of ['Management API', 'Blob storage', 'Key Vault', 'Local portal']) assert.ok(instance.banner().includes(label), label);

  const health = await (await fetch(`${instance.endpoint}/_globalstack/health`)).json();
  assert.equal(health.status, 'ok');
  assert.equal(health.version, version);
  assert.equal(`http://127.0.0.1:${health.endpoints.arm.port}`, instance.endpoint);
  assert.deepEqual(health.endpoints.blob, { port: health.endpoints.blob.port, scheme: 'http' });
  assert.notEqual(health.endpoints.blob.port, 10000);

  const status = await run(['status', '--endpoint', instance.endpoint]);
  assert.equal(status.code, 0, status.stderr);
  assert.ok(status.stdout.includes(`GlobalStack ${version} is running.`));
  assert.ok(status.stdout.includes(`http://127.0.0.1:${health.endpoints.blob.port}`));
  const statusJson = await run(['status', '--json'], { GLOBALSTACK_ENDPOINT: instance.endpoint });
  assert.deepEqual(JSON.parse(statusJson.stdout).endpoints, health.endpoints);

  const env = await run(['env', '--endpoint', instance.endpoint]);
  assert.equal(env.code, 0, env.stderr);
  assert.ok(env.stdout.includes(`export ARM_ENDPOINT='${instance.endpoint}'`));
  assert.ok(env.stdout.includes(`export AZURE_STORAGE_BLOB_ENDPOINT='http://127.0.0.1:${health.endpoints.blob.port}'`));
  for (const line of env.stdout.trim().split('\n')) assert.match(line, /^(# .*|export [A-Z_]+='[^']*')$/);

  await t.test('a busy port fails with the variable and flag to change', async () => {
    const busy = await run(['start', '--random-ports', '--port', String(health.endpoints.arm.port)]);
    assert.equal(busy.code, 1);
    assert.match(busy.stderr, new RegExp(`port ${health.endpoints.arm.port} on 127\\.0\\.0\\.1 \\(Management API\\) is already in use`));
    assert.match(busy.stderr, /Set GLOBALSTACK_ARM_PORT to another port, or pass --port <n>/);
    assert.doesNotMatch(busy.stderr, /\n\s+at /);
  });

  // An open portal stream must not hold the process open on shutdown.
  const stream = await fetch(`http://127.0.0.1:${health.endpoints.portal.port}/api/stream`).catch(() => null);
  const [code, signal] = await instance.stop('SIGTERM');
  await stream?.body?.cancel().catch(() => {});
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.ok(instance.stderr().includes('Stopping GlobalStack.'));
  const down = await run(['status', '--endpoint', instance.endpoint]);
  assert.equal(down.code, 1);
  assert.match(down.stderr, /is not reachable/);
});

test('SIGINT also stops the emulator cleanly', { timeout: 60000 }, async () => {
  const instance = await startCli(['--random-ports', '--port', '0']);
  const [code, signal] = await instance.stop('SIGINT');
  assert.deepEqual([code, signal], [0, null]);
});
