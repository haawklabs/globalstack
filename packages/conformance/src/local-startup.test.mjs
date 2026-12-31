import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { test } from 'node:test';

test('public startup works without activation and retains request authentication', { timeout: 45000 }, async () => {
  const env = { PATH: process.env.PATH, GLOBALSTACK_ARM_PORT: '0', GLOBALSTACK_ARM_HOST: '127.0.0.1' };
  const child = spawn(process.execPath, [new URL('../../../scripts/runtime/start-local.mjs', import.meta.url).pathname], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exit = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  try {
    const endpoint = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Startup timed out: ${stderr}`)), 30000);
      let output = '';
      child.stdout.on('data', chunk => {
        output += chunk;
        const match = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      exit.then(() => { clearTimeout(timer); reject(new Error(`Startup exited: ${stderr}`)); });
    });
    assert.equal((await fetch(`${endpoint}/_globalstack/health`)).status, 200);
    const denied = await fetch(`${endpoint}/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups?api-version=2021-04-01`);
    assert.equal(denied.status, 401);
  } finally {
    child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 3000);
    await exit;
    clearTimeout(timeout);
  }
});

for (const [count, limit, expected, docker] of [[1, '', 2, false], [3, '9', 3, false], [8, '', 4, true], [4, '2', 2, true]]) {
  test(`the local runner preserves files and Docker flags with ${expected} workers (cores ${count}, limit ${limit || 'unset'})`, async t => {
    const { argv, env } = process;
    t.after(() => {
      process.argv = argv;
      process.env = env;
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const launch = t.mock.method(childProcess, 'spawn', () => ({ on() {} }));
    t.mock.method(os, 'availableParallelism', () => count);
    syncBuiltinESMExports();
    process.env = { GLOBALSTACK_TEST_CONCURRENCY: limit };
    process.argv = docker ? ['--docker'] : [];
    await import(`../../../scripts/runtime/test-local.mjs?cores=${count}`);
    const [, args, options] = launch.mock.calls[0].arguments;
    const files = readdirSync(new URL('.', import.meta.url)).filter(name => name.endsWith('.test.mjs')).sort()
      .map(name => `packages/conformance/src/${name}`);
    assert.deepEqual(args, ['--test', `--test-concurrency=${expected}`, ...files]);
    assert.equal(options.env.GLOBALSTACK_TEST_DOCKER, docker ? '1' : '0');
    assert.equal(options.env.GLOBALSTACK_ENABLE_DOCKER_WORKLOADS, docker ? '1' : undefined);
  });
}

test('lightweight CLI commands skip state and default server startup skips backend clients', () => {
  execFileSync(process.execPath, ['--input-type=module', '--eval', String.raw`
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    import { Server } from 'node:net';

    const loaded = [];
    registerHooks({ load(url, context, next) {
      loaded.push(url);
      return next(url, context);
    } });
    const { main } = await import('./apps/emulator/cli.mjs');
    for (const flag of ['--version', '--help']) assert.equal(await main([flag]), 0);
    assert.deepEqual(loaded.filter(url => /\/(state-format|resource-store)\.mjs$/.test(url)), []);

    // Exercise server initialization without reserving ports.
    Server.prototype.listen = function (port, host, ready) {
      this.address = () => ({ port });
      Object.defineProperty(this, 'listening', { value: true });
      queueMicrotask(ready);
      return this;
    };
    const { endpoints } = await import('./apps/emulator/server.mjs');
    assert.ok(endpoints.arm);
    assert.deepEqual(loaded.filter(url => /\/node_modules\/(dockerode|mysql2|pg|undici|yaml)\//.test(url)), []);
  `], {
    stdio: ['ignore', 'ignore', 'inherit'],
    cwd: new URL('../../../', import.meta.url),
    env: { PATH: process.env.PATH, GLOBALSTACK_IOTHUB_MQTT_PORT: 'off' },
    timeout: 15000,
  });
});
