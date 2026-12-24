import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import test from 'node:test';
import { createApiManagementRouter } from '../../azure-data-plane/src/api-management-router.mjs';
import { applyOnError, compilePolicy, createPolicyRuntime, PolicyError, policyValidationError, setQueryParameter } from '../../azure-data-plane/src/apim-policy.mjs';

// Replays the rate-limit, set-query-parameter and on-error capture (2026-12-08) against the local gateway.
const capture = JSON.parse(readFileSync(new URL('../../../fixtures/azure-scenario-captures/apim-rate-limit-policy.json', import.meta.url), 'utf8'));
const service = capture.gatewayHost.split('.')[0];
const empty = '<policies><inbound><base /></inbound><backend><base /></backend><outbound><base /></outbound><on-error><base /></on-error></policies>';
const returned = '<policies><inbound><base /><return-response><set-status code="200" /><set-body>raw</set-body></return-response></inbound></policies>';
const subscriptions = { suba: '/apis/echo', subb: '/apis/echo', suball: '/apis', poll: '/apis', subp: '/products/p1' };

async function listen(server, t) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return server.address().port;
}
function send(port, { method = 'GET', path, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host: capture.gatewayHost, ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject); req.end();
  });
}

// The captured instance: four APIs with the same operations, product p1 and five subscriptions.
async function gateway(t, policies = {}) {
  const clock = { value: Date.UTC(2026, 11, 8) };
  const backendPort = await listen(createServer((req, res) => {
    req.resume();
    const notFound = req.url.startsWith('/status/404');
    const body = JSON.stringify(notFound ? { status: 404 } : { query: req.url.split('?')[1] ?? '', headers: req.headers });
    res.writeHead(notFound ? 404 : 200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  }), t);
  // Stays bound and resets every connection, so no later listener can be given the dead backend's port.
  const deadPort = await listen(createServer().on('connection', socket => { socket.on('error', () => {}); socket.destroy(); }), t);
  const router = createApiManagementRouter({ policyRuntime: createPolicyRuntime({ now: () => clock.value }) });
  router.registerService({ serviceName: service });
  const child = (path, properties = {}) => router.registerChild({ serviceName: service, typePath: `service/${service}/${path}`, resourceId: `/x/service/${service}/${path}`, properties });
  for (const apiId of ['echo', 'echo2', 'open', 'dead']) {
    router.registerApi({ serviceName: service, apiId, properties: { path: apiId, serviceUrl: `http://127.0.0.1:${apiId === 'dead' ? deadPort : backendPort}`, subscriptionRequired: apiId !== 'open' } });
    for (const [operationId, urlTemplate] of [['get', '/get'], ['raw', '/raw'], ['status', '/status/404']]) {
      router.registerOperation({ serviceName: service, apiId, operationId, properties: { method: 'GET', urlTemplate } });
    }
    router.registerPolicy({ serviceName: service, apiId, operationId: 'raw', xml: returned });
  }
  child('products/p1', { displayName: 'p1' }); child('products/p1/apis/echo'); child('products/p1/apis/echo2');
  for (const [name, scope] of Object.entries(subscriptions)) {
    child(`subscriptions/${name}`, { displayName: name, scope, state: 'active', primaryKey: `key-${name}`, secondaryKey: `key-${name}-secondary` });
  }
  for (const [scope, xml] of Object.entries(policies)) router.registerPolicy({ serviceName: service, ...scopeOf(scope), xml });
  return { clock, start: clock.value, deadPort, port: await listen(createServer(router.handler()), t) };
}
function scopeOf(scope) {
  const parts = scope.split('/');
  if (scope === '.') return {};
  if (parts[0] === 'products') return { productId: parts[1] };
  return { apiId: parts[1], ...(parts[3] ? { operationId: parts[3] } : {}) };
}
const picked = (headers, names) => Object.fromEntries(names.filter(name => headers[name] !== undefined).map(name => [name, headers[name]]));
const refusedLocally = (xml, pattern, label) => assert.throws(() => compilePolicy(xml),
  error => error instanceof PolicyError && !error.azure && pattern.test(error.message), label);

// Azure saves these shapes; the local gateway refuses them by name instead of ignoring part of the policy.
const rateLimitRefused = { R6: /child element 'api'/, R9z: /'calls' value of at least 1/, R9m: /'calls' value of at least 1/, R9c: /policy condition/ };
const countHeaders = ['x-remaining', 'x-total'];
// 'at' is a client send time and the captured gateway took up to two seconds over the first call of a variant,
// so a replayed Retry-After can differ from the captured one by that much.
function assertRetry(actual, expected, label) {
  assert.equal(actual === undefined, expected === undefined, `${label} presence`);
  if (expected !== undefined) assert.ok(Math.abs(Number(actual) - Number(expected)) <= 2, `${label}: ${actual} is not within two seconds of ${expected}`);
}

for (const variant of capture.rateLimit) {
  test(`rate-limit capture ${variant.name}: ${variant.description}`, async t => {
    if (rateLimitRefused[variant.name]) {
      const xml = Object.values(variant.policies).find(policy => policy.includes('<rate-limit'));
      return refusedLocally(xml, rateLimitRefused[variant.name], variant.name);
    }
    if (variant.name === 'R3') return replayVariables(variant);
    const { clock, start, port } = await gateway(t, variant.policies);
    for (const { name, at, request: sent, response: expected } of variant.requests) {
      clock.value = start + at * 1000;
      const actual = await send(port, sent);
      // Captured: Azure answers 500 when the backend host cannot be reached; the local gateway keeps its own 502.
      assert.equal(actual.status, expected.status === 500 ? 502 : expected.status, `${name} status`);
      assert.deepEqual(picked(actual.headers, countHeaders), picked(expected.headers, countHeaders), `${name} headers`);
      for (const header of ['retry-after', 'x-retry']) assertRetry(actual.headers[header], expected.headers[header], `${name} ${header}`);
      if (expected.status === 429) {
        const seconds = actual.headers['retry-after'] ?? actual.headers['x-retry'];
        assert.deepEqual(JSON.parse(actual.body), { statusCode: 429, message: `Rate limit is exceeded. Try again in ${seconds} seconds.` }, `${name} body`);
        assert.match(expected.body, /^\{ "statusCode": 429, "message": "Rate limit is exceeded\. Try again in \d+ seconds\." \}$/, `${name} captured body`);
      } else if (expected.status === 401 || expected.status === 404 && !expected.source) {
        assert.deepEqual(JSON.parse(actual.body), JSON.parse(expected.body), `${name} body`);
      }
    }
  });
}

// The capture reads the variables back with an expression form the local gateway does not evaluate,
// so the policy runtime is driven directly and its variables are compared with the captured header values.
async function replayVariables(variant) {
  const clock = { value: 0 }, run = createPolicyRuntime({ now: () => clock.value });
  const xml = variant.policies['apis/echo'].replace(/<set-header name="X-(Rem|Ra)-Var".*?<\/set-header>/g, '');
  const { inbound } = compilePolicy(xml);
  for (const { name, at, response: expected } of variant.requests) {
    clock.value = at * 1000;
    const context = { headers: {}, subscriptionId: 'suba', apiId: 'echo', variables: {} };
    const outcome = await run(inbound, context);
    assert.equal(outcome.response?.status ?? 200, expected.status, `${name} status`);
    assert.equal(String(context.variables.rem ?? -1), expected.headers['x-rem-var'], `${name} remaining-calls variable`);
    if (expected.status === 429) assertRetry(context.variables.ra, expected.headers['x-ra-var'], `${name} retry-after variable`);
    else assert.equal(context.variables.ra, undefined, `${name} retry-after variable`);
  }
}

for (const variant of capture.queryParameter) {
  test(`set-query-parameter capture ${variant.name}: ${variant.description}`, async t => {
    const { port } = await gateway(t, { 'apis/echo': variant.policy });
    const policies = compilePolicy(variant.policy).inbound.filter(policy => policy.kind === 'set-query-parameter');
    const context = { headers: {}, subscriptionId: 'suba', apiId: 'echo' };
    for (const { query, gatewayQuery, backendArgs } of variant.requests) {
      // No set-query-parameter: the gateway forwards the query string untouched.
      const rewritten = policies.reduce((search, policy) => setQueryParameter(search, policy, policy.values.map(value => value(context))), query);
      assert.equal(rewritten, gatewayQuery, `${variant.name} ?${query} rewritten query`);
      const response = await send(port, { path: `/echo/get${query ? `?${query}` : ''}`, headers: { 'Ocp-Apim-Subscription-Key': 'key-suba' } });
      assert.equal(response.status, 200);
      const received = {};
      for (const [name, value] of new URLSearchParams(JSON.parse(response.body).query)) received[name] = received[name] === undefined ? value : [received[name], value].flat();
      assert.deepEqual(received, backendArgs, `${variant.name} ?${query} backend query`);
    }
  });
}

test('set-query-parameter delete removes the subscription key from the backend query', async t => {
  const [forwarded, deleted] = capture.subscriptionKeyQuery;
  // Captured: Azure forwards the key to the backend unless a policy deletes it. The local gateway always strips the key it authenticated with.
  assert.equal(forwarded.requests[0].response.args['subscription-key'], 'key-suba');
  const { port } = await gateway(t, deleted.policies);
  for (const { name, request: sent, response: expected } of deleted.requests.filter(item => item.response.source === 'backend')) {
    const response = await send(port, sent);
    // The local gateway matches the key parameter name exactly; the capture's differently cased name is not a key there.
    if (/Subscription-Key=/.test(sent.path)) { assert.equal(response.status, 401, name); continue; }
    assert.deepEqual(Object.fromEntries(new URLSearchParams(JSON.parse(response.body).query)), expected.args, name);
  }
});

// Azure saves these; the local gateway refuses them when the policy is saved.
const onErrorRefused = { E2: /context\.LastError/, E5: /'return-response' is not supported in the on-error section/ };
const onErrorHeaders = ['x-on-error', 'x-global-error', 'x-multi', 'x-append', 'retry-after', 'www-authenticate', 'content-type'];

for (const variant of capture.onError) {
  test(`on-error capture ${variant.name}: ${variant.description}`, async t => {
    if (onErrorRefused[variant.name]) return refusedLocally(variant.policies['apis/echo'], onErrorRefused[variant.name], variant.name);
    const { clock, start, port } = await gateway(t, variant.policies);
    for (const { name, at, request: sent, response: expected } of variant.requests) {
      clock.value = start + at * 1000;
      const actual = await send(port, sent);
      assert.equal(actual.status, expected.status === 500 ? 502 : expected.status, `${name} status`);
      if (expected.source === 'backend') { assert.equal(actual.headers['x-on-error'], undefined, `${name} is not an error`); continue; }
      if (!expected.body.startsWith('{')) continue;
      const { 'retry-after': retry, ...wanted } = picked(expected.headers, onErrorHeaders), { 'retry-after': actualRetry, ...got } = picked(actual.headers, onErrorHeaders);
      assert.deepEqual(got, wanted, `${name} headers`);
      assertRetry(actualRetry, retry, `${name} retry-after`);
      if (expected.status === 429) continue;
      if (expected.status !== 500) assert.deepEqual(JSON.parse(actual.body), JSON.parse(expected.body), `${name} body`);
    }
  });
}

test('rate-limit, set-query-parameter and on-error validation matches the captured management errors', () => {
  // Azure accepts these; the local gateway refuses them by name.
  const localOnly = { 'rl-missing-calls': /'calls' value of at least 1/, 'rl-calls-zero': /'calls' value of at least 1/, 'rl-empty-header-name': /empty 'retry-after-header-name'/,
    'rl-nested-id': /child element 'api'/, 'rl-in-choose': /policy condition/, 'sq-outbound': /not supported in the outbound section/,
    'sq-on-error': /not supported in the on-error section/, 'sq-expression-name': /policy expression in the set-query-parameter 'name'/ };
  // Azure rejects these for a reason the local gateway never reaches, because it refuses the shape earlier.
  const refusedEarlier = new Set(['rl-nested-api-scope', 'rl-nested-unknown-api', 'rl-nested-no-name', 'sq-backend', 'rl-twice-nested']);
  for (const item of capture.validation) {
    const compile = () => compilePolicy(item.policy, { scope: item.scope });
    if (localOnly[item.name]) {
      assert.equal(item.status, 200, item.name);
      assert.throws(compile, error => error instanceof PolicyError && !error.azure && localOnly[item.name].test(error.message), item.name);
      continue;
    }
    if (item.status === 200) { assert.doesNotThrow(compile, item.name); continue; }
    let error;
    try { compile(); } catch (caught) { error = caught; }
    assert.ok(error instanceof PolicyError, `${item.name} is rejected`);
    if (refusedEarlier.has(item.name)) { assert.equal(error.azure, false, item.name); continue; }
    assert.deepEqual(policyValidationError(item.policy, error), item.body.error, item.name);
  }
});

test('the dead backend port stays bound, so the gateway reports 502 for it', async t => {
  const { port, deadPort } = await gateway(t);
  const taken = await new Promise(resolve => {
    const other = createServer().once('error', error => resolve(error.code)).listen(deadPort, '127.0.0.1', () => other.close(() => resolve('free')));
  });
  assert.equal(taken, 'EADDRINUSE');
  const response = await send(port, { path: '/dead/get', headers: { 'Ocp-Apim-Subscription-Key': 'key-suball' } });
  assert.equal(response.status, 502);
  assert.equal(JSON.parse(response.body).error.code, 'BackendConnectionFailure');
});

test('rate-limit counts per subscription and refuses unsupported shapes by name', async () => {
  const clock = { value: 0 }, run = createPolicyRuntime({ now: () => clock.value });
  const { inbound } = compilePolicy('<policies><inbound><base /><rate-limit calls="1" renewal-period="60" total-calls-header-name="X-Total" /></inbound></policies>');
  assert.deepEqual(inbound[1], { kind: 'rate-limit', calls: 1, period: 60, retryAfterHeader: 'Retry-After', retryAfterVariable: undefined,
    remainingHeader: undefined, remainingVariable: undefined, totalHeader: 'X-Total' });
  const call = (subscriptionId, apiId = 'a') => run(inbound, { headers: {}, subscriptionId, apiId });
  assert.equal((await call('one')).response, undefined);
  const limited = await call('one');
  assert.deepEqual(limited.response, { status: 429, body: { statusCode: 429, message: 'Rate limit is exceeded. Try again in 60 seconds.' }, headers: { 'x-total': '1', 'retry-after': '60' } });
  assert.equal(limited.error, true);
  assert.equal((await call('two')).response, undefined);
  clock.value = 60000;
  assert.equal((await call('one')).response, undefined);
  for (const [xml, pattern] of [
    ['<rate-limit calls="1" renewal-period="60"><operation name="get" calls="1" renewal-period="60" /></rate-limit>', /child element 'operation'/],
    ['<rate-limit calls="1" renewal-period="60" remaining-calls-variable-name="" />', /empty 'remaining-calls-variable-name'/],
  ]) refusedLocally(`<policies><inbound>${xml}</inbound></policies>`, pattern, xml);
  // The capture's nested duplicate uses a condition the local gateway does not evaluate; this one it does.
  assert.throws(() => compilePolicy(`<policies><inbound><rate-limit calls="1" renewal-period="60" /><choose><when condition="@(context.Api.Id == &quot;a&quot;)">
    <rate-limit calls="1" renewal-period="60" /></when></choose></inbound></policies>`), error => error.azure && /Only one policy statement/.test(error.message));
});

test('on-error set-header actions apply to the headers of a gateway error', () => {
  const { onError } = compilePolicy(`<policies><on-error><base />
    <set-header name="Retry-After" exists-action="skip"><value>999</value></set-header>
    <set-header name="X-Caller" exists-action="override"><value>@(context.Subscription.Id)</value></set-header>
    <set-header name="X-Trace" exists-action="append"><value>b</value></set-header>
    <set-header name="WWW-Authenticate" exists-action="delete" /></on-error></policies>`);
  const policies = onError.filter(policy => policy.kind !== 'base');
  assert.deepEqual(applyOnError(policies, { subscriptionId: 'suba' }, { 'retry-after': '7', 'x-trace': 'a', 'www-authenticate': 'x' }),
    { 'retry-after': '7', 'x-caller': 'suba', 'x-trace': 'a,b', 'www-authenticate': null });
  assert.deepEqual(applyOnError(policies, {}, {}), { 'retry-after': '999', 'x-caller': '', 'x-trace': 'b', 'www-authenticate': null });
});
