import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { createManagedIdentityService } from '../../azure-data-plane/src/managed-identity-service.mjs';

const tenant = '11111111-1111-4111-8111-111111111111', sub = '00000000-0000-0000-0000-000000000000';

test('the token endpoint answers 404 for a request target that is not a URL', async t => {
  const service = await createManagedIdentityService({ store: { resources: new Map() }, tenantId: tenant, subscriptionIds: [sub] });
  t.after(() => service.dispose());
  const server = createServer(service.tokenEndpointHandler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const send = (method, path) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, method, path }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, error: JSON.parse(Buffer.concat(chunks).toString()).error }));
    });
    req.setTimeout(2000, () => req.destroy(new Error('timed out'))); req.on('error', reject); req.end();
  });
  for (const [method, path] of [['POST', '//'], ['GET', '//'], ['POST', '/unknown'], ['GET', `/${tenant}/oauth2/v2.0/token`]]) {
    assert.deepEqual(await send(method, path), { status: 404, error: 'not_found' }, `${method} ${path}`);
  }
});
