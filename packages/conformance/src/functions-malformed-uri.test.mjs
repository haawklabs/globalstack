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
