import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createSupportNativeEnvironment } from './support-agent-native-environment.mjs';
import { httpExchange } from './http-exchange.mjs';
import { createCheckContext, runSupportChecks, runSupportLifecycle, runSupportQuality } from './support-agent-checks.mjs';
import { startPortalRecording } from './portal-recording.mjs';

// Local end-to-end run of scenario 3 on GlobalStack, same templates, images and checks as the Azure run. Usage:
//   node support-agent-local.mjs <out-dir>
// Env: GLOBALSTACK_LOCAL_MODELS_URL (open-model server), GLOBALSTACK_AZURE_TENANT_ID, ONLY, SKIP_LIFECYCLE=1, QUALITY=1, PORTAL_RECORD_DIR, PRIVATE_NETWORKING=0.
const out = resolve(process.argv[2] ?? 'support-agent-local-run');
const tenantId = process.env.GLOBALSTACK_AZURE_TENANT_ID ?? '00000000-0000-0000-0000-000000000000';
const audience = '33333333-3333-4333-8333-333333333333', approvalApp = '44444444-4444-4444-8444-444444444444';
const subscription = '00000000-0000-0000-0000-000000000000', group = 'support-local', service = 'suploc', sharedOpenai = 'gsscenarioopenai';
const people = { operator: randomUUID(), approver: randomUUID(), nonApprover: randomUUID() };
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'local-caller', alg: 'RS256', use: 'sig' }] };
const token = (oid, { aud = audience, scp, azp = '55555555-5555-4555-8555-555555555555', expiresIn = '20m' } = {}) => new SignJWT({ tid: tenantId, oid, azp, ver: '2.0', ...(scp ? { scp } : {}) })
  .setProtectedHeader({ alg: 'RS256', kid: 'local-caller' }).setIssuer(`https://login.microsoftonline.com/${tenantId}/v2.0`)
  .setAudience(aud).setIssuedAt().setExpirationTime(expiresIn).sign(privateKey);

const imageId = reference => execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', reference], { encoding: 'utf8' }).trim();
const refs = { agent: `${service}images.azurecr.io/support-agent:local`, bad: `${service}images.azurecr.io/support-agent:bad`, functions: `${service}images.azurecr.io/support-agent-functions:local` };
const images = new Map([[refs.agent, imageId('ghcr.io/haawklabs/globalstack/support-agent:local')], [refs.bad, imageId('ghcr.io/haawklabs/globalstack/support-agent:bad')], [refs.functions, imageId('ghcr.io/haawklabs/globalstack/support-agent-functions:local')]]);
const events = [], results = [];
const env = await createSupportNativeEnvironment({ tenantId, directory: resolve(out, 'native'), images, callerTrust: { tenantId, jwks, audience, approvalApp },
  modelsUrl: process.env.GLOBALSTACK_LOCAL_MODELS_URL, observe: event => {
    events.push({ at: new Date().toISOString(), ...event });
    // TRACE_SURFACES=service-bus,azure-sql prints those transport events as they happen.
    if ((process.env.TRACE_SURFACES ?? '').split(',').includes(event.surface)) console.log('TRACE', JSON.stringify(event).slice(0, 400));
  } });
console.log(`PORTAL http://127.0.0.1:${env.ports.portal}/`);
const recording = process.env.PORTAL_RECORD_DIR ? await startPortalRecording({ url: `http://127.0.0.1:${env.ports.portal}/`, dir: resolve(process.env.PORTAL_RECORD_DIR) }) : null;
const check = (id, ok, detail) => { results.push({ id, ok: Boolean(ok), detail }); console.log(ok ? 'PASS' : 'FAIL', id, String(JSON.stringify(detail) ?? '').slice(0, 300)); };
let context;
try {
  const arm = (method, path, body, version) => httpExchange(`http://127.0.0.1:${env.ports.arm}${path}${path.includes('?') ? '&' : '?'}api-version=${version}`,
    { method, body, timeoutMs: 600000, headers: { authorization: 'Bearer globalstack-local-token' } });
  const base = `/subscriptions/${subscription}/resourceGroups/${group}`;
  assert.ok((await arm('PUT', base, { location: 'swedencentral' }, '2021-04-01')).status < 300);
  const compiled = async name => JSON.parse(await readFile(new URL(`./support-agent-infra/compiled/${name}.json`, import.meta.url), 'utf8'));
  const asParameters = values => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }]));
  let deployments = 0;
  const deploy = async (name, template, parameters, { validateOnly = false } = {}) => {
    const started = Date.now();
    const path = `${base}/providers/Microsoft.Resources/deployments/${name}`;
    const response = await arm(validateOnly ? 'POST' : 'PUT', validateOnly ? `${path}/validate` : path, { properties: { mode: 'Incremental', template, parameters: asParameters(parameters) } }, '2024-03-01');
    if (response.body?.properties?.provisioningState === 'Accepted') {
      const saved = await arm('GET', response.body.id, undefined, '2024-03-01');
      assert.equal(saved.status, 200, `Deployment GET returned ${saved.status}`);
      response.body = saved.body;
    }
    await env.runtime.containerAppRouter.lifecycle?.settle?.();
    return { status: response.status, state: response.body?.properties?.provisioningState ?? (response.status < 300 && !response.body?.error ? 'Succeeded' : 'Failed'),
      error: response.body?.error ?? response.body?.properties?.error, ms: Date.now() - started,
      outputs: Object.fromEntries(Object.entries(response.body?.properties?.outputs ?? {}).map(([key, value]) => [key, value.value])) };
  };
  // The shared model account exists before every run on Azure; locally it is created from the scenario 2 models template.
  // The checks use more than the template's 10,000 tokens a minute, and some of them must not retry.
  const models = await deploy('support-models', JSON.parse(await readFile(new URL('./financial-infra/compiled/models.json', import.meta.url), 'utf8')),
    { runId: 'shared-openai', serviceName: service, accountName: sharedOpenai, chatCapacity: 50 });
  check('AGT.lifecycle.deploy:models', models.state === 'Succeeded', models);
  const foundation = await deploy('support-foundation', await compiled('foundation'), { runId: 'local', serviceName: service });
  check('AGT.lifecycle.deploy:foundation', foundation.state === 'Succeeded', { state: foundation.state, error: foundation.error });
  const identities = Object.fromEntries((foundation.outputs.identities ?? []).map(item => [item.workload, item]));
  // The approval app registration's federated credential trusts the approval identity (an Entra directory object on Azure).
  env.federatedCredentials.push({ clientId: approvalApp, principalId: identities.approval.principalId });
  const obo = true;
  // Private endpoints and private DNS for SQL, Cosmos, Key Vault and Service Bus, as deployed on Azure; PRIVATE_NETWORKING=0 runs the public variant.
  const privateNetworking = process.env.PRIVATE_NETWORKING !== '0';
  const mainTemplate = await compiled('main');
  const mainParameters = { runId: 'local', serviceName: service, openaiAccountName: sharedOpenai, entraTenantId: tenantId, apiAudience: audience,
    approvalAppClientId: obo ? approvalApp : '', approverMap: JSON.stringify({ [people.approver]: { role: 'approver' } }), operatorPrincipalId: people.operator,
    registryName: `${service}images`, agentImage: refs.agent, functionsImage: refs.functions, partnerApiKey: randomBytes(24).toString('hex'), approvalWindowSeconds: 120,
    // The local model runs on CPU (25-45 s per call); latency is measured per target and never parity-scored.
    modelTimeoutMs: 240000, privateNetworking };
  const main = await deploy('support-main', mainTemplate, mainParameters);
  check('AGT.lifecycle.deploy:arm', main.state === 'Succeeded', { state: main.state, error: main.error, ms: main.ms });
  if (main.state !== 'Succeeded') throw new Error('Main deployment failed');
  const outputs = main.outputs;
  const hosts = { agent: { name: outputs.agentFqdn, port: env.ports.containerApps }, orders: { name: outputs.ordersFqdn, port: env.ports.containerApps },
    approval: { name: outputs.approvalFqdn, port: env.ports.containerApps }, ops: { name: outputs.opsFqdn, port: env.ports.containerApps },
    mcp: { name: outputs.mcpHost, port: env.ports.functions }, orchestrator: { name: outputs.orchestratorHost, port: env.ports.functions } };
  const send = (host, method, path, { auth, body, headers = {} } = {}) => httpExchange(`http://127.0.0.1:${host.port}${path}`,
    { method, body, timeoutMs: 600000, headers: { host: host.name, 'x-forwarded-proto': 'https', ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } })
    .catch(error => ({ status: 0, headers: {}, body: { error: error.message } }));
  const workloads = () => Object.fromEntries([...['orchestrator', 'mcp'].map(name => {
    const id = `${base}/providers/Microsoft.Web/sites/${service}-${name}`;
    return [name, { state: env.runtime.nativeFunctionsLifecycle?.status(id), error: env.runtime.nativeFunctionsLifecycle?.error(id) }];
  }), ...['agent', 'orders', 'approval', 'ops'].map(name => {
    const id = `${base}/providers/Microsoft.App/containerApps/${service}-${name}`;
    return [name, { state: env.runtime.containerAppRouter.lifecycle?.status(id), error: env.runtime.containerAppRouter.lifecycle?.error(id) }];
  })]);
  let health = {};
  for (let i = 0; i < 180; i++) {
    health = Object.fromEntries(await Promise.all(Object.entries(hosts).map(async ([name, host]) => [name,
      (await httpExchange(`http://127.0.0.1:${host.port}${['mcp', 'orchestrator'].includes(name) ? '/api/health' : '/healthz'}`, { timeoutMs: 10000,
        headers: { host: host.name, 'x-forwarded-proto': 'https' } }).catch(() => ({ status: 0 }))).status])));
    // The operator API reports when the database schema, seed data and per-workload users are in place.
    const bootstrapped = health.ops === 200 && (await httpExchange(`http://127.0.0.1:${hosts.ops.port}/healthz`, { timeoutMs: 10000,
      headers: { host: hosts.ops.name, 'x-forwarded-proto': 'https' } }).catch(() => ({ body: {} }))).body?.bootstrapped === true;
    health.opsBootstrapped = bootstrapped;
    if (Object.entries(health).every(([key, status]) => key === 'opsBootstrapped' ? status : status === 200)) break;
    // Stop waiting early once a workload has failed to provision.
    if (Object.values(workloads()).some(item => ['failed', 'cleanup-failed'].includes(item.state)) && i > 10) break;
    await new Promise(done => setTimeout(done, 2000));
  }
  const lifecycle = workloads();
  check('AGT.lifecycle.deploy:health', Object.entries(health).every(([key, status]) => key === 'opsBootstrapped' ? status : status === 200), { health, functions: lifecycle });
  await recording?.mark('created', { open: `${service}-agent` });

  const bearer = async (principal, tokenAudience = audience) => {
    if (!principal) return null;
    if (principal === 'malformed') return 'not.a.token';
    if (principal === 'wrongAudience') return token(people.operator, { aud: 'https://management.azure.com/' });
    if (principal === 'approver' || principal === 'nonApprover') return token(people[principal], { aud: approvalApp, scp: 'Approvals.Decide' });
    if (principal === 'operator') return token(people.operator);
    return token(identities[principal].principalId, { aud: tokenAudience, azp: identities[principal].clientId });
  };
  const request = async (serviceName, method, path, { principal, body, headers = {} } = {}) => {
    const response = await send(hosts[serviceName], method, path, { auth: await bearer(principal), body, headers });
    return { status: response.status, headers: response.headers ?? {}, body: response.body };
  };
  const startedAt = new Date().toISOString();
  const containers = () => execFileSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' }).split('\n').filter(name => /^gs-(container-app|functions)-/.test(name));
  const target = {
    name: 'globalstack', request,
    capabilities: { obo, privateNetworking },
    principals: { approver: people.approver },
    principalIds: { orchestrator: identities.orchestrator?.principalId },
    parameters: { maxSteps: 6, memoryTtlSeconds: 86400, partnerKeyCacheSeconds: 60, approvalWindowSeconds: 120, ticketMaxDeliveryCount: 3, modelRetryAttempts: 3, functionsRevision: 'r1', approvalAppClientId: approvalApp },
    names: { agent: `${service}-agent`, orders: `${service}-orders`, approval: `${service}-approval`, ops: `${service}-ops`, orchestrator: `${service}-orchestrator`,
      mcp: `${service}-mcp`, cosmos: `${service}-cosmos`, bus: `${service}-bus`, safety: `${service}-safety`, insights: `${service}-insights`, sql: `${service}-sql`, vault: `${service}-kv` },
    badImage: refs.bad,
    batch: async (identity, requests) => { const list = []; for (const item of requests) list.push(await request(item.service, item.method, item.path, { ...item, principal: identity })); return list; },
    arm: (method, path, body, version) => arm(method, `${base}${path}`, body, version),
    deploy: (overrides = {}, options = {}) => deploy(`support-main-${++deployments}`, mainTemplate, { ...mainParameters, ...overrides }, options),
    async restart(name) {
      const response = name === 'orchestrator' ? await arm('POST', `${base}/providers/Microsoft.Web/sites/${service}-orchestrator/restart`, undefined, '2024-11-01') : { status: 0 };
      return { ok: [200, 204].includes(response.status), method: 'site restart through ARM', status: response.status };
    },
    async setAppRunning(name, running) {
      const response = await arm('POST', `${base}/providers/Microsoft.App/containerApps/${service}-${name}/${running ? 'start' : 'stop'}`, undefined, '2025-01-01');
      return { ok: [200, 202].includes(response.status), status: response.status };
    },
    modelOutage: on => arm('PATCH', `${base}/providers/Microsoft.CognitiveServices/accounts/${sharedOpenai}`, { properties: { publicNetworkAccess: on ? 'Disabled' : 'Enabled' } }, '2024-10-01'),
    async cosmosRoleAssignments() {
      const listed = await arm('GET', `${base}/providers/Microsoft.DocumentDB/databaseAccounts/${service}-cosmos/sqlRoleAssignments`, undefined, '2024-11-15');
      return (listed.body?.value ?? []).map(item => ({ id: item.id.replace(base, ''), body: item }));
    },
    publicDataPlaneProbe: () => env.publicDataPlaneProbe(),
    appLogs: async () => containers().map(name => execFileSync('docker', ['logs', '--since', startedAt, name], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })).join('\n'),
  };
  const seed = JSON.parse(await readFile(new URL('./support-agent-app/data/seed.json', import.meta.url), 'utf8'));
  context = createCheckContext(target, { seed, only: process.env.ONLY ? process.env.ONLY.split(',') : null, observe: event => console.log(event.ok ? 'PASS' : event.blocked ? 'BLOCKED' : 'FAIL', event.id, event.detail ?? '') });
  await runSupportChecks(context);
  if (process.env.SKIP_LIFECYCLE !== '1') await runSupportLifecycle(context);
  if (process.env.QUALITY === '1') await runSupportQuality(context);
  if (recording) {
    await recording.mark('flow');
    const updated = await target.deploy({ appRevisionSuffix: 'rec2', maxSteps: 5 });
    check('portal:update', updated.state === 'Succeeded', updated);
    await recording.mark('updated', { settleMs: 3000, open: `${service}-agent` });
    const removed = await arm('DELETE', base, undefined, '2021-04-01');
    check('portal:delete', removed.status < 300, { status: removed.status });
    await recording.page.locator('.tabs button[data-tab="changes"]').click();
    await recording.mark('deleted', { settleMs: 4000 });
  }
} catch (error) {
  check('runner', false, { message: error.message, stack: error.stack?.split('\n').slice(0, 4) });
} finally {
  if (recording) await recording.stop().catch(error => console.log('recording stop failed', error.message));
  // Workload console output is kept beside the results for diagnosis (the apps redact tokens and keys).
  try {
    const names = execFileSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' }).split('\n').filter(name => /^gs-(container-app|functions)-/.test(name));
    const logs = names.map(name => { try { return `== ${name}\n${execFileSync('docker', ['logs', '--since', '3h', name], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })}`; } catch { return ''; } });
    await writeFile(resolve(out, 'workload-logs.txt'), logs.join('\n'));
  } catch { /* diagnostics only */ }
  let cleanup;
  try {
    await env.dispose();
    const left = execFileSync('docker', ['ps', '-a', '--filter', 'label=globalstack.experiment=support-agent', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim();
    const running = execFileSync('docker', ['ps', '--format', '{{.Names}}'], { encoding: 'utf8' }).split('\n').filter(name => /^gs-(container-app|functions)-/.test(name));
    cleanup = { verified: !left && !running.length, leftover: [left, ...running].filter(Boolean) };
  } catch (error) { cleanup = { verified: false, error: error.message }; }
  const all = [...results, ...(context?.results ?? [])];
  await writeFile(resolve(out, 'results.json'), JSON.stringify({ results: all, timings: context?.timings ?? {}, repairs: context?.repairs ?? {}, cleanup, events: events.slice(-200) }, null, 2));
  console.log('summary', all.filter(item => item.ok).length, '/', all.length, 'blocked', all.filter(item => item.blocked).length);
}
