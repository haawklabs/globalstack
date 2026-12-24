import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { ContainerRegistryRouter } from '../../azure-data-plane/src/container-registry-router.mjs';

test('Container Registry router returns 400 on malformed percent-encoding', async t => {
  const router = new ContainerRegistryRouter();
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const res = await fetch(`http://127.0.0.1:${server.address().port}/_globalstack/acr/registries/%E0%A4%A/repositories`);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).errors[0].code, 'INVALID_REQUEST');
});
