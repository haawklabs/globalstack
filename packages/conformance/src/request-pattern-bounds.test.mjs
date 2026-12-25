import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { EdgeRouter } from '../../azure-data-plane/src/edge-router.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { wildcardLimits, wildcardMatches, withinWildcardLimits } from '../../core/src/wildcard-match.mjs';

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

test('matching within the bound stays quick on the shapes that are slowest for it', () => {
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
});

test('the edge router keeps only patterns within the bound, whatever registered them', () => {
  const router = new EdgeRouter();
  const patterns = ['/kept/*', `/${'a'.repeat(wildcardLimits.length)}`, ...Array(wildcardLimits.patterns).fill('/more/*')];
  router.registerEndpoint({ endpointName: 'site', hostName: 'site.example.test', routePatterns: patterns });
  const [kept] = [...router.endpointsByHost.values()].map(endpoint => endpoint.routePatterns);
  assert.equal(kept.length, wildcardLimits.patterns);
  assert.deepEqual([kept[0], kept[1]], ['/kept/*', '/more/*']);
});
