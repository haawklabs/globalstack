import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { createWorld } from '../../../apps/emulator/world.mjs';
import { ensureLocalCertificate } from '../../core/src/local-certificate.mjs';
import { emulator, send } from './support/limited-emulator.mjs';

const foreignHost = 'rebind.attacker.example', foreignOrigin = 'https://evil.example';
const upgrade = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64') };
// AMQP over TLS carries no HTTP. The other two need Docker workloads or a PostgreSQL backend; Cosmos DB has its own test below.
const notHttp = ['amqps'], notOpened = ['containerApps', 'cosmos'];
const everywhere = ['localhost', '127.0.0.1', '[::1]', '10.0.0.5', '169.254.169.254', 'management.azure.com', 'globalstack', 'globalstack-azure', 'emulator.internal'];
const alsoAccepted = {
  entra: ['login.microsoftonline.com', 'entra.example.test:10012'],
  graph: ['graph.microsoft.com', 'graph.example.test'],
  imds: ['host.docker.internal:10016'],
  iotHub: ['hub.azure-devices.net'],
  iotHubMqtt: ['hub.azure-devices.net'],
};

test('every listener refuses a foreign Host or Origin and accepts the names clients use', { timeout: 120_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'globalstack-host-check-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { certFile, keyFile } = await ensureLocalCertificate(directory);
  const env = await emulator(t, { GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory, GLOBALSTACK_IOTHUB_MQTT_PORT: '0',
    GLOBALSTACK_IOTHUB_TLS_CERT_FILE: certFile, GLOBALSTACK_IOTHUB_TLS_KEY_FILE: keyFile,
    GLOBALSTACK_ALLOWED_HOSTS: 'globalstack,globalstack-azure,emulator.internal',
    GLOBALSTACK_ENTRA_PUBLIC_URL: 'http://entra.example.test:10012', GLOBALSTACK_GRAPH_PUBLIC_URL: 'https://graph.example.test' });
  const client = fork(fileURLToPath(new URL('./support/https-client.mjs', import.meta.url)), [], { env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_EXTRA_CA_CERTS: certFile } });
  t.after(() => { client.kill('SIGKILL'); });
  const secure = async (port, path, headers) => {
    // Sent as bytes, so that the certificate is checked for localhost and not for the Host header.
    const lines = [`GET ${path} HTTP/1.1`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), ...(headers.connection ? [] : ['connection: close']), '', ''];
    client.send({ port, servername: 'localhost', bytes: Buffer.from(lines.join('\r\n')).toString('base64') });
    const [answer] = await once(client, 'message');
    assert.equal(answer.error, undefined);
    const text = Buffer.from(answer.bytes, 'base64').toString('utf8');
    return { status: Number(text.split(' ')[1]), text };
  };

  const listeners = [...Object.keys(env.ports), 'tls'].filter(name => !notHttp.includes(name));
  assert.deepEqual([...listeners, ...notHttp, ...notOpened].sort(), [...endpointDefinitions.map(({ name }) => name), 'grader', 'tls'].sort());
  const ask = (name, headers) => name === 'iotHubMqtt' ? secure(env.ports.iotHubMqtt, '/$iothub/websocket', headers)
    : name === 'tls' ? secure(env.tls.port, '/', headers) : send(env.ports[name], 'GET', '/', { headers });
  // Over TLS only the first bytes are read, and the MQTT listener sends no body.
  const refused = (name, answer, code) => answer.status === 403 && (['iotHubMqtt', 'tls'].includes(name) || answer.text.includes(code));

  async function check() {
    const wrong = [];
    for (const name of listeners) {
      if (!refused(name, await ask(name, { host: foreignHost }), 'HostNotAllowed')) wrong.push(`${name}: foreign Host`);
      if (!refused(name, await ask(name, { host: 'localhost', origin: foreignOrigin }), 'OriginNotAllowed')) wrong.push(`${name}: foreign Origin`);
      if (refused(name, await ask(name, { host: 'localhost', origin: 'http://localhost:3000' }), 'NotAllowed')) wrong.push(`${name}: loopback Origin refused`);
      // An upgrade goes past the request handler as soon as a listener has an upgrade handler, which then needs a check of its own.
      for (const headers of [{ host: foreignHost }, { host: 'localhost', origin: foreignOrigin }]) {
        if ((await ask(name, { ...headers, ...upgrade })).status !== 403) wrong.push(`${name}: upgrade with ${JSON.stringify(headers)}`);
      }
      if ((await ask(name, { host: 'localhost', ...upgrade })).status === 403) wrong.push(`${name}: upgrade refused`);
      for (const host of [...everywhere, ...alsoAccepted[name] ?? []]) {
        const answer = await ask(name, { host });
        if (answer.status === null || refused(name, answer, 'HostNotAllowed')) wrong.push(`${name}: ${host} refused`);
      }
    }
    return wrong;
  }
  assert.deepEqual(await check(), []);
  // The world a reset builds has listeners of its own.
  assert.equal((await env.grader('/reset', 'POST')).status, 200);
  assert.deepEqual(await check(), []);
});

test('the Cosmos DB listener has the check', async t => {
  const world = await createWorld({ cosmosItems: {} });
  t.after(() => world.dispose());
  const server = world.servers.cosmos;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  assert.match((await send(server.address().port, 'GET', '/', { host: foreignHost })).text, /HostNotAllowed/);
  assert.match((await send(server.address().port, 'GET', '/', { host: 'localhost', headers: { origin: foreignOrigin } })).text, /OriginNotAllowed/);
  assert.equal((await send(server.address().port, 'GET', '/', { host: foreignHost, headers: upgrade })).status, 403);
  assert.doesNotMatch((await send(server.address().port, 'GET', '/', { host: 'acct.documents.azure.com' })).text, /HostNotAllowed/);
});
