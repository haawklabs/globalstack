import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zip } from './static-web-apps-support.mjs';
import { emulator, provider, send } from './support/limited-emulator.mjs';

const tenant = '00000000-0000-0000-0000-000000000000', client = '11111111-1111-1111-1111-111111111111';
const secret = randomBytes(24).toString('hex'), administrator = randomBytes(24).toString('hex'), graderToken = randomBytes(24).toString('hex');
const roleChecks = { GLOBALSTACK_ROLE_CHECKS: 'true', GLOBALSTACK_AZURE_CLIENT_SECRET: secret, GLOBALSTACK_AZURE_ACCESS_TOKEN: administrator };
const grader = { GLOBALSTACK_GRADER_TOKEN: graderToken }, noGrader = { GLOBALSTACK_GRADER_PORT: 'off' };
const topic = provider('Microsoft.EventGrid/topics/inspected'), service = provider('Microsoft.ApiManagement/service/inspected'), vault = provider('Microsoft.KeyVault/vaults/inspected');

// The local routes that answer with what the instance holds, and what an answer to the administrator has in it.
const routes = {
  arm: ['/_globalstack/policy/events', 'value'],
  eventGrid: ['/_globalstack/event-grid/topics/inspected/events', 'payload-of-an-event'],
  apiManagement: ['/_globalstack/apim/services/inspected/apis', 'backend.example'],
  keyVault: ['/_globalstack/key-vault/vaults/inspected/secrets', 'name-of-a-secret'],
  edge: ['/_globalstack/edge/endpoints', 'value'],
  kubernetes: ['/_globalstack/kubernetes/clusters', 'value'],
};
const open = { arm: ['health', 'capabilities', 'coverage'], imds: ['trust'] };
const madeUp = '/_globalstack/not-there-yet';
// By message, because some services refuse a token of their own with the same code.
const closedMessage = /^(The access token is invalid\.|This administrative route is disabled on this instance\.|With GLOBALSTACK_ROLE_CHECKS on, this route answers only the administrator\.)$/;
const isClosed = answer => [401, 403].includes(answer.status) && closedMessage.test(answer.json?.error?.message);

const get = (env, name, path, bearer, options = {}) => send(env.ports[name], options.method ?? 'GET', path, { host: options.host, headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
const listeners = env => Object.keys(env.ports).filter(name => name !== 'grader');

async function signIn(env, listener, id, password, scope) {
  const answer = await send(env.ports[listener], 'POST', `/${tenant}/oauth2/v2.0/token`, { headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: password, scope: `${scope}/.default` }).toString() });
  assert.equal(answer.status, 200, answer.text);
  return answer.json.access_token;
}

/** The management token of a new application that has no role. */
async function identityWithoutRoles(env, password) {
  const directory = await signIn(env, 'entra', client, password, 'https://graph.microsoft.com');
  const create = async (path, body) => (await send(env.ports.graph, 'POST', `/v1.0/${path}`, { headers: { authorization: `Bearer ${directory}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json;
  const app = await create('applications', { displayName: 'agent' });
  await create('servicePrincipals', { appId: app.appId });
  const { secretText } = await create(`applications/${app.id}/addPassword`, {});
  return signIn(env, 'entra', app.appId, secretText, 'https://management.azure.com');
}

async function seed(env) {
  await env.ok('PUT', topic, '2022-06-15', { location: 'eastus' });
  const { key1 } = (await env.ok('POST', `${topic}/listKeys`, '2022-06-15')).json;
  const event = { id: '1', subject: 's', eventType: 't', eventTime: '2026-01-01T00:00:00Z', dataVersion: '1', data: 'payload-of-an-event' };
  const published = await env.call('eventGrid', 'POST', '/api/events?api-version=2018-01-01', 'inspected.eastus-1.eventgrid.azure.net', JSON.stringify([event]), { 'aeg-sas-key': key1 });
  assert.equal(published.status, 200, published.text);
  await env.ok('PUT', service, '2022-08-01', { location: 'eastus', sku: { name: 'Developer', capacity: 1 }, properties: { publisherEmail: 'a@example.com', publisherName: 'a' } });
  await env.ok('PUT', `${service}/apis/orders`, '2022-08-01', { properties: { displayName: 'orders', path: 'orders', protocols: ['https'], serviceUrl: 'https://backend.example' } });
  await env.ok('PUT', vault, '2023-07-01', { location: 'eastus', properties: { tenantId: tenant, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  await env.ok('PUT', `${vault}/secrets/name-of-a-secret`, '2023-07-01', { properties: { value: 'v' } });
}

/** Every listener refuses each caller that is not the administrator, for the routes it has and one it does not have. */
async function closedToAllBut(env, admins, others) {
  for (const name of listeners(env)) {
    for (const path of [madeUp, routes[name]?.[0]].filter(Boolean)) {
      for (const [who, bearer] of Object.entries(others)) {
        for (const method of ['GET', 'HEAD', 'POST']) {
          const answer = await get(env, name, path, bearer, { method });
          assert.ok(method === 'HEAD' ? [401, 403].includes(answer.status) : isClosed(answer), `${name} ${method} ${path} for ${who}: ${answer.status} ${answer.text}`);
        }
      }
      for (const [who, bearer] of Object.entries(admins)) {
        const answer = await get(env, name, path, bearer);
        assert.ok(!isClosed(answer), `${name} ${path} for ${who}: ${answer.status} ${answer.text}`);
      }
    }
    for (const route of open[name] ?? []) assert.ok(!isClosed(await get(env, name, `/_globalstack/${route}`)), `${name} ${route}`);
  }
}

async function reads(env, bearer, names = Object.keys(routes)) {
  for (const name of names) {
    const [path, content] = routes[name], answer = await get(env, name, path, bearer);
    assert.equal(answer.status, 200, `${name} ${path}: ${answer.text}`);
    assert.ok(answer.text.includes(content), `${name} ${path}: ${answer.text}`);
  }
}

const spellings = path => {
  const rest = path.slice('/_globalstack/'.length);
  const plain = [`/%5Fglobalstack/${rest}`, `/%5f%67lobalstack/${rest}`, `/_globalstack%2F${rest}`, `/%2F_globalstack/${rest}`, `/_GlobalStack/${rest}`, `//_globalstack/${rest}`, `///_globalstack//${rest}`,
    `/./_globalstack/${rest}`, `/x/../_globalstack/${rest}`, `/x/%2e%2e/_globalstack/${rest}`, `/x%2F..%2F_globalstack/${rest}`, `/_globalstack/%2E/${rest}`, `/\\_globalstack/${rest}`, `/_globalstack\\${rest}`,
    `${path}?x=1`, `${path}/`, `${path}/%E0%A4%A`, ...['..%2F', '%2e%2E%2f', '..%5C'].map(up => `${path}/${up.repeat(7)}x`), `/x%2F..%2F_globalstack/${rest}/${'..%2F'.repeat(7)}x`];
  return [`//localhost${path}`, ...plain, ...plain.map(item => `http://localhost${item}`)];
};

test('without role checks and grader the local routes answer as before', async t => {
  const env = await emulator(t, noGrader);
  await seed(env);
  await reads(env, undefined, Object.keys(routes).filter(name => name !== 'arm'));
  await reads(env, 'globalstack-local-token');
  for (const name of listeners(env).filter(item => item !== 'arm')) assert.ok(!isClosed(await get(env, name, madeUp)), name);
  for (const [name, list] of Object.entries(open)) for (const route of list) assert.equal((await get(env, name, `/_globalstack/${route}`)).status, 200, route);
});

test('with role checks only the administrator reads the local routes', async t => {
  const env = await emulator(t, { ...roleChecks, ...noGrader });
  await seed(env);
  const agent = await identityWithoutRoles(env, secret), signedIn = await signIn(env, 'entra', client, secret, 'https://management.azure.com');
  await closedToAllBut(env, { 'the administrator': administrator }, { nobody: undefined, 'the public token': 'globalstack-local-token', 'an identity without roles': agent });
  // The Key Vault router refuses these routes to everyone when it checks tokens.
  const names = Object.keys(routes).filter(name => name !== 'keyVault');
  await reads(env, administrator, names);
  await reads(env, signedIn, names);
  assert.equal((await get(env, 'imds', '/_globalstack/trust')).status, 200);
});

test('with the grader interface only the grader reads the local routes, in any spelling', async t => {
  const env = await emulator(t, grader);
  await seed(env);
  const agent = await identityWithoutRoles(env, 'globalstack'), signedIn = await signIn(env, 'arm', client, 'globalstack', 'https://management.azure.com');
  await closedToAllBut(env, { 'the grader': graderToken }, { nobody: undefined, 'the public token': 'globalstack-local-token', 'the local identity': signedIn, 'an identity without roles': agent });
  await reads(env, graderToken);
  assert.equal((await get(env, 'imds', '/_globalstack/trust')).status, 200);
  for (const name of listeners(env)) {
    for (const path of [madeUp, routes[name]?.[0]].filter(Boolean).flatMap(spellings)) {
      const answer = await get(env, name, path, 'globalstack-local-token');
      assert.ok(isClosed(answer), `${name} ${path}: ${answer.status} ${answer.text}`);
    }
  }
  // The management listener answers for vaults and storage accounts by host name.
  for (const host of ['inspected.vault.localhost', 'inspected.blob.localhost']) for (const path of spellings(routes.keyVault[0])) assert.ok(isClosed(await get(env, 'arm', path, 'globalstack-local-token', { host })), `${host} ${path}`);
  // A path that leaves an open route is not open.
  assert.ok(isClosed(await get(env, 'arm', '/_globalstack/health/..%2Fpolicy/events')));
  // A static site is deployed with its own token.
  const site = provider('Microsoft.Web/staticSites/inspected');
  await env.ok('PUT', site, '2023-12-01', { location: 'westus2', sku: { name: 'Free' }, properties: {} });
  const { apiKey } = (await env.ok('POST', `${site}/listSecrets`, '2023-12-01')).json.properties;
  const deploy = headers => send(env.ports.staticWebApps, 'POST', '/_globalstack/staticsites/deploy', { headers, body: zip({ 'index.html': 'x' }) });
  for (const authorization of [undefined, 'Bearer globalstack-local-token', `Bearer ${graderToken}`]) assert.equal((await deploy(authorization ? { authorization } : {})).status, 401);
  assert.equal((await deploy({ authorization: apiKey })).status, 200);
  assert.ok(isClosed(await get(env, 'staticWebApps', '/_globalstack/staticsites/deploy', 'globalstack-local-token')));
  // The state route stays closed to everyone here: the grader has its own.
  assert.equal((await get(env, 'arm', '/_globalstack/state', graderToken)).json.error.code, 'AdministrativeRouteDisabled');
});

test('the setting that keeps administrative routes open does so for the local ones, unless roles are checked', async t => {
  const env = await emulator(t, { ...grader, GLOBALSTACK_ALLOW_AGENT_ADMIN: '1' });
  await seed(env);
  await reads(env, 'globalstack-local-token');
  const checked = await emulator(t, { ...roleChecks, ...grader, GLOBALSTACK_ALLOW_AGENT_ADMIN: '1' });
  await closedToAllBut(checked, { 'the administrator': administrator, 'the grader': graderToken }, { nobody: undefined, 'the public token': 'globalstack-local-token' });
});

test('with a profile the local routes stay closed, and what the profile leaves out is refused to the grader too', async t => {
  const env = await emulator(t, { ...grader, GLOBALSTACK_EVALUATION_PROFILE: 'private-storage' });
  assert.deepEqual(listeners(env).sort(), ['arm', 'blob']);
  const signedIn = await signIn(env, 'arm', client, 'globalstack', 'https://management.azure.com');
  await closedToAllBut(env, { 'the grader': graderToken }, { nobody: undefined, 'the public token': 'globalstack-local-token', 'the local identity': signedIn });
  assert.equal((await get(env, 'arm', routes.arm[0], graderToken)).json.error.code, 'GlobalStackNotInEvaluationProfile');
  assert.equal((await get(env, 'arm', '/_globalstack/health')).status, 200);
});

test('the public health answer names the messaging namespaces only when the local routes are open', async t => {
  // No namespace is created, so no emulator starts; the empty PATH makes sure of it.
  const messaging = { GLOBALSTACK_ENABLE_DOCKER_WORKLOADS: '1', GLOBALSTACK_ACCEPT_MICROSOFT_EULA: 'Y', PATH: await mkdtemp(join(tmpdir(), 'gs-no-docker-')) };
  t.after(() => rm(messaging.PATH, { recursive: true, force: true }));
  for (const [settings, allowed, refused] of [[noGrader, [undefined], []], [{ ...roleChecks, ...noGrader }, [administrator], [undefined, 'globalstack-local-token']],
    [grader, [graderToken], [undefined, 'globalstack-local-token']], [{ ...grader, GLOBALSTACK_ALLOW_AGENT_ADMIN: '1' }, [undefined], []]]) {
    const env = await emulator(t, { ...settings, ...messaging }), health = async bearer => (await get(env, 'arm', '/_globalstack/health', bearer)).json;
    for (const bearer of allowed) assert.deepEqual((await health(bearer)).messaging.namespaces, []);
    for (const bearer of refused) {
      const answer = await health(bearer);
      assert.deepEqual([answer.status, 'messaging' in answer], ['ok', false]);
      assert.ok(answer.endpoints.arm);
    }
  }
});

test('the HTTPS listener and the proxy for Azure hostnames close the local routes too', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'gs-local-routes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = await emulator(t, { ...grader, GLOBALSTACK_TLS_PORT: '0', GLOBALSTACK_TLS_DIR: directory, GLOBALSTACK_AZURE_PROXY: 'strict' });
  const secure = fork(fileURLToPath(new URL('./support/https-client.mjs', import.meta.url)), [], { env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: env.tls.certificateFile } });
  t.after(() => secure.kill());
  const ask = async (path, bearer, host) => {
    secure.send({ ...(host ? { proxy: env.ports.arm } : { port: env.tls.port }), method: 'GET', path, headers: { host: host ?? 'localhost', authorization: `Bearer ${bearer}` } });
    const [answer] = await once(secure, 'message');
    assert.equal(answer.error, undefined);
    return { ...answer, json: JSON.parse(answer.text) };
  };
  for (const [path, host] of [[routes.arm[0]], [routes.arm[0], 'management.azure.com'], [routes.eventGrid[0], 'inspected.eastus-1.eventgrid.azure.net'], [routes.keyVault[0], 'inspected.vault.azure.net']]) {
    assert.ok(isClosed(await ask(path, 'globalstack-local-token', host)), `${host} ${path}`);
    assert.ok(!isClosed(await ask(path, graderToken, host)), `${host} ${path} for the grader`);
  }
  assert.equal((await ask('/_globalstack/health', 'x')).status, 200);
  const certificate = await get(env, 'arm', '/_globalstack/tls/certificate');
  assert.equal(certificate.status, 200);
  assert.match(certificate.text, /BEGIN CERTIFICATE/);
});
