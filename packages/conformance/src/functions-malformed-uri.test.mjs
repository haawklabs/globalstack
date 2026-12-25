import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request } from 'node:http';
import { FunctionsRouter } from '../../azure-data-plane/src/functions-router.mjs';

test('Functions inspection route returns 400 on malformed percent-encoding', async t => {
  const router = new FunctionsRouter();
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const res = await fetch(`http://127.0.0.1:${server.address().port}/_globalstack/functions/apps/%E0%A4%A/functions`);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'InvalidRequest');
});

test('Functions listener returns 400 for a request target that is not a URL path', async t => {
  const router = new FunctionsRouter();
  router.registerApp({ appName: 'myapp' });
  const handler = router.handler();
  // A rejected handler ends the connection here, so the request fails instead of taking the test process down.
  const server = createServer((req, res) => { Promise.resolve(handler(req, res)).catch(() => res.destroy()); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));

  // fetch normalizes the target, so the raw path goes through node:http.
  const get = path => new Promise(resolve => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path, headers: { host: 'myapp.azurewebsites.net' } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.setTimeout(2000, () => req.destroy(new Error('no response within 2 seconds')));
    req.on('error', error => resolve({ status: null, text: error.message }));
    req.end();
  });

  const malformed = await get('//');
  assert.equal(malformed.status, 400, malformed.text);
  assert.equal(JSON.parse(malformed.text).error.code, 'InvalidRequest');
  assert.equal((await get('/api/missing')).status, 404);
});

test('Functions listener returns 400 for malformed percent-encoding on every route of an app', async t => {
  const router = new FunctionsRouter();
  router.registerApp({ appName: 'myapp' });
  // A route from a function's configuration is kept as written when it is not valid percent-encoding.
  router.registerFunctionResource({ appName: 'myapp', functionName: 'odd', config: { bindings: [{ type: 'httpTrigger', route: 'odd/%zz', authLevel: 'anonymous' }] } });
  router.registerFunctionResource({ appName: 'myapp', functionName: 'plain', config: { bindings: [{ type: 'httpTrigger', route: 'a%20b', authLevel: 'anonymous' }] } });
  const failures = [];
  const handler = router.handler();
  const server = createServer((req, res) => { Promise.resolve(handler(req, res)).catch(error => { failures.push(error.message); res.destroy(); }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const status = path => new Promise(resolve => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path, headers: { host: 'myapp.azurewebsites.net' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => resolve(null));
    req.end();
  });

  for (const path of ['/%zz', '/api/odd/%zz', '/admin/functions/%zz', '/runtime/webhooks/durabletask/instances/%zz', '/api/%E0%A4%A'])
    assert.equal(await status(path), 400, path);
  // The route kept as written is reached by the request that spells its characters, and the decoded one by its encoding.
  // Both functions exist, so the answer is not 404; no worker runs them here, which is the 501.
  assert.equal(await status('/api/odd/%25zz'), 501);
  assert.equal(await status('/api/a%20b'), 501);
  assert.equal(await status('/api/odd/other'), 404);
  assert.deepEqual(failures, []);
  const routes = await (await fetch(`http://127.0.0.1:${server.address().port}/_globalstack/functions/apps/myapp/functions`)).json();
  assert.deepEqual(routes.value.map(item => item.route).sort(), ['a b', 'odd/%zz']);
});

test('a native worker is sent a path with malformed percent-encoding as it came', async t => {
  const seen = [];
  const worker = createServer((req, res) => { seen.push(req.url); res.end('worker'); });
  await new Promise(resolve => worker.listen(0, '127.0.0.1', resolve));
  const resourceId = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/g/providers/Microsoft.Web/sites/nativeapp';
  t.after(() => new Promise(resolve => { worker.closeAllConnections(); worker.close(resolve); }));
  const router = new FunctionsRouter({ nativeWorkers: [{ appResourceId: resourceId, origin: `http://127.0.0.1:${worker.address().port}` }] });
  router.registerApp({ appName: 'nativeapp', resourceId });
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));

  for (const path of ['/api/%zz', '/api/100%']) {
    const status = await new Promise(resolve => {
      const req = request({ host: '127.0.0.1', port: server.address().port, path, headers: { host: 'nativeapp.azurewebsites.net' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', () => resolve(null));
      req.end();
    });
    assert.equal(status, 200, path);
  }
  assert.deepEqual(seen, ['/api/%zz', '/api/100%']);
});
