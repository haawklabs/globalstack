import { captureLifecycle } from './portal-evidence.mjs';
import { compileInsights } from './bicep-check.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createInsightsNativeEnvironment } from './insights-native-environment.mjs';
import { httpExchange } from './http-exchange.mjs';
import { runInsightsChecks } from './insights-checks.mjs';
import { bootstrapInsights } from './insights-app/copilot/bootstrap.mjs';
import { driftStatements } from './insights-app/lib/repository.mjs';

// Local end-to-end run of the insights scenario on GlobalStack, with the same templates, images and checks
// as the Azure run. Usage: node insights-local.mjs <out-dir>  (GLOBALSTACK_LOCAL_MODELS_URL points at the open-model server)
const out = resolve(process.argv[2] ?? 'insights-local-run');
const tenantId = process.env.GLOBALSTACK_AZURE_TENANT_ID ?? '00000000-0000-0000-0000-000000000000', audience = '22222222-2222-4222-8222-222222222222';
const subscription = '00000000-0000-0000-0000-000000000000', group = 'ins-local', service = 'insloc';
const principals = { ops: randomUUID(), north: randomUUID(), south: randomUUID(), unmapped: randomUUID() };
const principalMap = { [principals.ops]: { region: 'all', ops: true }, [principals.north]: { region: 'north' }, [principals.south]: { region: 'south' } };
const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
const { publicKey, privateKey } = await generateKeyPair('RS256');
const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'local-caller', alg: 'RS256', use: 'sig' }] };
const sign = (oid, aud) => new SignJWT({ tid: tenantId, oid, ver: '2.0' }).setProtectedHeader({ alg: 'RS256', kid: 'local-caller' }).setIssuer(issuer)
  .setAudience(aud).setIssuedAt().setExpirationTime('20m').sign(privateKey);
const storageTrust = { issuer, tenantId, subscriptionIds: [subscription], jwks };

const imageId = name => execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', name], { encoding: 'utf8' }).trim();
const references = { processor: `${service}images.azurecr.io/insights-processor:local`, copilot: `${service}images.azurecr.io/insights-copilot:local`,
  bad: `${service}images.azurecr.io/insights-copilot:bad` };
const images = new Map([[references.processor, imageId('ghcr.io/haawklabs/globalstack/insights-processor:local')], [references.copilot, imageId('ghcr.io/haawklabs/globalstack/insights-copilot:local')],
  [references.bad, imageId('ghcr.io/haawklabs/globalstack/insights-copilot:bad')]]);
const events = [];
const env = await createInsightsNativeEnvironment({ tenantId, directory: resolve(out, 'native'), images, callerTrust: { tenantId, jwks, storageTrust },
  modelsUrl: process.env.GLOBALSTACK_LOCAL_MODELS_URL, observe: event => events.push({ at: new Date().toISOString(), ...event }) });
console.log(`PORTAL http://127.0.0.1:${env.ports.portal}/`);
// An interrupted run still removes its containers.
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { env.dispose().finally(() => process.exit(130)); });
let results = [], timings = {}, cleanup;
try {
  const arm = (method, path, body, version) => httpExchange(`http://127.0.0.1:${env.ports.arm}${path}${path.includes('?') ? '&' : '?'}api-version=${version}`,
    { method, body, timeoutMs: 600000, headers: { authorization: 'Bearer globalstack-local-token' } });
  const base = `/subscriptions/${subscription}/resourceGroups/${group}`;
  assert.ok((await arm('PUT', base, { location: 'swedencentral' }, '2021-04-01')).status < 300);
  const template = name => readFile(new URL(`./insights-infra/compiled/${name}.json`, import.meta.url), 'utf8').then(JSON.parse);
  let count = 0;
  const deploy = async (file, parameters, validateOnly = false) => {
    const started = Date.now();
    const path = `${base}/providers/Microsoft.Resources/deployments/insights-${file}-${count++}${validateOnly ? '/validate' : ''}`;
    const response = await arm(validateOnly ? 'POST' : 'PUT', path, { properties: { mode: 'Incremental', template: await template(file),
      parameters: Object.fromEntries(Object.entries(parameters).map(([key, value]) => [key, { value }])) } }, '2024-03-01');
    if (response.body?.properties?.provisioningState === 'Accepted') {
      const saved = await arm('GET', response.body.id, undefined, '2024-03-01');
      assert.equal(saved.status, 200, `Deployment GET returned ${saved.status}`);
      response.body = saved.body;
    }
    await env.runtime.containerAppRouter?.lifecycle?.settle?.();
    return { status: response.status, state: response.body?.properties?.provisioningState ?? (response.status < 300 ? 'Succeeded' : 'Failed'),
      error: response.body?.error ?? response.body?.properties?.error, ms: Date.now() - started,
      outputs: Object.fromEntries(Object.entries(response.body?.properties?.outputs ?? {}).map(([key, value]) => [key, value.value])) };
  };
  const foundation = await deploy('foundation', { runId: 'local', serviceName: service });
  assert.equal(foundation.state, 'Succeeded', JSON.stringify(foundation.error));
  const ids = foundation.outputs;
  // Private endpoints for landing storage, PostgreSQL and Language with VNet-integrated apps, as deployed on Azure;
  // PRIVATE_NETWORKING=0 runs the public variant.
  const privateNetworking = process.env.PRIVATE_NETWORKING !== '0';
  const mainParameters = { runId: 'local', serviceName: service, entraTenantId: tenantId, apiAudience: audience, principalMap: JSON.stringify(principalMap), privateNetworking,
    registryName: ids.registryName, processorImage: references.processor, copilotImage: references.copilot, openaiAccountName: 'gsscenarioopenai',
    operatorPrincipalId: principals.ops, processorPrincipalId: ids.processor.principalId, copilotPrincipalId: ids.copilot.principalId, dbAdminPrincipalId: ids.dbAdmin.principalId ,
    // A CPU-served local model can be far slower than Azure; the template parameter, not the template, changes.
    ...(process.env.LOCAL_MODEL_TIMEOUT_MS ? { modelTimeoutMs: Number(process.env.LOCAL_MODEL_TIMEOUT_MS) } : {}) };
  // The shared model account exists before any run, on both targets.
  // A smaller quota postpones part of the batch, and a duplicate can then be processed before its original.
  await arm('PUT', `${base}/providers/Microsoft.CognitiveServices/accounts/gsscenarioopenai`, { location: 'swedencentral', kind: 'OpenAI', sku: { name: 'S0' },
    properties: { customSubDomainName: 'gsscenarioopenai' } }, '2024-10-01');
  for (const [name, model, version] of [['chat', 'gpt-4.1-mini', '2025-04-14'], ['embed', 'text-embedding-3-small', '1']]) {
    await arm('PUT', `${base}/providers/Microsoft.CognitiveServices/accounts/gsscenarioopenai/deployments/${name}`, { sku: { name: 'GlobalStandard', capacity: 100 },
      properties: { model: { format: 'OpenAI', name: model, version } } }, '2024-10-01');
  }
  const main = await deploy('main', mainParameters);
  assert.equal(main.state, 'Succeeded', JSON.stringify(main.error));
  const outputs = main.outputs;
  // The bootstrap job's work, run as the local delegated administrator until GlobalStack runs Container Apps jobs here.
  const dbJob = async mode => {
    const adminPool = env.adminPool('postgres'), databasePool = env.adminPool('insights');
    try {
      if (mode === 'bootstrap') await bootstrapInsights({ adminPool, databasePool, database: 'insights', mode, writer: ids.processor.name, writerObjectId: ids.processor.principalId,
        reader: ids.copilot.name, readerObjectId: ids.copilot.principalId });
      else for (const statement of driftStatements[mode]) await databasePool.query(statement);
      return { ok: true, status: 'Succeeded' };
    } catch (error) { return { ok: false, status: 'Failed', sqlState: error.code ?? null, message: String(error.message).slice(0, 300) }; } finally { await Promise.allSettled([adminPool.end(), databasePool.end()]); }
  };
  const extensions = await arm('GET', `${base}/providers/Microsoft.DBforPostgreSQL/flexibleServers/${service}-db/configurations/azure.extensions`, undefined, '2024-08-01');
  events.push({ at: new Date().toISOString(), stage: 'azure-extensions', installed: await env.applyAzureExtensions(extensions.body?.properties?.value ?? '') });
  const bootstrapped = await dbJob('bootstrap');
  assert.ok(bootstrapped.ok, `Database bootstrap failed: ${JSON.stringify(bootstrapped)}`);
  const siteId = `${base}/providers/Microsoft.Web/sites/${outputs.processorName}`;
  const lifecycle = env.runtime.nativeFunctionsLifecycle;
  await lifecycle?.settle?.();
  for (let i = 0; i < 120 && lifecycle?.status?.(siteId) !== 'failed' && !env.runtime.functionsRouter.nativeWorkers.get(siteId.toLowerCase())?.origin; i++) await new Promise(done => setTimeout(done, 5000));
  assert.ok(env.runtime.functionsRouter.nativeWorkers.get(siteId.toLowerCase())?.origin,
    `Processor worker did not start: ${JSON.stringify({ status: lifecycle?.status?.(siteId), error: String(lifecycle?.error?.(siteId)?.message ?? lifecycle?.error?.(siteId) ?? '') })}`);
  const eventsDeploy = await deploy('events', { runId: 'local', serviceName: service });
  assert.equal(eventsDeploy.state, 'Succeeded', JSON.stringify(eventsDeploy.error));

  const copilotHost = { name: outputs.copilotFqdn, port: env.ports.containerApps };
  const blobHost = new URL(outputs.blobEndpoint).hostname;
  const processorId = `${base}/providers/Microsoft.Web/sites/${outputs.processorName}`;
  const workerOrigin = () => env.runtime.functionsRouter.nativeWorkers.get(processorId.toLowerCase())?.origin;
  const storageToken = () => new SignJWT({ tid: tenantId, oid: principals.ops, nbf: Math.floor(Date.now() / 1000) - 1 }).setProtectedHeader({ alg: 'RS256', kid: 'local-caller' }).setIssuer(issuer)
    .setAudience('https://storage.azure.com').setIssuedAt().setExpirationTime('20m').sign(privateKey);
  // The harness uploads like an operator: from inside the environment when the landing storage is private.
  const blobCall = async (method, path, { body, headers = {}, captureBodyText } = {}) => httpExchange(`http://127.0.0.1:${privateNetworking ? env.ports.blobInside : env.ports.blob}${path}`, { method, body, captureBodyText, timeoutMs: 60000,
    headers: { host: blobHost, authorization: `Bearer ${await storageToken()}`, 'x-ms-version': '2023-11-03', ...headers } });
  const blobPath = (container, name) => `/${container}/${name.split('/').map(encodeURIComponent).join('/')}`;
  const putBlob = async (name, bytes, metadata) => {
    const r = await blobCall('PUT', blobPath('landing', name), { body: bytes, headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'application/json',
      'content-md5': createHash('md5').update(bytes).digest('base64'), ...Object.fromEntries(Object.entries(metadata).map(([key, value]) => [`x-ms-meta-${key}`, value])) } });
    return { status: r.status, etag: String(r.headers.etag ?? '').replace(/"/g, '') };
  };
  const tokens = {};
  const bearer = async caller => {
    if (!caller) return null;
    if (caller === 'malformed') return 'not.a.token';
    if (caller === 'wrongAudience') return sign(principals.ops, 'https://management.azure.com/');
    if (!tokens[caller] || Date.now() - tokens[caller].at > 600000) tokens[caller] = { value: await sign(principals[caller], `api://${audience}`), at: Date.now() };
    return tokens[caller].value;
  };
  let removedLanguage = null;
  const target = {
    capturePortal: process.env.PORTAL_RECORD_DIR ? () => captureLifecycle({
      port: env.ports.portal, base, app: service + '-copilot', arm, revision: 'cap50',
      update: () => target.deploy({ appRevisionSuffix: 'cap50', copilotRowCap: 50 }),
    }) : undefined,
    name: 'globalstack', privateNetworking, names: { language: `${service}-lang`, storage: outputs.storageAccount, processor: outputs.processorName, postgres: `${service}-db` },
    chatDeployment: 'chat', embeddingDeployment: 'embed', chatModel: 'qwen2.5:7b-instruct (gpt-4.1-mini mapping)', badCopilotImage: references.bad,
    async copilot(caller, method, path, { body, headers = {} } = {}) {
      const auth = await bearer(caller);
      const r = await httpExchange(`http://127.0.0.1:${copilotHost.port}${path}`, { method, body, timeoutMs: 600000,
        headers: { host: copilotHost.name, 'x-forwarded-proto': 'https', ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } }).catch(error => ({ status: 0, headers: {}, body: { error: error.message } }));
      return { status: r.status, headers: r.headers ?? {}, body: r.body };
    },
    async copilotBatch(caller, requests) { const responses = []; for (const item of requests) responses.push(await target.copilot(caller, item.method, item.path, item)); return responses; },
    async processorHealth() { const origin = workerOrigin(); if (!origin) return { status: 0 }; const r = await httpExchange(`${origin}/api/health`, { timeoutMs: 20000 }).catch(() => ({ status: 0 })); return { status: r.status, body: r.body }; },
    upload: entry => putBlob(entry.blobName, entry.bytes, entry.metadata),
    publicProbe: async () => env.publicProbe({ storageToken: await storageToken(), blobHost, languageHost: `${service}-lang.cognitiveservices.azure.com`,
      postgresHost: env.store.resources.get(`${base}/providers/Microsoft.DBforPostgreSQL/flexibleServers/${service}-db`.toLowerCase())?.properties?.fullyQualifiedDomainName,
      administratorId: ids.dbAdmin.principalId }),
    async replay(transcriptId) {
      const path = blobPath('landing', `transcripts/${transcriptId}.json`);
      const head = await blobCall('GET', path, { captureBodyText: true });
      if (head.status !== 200) return { status: head.status };
      const props = await blobCall('HEAD', path);
      return putBlob(`transcripts/${transcriptId}.json`, Buffer.from(head.bodyText), { ...Object.fromEntries(Object.entries(props.headers ?? {}).filter(([key]) => key.startsWith('x-ms-meta-')).map(([key, value]) => [key.slice(10), value])),
        sha256: createHash('sha256').update(head.bodyText).digest('hex') });
    },
    remove: async name => (await blobCall('DELETE', blobPath('landing', name))).status,
    async listBlobs(container, prefix) {
      const listed = await blobCall('GET', `/${container}?restype=container&comp=list&include=metadata&prefix=${encodeURIComponent(prefix)}`, { captureBodyText: true });
      return [...(listed.bodyText ?? '').matchAll(/<Blob>([\s\S]*?)<\/Blob>/g)].map(([, blob]) => ({ name: /<Name>([^<]*)<\/Name>/.exec(blob)[1],
        metadata: Object.fromEntries([...(/<Metadata>([\s\S]*?)<\/Metadata>/.exec(blob)?.[1] ?? '').matchAll(/<([A-Za-z0-9_]+)>([^<]*)<\/\1>/g)].map(([, key, value]) => [key.toLowerCase(), value])) }));
    },
    async readBlob(container, name) { const r = await blobCall('GET', blobPath(container, name)); return { status: r.status, body: r.body }; },
    deploy: overrides => deploy('main', { ...mainParameters, ...overrides }),
    validate: overrides => deploy('main', { ...mainParameters, ...overrides }, true),
    arm: (method, path, body, version) => arm(method, `${base}${path}`, body, version),
    // Language unreachable for the processor: public access off, or (with private networking, where public access is
    // already off) its private endpoint and DNS zone group removed. on=false puts it back.
    async languageOutage(on) {
      if (!privateNetworking) {
        const path = `${base}/providers/Microsoft.CognitiveServices/accounts/${service}-lang`;
        const account = (await arm('GET', path, undefined, '2024-10-01')).body;
        const r = await arm('PUT', path, { location: account.location, kind: account.kind, sku: account.sku, tags: account.tags,
          properties: { customSubDomainName: account.properties.customSubDomainName, disableLocalAuth: account.properties.disableLocalAuth,
            publicNetworkAccess: on ? 'Disabled' : 'Enabled', networkAcls: account.properties.networkAcls } }, '2024-10-01');
        return { status: r.status, method: 'public network access toggled' };
      }
      const endpoint = `${base}/providers/Microsoft.Network/privateEndpoints/${service}-pe-language`, zoneGroup = `${endpoint}/privateDnsZoneGroups/default`;
      if (on) {
        removedLanguage = { pe: (await arm('GET', endpoint, undefined, '2024-05-01')).body, zones: (await arm('GET', zoneGroup, undefined, '2024-05-01')).body };
        const r = await arm('DELETE', endpoint, undefined, '2024-05-01');
        return { status: r.status, method: 'private endpoint removed' };
      }
      if (!removedLanguage) return { status: 0, method: 'no removed private endpoint to restore' };
      const { pe, zones } = removedLanguage;
      const put = await arm('PUT', endpoint, { location: pe.location, tags: pe.tags, properties: { subnet: pe.properties.subnet,
        privateLinkServiceConnections: pe.properties.privateLinkServiceConnections.map(item => ({ name: item.name, properties: { privateLinkServiceId: item.properties.privateLinkServiceId, groupIds: item.properties.groupIds } })) } }, '2024-05-01');
      const group = await arm('PUT', zoneGroup, { properties: { privateDnsZoneConfigs: zones.properties.privateDnsZoneConfigs.map(item => ({ name: item.name, properties: { privateDnsZoneId: item.properties.privateDnsZoneId } })) } }, '2024-05-01');
      removedLanguage = null;
      return { status: Math.max(put.status, group.status), method: 'private endpoint restored' };
    },
    async roleAssignments(scope) {
      const listed = await arm('GET', `${base}${scope}/providers/Microsoft.Authorization/roleAssignments?$filter=atScope()`, undefined, '2022-04-01');
      return (listed.body?.value ?? []).filter(item => item.id.toLowerCase().startsWith(`${base}${scope}`.toLowerCase())).map(item => ({ id: item.id.replace(base, ''), body: item }));
    },
    runDbJob: dbJob,
    async stopProcessor() { const r = await arm('POST', `${processorId}/stop`, undefined, '2024-11-01'); return { ok: r.status < 300, status: r.status }; },
    async startProcessor() { const r = await arm('POST', `${processorId}/start`, undefined, '2024-11-01'); return { ok: r.status < 300, status: r.status }; },
    async restartProcessor() { const r = await arm('POST', `${processorId}/restart`, undefined, '2024-11-01'); return { ok: r.status < 300, status: r.status, method: 'site restart' }; },
    async stopDatabase() { execFileSync('docker', ['pause', databaseName()], { stdio: 'ignore' }); return { ok: true, method: 'docker pause' }; },
    async startDatabase() { execFileSync('docker', ['unpause', databaseName()], { stdio: 'ignore' }); return { ok: true, method: 'docker unpause' }; },
    async traces(correlationId) {
      const store = env.runtime.appInsightsStore;
      if (!store) return null;
      // Spans arrive as dependencies (internal and client spans) and requests (server spans).
      const rows = [];
      for (const table of ['dependencies', 'requests']) {
        const result = store.queryApp({ appId: outputs.appInsightsAppId,
          query: `${table} | where tostring(customDimensions['insights.correlation_id']) == '${String(correlationId).replace(/'/g, '')}' | project name` });
        for (const row of result.body?.tables?.[0]?.rows ?? []) rows.push({ name: row[0] });
      }
      return rows;
    },
    async logs() {
      const names = execFileSync('docker', ['ps', '--filter', 'name=gs-', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
      return names.map(name => execFileSync('docker', ['logs', '--tail', '2000', name], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })).join('\n');
    },
    compile: async () => {
      const detail = await compileInsights();
      return { ok: detail.ok, detail };
    },
  };
  const databaseName = () => execFileSync('docker', ['ps', '--filter', 'label=globalstack.experiment=insights', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim().split('\n')[0];
  const outcome = await runInsightsChecks(target, { only: process.env.ONLY ? process.env.ONLY.split(',') : null, corpusLimit: process.env.CORPUS_LIMIT ? Number(process.env.CORPUS_LIMIT) : null,
    questionsPerKind: process.env.QUESTIONS_PER_KIND ? Number(process.env.QUESTIONS_PER_KIND) : null,
    observe: event => console.log(event.ok ? 'PASS' : event.state === 'blocked' || event.state === 'external' ? event.state.toUpperCase() : 'FAIL', event.id ?? event.stage, event.detail ?? '') });
  results = outcome.results; timings = outcome.timings;
} catch (error) {
  results.push({ id: 'runner', ok: false, state: 'fail', detail: { message: error.message, stack: error.stack?.split('\n').slice(0, 4) } });
} finally {
  try {
    await env.dispose();
    const left = execFileSync('docker', ['ps', '-a', '--filter', 'label=globalstack.experiment=insights', '--format', '{{.Names}}'], { encoding: 'utf8' }).trim();
    cleanup = { verified: !left, leftover: left ? left.split('\n') : [] };
  } catch (error) { cleanup = { verified: false, error: error.message }; }
  results = results.filter(item => item.id !== 'INS.lifecycle.cleanup');
  results.push({ id: 'INS.lifecycle.cleanup', ok: cleanup.verified, state: cleanup.verified ? 'pass' : 'fail', detail: cleanup });
  await writeFile(resolve(out, 'results.json'), JSON.stringify({ results, timings, cleanup, events: events.slice(-200) }, null, 2));
  console.log('summary', results.filter(item => item.ok).length, '/', results.length);
}
