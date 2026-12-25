import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { EdgeRouter } from '../../azure-data-plane/src/edge-router.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createApiManagementRouter, createApiManagementRouterServer, templateMatches, urlTemplateLimit } from '../../azure-data-plane/src/api-management-router.mjs';
import { globLimit, globMatches, wildcardLimits, wildcardMatches, withinWildcardLimits } from '../../core/src/wildcard-match.mjs';

test('a wildcard pattern matches as its wildcards say, without regard to case', () => {
  const cases = [
    ['/*', '/', true], ['/*', '/any/thing', true], ['/api/*', '/api/', true], ['/api/*', '/API/v1/items', true], ['/api/*', '/apix', false],
    ['/exact', '/exact', true], ['/exact', '/exact/', false], ['', '', true], ['', '/', false], [null, '', true], ['/', undefined, false],
    ['*', '', true], ['*', '/abc', true], ['**', '', true], ['/a**b', '/ab', true], ['a***b***c', 'abc', true],
    ['/a/*/c', '/a/b/c', true], ['/a/*/c', '/a/c', false], ['/a/*/c', '/a//c', true], ['/a/*/c/*', '/a/b/c/d/c/e', true],
    ['*ab*cd*', 'cdab', false], ['*ab*cd*', 'abcd', true], ['*aba*aba*', 'ababa', false], ['*aba*aba*', 'abaaba', true],
    ['*.png', '/images/logo.PNG', true], ['*.png', '/images/logo.png.txt', false], ['/a*a', '/a', false], ['/a*a', '/aa', true],
    ['/*/b/*/b', '/x/b/y/b', true], ['/*/b/*/b', '/x/b', false], ['/(a+)+$', '/(a+)+$', true], ['/(a+)+$', '/aaaa', false],
  ];
  for (const [pattern, text, expected] of cases) assert.equal(wildcardMatches(pattern, text), expected, `${pattern} on ${text}`);
});

test('matching within the bound stays quick on long paths with hard middle parts', () => {
  const path = `/${'a'.repeat(16000)}`;
  const half = 'a'.repeat(wildcardLimits.length / 2 - 2);
  const patterns = [
    // Many wildcards, failing in the middle parts after both ends fit.
    `/${'*a'.repeat(100)}*b*a`,
    // A long middle part that almost fits at every position.
    `*${half}b${half}*`,
  ];
  assert.ok(withinWildcardLimits(patterns));
  const started = performance.now();
  for (let count = 0; count < wildcardLimits.patterns; count++) for (const pattern of patterns) assert.equal(wildcardMatches(pattern, path), false);
  assert.ok(performance.now() - started < 2000, `took ${performance.now() - started} ms`);
});

test('pattern lists past the bound are told apart', () => {
  const longest = 'a'.repeat(wildcardLimits.length);
  assert.equal(withinWildcardLimits(Array(wildcardLimits.patterns).fill(longest)), true);
  assert.equal(withinWildcardLimits(Array(wildcardLimits.patterns + 1).fill('/*')), false);
  assert.equal(withinWildcardLimits([`${longest}a`]), false);
  assert.equal(withinWildcardLimits([{ toString: 1 }]), false);
});

test('the management API refuses a Front Door route past the pattern bound and a resource list filter past its length', async t => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}/subscriptions/${store.subscriptionId}`;
  const call = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  const list = filter => call('GET', `/resources?api-version=2021-04-01&$filter=${encodeURIComponent(filter)}`);
  const clause = "name eq 'x'";
  assert.equal((await list(clause + ' '.repeat(2048 - clause.length))).status, 200);
  const refused = await list(clause + ' '.repeat(2049 - clause.length));
  assert.deepEqual([refused.status, refused.body.error.code], [501, 'NotImplemented']);

  const group = '/resourceGroups/edge';
  assert.ok((await call('PUT', `${group}?api-version=2022-09-01`, { location: 'eastus' })).status < 300);
  const profile = `${group}/providers/Microsoft.Cdn/profiles/edge`;
  const route = patternsToMatch => call('PUT', `${profile}/afdEndpoints/site/routes/all?api-version=2024-02-01`,
    { properties: { originGroup: { id: `/subscriptions/${store.subscriptionId}${profile}/originGroups/origins` }, patternsToMatch, supportedProtocols: ['Https'] } });
  for (const patterns of [Array(wildcardLimits.patterns + 1).fill('/*'), [`/${'a'.repeat(wildcardLimits.length)}`]]) {
    const answer = await route(patterns);
    assert.deepEqual([answer.status, answer.body.error.code], [400, 'BadRequest'], JSON.stringify(answer.body));
    assert.match(answer.body.error.message, /patternsToMatch entries/);
  }
  assert.equal((await call('GET', `${profile}/afdEndpoints/site/routes/all?api-version=2024-02-01`)).status, 404);
});

test('a route pattern past the bound matches nothing in the edge router and never widens the route', async t => {
  const tooLong = `/${'a'.repeat(wildcardLimits.length)}*`;
  assert.equal(wildcardMatches(tooLong, `/${'a'.repeat(wildcardLimits.length)}`), false);

  const router = new EdgeRouter();
  const server = createServer(router.handler());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  // The error code the router answers with, or null when the route matched and the request went on to the origin step.
  const refusal = (host, path) => new Promise((resolve, reject) => {
    request({ host: '127.0.0.1', port: server.address().port, path, headers: { host } }, response => {
      let text = '';
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => resolve(/RouteNotFound/.test(text) ? 'RouteNotFound' : null));
    }).on('error', reject).end();
  });
  const register = (hostName, routePatterns) => router.registerEndpoint({ endpointName: hostName.split('.')[0], hostName, routePatterns });

  register('open.example.test', ['/*']);
  register('fresh.example.test', [tooLong]);
  register('changed.example.test', ['/*']);
  assert.equal(await refusal('open.example.test', '/anything'), null);
  assert.equal(await refusal('fresh.example.test', '/anything'), 'RouteNotFound');
  assert.equal(await refusal('changed.example.test', '/anything'), null);
  register('changed.example.test', [tooLong]);
  assert.equal(await refusal('changed.example.test', '/anything'), 'RouteNotFound');

  register('many.example.test', [...Array(wildcardLimits.patterns).fill('/kept/*'), '/late/*']);
  assert.equal(await refusal('many.example.test', '/kept/x'), null);
  assert.equal(await refusal('many.example.test', '/late/x'), 'RouteNotFound');
});

test('a glob matches as its wildcards say, comparing case as given', () => {
  const cases = [
    ['', '', true], ['', 'a', false], ['*', '', true], ['*', 'anything', true], ['?', '', false], ['?', 'a', true], ['?', 'ab', false],
    ['a*b', 'ab', true], ['a*b', 'a--b', true], ['a*b', 'a--c', false], ['*.csv', 'data.csv', true], ['*.csv', 'data.CSV', false],
    ['data-??.csv', 'data-01.csv', true], ['data-??.csv', 'data-1.csv', false], ['a**b', 'ab', true], ['*a*a*', 'banana', true], ['*a*a*a*a', 'banana', false],
    ['a.b', 'axb', false], ['a(b', 'a(b', true], ['[a]', 'a', false],
  ];
  for (const [pattern, text, expected] of cases) assert.equal(globMatches(pattern, text), expected, `${JSON.stringify(pattern)} against ${JSON.stringify(text)}`);
});

test('an operation URL template matches part by part', () => {
  const cases = [
    ['/items', '/items', true], ['/items', '/Items', false], ['/items', '/items/', false], ['/items/{id}', '/items/7', true], ['/items/{id}', '/items/', false],
    ['/items/{id}', '/items/7/x', false], ['/items/{id}/parts/{part}', '/items/7/parts/a', true], ['/*', '/', true], ['/*', '/a/b/c', true],
    ['/files/*', '/files', false], ['/files/*', '/files/', true], ['/files/*/meta', '/files/a/b/meta', true], ['/files/*/meta', '/files/meta', false],
    ['/files/*/meta', '/files//meta', true], ['/a*', '/ab', false], ['/a*', '/a*', true], ['/{id}x', '/7x', false], ['/*/{id}/*', '/a/b/c/d', true], ['/*/{id}/*', '/a/b', false],
    ['/a.b', '/axb', false],
  ];
  for (const [template, path, expected] of cases) assert.equal(templateMatches(template, path), expected, `${template} against ${path}`);
});

test('a glob or URL template past its length bound matches nothing', () => {
  assert.equal(globMatches('a'.repeat(globLimit), 'a'.repeat(globLimit)), true);
  assert.equal(globMatches(`${'a'.repeat(globLimit)}*`, 'a'.repeat(globLimit)), false);
  const longest = `/${'a'.repeat(urlTemplateLimit - 1)}`;
  assert.equal(templateMatches(longest, longest), true);
  assert.equal(templateMatches(`${longest}/*`, `${longest}/x`), false);
});

test('hard patterns within the bounds are matched quickly on long input', () => {
  const globs = [
    // Made the regular expression run for seconds.
    [`${'*a'.repeat(200)}b`, 'a'.repeat(4000)],
    // The longest literal run after a star, without and with single-character wildcards.
    [`*${'a'.repeat(globLimit - 2)}b`, 'a'.repeat(4000)],
    [`*${'a?'.repeat(globLimit / 2 - 1)}b`, 'a'.repeat(4000)],
  ];
  const templates = [
    [`${'/*'.repeat(300)}/x`, `${'/'.repeat(4000)}y`],
    // The most parts a template can have, all but the last fitting at every place a star could end.
    [`/*${'/'.repeat(urlTemplateLimit - 3)}x`, '/'.repeat(4000)],
    [`/*/{${'a'.repeat(urlTemplateLimit - 6)}}/x`, `/${'a/'.repeat(2000)}`],
  ];
  const started = performance.now();
  for (const [pattern, text] of globs) assert.equal(globMatches(pattern, text), false);
  for (const [template, path] of templates) assert.equal(templateMatches(template, path), false);
  assert.ok(performance.now() - started < 3000, `${performance.now() - started} ms`);
});

test('the management API refuses an operation URL template past the documented length', async t => {
  const store = new ResourceStore();
  const server = createArmServer({ store });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}/subscriptions/${store.subscriptionId}/resourceGroups/rg`;
  const put = async (path, body) => {
    const response = await fetch(`${base}${path}?api-version=2024-05-01`, { method: 'PUT',
      headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await put('', { location: 'eastus' })).status, 201);
  const service = '/providers/Microsoft.ApiManagement/service/bounds';
  assert.ok((await put(service, { location: 'eastus', sku: { name: 'Developer', capacity: 1 }, properties: { publisherEmail: 'a@example.com', publisherName: 'a' } })).status < 300);
  assert.ok((await put(`${service}/apis/api`, { properties: { displayName: 'api', path: 'api', protocols: ['https'] } })).status < 300);
  const operation = urlTemplate => put(`${service}/apis/api/operations/get`, { properties: { displayName: 'get', method: 'GET', urlTemplate } });

  assert.ok((await operation(`/${'a'.repeat(urlTemplateLimit - 1)}`)).status < 300);
  const refused = await operation(`/${'a'.repeat(urlTemplateLimit)}`);
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error.code, 'ValidationError');
});

test('a stored URL template past the bound routes nothing, whether the length is in its path or its query', async t => {
  const router = createApiManagementRouter();
  router.registerService({ serviceName: 'bounds' });
  router.registerApi({ serviceName: 'bounds', apiId: 'api', properties: { path: 'api', serviceUrl: 'http://127.0.0.1:9', subscriptionRequired: false } });
  const server = createApiManagementRouterServer(router);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => server.close(done)));
  const status = path => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path, headers: { host: 'bounds.azure-api.net' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end();
  });
  const operation = urlTemplate => router.registerOperation({ serviceName: 'bounds', apiId: 'api', operationId: 'get', properties: { method: 'GET', urlTemplate } });

  operation('/items?kind={kind}');
  assert.notEqual(await status('/api/items?kind=a'), 404);
  operation(`/items?kind={${'k'.repeat(urlTemplateLimit)}}`);
  assert.equal(await status('/api/items?kind=a'), 404);
  operation(`/${'a'.repeat(urlTemplateLimit)}`);
  assert.equal(await status(`/api/${'a'.repeat(urlTemplateLimit)}`), 404);
});
