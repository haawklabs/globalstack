import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { routeMatches } from '../../azure-data-plane/src/edge-router.mjs';

test('a route pattern matches as its wildcards say, without regard to case', () => {
  const cases = [
    ['/*', '/', true], ['/*', '/any/thing', true], ['/api/*', '/api/', true], ['/api/*', '/API/v1/items', true], ['/api/*', '/apix', false],
    ['/exact', '/exact', true], ['/exact', '/exact/', false], ['', '', true], ['', '/', false],
    ['/a/*/c', '/a/b/c', true], ['/a/*/c', '/a/c', false], ['/a/*/c', '/a//c', true], ['/a/*/c/*', '/a/b/c/d/c/e', true],
    ['*.png', '/images/logo.PNG', true], ['*.png', '/images/logo.png.txt', false], ['/a*a', '/a', false], ['/a*a', '/aa', true],
    ['/*/b/*/b', '/x/b/y/b', true], ['/*/b/*/b', '/x/b', false], ['/(a+)+$', '/(a+)+$', true], ['/(a+)+$', '/aaaa', false],
  ];
  for (const [pattern, path, expected] of cases) assert.equal(routeMatches(pattern, path), expected, `${pattern} on ${path}`);
});

test('a route pattern with many wildcards is answered at once on a path that almost fits', () => {
  const started = performance.now();
  assert.equal(routeMatches(`/${'*a'.repeat(12)}*b`, `/${'a'.repeat(5000)}`), false);
  assert.ok(performance.now() - started < 500);
});

test('a resource list filter longer than the bound is refused as not implemented', async t => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const list = async filter => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/subscriptions/${store.subscriptionId}/resources?api-version=2021-04-01&$filter=${encodeURIComponent(filter)}`,
      { headers: { authorization: 'Bearer globalstack-local-token' } });
    await response.arrayBuffer();
    return response.status;
  };
  assert.equal(await list("resourceType eq 'Microsoft.Storage/storageAccounts'"), 200);
  const started = performance.now();
  assert.equal(await list(`name eq 'x'${' '.repeat(4000)}`), 501);
  assert.ok(performance.now() - started < 2000);
});
