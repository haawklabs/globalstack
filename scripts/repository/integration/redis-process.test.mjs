import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connect } from 'node:tls';
import { promisify } from 'node:util';
import { endpointDefinitions } from '../../../apps/emulator/endpoints.mjs';
import { redisImage } from '../../../packages/azure-data-plane/src/redis-gateway.mjs';
const docker = promisify(execFile);
const containers = async () => (await docker('docker', ['ps', '-aq', '--filter', 'label=globalstack.engine=redis'],
  { timeout: 10000 })).stdout.trim().split('\n').filter(Boolean).sort();
test('the emulator serves isolated Redis caches over TLS and removes their containers', { timeout: 360000 }, async t => {
  const before = await containers();
  const directory = await mkdtemp(join(tmpdir(), 'gs-redis-process-'));
  const child = fork(new URL('../../../apps/emulator/server.mjs', import.meta.url), [], { silent: true, env: {
    ...Object.fromEntries(endpointDefinitions.map(({ env }) => [env, '0'])), PATH: process.env.PATH, GLOBALSTACK_OUTBOUND: 'deny', GLOBALSTACK_IOTHUB_MQTT_PORT: 'off',
    GLOBALSTACK_REDIS_PORT: '0', GLOBALSTACK_TLS_DIR: directory, GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1',
    GLOBALSTACK_WORKLOAD_GATEWAY: process.env.GLOBALSTACK_WORKLOAD_GATEWAY,
  } });
  const exited = once(child, 'exit');
  const keysSeen = new Set();
  let disclosed = false;
  for (const stream of [child.stdout, child.stderr]) {
    let tail = '';
    stream.on('data', chunk => {
      const text = tail + chunk;
      disclosed ||= [...keysSeen].some(key => text.includes(key));
      tail = text.slice(-128);
    });
  }
  t.after(async () => {
    child.kill('SIGTERM');
    const deadline = new AbortController();
    try {
      const [code] = await Promise.race([exited, delay(60000, undefined, { signal: deadline.signal }).then(() => {
        child.kill('SIGKILL');
        throw new Error('Emulator did not stop within 60 seconds.');
      })]);
      assert.equal(code, 0, 'Emulator exit code');
      assert.deepEqual(await containers(), before);
      assert.equal(disclosed, false, 'The emulator logged an access key.');
    } finally {
      deadline.abort();
      await rm(directory, { recursive: true, force: true });
    }
  });
  const [ready] = await Promise.race([once(child, 'message', { signal: AbortSignal.timeout(30000) }), exited]);
  assert.equal(ready?.type, 'ready');
  assert.ok(ready.ports.redis > 0);
  const ca = await readFile(ready.redisCertificateFile);
  const group = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/redis-process';
  const cache = name => `${group}/providers/Microsoft.Cache/redis/${name}`;
  const deployed = { location: 'eastus', properties: { sku: { name: 'Basic', family: 'C', capacity: 0 }, enableNonSslPort: true } };
  async function arm(method, path, body, version = '2023-08-01') {
    const res = await fetch(`http://127.0.0.1:${ready.ports.arm}${path}?api-version=${version}`, {
      method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
    assert.ok(res.ok, `${method} ${path} returned ${res.status}`);
    return JSON.parse(await res.text() || 'null');
  }
  async function deploy(name) {
    await arm('PUT', cache(name), deployed);
    for (let i = 0; i < 40; i++) {
      if ((await arm('GET', cache(name))).properties.provisioningState !== 'Succeeded') { await delay(200); continue; }
      const keys = await arm('POST', cache(name) + '/listKeys');
      for (const key of Object.values(keys)) keysSeen.add(key);
      return keys;
    }
    assert.fail('Cache did not finish provisioning.');
  }
  const alias = name => name + '.redis.localhost';
  async function redis(name, key, args, { user, refusal } = {}) {
    let result;
    try {
      result = await docker('docker', ['run', '--rm', '--pull', 'never', '--network', 'host', '--cap-drop', 'ALL',
        '--entrypoint', 'redis-cli', '-e', 'REDISCLI_AUTH', '-v', `${ready.redisCertificateFile}:/ca.crt:ro`,
        redisImage, '--raw', '-e', '--tls', '--sni', alias(name), '--cacert', '/ca.crt', '-h', '127.0.0.1',
        '-p', String(ready.ports.redis), ...(user ? ['--user', user] : []), ...args],
      { env: { ...process.env, REDISCLI_AUTH: key }, timeout: 150000, maxBuffer: 16384 });
    } catch (error) { result = error; }
    const output = (result.stdout ?? '') + (result.stderr ?? '');
    assert.equal([...keysSeen].some(secret => output.includes(secret)), false, 'A Redis client response disclosed a key.');
    if (refusal) assert.match(output, refusal);
    else assert.equal(result.code === undefined && !result.signal, true, 'The Redis command failed.');
    return (result.stdout ?? '').trim();
  }
  async function open(name, key) {
    const socket = connect({ host: '127.0.0.1', port: ready.ports.redis, ca, servername: alias(name) });
    t.after(() => socket.destroy());
    const signal = AbortSignal.timeout(150000);
    await once(socket, 'secureConnect', { signal });
    socket.write(`AUTH ${key}\r\n`);
    let reply = '';
    while (reply.length < 5) reply += (await once(socket, 'data', { signal }))[0];
    assert.equal(reply === '+OK\r\n', true, 'AUTH was refused.');
    return socket;
  }
  await arm('PUT', group, { location: deployed.location }, '2021-04-01');
  const a = await deploy('cache-one'), b = await deploy('cache-two');
  assert.equal(await redis('cache-one', a.primaryKey, ['SET', 'shared', 'one']), 'OK');
  assert.equal(await redis('cache-two', b.primaryKey, ['SET', 'shared', 'two']), 'OK');
  assert.equal(await redis('cache-one', a.secondaryKey, ['GET', 'shared'], { user: 'default' }), 'one');
  assert.equal(await redis('cache-two', b.secondaryKey, ['GET', 'shared']), 'two');
  await redis('cache-one', a.primaryKey, ['PING'], { user: 'other', refusal: /WRONGPASS/ });
  for (const key of ['wrong', b.primaryKey]) await redis('cache-one', key, ['PING'], { refusal: /WRONGPASS/ });
  await redis('cache-one', undefined, ['GET', 'shared'], { refusal: /NOAUTH/ });
  for (const command of [['CONFIG', 'GET', '*'], ['MODULE', 'LIST'], ['REPLICAOF', 'NO', 'ONE'], ['DEBUG', 'HELP'],
    ['ACL', 'LIST'], ['SAVE'], ['SHUTDOWN'], ['MIGRATE', '127.0.0.1', '6379', 'shared', '0', '50']]) {
    await redis('cache-one', a.primaryKey, command, {
      refusal: command[0] === 'DEBUG' ? /^ERR DEBUG command not allowed\. If the enable-debug-command option\b/ : /^NOPERM\b/,
    });
  }
  assert.equal(await redis('cache-one', a.primaryKey, ['EVAL', "return redis.call('GET', KEYS[1])", '1', 'shared']), 'one');
  const stale = once(await open('cache-one', a.primaryKey), 'close', { signal: AbortSignal.timeout(10000) });
  const rotated = await arm('POST', cache('cache-one') + '/regenerateKey', { keyType: 'Primary' });
  keysSeen.add(rotated.primaryKey);
  await stale;
  await redis('cache-one', a.primaryKey, ['PING'], { refusal: /WRONGPASS/ });
  assert.equal(await redis('cache-one', rotated.primaryKey, ['GET', 'shared']), 'one');
  assert.equal(await redis('cache-one', a.secondaryKey, ['GET', 'shared']), 'one');
  const firewall = cache('cache-one') + '/firewallRules/local';
  await arm('PUT', firewall, { properties: { startIP: '192.0.2.1', endIP: '192.0.2.1' } });
  await redis('cache-one', rotated.primaryKey, ['PING'], { refusal: /closed|reset|I\/O error/i });
  await arm('PUT', firewall, { properties: { startIP: '127.0.0.1', endIP: '127.0.0.1' } });
  const active = once(await open('cache-one', rotated.primaryKey), 'close', { signal: AbortSignal.timeout(10000) });
  await arm('DELETE', cache('cache-one'));
  await active;
  await redis('cache-one', rotated.primaryKey, ['PING'], { refusal: /closed|reset|I\/O error/i });
  const recreated = await deploy('cache-one');
  assert.equal(await redis('cache-one', recreated.primaryKey, ['GET', 'shared']), '');
  assert.equal(await redis('cache-two', b.secondaryKey, ['GET', 'shared']), 'two');
  await arm('DELETE', '/_globalstack/state');
  assert.deepEqual(await containers(), before);
  await arm('PUT', group, { location: deployed.location }, '2021-04-01');
  assert.equal(await redis('cache-one', (await deploy('cache-one')).primaryKey, ['PING']), 'PONG');
});
