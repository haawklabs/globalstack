import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

const run = script => execFileSync(process.execPath, ['--input-type=module', '--eval', String.raw`
  import assert from 'node:assert/strict';
  import { createServer } from 'node:http';
  import { registerHooks } from 'node:module';
  const loaded = name => urls.some(url => url.includes('/node_modules/' + name + '/'));
  const urls = [];
  let broken = false;
  registerHooks({ resolve(specifier, context, next) {
    if (broken && specifier === 'undici') throw new Error('undici cannot be loaded');
    return next(specifier, context);
  }, load(url, context, next) { urls.push(url); return next(url, context); } });
  // Any request that falls back to the dispatcher shared by the whole process is counted.
  let shared = 0, hits = 0;
  Object.defineProperty(globalThis, Symbol.for('undici.globalDispatcher.1'), { writable: true, value: { dispatch() { shared += 1; throw new Error('shared dispatcher'); } } });
  const server = createServer((request, response) => { hits += 1; response.end('ok'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const target = 'http://127.0.0.1:' + server.address().port + '/';
  const { createOutboundPolicy } = await import('./packages/azure-data-plane/src/outbound-policy.mjs');
  const policy = mode => createOutboundPolicy({ mode, log() {} });
  const refused = error => error.cause?.code === 'EOUTBOUNDREFUSED';
  ${script}
  server.closeAllConnections(); server.close();
`], { cwd: new URL('../../../', import.meta.url), env: { PATH: process.env.PATH }, stdio: ['ignore', 'ignore', 'inherit'], timeout: 20000 });

test('the first outbound fetch loads the client and is refused by the policy', () => run(String.raw`
  assert.equal(loaded('undici'), false);
  const deny = policy('deny');
  await Promise.all([assert.rejects(deny.fetch(target), refused), assert.rejects(deny.fetch(target), refused)]);
  assert.equal(loaded('undici'), true);
  assert.equal(deny.summary().refused.count, 2);
  const open = policy('open');
  await assert.rejects(open.fetch('http://169.254.169.254/'), refused);
  assert.deepEqual([hits, shared], [0, 0]);
  assert.equal(await (await open.fetch(target)).text(), 'ok');
  assert.deepEqual([hits, shared], [1, 0]);
  await deny.close(); await open.close();
`));

test('an outbound fetch goes nowhere when the client cannot be loaded or the policy is closed', () => run(String.raw`
  broken = true;
  const open = policy('open');
  for (let attempt = 0; attempt < 2; attempt += 1) await assert.rejects(open.fetch(target), /undici cannot be loaded/);
  broken = false;
  assert.equal(await (await open.fetch(target)).text(), 'ok');
  const unused = policy('open');
  for (const instance of [open, unused]) {
    await instance.close();
    await assert.rejects(instance.fetch(target));
  }
  assert.deepEqual([hits, shared], [1, 0]);
`));

test('the first cloud-init document and the first worker request load their module', () => run(String.raw`
  const { cloudInitScript } = await import('./packages/azure-data-plane/src/compute-runtime.mjs');
  const { forwardNativeFunction } = await import('./packages/azure-data-plane/src/native-functions-worker.mjs');
  await import('./packages/azure-data-plane/src/aks-cluster-manager.mjs');
  assert.deepEqual([loaded('yaml'), loaded('undici')], [false, false]);
  const cloudInit = text => cloudInitScript(Buffer.from('#cloud-config\n' + text).toString('base64'));
  assert.match(cloudInit('runcmd:\n  - echo first').script, /scripts\/runcmd/);
  assert.deepEqual(cloudInit('runcmd: [').skipped, ['invalid-cloud-config']);
  assert.equal(loaded('yaml'), true);
  const front = createServer((request, response) => forwardNativeFunction(request, response, target.slice(0, -1)));
  await new Promise(resolve => front.listen(0, '127.0.0.1', resolve));
  const { get } = await import('node:http');
  const status = await new Promise((resolve, reject) => get({ port: front.address().port, agent: false }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject));
  assert.deepEqual([status, hits, loaded('undici')], [200, 1, true]);
  front.closeAllConnections(); front.close();
`));
