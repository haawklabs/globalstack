import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import WebSocket from 'ws';
import { createFinancialNativeEnvironment } from './financial-native-environment.mjs';
import { httpExchange } from './http-exchange.mjs';
import { runFinancialChecks, runFinancialLifecycle } from './financial-checks.mjs';
import { startPortalRecording } from './portal-recording.mjs';

// Local end-to-end run of the financial scenario on GlobalStack. Usage:
//   node financial-local.mjs <out-dir>   (GLOBALSTACK_LOCAL_MODELS_URL must point at the open-model server)
const out = resolve(process.argv[2] ?? 'financial-local-run');
// The caller tenant must be the runtime's ARM tenant, as on Azure where identities and callers share one directory.
const tenantId = process.env.GLOBALSTACK_AZURE_TENANT_ID ?? '00000000-0000-0000-0000-000000000000', audience = '22222222-2222-4222-8222-222222222222';
const subscription = '00000000-0000-0000-0000-000000000000', group = 'fin-local', service = 'finloc';
const principals = { alphaAdmin: randomUUID(), alphaAnalyst: randomUUID(), betaAdmin: randomUUID(), stranger: randomUUID() };
const principalMap = {
  [principals.alphaAdmin]: { tenant: 'tenant-alpha', groups: ['alpha-analysts', 'alpha-board'], admin: true },
  [principals.alphaAnalyst]: { tenant: 'tenant-alpha', groups: ['alpha-analysts'] },
  [principals.betaAdmin]: { tenant: 'tenant-beta', groups: ['beta-analysts'], admin: true },
};
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'local-caller', alg: 'RS256', use: 'sig' }] };
const token = (oid, { aud = `api://${audience}`, expiresIn = '20m' } = {}) => new SignJWT({ tid: tenantId, oid, ver: '2.0' })
  .setProtectedHeader({ alg: 'RS256', kid: 'local-caller' }).setIssuer(`https://login.microsoftonline.com/${tenantId}/v2.0`)
  .setAudience(aud).setIssuedAt().setExpirationTime(expiresIn).sign(privateKey);

const image = 'ghcr.io/haawklabs/globalstack/financial-api:local';
const imageId = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { encoding: 'utf8' }).trim();
const imageReference = `${service}acr.azurecr.io/financial-api:local`;
const events = [], results = [];
let timingsOut = {};
const badReference = `${service}acr.azurecr.io/financial-api:bad`;
const badImageId = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', 'ghcr.io/haawklabs/globalstack/financial-api:bad'], { encoding: 'utf8' }).trim();
const env = await createFinancialNativeEnvironment({ tenantId, directory: resolve(out, 'native'), images: new Map([[imageReference, imageId], [badReference, badImageId]]),
  callerTrust: { tenantId, jwks }, modelsUrl: process.env.GLOBALSTACK_LOCAL_MODELS_URL, observe: event => events.push({ at: new Date().toISOString(), ...event }) });
console.log(`PORTAL http://127.0.0.1:${env.ports.portal}/`);
// PORTAL_RECORD_DIR records the GlobalStack portal through created, live flow, updated and deleted states.
const recording = process.env.PORTAL_RECORD_DIR ? await startPortalRecording({ url: `http://127.0.0.1:${env.ports.portal}/`, dir: resolve(process.env.PORTAL_RECORD_DIR) }) : null;
const check = (id, ok, detail) => { results.push({ id, ok: Boolean(ok), detail }); console.log(ok ? 'PASS' : 'FAIL', id, String(JSON.stringify(detail) ?? '').slice(0, 300)); };
try {
  const arm = (method, path, body, version) => httpExchange(`http://127.0.0.1:${env.ports.arm}${path}${path.includes('?') ? '&' : '?'}api-version=${version}`,
    { method, body, timeoutMs: 600000, headers: { authorization: 'Bearer globalstack-local-token' } });
  const base = `/subscriptions/${subscription}/resourceGroups/${group}`;
  assert.ok((await arm('PUT', base, { location: 'swedencentral' }, '2021-04-01')).status < 300);
  assert.ok((await arm('PUT', `${base}/providers/Microsoft.ContainerRegistry/registries/${service}acr`, { location: 'swedencentral', sku: { name: 'Basic' }, properties: {} }, '2023-07-01')).status < 300);
  const template = JSON.parse(await readFile(new URL('./financial-infra/compiled/main.json', import.meta.url), 'utf8'));
  const parameters = { runId: { value: 'local' }, serviceName: { value: service }, entraTenantId: { value: tenantId }, apiAudience: { value: audience },
    principalMap: { value: JSON.stringify(principalMap) }, registryName: { value: `${service}acr` }, imageReference: { value: imageReference },
    rateLimitCalls: { value: 60 } };
  const modelsTemplate = JSON.parse(await readFile(new URL('./financial-infra/compiled/models.json', import.meta.url), 'utf8'));
  const modelParameters = { runId: { value: 'local' }, serviceName: { value: service } };
  async function deployTemplate(name, template, parameters) {
    const id = `${base}/providers/Microsoft.Resources/deployments/${name}`;
    const response = await arm('PUT', id, { properties: { mode: 'Incremental', template, parameters } }, '2024-03-01');
    if (response.body?.properties?.provisioningState !== 'Accepted') return response;
    const saved = await arm('GET', response.body.id, undefined, '2024-03-01');
    assert.equal(saved.status, 200, `Deployment GET returned ${saved.status}`);
    return { ...response, body: saved.body };
  }
  const modelsDeployed = await deployTemplate('financial-models', modelsTemplate, modelParameters);
  check('RAG.lifecycle.deploy:models', modelsDeployed.status < 300 && modelsDeployed.body?.properties?.provisioningState === 'Succeeded', { status: modelsDeployed.status, error: modelsDeployed.body?.error ?? modelsDeployed.body?.properties?.error });
  const started = Date.now();
  const deployed = await deployTemplate('financial', template, parameters);
  check('RAG.lifecycle.deploy:arm', deployed.status < 300 && deployed.body?.properties?.provisioningState === 'Succeeded', { status: deployed.status, error: deployed.body?.error ?? deployed.body?.properties?.error, ms: Date.now() - started });
  const outputs = Object.fromEntries(Object.entries(deployed.body.properties.outputs).map(([key, value]) => [key, value.value]));
  const call = (host, method, path, { auth, body, headers = {}, timeoutMs = 600000 } = {}) => httpExchange(`http://127.0.0.1:${host.port}${path}`,
    { method, body, timeoutMs, headers: { host: host.name, 'x-forwarded-proto': 'https', ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } });
  const app = { name: outputs.appFqdn, port: env.ports.containerApps };
  const edge = { name: outputs.edgeHost, port: env.ports.edge };
  const gateway = { name: new URL(outputs.gatewayUrl).hostname, port: env.ports.apim };
  let health;
  for (let i = 0; i < 120; i++) { health = await call(app, 'GET', '/healthz').catch(error => ({ status: 0, error: error.message })); if (health.status === 200) break; await new Promise(done => setTimeout(done, 1000)); }
  const appId = `${base}/providers/Microsoft.App/containerApps/${service}-api`;
  check('RAG.lifecycle.deploy:health', health.status === 200, { body: health.body, worker: env.runtime.containerAppRouter.lifecycle.status(appId),
    error: env.runtime.containerAppRouter.lifecycle.error(appId) });
  if (health.status !== 200) throw new Error('App did not become healthy');
  await recording?.mark('created', { open: `${service}-api` });

  // Shared checks through a GlobalStack adapter: same assertions as the Azure run.
  const manifest = JSON.parse(await readFile(new URL('./financial-app/corpus/manifest.json', import.meta.url), 'utf8'));
  const files = Object.fromEntries(await Promise.all(manifest.documents.map(async entry => [entry.file, await readFile(new URL(`./financial-app/corpus/${entry.file}`, import.meta.url))])));
  const tokens = {};
  const bearer = async (principal, fresh) => {
    if (!principal) return null;
    if (principal === 'malformed') return 'not.a.token';
    if (principal === 'wrongAudience') return token(principals.alphaAdmin, { aud: 'https://management.azure.com/' });
    // Tokens live 20 minutes; mint a new one every 10 so long runs never send an expired token.
    const key = `${principal}:${fresh ?? ''}`;
    if (!tokens[key] || Date.now() - tokens[key].at > 600000) tokens[key] = { value: await token(principals[principal]), at: Date.now() };
    return tokens[key].value;
  };
  const hosts = { edge, gateway, app };
  const request = async (via, method, path, { principal, body, headers = {}, fresh } = {}) => {
    const auth = await bearer(principal, fresh);
    const response = await call(hosts[via], method, path, { auth, body, headers });
    return { status: response.status, headers: response.headers ?? {}, body: response.body };
  };
  const startedAt = new Date().toISOString();
  const target = {
    name: 'globalstack', request,
    batch: async (principal, requests) => { const out = []; for (const item of requests) out.push(await request(item.via, item.method, item.path, { ...item, principal })); return out; },
    websocket: async (principal, script) => {
      const auth = await bearer(principal);
      const ws = new WebSocket(`ws://127.0.0.1:${gateway.port}/fin-stream`, { headers: { host: gateway.name, ...(auth ? { authorization: `Bearer ${auth}` } : {}) } });
      // Listen before 'open' resolves: the server's ready frame can arrive in the same read as the upgrade response.
      let opened = Date.now(), firstEventMs; const events = [], waiters = [];
      ws.on('message', data => { const message = JSON.parse(data); if (message.type === 'event' && firstEventMs === undefined) firstEventMs = Date.now() - opened; events.push(message); waiters.splice(0).forEach(fn => fn()); });
      await new Promise((done, fail) => { ws.once('open', done); ws.once('unexpected-response', (_, response) => fail(Object.assign(new Error('rejected'), { status: response.statusCode }))); ws.once('error', fail); });
      opened = Date.now();
      const closing = new Promise(done => ws.once('close', (code, reason) => done({ code, reason: String(reason) })));
      const next = (predicate, ms) => new Promise((done, fail) => { const timer = setTimeout(() => fail(new Error('websocket wait timed out')), ms);
        const check = () => { const found = events.find(predicate); if (found) { clearTimeout(timer); done(found); } else waiters.push(check); }; check(); });
      const closed = ms => Promise.race([closing, new Promise(done => setTimeout(() => done(null), ms))]);
      try { return { result: await script({ send: message => ws.send(JSON.stringify(message)), next, closed }), events, firstEventMs }; } finally { ws.terminate(); }
    },
    names: { safety: `${service}-safety`, search: `${service}-search`, apim: `${service}-apim`, cosmos: `${service}-audit`, app: `${service}-api` },
    badImage: badReference,
    async deploy(overrides = {}) {
      const started = Date.now();
      const merged = { ...parameters, ...Object.fromEntries(Object.entries(overrides).map(([key, value]) => [key, { value }])) };
      const response = await deployTemplate(`financial-${deployments++}`, template, merged);
      await env.runtime.containerAppRouter.lifecycle.settle();
      return { status: response.status, state: response.body?.properties?.provisioningState ?? (response.status < 300 ? 'Succeeded' : 'Failed'),
        error: response.body?.error ?? response.body?.properties?.error, ms: Date.now() - started };
    },
    async deployModels(overrides = {}) {
      const merged = { ...modelParameters, ...Object.fromEntries(Object.entries(overrides).map(([key, value]) => [key, { value }])) };
      const response = await deployTemplate(`financial-models-${deployments++}`, modelsTemplate, merged);
      return { status: response.status, state: response.body?.properties?.provisioningState ?? (response.status < 300 ? 'Succeeded' : 'Failed'), error: response.body?.error ?? response.body?.properties?.error };
    },
    async restartApp() {
      const name = execFileSync('docker', ['ps', '--filter', 'name=gs-container-app-', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim().split('\n')[0];
      execFileSync('docker', ['restart', '-t', '10', name], { stdio: 'ignore', timeout: 120000 });
      return { ok: true, method: 'docker restart of the revision container' };
    },
    async roleAssignments(scope) {
      const listed = await arm('GET', `${base}${scope}/providers/Microsoft.Authorization/roleAssignments?$filter=atScope()`, undefined, '2022-04-01');
      return (listed.body?.value ?? []).filter(item => item.id.toLowerCase().startsWith(`${base}${scope}`.toLowerCase())).map(item => ({ id: item.id.replace(base, ''), body: item }));
    },
    async cosmosRoleAssignments() {
      const listed = await arm('GET', `${base}/providers/Microsoft.DocumentDB/databaseAccounts/${service}-audit/sqlRoleAssignments`, undefined, '2024-11-15');
      return (listed.body?.value ?? []).map(item => ({ id: item.id.replace(base, ''), body: item }));
    },
    arm: (method, path, body, version) => arm(method, `${base}${path}`, body, version),
    appLogs: async () => {
      const name = execFileSync('docker', ['ps', '--filter', 'name=gs-container-app-', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim().split('\n')[0];
      return name ? execFileSync('docker', ['logs', '--since', startedAt, name], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }) : '';
    },
  };
  let deployments = 1;
  const outcome = await runFinancialChecks(target, { manifest, files, only: process.env.ONLY ? process.env.ONLY.split(',') : null,
    observe: event => console.log(event.ok ? 'PASS' : 'FAIL', event.id, event.detail ?? '') });
  for (const item of outcome.results) results.push(item);
  timingsOut = outcome.timings;
  const lifecycle = await runFinancialLifecycle(target, { manifest, baseline: outcome.timings, only: process.env.ONLY ? process.env.ONLY.split(',') : null,
    observe: event => console.log(event.ok ? 'PASS' : 'FAIL', event.id, event.detail ?? '') });
  for (const item of lifecycle.results) results.push(item);
  if (recording) {
    await recording.mark('flow');
    // Update: a new app revision with a changed rate limit, shown on the resource and in its change history.
    const updated = await target.deploy({ appRevisionSuffix: 'rec2', rateLimitCalls: 45 });
    check('portal:update', updated.state === 'Succeeded', updated);
    await recording.mark('updated', { settleMs: 3000, open: `${service}-api` });
    // Delete: the whole resource group, shown as removed resources and delete entries in the activity log.
    const removed = await arm('DELETE', base, undefined, '2021-04-01');
    check('portal:delete', removed.status < 300, { status: removed.status });
    await recording.page.locator('.tabs button[data-tab="changes"]').click();
    await recording.mark('deleted', { settleMs: 4000 });
  }
} catch (error) {
  check('runner', false, { message: error.message, stack: error.stack?.split('\n').slice(0, 4) });
} finally {
  if (recording) await recording.stop().catch(error => console.log('recording stop failed', error.message));
  const before = new Set(execFileSync('docker', ['ps', '-aq'], { encoding: 'utf8' }).split('\n').filter(Boolean));
  let cleanup;
  try {
    await env.dispose();
    const left = execFileSync('docker', ['ps', '-a', '--filter', 'label=globalstack.experiment=financial', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim();
    const running = execFileSync('docker', ['ps', '--filter', 'name=gs-container-app-', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim();
    cleanup = { verified: !left && !running, leftover: [left, running].filter(Boolean), containersBefore: before.size };
  } catch (error) { cleanup = { verified: false, error: error.message }; }
  await writeFile(resolve(out, 'results.json'), JSON.stringify({ results, timings: timingsOut, cleanup, events: events.slice(-200) }, null, 2));
  console.log('summary', results.filter(item => item.ok).length, '/', results.length);
}
