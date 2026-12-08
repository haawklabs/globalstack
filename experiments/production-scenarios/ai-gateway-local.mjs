import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { exchange } from './ai-gateway-app/app/http-client.mjs';
import { runPaced, withMcpSession } from './ai-gateway-app/app/probe.mjs';
import { createGatewayNativeEnvironment } from './ai-gateway-native-environment.mjs';
import { compileCheck, evidenceChecks, runGatewayChecks, runGatewayLifecycle, teamsConfig } from './ai-gateway-checks.mjs';
import { startPortalRecording } from './portal-recording.mjs';

// Local end-to-end run of the AI gateway scenario on GlobalStack, with the same compiled templates, stub image and
// checks as the Azure run. Usage: node ai-gateway-local.mjs <out-dir>
// Env: GLOBALSTACK_LOCAL_MODELS_URL (open-model server), ONLY, PORTAL_RECORD_DIR, PRIVATE_NETWORKING=0.
const out = resolve(process.argv[2] ?? 'ai-gateway-local-run');
await mkdir(out, { recursive: true, mode: 0o700 });
const tenantId = process.env.GLOBALSTACK_AZURE_TENANT_ID ?? '00000000-0000-0000-0000-000000000000', audience = '22222222-2222-4222-8222-222222222222';
const subscription = '00000000-0000-0000-0000-000000000000', group = 'gw-local', service = 'gwlocal';
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'local-caller', alg: 'RS256', use: 'sig' }] };
const token = (oid, aud = `api://${audience}`) => new SignJWT({ tid: tenantId, oid, ver: '2.0' }).setProtectedHeader({ alg: 'RS256', kid: 'local-caller' })
  .setIssuer(`https://login.microsoftonline.com/${tenantId}/v2.0`).setAudience(aud).setIssuedAt().setExpirationTime('20m').sign(privateKey);
const image = 'ghcr.io/haawklabs/globalstack/ai-gateway-stub:local';
const imageReference = `${service}images.azurecr.io/ai-gateway-stub:local`;
const imageId = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { encoding: 'utf8' }).trim();
const events = [], results = [], secrets = new Set();
const env = await createGatewayNativeEnvironment({ tenantId, directory: resolve(out, 'native'), images: new Map([[imageReference, imageId]]),
  callerTrust: { tenantId, jwks }, modelsUrl: process.env.GLOBALSTACK_LOCAL_MODELS_URL, observe: event => events.push({ at: new Date().toISOString(), ...event }) });
console.log(`PORTAL http://127.0.0.1:${env.ports.portal}/`);
const recording = process.env.PORTAL_RECORD_DIR ? await startPortalRecording({ url: `http://127.0.0.1:${env.ports.portal}/`, dir: resolve(process.env.PORTAL_RECORD_DIR) }) : null;
const check = (id, ok, detail) => { results.push({ id, ok: Boolean(ok), detail }); console.log(ok ? 'PASS' : 'FAIL', id, String(JSON.stringify(detail) ?? '').slice(0, 300)); };
let compile, flow = {};
try {
  compile = await compileCheck();
  const arm = (method, path, body, version) => exchange(`http://127.0.0.1:${env.ports.arm}${path}${version ? `${path.includes('?') ? '&' : '?'}api-version=${version}` : ''}`,
    { method, body, timeoutMs: 600000, headers: { authorization: 'Bearer globalstack-local-token' } });
  const base = `/subscriptions/${subscription}/resourceGroups/${group}`;
  assert.ok((await arm('PUT', base, { location: 'swedencentral' }, '2021-04-01')).status < 300);
  const template = async name => JSON.parse(await readFile(new URL(`./ai-gateway-infra/compiled/${name}.json`, import.meta.url), 'utf8'));
  const deployments = { count: 0 };
  const deploy = async (name, parameters) => {
    const started = Date.now();
    const response = await arm('PUT', `${base}/providers/Microsoft.Resources/deployments/${name}-${++deployments.count}`, { properties: { mode: 'Incremental', template: await template(name),
      parameters: Object.fromEntries(Object.entries(parameters).map(([key, value]) => [key, { value }])) } }, '2024-03-01');
    await env.runtime.containerAppRouter.lifecycle.settle();
    return { status: response.status, state: response.body?.properties?.provisioningState ?? (response.status < 300 ? 'Succeeded' : 'Failed'), error: response.body?.error ?? response.body?.properties?.error,
      outputs: Object.fromEntries(Object.entries(response.body?.properties?.outputs ?? {}).map(([key, value]) => [key, value.value])), ms: Date.now() - started };
  };
  const models = await deploy('models-local', {});
  check('GW.lifecycle.deploy:models-local', models.state === 'Succeeded', models.error);
  const foundation = await deploy('foundation', { runId: 'local', serviceName: service });
  assert.equal(foundation.state, 'Succeeded', JSON.stringify(foundation.error));
  const teams = foundation.outputs.teams;
  const teamParameters = configs => configs.map(team => ({ ...team, principalId: teams.find(item => item.name === team.name).principalId }));
  const controlKey = randomBytes(24).toString('hex'); secrets.add(controlKey);
  // Private endpoints for Content Safety and Managed Redis, a VNet-injected gateway and an internal stub environment,
  // as deployed on Azure; PRIVATE_NETWORKING=0 runs the public variant.
  const privateNetworking = process.env.PRIVATE_NETWORKING !== '0';
  const mainParameters = { runId: 'local', serviceName: service, entraTenantId: tenantId, apiAudience: audience, teams: teamParameters(teamsConfig),
    registryName: foundation.outputs.registryName, imageReference, stubControlKey: controlKey, privateNetworking };
  const main = await deploy('main', mainParameters);
  check('GW.lifecycle.deploy:arm', main.state === 'Succeeded', { error: main.error, ms: main.ms });
  assert.equal(main.state, 'Succeeded');
  const outputs = main.outputs;
  const gatewayHost = new URL(outputs.gatewayUrl).hostname;
  const fqdn = { fault: outputs.faultFqdn, candidate: outputs.candidateFqdn, inventory: outputs.inventoryFqdn };
  // Absolute Azure URLs are routed to the matching local listener by host name.
  // inside: the request starts in the Container Apps environment (operator console), not on the internet.
  const local = (url, { inside = false } = {}) => {
    const target = new URL(url);
    const port = target.hostname === gatewayHost ? env.ports.apim : Object.values(fqdn).includes(target.hostname) ? (inside ? env.ports.environmentConsole : env.ports.containerApps)
      : /\.(openai|cognitiveservices)\.azure\.com$/.test(target.hostname) ? env.ports.cognitive : null;
    assert.ok(port, `No local listener for ${target.hostname}`);
    return { url: `http://127.0.0.1:${port}${target.pathname}${target.search}`, host: target.hostname };
  };
  const send = async (url, { method = 'GET', body, headers = {}, inside = false } = {}) => {
    const routed = local(url, { inside });
    return exchange(routed.url, { method, body, timeoutMs: 600000, headers: { host: routed.host, 'x-forwarded-proto': 'https', ...headers } }).catch(error => ({ status: 0, headers: {}, text: '', body: { error: error.message } }));
  };
  for (let i = 0; i < 120; i++) { const states = await Promise.all(Object.values(fqdn).map(host => send(`https://${host}/healthz`, { inside: true }))); if (states.every(item => item.status === 200)) break; await new Promise(done => setTimeout(done, 1000)); }
  const lifecycle = env.runtime.containerAppRouter.lifecycle;
  const appStates = Object.fromEntries(['fault', 'cand', 'inv'].map(name => { const id = `${base}/providers/Microsoft.App/containerApps/${service}-${name}`; return [name, { status: lifecycle.status(id), error: lifecycle.error(id) }]; }));
  check('GW.lifecycle.deploy:stubs', Object.values(appStates).every(item => !item.error), appStates);
  await recording?.mark('created', { open: `${service}-apim` });

  const apimPath = `/providers/Microsoft.ApiManagement/service/${service}-apim`;
  const subscriptionKeys = async () => {
    const keys = {};
    for (const team of teamsConfig) { const listed = await arm('POST', `${base}${apimPath}/subscriptions/team-${team.name}/listSecrets`, undefined, '2024-05-01'); keys[team.name] = listed.body?.primaryKey; secrets.add(listed.body?.primaryKey); }
    return keys;
  };
  let keys = await subscriptionKeys();
  const principalOf = team => teams.find(item => item.name === team).principalId;
  const bearer = async (team, auth = 'team') => auth === 'none' ? null : auth === 'wrongAudience' ? token(principalOf(team), 'https://management.azure.com/')
    : auth === 'cognitive' ? token(principalOf(team), 'https://cognitiveservices.azure.com') : auth === 'pilot' ? token(randomUUID()) : token(principalOf(team));
  const teamSend = team => withMcpSession(async request => {
    const auth = await bearer(team, request.auth);
    const key = request.key ?? 'own';
    const headers = { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(key === 'none' ? {} : { 'ocp-apim-subscription-key': keys[key === 'own' ? team : key] }), ...(request.headers ?? {}) };
    return send(request.url ?? `${outputs.gatewayUrl}${request.path}`, { method: request.method, body: request.body, headers });
  });
  // With private networking the gateway reaches Redis and Content Safety only over their private endpoints, so an
  // outage removes the endpoint (and its DNS zone group) and the repair puts both back.
  const removedEndpoints = new Map();
  const toggle = async (service_, on) => {
    if (privateNetworking) {
      const endpoint = `${base}/providers/Microsoft.Network/privateEndpoints/${service}-${service_}-pe`, zoneGroup = `${endpoint}/privateDnsZoneGroups/default`;
      if (on) {
        const pe = (await arm('GET', endpoint, undefined, '2024-05-01')).body, zones = (await arm('GET', zoneGroup, undefined, '2024-05-01')).body;
        removedEndpoints.set(service_, { pe, zones });
        const response = await arm('DELETE', endpoint, undefined, '2024-05-01');
        return { ok: response.status < 300, status: response.status, method: 'private endpoint removed' };
      }
      const saved = removedEndpoints.get(service_);
      if (!saved) return { ok: false, status: 0, method: 'no removed private endpoint to restore' };
      const pe = await arm('PUT', endpoint, { location: saved.pe.location, tags: saved.pe.tags, properties: { subnet: saved.pe.properties.subnet,
        privateLinkServiceConnections: saved.pe.properties.privateLinkServiceConnections.map(item => ({ name: item.name, properties: { privateLinkServiceId: item.properties.privateLinkServiceId, groupIds: item.properties.groupIds } })) } }, '2024-05-01');
      const zones = await arm('PUT', zoneGroup, { properties: { privateDnsZoneConfigs: saved.zones.properties.privateDnsZoneConfigs.map(item => ({ name: item.name, properties: { privateDnsZoneId: item.properties.privateDnsZoneId } })) } }, '2024-05-01');
      removedEndpoints.delete(service_);
      return { ok: pe.status < 300 && zones.status < 300, status: Math.max(pe.status, zones.status), method: 'private endpoint restored' };
    }
    const path = service_ === 'redis' ? [`/providers/Microsoft.Cache/redisEnterprise/${service}-redis`, '2025-07-01'] : [`/providers/Microsoft.CognitiveServices/accounts/${service}-safety`, '2024-10-01'];
    const current = (await arm('GET', `${base}${path[0]}`, undefined, path[1])).body ?? {};
    const response = await arm('PUT', `${base}${path[0]}`, { location: current.location, kind: current.kind, sku: current.sku, tags: current.tags,
      properties: { ...current.properties, publicNetworkAccess: on ? 'Disabled' : 'Enabled' } }, path[1]);
    return { ok: response.status < 300, status: response.status, method: `publicNetworkAccess ${on ? 'Disabled' : 'Enabled'}` };
  };
  const target = {
    name: 'globalstack', privateNetworking, outputs, secrets, deployment: { state: main.state, ms: main.ms },
    names: { apim: `${service}-apim`, safety: `${service}-safety`, workspace: `${service}-logs`, redis: `${service}-redis` },
    async batch(team, requests, { intervalMs = 0, concurrency = 1, at = [] } = {}) {
      const started = Date.now();
      const actions = at.map(item => new Promise(done => setTimeout(async () => done(await item.action()), item.afterMs)));
      const responses = await runPaced(requests, { intervalMs, concurrency, sendOne: teamSend(team) });
      await Promise.all(actions);
      return responses.map(item => ({ ...item, startedAt: item.startedAt ?? started, endedAt: item.endedAt ?? Date.now() }));
    },
    pilot: async request => teamSend('alpha')({ ...request, auth: 'pilot' }),
    stub: name => ({
      control: body => send(`https://${fqdn[name]}/control`, { method: 'POST', body, headers: { 'x-stub-control-key': controlKey }, inside: true }),
      state: () => send(`https://${fqdn[name]}/control/state`, { headers: { 'x-stub-control-key': controlKey }, inside: true }),
      health: () => send(`https://${fqdn[name]}/healthz`, { inside: true }),
      // An internet client: no route when the environment is internal.
      direct: (method, path) => send(`https://${fqdn[name]}${path}`, { method, body: method === 'POST' ? {} : undefined }),
    }),
    async modelDirect({ invalidKey = false } = {}) {
      const listed = await arm('POST', `${base}/providers/Microsoft.CognitiveServices/accounts/gsscenarioopenai/listKeys`, undefined, '2024-10-01');
      const key = listed.status === 200 && !invalidKey ? listed.body.key1 : randomBytes(16).toString('hex'); secrets.add(key);
      const response = await send(`${outputs.modelEndpoint}openai/deployments/chat/chat/completions?api-version=2024-10-21`, { method: 'POST', headers: { 'api-key': key }, body: { messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 } });
      return { ...response, listKeysStatus: listed.status, keySource: listed.status === 200 && !invalidKey ? 'listKeys' : 'random' };
    },
    arm: (method, path, body, version) => arm(method, path.startsWith('/subscriptions/') ? path : `${base}${path}`, body, version),
    deploy: overrides => deploy('main', { ...mainParameters, ...overrides }),
    outage: toggle,
    // Managed Redis has no local data plane (the gateway cache is in-process), so the public probe reports the
    // network decision an internet client meets: public network access refused and no private path.
    async publicProbe(name) {
      const redis = env.store.resources.get(`${base}/providers/Microsoft.Cache/redisEnterprise/${service}-${name}`.toLowerCase());
      const access = redis?.properties?.publicNetworkAccess ?? null;
      return { denied: String(access).toLowerCase() === 'disabled', observed: { method: 'network-decision', publicNetworkAccess: access } };
    },
    async restart(component) {
      if (component === 'cache') {
        env.runtime.apiManagementRouter.restartCache({ serviceName: `${service}-apim` });
        return { ok: true, method: 'Managed Redis restart without persistence (cached entries dropped)' };
      }
      env.runtime.apiManagementRouter.restart();
      return { ok: true, method: 'APIM gateway restart (breaker state reset)' };
    },
    async logQuery(query, { app = false } = {}) {
      const answer = env.logQuery(app ? { query, appId: outputs.insightsAppId } : { query, workspaceId: outputs.workspaceCustomerId });
      if (answer.status !== 200) events.push({ at: new Date().toISOString(), surface: 'kql', status: answer.status, error: answer.body?.error?.innererror?.message ?? answer.body?.error?.message, query: query.slice(0, 160) });
      const table = answer?.body?.tables?.[0];
      return table ? table.rows.map(row => Object.fromEntries(table.columns.map((column, i) => [column.name, row[i]]))) : [];
    },
    async subscriptionKeys() { keys = await subscriptionKeys(); return keys; },
    teamParameters,
    stubLogs: async () => execFileSync('docker', ['ps', '--filter', 'name=gs-container-app-', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
      .map(name => execFileSync('docker', ['logs', name], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })).join('\n'),
  };
  const evalSet = JSON.parse(await readFile(new URL('./ai-gateway-app/data/eval-set.json', import.meta.url), 'utf8'));
  const prompts = JSON.parse(await readFile(new URL('./ai-gateway-app/data/prompts.json', import.meta.url), 'utf8'));
  const only = process.env.ONLY ? process.env.ONLY.split(',') : null;
  const print = event => event.id === 'wait' ? console.log('WAIT', event.label, event.last ?? '') : console.log(event.ok ? 'PASS' : event.status === 'blocked' ? 'BLOCKED' : 'FAIL', event.id ?? '', event.detail ?? '');
  // The local model is CPU-served (25-45 s per chat call), so model-bound streams and bursts are shortened.
  const limits = { streamPerPhase: Number(process.env.STREAM_PER_PHASE ?? 12), streamIntervalMs: 500, burst: Number(process.env.BURST ?? 3), qualityEvalItems: Number(process.env.QUALITY_EVAL_ITEMS ?? 3),
    // Local telemetry and configuration changes apply immediately, so long Azure propagation waits are capped.
    maxWaitMs: Number(process.env.MAX_WAIT_MS ?? 120000) };
  flow = await runGatewayChecks(target, { evalSet, prompts, only, observe: print, limits });
  results.push(...flow.results);
  results.push(...(await runGatewayLifecycle(target, { only, observe: print, limits })).results);
  if (recording) {
    await recording.mark('flow');
    const updated = await target.deploy({ inventoryRevisionSuffix: 'rec2', incumbentWeight: 90, candidateWeight: 10 });
    check('portal:update', updated.state === 'Succeeded', updated.error);
    await recording.mark('updated', { settleMs: 3000, open: `${service}-apim` });
    check('portal:delete', (await arm('DELETE', base, undefined, '2021-04-01')).status < 300, null);
    await recording.page.locator('.tabs button[data-tab="changes"]').click();
    await recording.mark('deleted', { settleMs: 4000 });
  }
} catch (error) {
  check('runner', false, { message: error.message, stack: error.stack?.split('\n').slice(0, 4) });
} finally {
  if (recording) await recording.stop().catch(error => console.log('recording stop failed', error.message));
  let cleanup;
  try {
    await env.dispose();
    const left = execFileSync('docker', ['ps', '-a', '--filter', 'name=gs-container-app-', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim();
    cleanup = { verified: !left, leftover: left ? left.split('\n') : [] };
  } catch (error) { cleanup = { verified: false, error: error.message }; }
  results.push(...evidenceChecks({ compile, cleanup }));
  let text = JSON.stringify({ results, timings: flow.timings, repairs: flow.repairs, cleanup, events: events.slice(-200) }, null, 2);
  for (const secret of secrets) if (secret) text = text.split(secret).join('<redacted>');
  await writeFile(resolve(out, 'results.json'), text);
  console.log('summary', results.filter(item => item.ok).length, '/', results.length);
}
