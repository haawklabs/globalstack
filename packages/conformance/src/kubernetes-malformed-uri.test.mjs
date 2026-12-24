import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request } from 'node:http';
import { createKubernetesRouter } from '../../azure-data-plane/src/kubernetes-router.mjs';

test('AKS Kubernetes listener returns 400 for a request target that is not a URL path', async t => {
  const router = createKubernetesRouter();
  const handler = router.handler();
  // A rejected handler ends the connection here, so the request fails instead of taking the test process down.
  const server = createServer((req, res) => { Promise.resolve(handler(req, res)).catch(() => res.destroy()); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    await router.dispose();
  });

  // fetch normalizes the target, so the raw path goes through node:http.
  const get = path => new Promise(resolve => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path }, res => {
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
  const status = JSON.parse(malformed.text);
  assert.equal(status.kind, 'Status');
  assert.equal(status.reason, 'BadRequest');
  assert.equal(status.code, 400);
  assert.equal((await get('/_globalstack/kubernetes/clusters')).status, 200);
});
