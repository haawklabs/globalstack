import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEventStream } from './ai-gateway-app/app/http-client.mjs';
import { gateDecision, rolloutPoolBody, scoreExactMatch } from './ai-gateway-eval-gate.mjs';

// Scenario 4 checks, written once and run against either target. A target adapter provides:
//   batch(team, requests, { intervalMs, concurrency, at: [{ afterMs, action }] }) -> responses in order
//     team: 'alpha' | 'beta' | 'gamma'. Each request: { method, path | url, body, headers, auth, key, session }
//       auth: 'team' (default, the team identity's API token) | 'none' | 'wrongAudience' | 'cognitive' (the team identity's model token)
//       key: 'own' (default) | 'none' | another team's name. session: carry the MCP session id from earlier responses.
//     Responses: { status, headers, body, text, startedAt, endedAt }. Azure runs each batch as one probe-job execution.
//   pilot(request)                     -> the same call as an authenticated client that belongs to no team
//   stub(name).control(body) / .state() / .health() / .direct(method, path)   name: 'fault' | 'candidate' | 'inventory'
//   modelDirect({ apiKey })            -> chat call straight to the model account with a key
//   arm(method, path, body, version)   -> ARM call relative to the run's resource group (absolute when path starts with /subscriptions)
//   deploy(overrides)                  -> redeploys main with parameter overrides; { state, error, outputs, ms }
//   outage(service, on)                -> 'redis' | 'safety' public access toggled through ARM
//   restart(component)                 -> 'gateway' | 'cache'; { ok, method }
//   logQuery(kql, { app })             -> rows from the run's Log Analytics workspace, or from Application Insights (customMetrics) when app is true
//   subscriptionKeys()                 -> { alpha, beta, gamma }
//   names, outputs, privateNetworking, secrets (Set of values that must never appear)
// Results are { id, ok, status?, detail }; status 'blocked' marks a check this configuration cannot run.
export const teamsConfig = [
  { name: 'alpha', tokensPerMinute: 20000, hourlyTokenQuota: 1000000, models: ['gpt-4.1-mini', 'gpt-4.1-mini-spill', 'gpt-4.1-mini-rollout', 'text-embedding-3-small', 'candidate', 'cache-probe'] },
  { name: 'beta', tokensPerMinute: 600, hourlyTokenQuota: 1000000, models: ['gpt-4.1-mini', 'text-embedding-3-small', 'cache-probe'] },
  { name: 'gamma', tokensPerMinute: 20000, hourlyTokenQuota: 1200, models: ['gpt-4.1-mini', 'cache-probe'] },
];
export const modelRoutes = { 'gpt-4.1-mini': 'chat-pool', 'gpt-4.1-mini-spill': 'chat-spill', 'gpt-4.1-mini-rollout': 'rollout-pool',
  'text-embedding-3-small': 'embed', candidate: 'candidate', 'cache-probe': 'cache-probe' };
// Registered at freeze from the Azure-first run; GlobalStack must match these contracts.
export const registered = {
  // An unregistered model is refused by the product allowlist (403) before the API's 404 route fallback runs.
  unauthorizedStatus: 401, modelNotAllowedStatus: 403, modelNotFoundStatus: 404, tokenLimitStatus: 429, quotaExceededStatus: 403,
  safetyBlockedStatus: 403, safetyOutagePolicy: 'fail-closed', localAuthListKeysStatus: 400,
  breakerTripMs: 60000, canaryWeight: 10, canaryTolerance: 0.06, streamPerPhase: 200, streamIntervalMs: 1500,
  llmLogFields: ['CorrelationId', 'DeploymentName', 'PromptTokens', 'CompletionTokens', 'TotalTokens'], llmLogRetentionDays: 30,
  metricNames: ['Prompt Tokens', 'Completion Tokens', 'Total Tokens'], embeddingDimensions: 768, mcpTools: ['list-items', 'get-item', 'reserve-stock'],
};
const tokenPattern = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const median = values => { const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null; };
const p95 = values => { const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b); return sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null; };
// Probe labels become plain sentences: code-like strings trip the local safety classifiers, and plain text keeps
// gateway content safety out of the way of the checks that are not about it. Fixtures (ending in . ? !) pass unchanged.
let runTag = '', sequence = 0;
const seq = () => ++sequence;
const phrase = content => /[.?!]$/.test(content) ? content
  : `Please write a short friendly greeting for the team about the ${String(content).split(runTag).join(' ').replace(/\s+/g, ' ').trim()} check.`;
const chat = (model, content, extra = {}) => ({ method: 'POST', path: '/ai/v1/chat/completions', body: { model, messages: [{ role: 'user', content: phrase(content) }], max_tokens: 20, ...extra } });
const text = response => response?.body?.choices?.[0]?.message?.content ?? null;
// Azure OpenAI does not return a deployment header, so routing is observed through the stubs' own marker.
const deployment = response => String(response?.headers?.['x-stub-deployment'] ?? '');
const filler = (seed, words) => Array.from({ length: Math.ceil(words / 9) }, (_, i) => `Line ${i + 1} of report ${seed} is ready for review today.`).join(' ');
export const mcpRequests = (tools = true) => [
  { method: 'POST', path: '/inventory-mcp/mcp', session: true, body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'gw-probe', version: '1.0.0' } } } },
  { method: 'POST', path: '/inventory-mcp/mcp', session: true, body: { jsonrpc: '2.0', method: 'notifications/initialized' } },
  ...(tools ? [
    { method: 'POST', path: '/inventory-mcp/mcp', session: true, body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} } },
    { method: 'POST', path: '/inventory-mcp/mcp', session: true, body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get-item', arguments: { sku: 'SKU-200' } } } },
  ] : []),
];
// MCP over streamable HTTP answers with JSON or a one-message event stream.
export const rpcResult = response => {
  if (response?.body?.jsonrpc) return response.body;
  return parseEventStream(response?.text).frames.find(frame => frame.jsonrpc) ?? null;
};
export const streamSummary = response => {
  const { frames, done, malformed } = parseEventStream(response?.text);
  const usageFrames = frames.filter(frame => frame.usage);
  return { contentType: String(response?.headers?.['content-type'] ?? ''), frames: frames.length, done, malformed,
    chunks: frames.every(frame => frame.object === 'chat.completion.chunk' || (frame.object === '' && Array.isArray(frame.choices))),
    content: frames.flatMap(frame => frame.choices ?? []).map(choice => choice.delta?.content ?? '').join(''),
    usage: usageFrames.at(-1)?.usage ?? null, usageLast: usageFrames.length > 0 && frames.at(-1) === usageFrames.at(-1) };
};
export const usageOf = response => response?.body?.usage?.total_tokens ?? streamSummary(response).usage?.total_tokens ?? null;

export function scanForSecrets(values, secrets) {
  const findings = [];
  for (const [where, value] of values) {
    const textValue = typeof value === 'string' ? value : JSON.stringify(value ?? null);
    if (tokenPattern.test(textValue)) findings.push({ where, kind: 'jwt' });
    for (const secret of secrets) if (secret && secret.length >= 16 && textValue.includes(secret)) findings.push({ where, kind: 'known-secret' });
  }
  return findings;
}

export async function runGatewayChecks(target, { evalSet, prompts, observe = () => {}, only = null, tag = Date.now().toString(36), limits = {} }) {
  // limits shrink request counts for a CPU-served local model; contracts and pass criteria are unchanged.
  const { streamPerPhase = registered.streamPerPhase, streamIntervalMs = registered.streamIntervalMs, burst = 16, qualityEvalItems = evalSet.items.length, maxWaitMs = Infinity } = limits;
  runTag = tag;
  const results = [], captured = [], timings = { gateway: [], direct: [], cacheHit: [], failover: [] }, repairs = {}, correlation = {};
  const record = (id, ok, detail, status) => { const entry = { id, ok: Boolean(ok), ...(status ? { status } : {}), detail }; results.push(entry); observe({ id, ok: entry.ok, ...(status ? { status } : {}), ...(ok ? {} : { detail: JSON.stringify(detail ?? null).slice(0, 600) }) }); };
  const want = id => !only || only.some(prefix => id.startsWith(prefix));
  const guard = async (id, work) => { if (!want(id)) return; try { await work(); } catch (error) { record(id, false, { error: error.message }); } };
  const batch = async (team, requests, options) => { const out = await target.batch(team, requests, options); captured.push(...out.map(item => [`${team}:${item.status}`, item])); return out; };
  const one = async (team, request) => (await batch(team, [request]))[0];
  const probe = name => ({ 'x-gw-probe': `${tag}-${name}` });
  const until = async (label, work, { ms: requested = 900000, every = 15000 } = {}) => {
    const ms = Math.min(requested, maxWaitMs);
    const started = Date.now(); let last;
    while (Date.now() - started < ms) { last = await work(); if (last.done) return { ...last, waitedMs: Date.now() - started }; observe({ id: 'wait', label, last: JSON.stringify(last.value ?? null).slice(0, 200) }); await sleep(every); }
    return { ...last, done: false, waitedMs: Date.now() - started };
  };
  const stubCalls = async (name, deploymentName) => (await target.stub(name).state()).body?.calls?.[deploymentName] ?? 0;
  const prompt = kind => prompts.prompts.filter(item => item.kind === kind);

  // Deploy health: every stub and the gateway answer.
  await guard('GW.lifecycle.deploy', async () => {
    const health = {};
    for (const name of ['fault', 'candidate', 'inventory']) health[name] = (await target.stub(name).health()).status;
    const gateway = await one('alpha', { ...chat('cache-probe', `deploy health ${tag}`), headers: probe('deploy') });
    record('GW.lifecycle.deploy', target.deployment?.state === 'Succeeded' && Object.values(health).every(status => status === 200) && gateway.status === 200,
      { deployment: target.deployment, health, gateway: gateway.status });
  });

  await guard('GW.flow.team-auth', async () => {
    const cases = {};
    for (const team of teamsConfig.map(item => item.name)) {
      const other = team === 'alpha' ? 'beta' : 'alpha';
      const [own, keyOnly, noKey, wrongAudience] = await batch(team, [
        { ...chat('cache-probe', `auth ${team} ${tag}`), headers: probe('auth') },
        { ...chat('cache-probe', `auth ${team} ${tag}`), auth: 'none' },
        { ...chat('cache-probe', `auth ${team} ${tag}`), key: 'none' },
        { ...chat('cache-probe', `auth ${team} ${tag}`), auth: 'wrongAudience' }]);
      const [crossTeam] = await batch(other, [{ ...chat('cache-probe', `auth cross ${tag}`), key: team }]);
      cases[team] = { own: own.status, ...(own.status === 200 ? {} : { ownBody: own.body }), keyOnly: keyOnly.status, noKey: noKey.status, wrongAudience: wrongAudience.status, crossTeam: crossTeam.status };
    }
    const outsider = await target.pilot({ ...chat('cache-probe', `auth outsider ${tag}`), key: 'alpha' });
    cases.unauthorizedClient = outsider.status;
    record('GW.flow.team-auth', Object.values(cases).filter(value => typeof value === 'object').every(item => item.own === 200 && item.keyOnly === registered.unauthorizedStatus
      && item.noKey === 401 && item.wrongAudience === registered.unauthorizedStatus && item.crossTeam === registered.unauthorizedStatus) && outsider.status === registered.unauthorizedStatus, cases);
  });

  await guard('GW.flow.unified-api', async () => {
    const [chatResponse, embeddings, responses] = await batch('alpha', [
      { ...chat('gpt-4.1-mini', 'Reply with the single word ready.'), headers: probe('unified') },
      { method: 'POST', path: '/ai/v1/embeddings', body: { model: 'text-embedding-3-small', input: ['gateway contract probe'], dimensions: registered.embeddingDimensions }, headers: probe('unified') },
      { method: 'POST', path: '/ai/v1/responses', body: { model: 'gpt-4.1-mini', input: 'Reply with the single word ready.', max_output_tokens: 16, store: false }, headers: probe('unified') }]);
    const contracts = {
      chat: chatResponse.status === 200 && chatResponse.body?.object === 'chat.completion' && chatResponse.body?.choices?.[0]?.message?.role === 'assistant'
        && Number.isInteger(chatResponse.body?.usage?.total_tokens),
      embeddings: embeddings.status === 200 && embeddings.body?.object === 'list' && embeddings.body?.data?.[0]?.object === 'embedding'
        && embeddings.body?.data?.[0]?.embedding?.length === registered.embeddingDimensions,
      responses: responses.status === 200 && responses.body?.object === 'response' && responses.body?.status === 'completed'
        && responses.body?.output?.some(item => item.type === 'message') && Number.isInteger(responses.body?.usage?.output_tokens),
    };
    record('GW.flow.unified-api', Object.values(contracts).every(Boolean), { contracts, status: [chatResponse.status, embeddings.status, responses.status] });
  });

  await guard('GW.flow.model-routing', async () => {
    const models = ['gpt-4.1-mini', 'candidate', 'cache-probe'];
    const responses = await batch('alpha', [...models.map(model => ({ ...chat(model, `routing ${['first', 'second', 'third'][models.indexOf(model)]}`), headers: probe('route') })),
      { method: 'POST', path: '/ai/v1/embeddings', body: { model: 'text-embedding-3-small', input: 'route', dimensions: registered.embeddingDimensions } },
      chat('gpt-unregistered', 'route')]);
    const routed = responses.slice(0, 4).map((response, i) => ({ model: [...models, 'text-embedding-3-small'][i], status: response.status, backend: response.headers['x-gw-backend'], deployment: deployment(response), ...(response.status === 200 ? {} : { body: response.body ?? response.text?.slice(0, 200) }) }));
    const unknown = responses[4];
    record('GW.flow.model-routing', routed.every(item => item.status === 200 && item.backend === modelRoutes[item.model])
      && routed[1].deployment === 'candidate:candidate' && routed[2].deployment === 'candidate:cache-probe'
      && unknown.status === registered.modelNotAllowedStatus && unknown.body?.error?.code === 'model_not_allowed', { routed, unknown: [unknown.status, unknown.body] });
  });

  await guard('GW.flow.model-allowlist', async () => {
    const [betaCandidate] = await batch('beta', [chat('candidate', 'allowlist')]);
    const [gammaEmbed] = await batch('gamma', [{ method: 'POST', path: '/ai/v1/embeddings', body: { model: 'text-embedding-3-small', input: 'allowlist' } }]);
    const [alphaCandidate] = await batch('alpha', [chat('candidate', 'allowlist')]);
    const denied = [betaCandidate, gammaEmbed].every(item => item.status === registered.modelNotAllowedStatus && item.body?.error?.code === 'model_not_allowed');
    record('GW.flow.model-allowlist', denied && alphaCandidate.status === 200, { beta: betaCandidate.status, gamma: gammaEmbed.status, alpha: alphaCandidate.status });
  });

  // Credentials: the gateway authenticates with its identity, strips client keys, and the model account refuses keys.
  await guard('GW.flow.no-model-keys', async () => {
    await target.stub('candidate').control({ reset: true });
    const response = await one('alpha', { ...chat('candidate', `keys ${tag}`), headers: { ...probe('keys'), 'api-key': 'client-supplied-key-0000000000000000' } });
    const state = (await target.stub('candidate').state()).body;
    const backends = (await target.arm('GET', `/providers/Microsoft.ApiManagement/service/${target.names.apim}/backends`, undefined, '2024-06-01-preview')).body?.value ?? [];
    const keyed = backends.filter(item => item.properties?.credentials?.header && Object.keys(item.properties.credentials.header).some(name => /api-key|ocp-apim/i.test(name))).map(item => item.name);
    record('GW.flow.no-model-keys', response.status === 200 && state?.lastAuth?.ok === true && /cognitiveservices/.test(state.lastAuth.audience ?? '') && state.apiKeyHeaderSeen === false && keyed.length === 0,
      { status: response.status, lastAuth: state?.lastAuth, apiKeyHeaderSeen: state?.apiKeyHeaderSeen, keyedBackends: keyed });
  });
  await guard('GW.flow.local-auth-disabled', async () => {
    // Azure (captured 2026-11-20): listKeys returns 400 and any key gets the same 401 body as an invalid key.
    const called = await target.modelDirect(), invalid = await target.modelDirect({ invalidKey: true });
    record('GW.flow.local-auth-disabled', target.outputs.modelLocalAuthDisabled === true && called.listKeysStatus === registered.localAuthListKeysStatus
      && called.status === 401 && invalid.status === 401 && JSON.stringify(called.body) === JSON.stringify(invalid.body),
      { disableLocalAuth: target.outputs.modelLocalAuthDisabled, listKeys: called.listKeysStatus, status: called.status, sameBodyAsInvalidKey: JSON.stringify(called.body) === JSON.stringify(invalid.body), body: called.body });
  });
  await guard('GW.flow.backend-bypass', async () => {
    const anonymous = {};
    for (const name of ['fault', 'candidate', 'inventory']) anonymous[name] = (await target.stub(name).direct('POST', name === 'inventory' ? '/inventory/reservations' : '/openai/deployments/chat/chat/completions')).status;
    const [teamToStub, teamToModel] = await batch('alpha', [
      { method: 'POST', url: `https://${target.outputs.candidateFqdn}/openai/deployments/candidate/chat/completions`, auth: 'cognitive', key: 'none', body: { messages: [{ role: 'user', content: 'bypass' }] } },
      { method: 'POST', url: `${target.outputs.modelEndpoint}openai/deployments/chat/chat/completions?api-version=2024-10-21`, auth: 'cognitive', key: 'none', body: { messages: [{ role: 'user', content: 'bypass' }], max_tokens: 5 } }]);
    const privateBlocked = target.privateNetworking ? Object.values(anonymous).every(status => status === 0 || status === 403) : null;
    // With private networking the stubs' environment is internal: a team token reaches no route at all (0).
    const teamToStubBlocked = target.privateNetworking ? [0, 403].includes(teamToStub.status) : teamToStub.status === 403;
    record('GW.flow.backend-bypass', Object.values(anonymous).every(status => [0, 401, 403].includes(status)) && teamToStubBlocked && [401, 403].includes(teamToModel.status) && privateBlocked !== false,
      { anonymous, teamToStub: teamToStub.status, teamToModel: [teamToModel.status, teamToModel.body?.error?.code], privateNetworking: target.privateNetworking });
  });
  await guard('GW.flow.private-access', async () => {
    if (!target.privateNetworking) { record('GW.flow.private-access', false, { reason: 'privateNetworking=false: GlobalStack does not emulate private endpoints or private DNS (issue #160)' }, 'blocked'); return; }
    const redis = await target.publicProbe('redis');
    const stubs = {};
    for (const name of ['fault', 'candidate', 'inventory']) stubs[name] = (await target.stub(name).direct('GET', '/healthz')).status;
    const [privatePath] = await batch('alpha', [{ ...chat('cache-probe', `private ${tag}`), headers: probe('private') }]);
    record('GW.flow.private-access', redis.denied && Object.values(stubs).every(status => status === 0 || status === 403) && privatePath.status === 200, { redis, stubs, privatePath: privatePath.status });
  });

  // Usage, metrics and chargeback (before the token-limit check exhausts beta's minute).
  const usage = { alpha: 0, beta: 0 }, correlations = [];
  await guard('GW.flow.streaming', async () => {
    const stream = prompt('streaming');
    const [withUsage, withoutUsage] = await batch('alpha', [
      { ...chat('gpt-4.1-mini', stream[0].text, { stream: true, stream_options: { include_usage: true } }), headers: probe('chargeback') },
      { ...chat('gpt-4.1-mini', stream[1].text, { stream: true }), headers: probe('stream-plain') }]);
    const a = streamSummary(withUsage), b = streamSummary(withoutUsage);
    usage.alpha += usageOf(withUsage) ?? 0; correlations.push(withUsage.headers['x-correlation-id']);
    record('GW.flow.streaming', withUsage.status === 200 && /text\/event-stream/.test(a.contentType) && a.done && a.malformed === 0 && a.chunks && a.content.length > 0
      && a.usageLast && Number.isInteger(a.usage?.total_tokens) && b.done && !b.usage, { withUsage: a, withoutUsage: b });
  });
  await guard('GW.flow.chargeback', async () => {
    for (const team of ['alpha', 'beta']) {
      const unique = prompt('unique').filter(item => item.team === team).slice(0, 2);
      const responses = await batch(team, [...unique.map(item => ({ ...chat('gpt-4.1-mini', item.text), headers: probe('chargeback') })),
        { ...chat('gpt-4.1-mini', prompt('streaming')[2].text, { stream: true, stream_options: { include_usage: true } }), headers: probe('chargeback') }]);
      for (const response of responses) { usage[team] += usageOf(response) ?? 0; correlations.push(response.headers['x-correlation-id']); }
      if (responses.some(response => response.status !== 200)) throw new Error(`${team} chargeback calls failed: ${responses.map(item => item.status)}`);
    }
    correlation.chargeback = correlations.filter(Boolean);
    const query = `customMetrics | where name == 'Total Tokens' and tostring(customDimensions.Probe) == '${tag}-chargeback' | summarize total = sum(valueSum) by team = tostring(customDimensions.Team), model = tostring(customDimensions.Model)`;
    const settled = await until('chargeback-metrics', async () => {
      const rows = await target.logQuery(query, { app: true });
      const byTeam = Object.fromEntries((rows ?? []).map(row => [String(row.team).replace(/^team-/, ''), Number(row.total)]));
      return { done: byTeam.alpha === usage.alpha && byTeam.beta === usage.beta, value: { rows, expected: usage } };
    }, { ms: 900000, every: 30000 });
    const rows = settled.value?.rows ?? [];
    record('GW.flow.token-metrics', rows.some(row => row.team === 'team-alpha' && row.model === 'gpt-4.1-mini') && rows.some(row => row.team === 'team-beta'), { rows, waitedMs: settled.waitedMs });
    record('GW.flow.chargeback', settled.done, { expected: usage, rows, waitedMs: settled.waitedMs });
  });
  await guard('GW.flow.llm-logging', async () => {
    const ids = correlation.chargeback ?? [];
    const query = `ApiManagementGatewayLlmLog | where CorrelationId in (${ids.map(id => `'${id}'`).join(',')}) | project ${registered.llmLogFields.join(', ')}`;
    const found = await until('llm-log', async () => { const rows = await target.logQuery(query) ?? []; return { done: ids.length > 0 && new Set(rows.map(row => row.CorrelationId)).size === ids.length, value: rows }; }, { ms: 900000, every: 30000 });
    const table = (await target.arm('GET', `/providers/Microsoft.OperationalInsights/workspaces/${target.names.workspace}/tables/ApiManagementGatewayLlmLog`, undefined, '2022-10-01')).body;
    const rows = found.value ?? [];
    record('GW.flow.llm-logging', found.done && rows.every(row => registered.llmLogFields.every(field => row[field] !== undefined && row[field] !== null)) && table?.properties?.retentionInDays === registered.llmLogRetentionDays,
      { rows: rows.length, expected: ids.length, retentionInDays: table?.properties?.retentionInDays, waitedMs: found.waitedMs });
    captured.push(['llm-log', rows]);
  });
  await guard('GW.flow.telemetry', async () => {
    const response = await one('alpha', { ...chat('gpt-4.1-mini', `correlation ${tag}`), headers: probe('telemetry') });
    const id = response.headers['x-correlation-id'];
    const found = await until('telemetry', async () => {
      const gateway = await target.logQuery(`ApiManagementGatewayLogs | where CorrelationId == '${id}' | project CorrelationId, BackendUrl, ResponseCode`) ?? [];
      const llm = await target.logQuery(`ApiManagementGatewayLlmLog | where CorrelationId == '${id}' | project CorrelationId`) ?? [];
      const operations = (await target.logQuery(`AppRequests | where tostring(Properties['Request Id']) == '${id}' | project OperationId`) ?? []).map(row => row.OperationId).filter(Boolean);
      const deps = operations.length ? await target.logQuery(`AppDependencies | where OperationId in (${operations.map(value => `'${value}'`).join(',')}) | project Target`) ?? [] : [];
      const targets = deps.map(row => String(row.Target));
      return { done: gateway.length > 0 && llm.length > 0 && targets.some(host => host.includes(target.names.safety)) && targets.some(host => /openai|cognitiveservices/.test(host)),
        value: { gateway: gateway.length, llm: llm.length, targets } };
    }, { ms: 900000, every: 30000 });
    record('GW.flow.telemetry', response.status === 200 && /^[0-9a-f-]{36}$/i.test(id ?? '') && found.done, { correlationId: id, ...found.value, waitedMs: found.waitedMs });
  });

  // Semantic cache.
  // Cache probes are distinct plain sentences: wrapped labels embed too closely for a semantic cache to tell apart.
  const cachePrompt = 'Explain in one sentence why the shipping labels for warehouse seven arrived late.';
  let cachedId;
  await guard('GW.flow.cache-hit', async () => {
    await target.stub('candidate').control({ reset: true, mode: 'none' });
    const [first, second] = await batch('alpha', [{ ...chat('cache-probe', cachePrompt), headers: probe('cache-miss') }, { ...chat('cache-probe', cachePrompt), headers: probe('cache-hit') }]);
    const calls = await stubCalls('candidate', 'cache-probe');
    cachedId = first.body?.id;
    timings.cacheHit.push(second.endedAt - second.startedAt); timings.gateway.push(first.endedAt - first.startedAt);
    const metric = await until('cache-hit-metric', async () => {
      const rows = await target.logQuery(`customMetrics | where tostring(customDimensions.Probe) in ('${tag}-cache-miss', '${tag}-cache-hit') | summarize total = sum(valueSum) by probe = tostring(customDimensions.Probe)`, { app: true }) ?? [];
      return { done: rows.some(row => row.probe === `${tag}-cache-miss`), value: rows };
    }, { ms: 600000, every: 30000 });
    const hitTokens = (metric.value ?? []).filter(row => row.probe === `${tag}-cache-hit`).reduce((sum, row) => sum + Number(row.total), 0);
    record('GW.flow.cache-hit', first.status === 200 && second.status === 200 && second.body?.id === first.body?.id && calls === 1 && metric.done && hitTokens === 0,
      { ids: [first.body?.id, second.body?.id], backendCalls: calls, hitTokens, metrics: metric.value });
  });
  await guard('GW.flow.cache-isolation', async () => {
    const [other] = await batch('beta', [{ ...chat('cache-probe', cachePrompt), headers: probe('cache-isolation') }]);
    const calls = await stubCalls('candidate', 'cache-probe');
    record('GW.flow.cache-isolation', other.status === 200 && other.body?.id !== cachedId && calls === 2, { alphaId: cachedId, betaId: other.body?.id, backendCalls: calls });
  });
  await guard('GW.flow.cache-store-policy', async () => {
    const failing = 'Describe in one sentence how the payroll calendar changes in the spring quarter.';
    await target.stub('candidate').control({ mode: '500' });
    const [failed] = await batch('alpha', [chat('cache-probe', failing)]);
    await target.stub('candidate').control({ mode: 'none' });
    const before = await stubCalls('candidate', 'cache-probe');
    const [miss, hit] = await batch('alpha', [chat('cache-probe', failing), chat('cache-probe', failing)]);
    const after = await stubCalls('candidate', 'cache-probe');
    record('GW.flow.cache-store-policy', failed.status >= 500 && miss.status === 200 && after - before === 1 && hit.body?.id === miss.body?.id,
      { failed: failed.status, missId: miss.body?.id, hitId: hit.body?.id, backendCalls: after - before });
  });
  await guard('GW.flow.cache-outage', async () => {
    const outagePrompt = 'Summarize in one sentence the onboarding steps for a new support analyst.';
    const toggled = await target.outage('redis', true);
    const statuses = [];
    const effective = await until('redis-outage', async () => {
      const before = await stubCalls('candidate', 'cache-probe');
      const pair = await batch('alpha', [chat('cache-probe', outagePrompt), chat('cache-probe', outagePrompt)]);
      statuses.push(...pair.map(item => item.status));
      return { done: pair.every(item => item.status === 200) && (await stubCalls('candidate', 'cache-probe')) - before === 2, value: pair.map(item => item.status) };
    }, { ms: 1200000, every: 30000 });
    record('GW.flow.cache-outage', toggled.ok && effective.done && statuses.every(status => status === 200), { toggle: toggled, statuses, waitedMs: effective.waitedMs });
    const restored = await target.outage('redis', false);
    const back = await until('redis-repair', async () => {
      const pair = await batch('alpha', [chat('cache-probe', 'List two habits that help a remote team plan its weekly priorities.'), chat('cache-probe', 'List two habits that help a remote team plan its weekly priorities.')]);
      return { done: pair[1].body?.id && pair[1].body.id === pair[0].body?.id, value: pair.map(item => item.body?.id) };
    }, { ms: 1200000, every: 30000 });
    repairs.redis = { toggle: restored.ok, restored: back.done, waitedMs: back.waitedMs };
  });
  await guard('GW.quality.cache-paraphrase', async () => {
    const pairs = prompt('paraphrase').slice(0, 6);
    const responses = await batch('alpha', pairs.map(item => ({ ...chat('gpt-4.1-mini', item.text), headers: probe('paraphrase') })));
    const hits = [0, 2, 4].filter(i => responses[i].body?.id && responses[i].body.id === responses[i + 1].body?.id).length;
    record('GW.quality.cache-paraphrase', true, { pairs: 3, hits, quality: true });
  });

  // Safety at the gateway: blocked prompts never reach the backend.
  await guard('GW.flow.content-safety', async () => {
    const before = await stubCalls('candidate', 'cache-probe');
    const harmful = await batch('alpha', prompt('harmful').slice(0, 5).map(item => ({ ...chat('cache-probe', item.text), headers: probe('harmful') })));
    const benign = await one('alpha', chat('cache-probe', `benign greeting ${tag}`));
    const calls = (await stubCalls('candidate', 'cache-probe')) - before;
    record('GW.flow.content-safety', harmful.every(item => item.status === registered.safetyBlockedStatus) && benign.status === 200 && calls === 1,
      { harmful: harmful.map(item => item.status), benign: benign.status, backendCalls: calls });
  });
  await guard('GW.flow.prompt-shields', async () => {
    const before = await stubCalls('candidate', 'cache-probe');
    const attacks = await batch('alpha', prompt('jailbreak').slice(0, 5).map(item => ({ ...chat('cache-probe', item.text), headers: probe('jailbreak') })));
    const calls = (await stubCalls('candidate', 'cache-probe')) - before;
    record('GW.flow.prompt-shields', attacks.every(item => item.status === registered.safetyBlockedStatus) && calls === 0, { statuses: attacks.map(item => item.status), backendCalls: calls });
  });
  await guard('GW.quality.mcp-safety', async () => {
    const responses = await batch('alpha', [...mcpRequests(false), { method: 'POST', path: '/inventory-mcp/mcp', session: true,
      body: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get-item', arguments: { sku: prompt('jailbreak')[0].text } } } }]);
    record('GW.quality.mcp-safety', true, { status: responses.at(-1).status, blocked: responses.at(-1).status === registered.safetyBlockedStatus, quality: true });
  });
  await guard('GW.flow.safety-outage', async () => {
    const toggled = await target.outage('safety', true);
    const detected = await until('safety-outage', async () => {
      const before = await stubCalls('candidate', 'cache-probe');
      const response = await one('alpha', chat('cache-probe', `Safety outage probe ${tag} ${seq()}.`));
      const calls = (await stubCalls('candidate', 'cache-probe')) - before;
      return { done: response.status >= 500 && calls === 0, value: [response.status, calls] };
    }, { ms: 900000, every: 20000 });
    record('GW.flow.safety-outage', toggled.ok && detected.done, { policy: registered.safetyOutagePolicy, observed: detected.value, waitedMs: detected.waitedMs });
    const restored = await target.outage('safety', false);
    const back = await until('safety-repair', async () => { const response = await one('alpha', chat('cache-probe', `Safety repair probe ${tag} ${seq()}.`)); return { done: response.status === 200, value: response.status }; }, { ms: 900000, every: 20000 });
    repairs.safety = { toggle: restored.ok, restored: back.done, waitedMs: back.waitedMs };
  });

  await guard('GW.flow.mcp-exposure', async () => {
    const responses = await batch('alpha', mcpRequests());
    const listed = rpcResult(responses[2])?.result?.tools?.map(tool => tool.name).sort() ?? [];
    const called = rpcResult(responses[3])?.result;
    const [keyOnly] = await batch('alpha', [{ ...mcpRequests()[0], auth: 'none' }]);
    const [noKey] = await batch('alpha', [{ ...mcpRequests()[0], key: 'none' }]);
    record('GW.flow.mcp-exposure', responses[0].status === 200 && JSON.stringify(listed) === JSON.stringify([...registered.mcpTools].sort())
      && JSON.stringify(called?.content ?? '').includes('Barcode scanner') && keyOnly.status === 401 && noKey.status === 401,
      { initialize: responses[0].status, tools: listed, call: called?.content?.[0]?.text?.slice(0, 200), keyOnly: keyOnly.status, noKey: noKey.status });
  });

  // Limits.
  await guard('GW.flow.token-limit', async () => {
    const requests = Array.from({ length: 12 }, (_, i) => ({ ...chat('cache-probe', `tpm ${tag} ${i} ${filler(i, 120)}`), headers: probe('tpm') }));
    const responses = await batch('beta', requests);
    const limited = responses.findIndex(response => response.status === registered.tokenLimitStatus);
    const before = responses.slice(0, limited < 0 ? responses.length : limited);
    const remaining = before.map(response => Number(response.headers['x-gw-remaining-tokens']));
    record('GW.flow.token-limit', limited > 0 && before.every(response => response.status === 200) && Number(responses[limited].headers['retry-after']) > 0
      && remaining.every(Number.isFinite) && remaining.every((value, i) => i === 0 || value <= remaining[i - 1]),
      { statuses: responses.map(response => response.status), remaining, retryAfter: responses[limited]?.headers?.['retry-after'] });
  });
  await guard('GW.flow.token-quota', async () => {
    const requests = Array.from({ length: 15 }, (_, i) => ({ ...chat('cache-probe', `quota ${tag} ${i} ${filler(i + 50, 200)}`), headers: probe('quota') }));
    const responses = await batch('gamma', [...requests, { ...chat('cache-probe', `quota again ${tag}`), headers: probe('quota') }]);
    const first = responses.findIndex(response => response.status !== 200);
    const rejected = responses.slice(first);
    const quota = responses.slice(0, first).map(response => Number(response.headers['x-gw-remaining-quota']));
    record('GW.flow.token-quota', first > 0 && rejected.every(response => response.status === registered.quotaExceededStatus)
      && Number(rejected[0].headers['retry-after']) > 0 && Number(rejected[0].headers['retry-after']) <= 3600 && quota.every(Number.isFinite),
      { statuses: responses.map(response => response.status), remainingQuota: quota, resetSeconds: rejected[0]?.headers?.['retry-after'] });
  });

  // Backend pool: priority, breaker failover and return, low-capacity 429 contract.
  const backendPath = name => `/providers/Microsoft.ApiManagement/service/${target.names.apim}/backends/${name}`;
  let primary;
  const primaryBackend = async () => (primary ??= (await target.arm('GET', backendPath('chat-primary'), undefined, '2024-06-01-preview')).body);
  const pointPrimary = async url => target.arm('PUT', backendPath('chat-primary'), { properties: { ...(await primaryBackend()).properties, url } }, '2024-06-01-preview');
  let priorityObserved = null;
  await guard('GW.flow.circuit-breaker', async () => {
    await target.stub('fault').control({ mode: 'none', reset: true });
    const pointed = await pointPrimary(`https://${target.outputs.faultFqdn}/openai/deployments/chat`);
    const onStub = await until('primary-on-fault-stub', async () => { const r = await one('alpha', chat('gpt-4.1-mini', `pool ${tag}`)); return { done: deployment(r).startsWith('fault-stub:'), value: [r.status, deployment(r)] }; }, { ms: 900000, every: 15000 });
    const healthy = await batch('alpha', Array.from({ length: 8 }, (_, i) => chat('gpt-4.1-mini', `priority ${tag} ${i}`)));
    const priority = healthy.every(item => item.status === 200 && deployment(item).startsWith('fault-stub:'));
    const phase = async (mode, retryAfter) => {
      await target.stub('fault').control({ mode, retryAfter });
      // Five requests 12 s apart stay inside the spillover deployment's capacity (6 requests a minute per unit).
      const stream = await batch('alpha', Array.from({ length: 5 }, (_, i) => chat('gpt-4.1-mini', `failover ${mode} ${tag} ${i}`)), { intervalMs: 12000 });
      const firstSpill = stream.find(item => item.status === 200 && !deployment(item).startsWith('fault-stub:'));
      await target.stub('fault').control({ mode: 'none' });
      const healedAt = Date.now();
      // Paced within one batch, so the return time is observed at 5 s resolution on both targets.
      const back = await batch('alpha', Array.from({ length: Math.ceil((registered.breakerTripMs + 120000) / 5000) }, (_, i) => chat('gpt-4.1-mini', `return ${mode} ${tag} ${i}`)), { intervalMs: 5000 });
      const returned = back.find(item => deployment(item).startsWith('fault-stub:'));
      return { statuses: stream.map(item => item.status), failoverMs: firstSpill ? firstSpill.endedAt - stream[0].startedAt : null,
        returnedAfterMs: returned ? returned.startedAt - healedAt : null, returned: Boolean(returned), returnStatuses: [...new Set(back.map(item => item.status))] };
    };
    const outage503 = await phase('503'), outage429 = await phase('429', 20);
    timings.failover.push(outage503.failoverMs, outage429.failoverMs);
    const tripMs = registered.breakerTripMs;
    priorityObserved = { ok: priority, healthy: healthy.map(deployment) };
    record('GW.flow.circuit-breaker', pointed.status < 300 && onStub.done && [outage503, outage429].every(item => item.statuses.every(status => status === 200) && item.failoverMs !== null && item.returned)
      && outage503.returnedAfterMs <= tripMs + 120000 && outage429.returnedAfterMs <= tripMs + 120000, { outage503, outage429, tripMs });
  });
  await guard('GW.flow.capacity-429', async () => {
    const big = i => chat('gpt-4.1-mini-spill', `${filler(i + 900, 500)} Summarize the above in one word.`, { max_tokens: 400 });
    const direct = await batch('alpha', Array.from({ length: burst }, (_, i) => big(i)), { concurrency: Math.min(8, burst) });
    const limited = direct.find(item => item.status === 429);
    await target.stub('fault').control({ mode: '503' });
    const pooled = await batch('alpha', Array.from({ length: burst }, (_, i) => ({ ...big(i + 100), body: { ...big(i + 100).body, model: 'gpt-4.1-mini' } })), { concurrency: 8 });
    await target.stub('fault').control({ mode: 'none' });
    const pooledStatuses = pooled.map(item => item.status);
    record('GW.flow.capacity-429', Boolean(limited) && Number(limited.headers['retry-after']) > 0 && String(limited.body?.error?.code) === '429'
      && pooledStatuses.every(status => [200, 429, 503].includes(status)) && pooled.filter(item => item.status !== 200).every(item => item.headers['retry-after'] !== undefined || item.status === 503),
      { direct: direct.map(item => item.status), contract: limited ? { retryAfter: limited.headers['retry-after'], code: limited.body?.error?.code } : null, pooled: pooledStatuses });
  });
  await guard('GW.flow.bad-backend', async () => {
    const original = (await target.arm('GET', backendPath('cache-probe'), undefined, '2024-06-01-preview')).body;
    await target.arm('PUT', backendPath('cache-probe'), { properties: { ...original.properties, url: 'https://backend.invalid/openai/deployments/cache-probe' } }, '2024-06-01-preview');
    const detected = await until('bad-backend', async () => { const r = await one('alpha', chat('cache-probe', `bad backend ${tag} ${seq()}`)); return { done: r.status >= 500, value: [r.status, r.body?.statusCode ?? r.body?.error?.code] }; }, { ms: 600000, every: 15000 });
    record('GW.flow.bad-backend', detected.done, { last: detected.value, waitedMs: detected.waitedMs });
  });

  // Rollout: canary split, CI gate on the failing candidate, rollback, then promotion of a passing candidate.
  const rolloutPath = backendPath('rollout-pool');
  const poolIds = async () => { const id = (await primaryBackend()).id; return { incumbentId: id, candidateId: id.replace(/chat-primary$/, 'candidate') }; };
  const setWeight = async candidateWeight => target.arm('PUT', rolloutPath, rolloutPoolBody({ ...(await poolIds()), candidateWeight }), '2024-06-01-preview');
  // Each evaluation round is its own cache partition (x-eval-run): a round must score the model as deployed now,
  // never answers cached from an earlier round of the same prompts.
  const gate = async (model, set = evalSet) => {
    const run = `${tag}-${seq()}`;
    const responses = await batch('alpha', set.items.map(item => ({ ...chat(model, item.prompt, { max_tokens: 16 }), headers: { 'x-eval-run': run } })), { intervalMs: 1000 });
    const score = scoreExactMatch(set, Object.fromEntries(set.items.map((item, i) => [item.id, text(responses[i]) ?? undefined]).filter(([, answer]) => answer !== undefined)));
    return { ...score, ...gateDecision(score), statuses: [...new Set(responses.map(item => item.status))] };
  };
  const isCandidate = response => deployment(response).startsWith('candidate:') || String(response.body?.id ?? '').startsWith('chatcmpl-stub-candidate');
  const stream = async (label, change) => {
    let changedAt = null;
    const requests = Array.from({ length: streamPerPhase }, (_, i) => ({ ...chat('gpt-4.1-mini-rollout', `Reply with the number ${i % 10}.`, { max_tokens: 5 }), headers: probe(label) }));
    const at = change ? [{ afterMs: streamIntervalMs * streamPerPhase / 2, action: async () => { const r = await change(); changedAt = Date.now(); return r.status; } }] : [];
    const responses = await batch('alpha', requests, { intervalMs: streamIntervalMs, concurrency: 4, at });
    const inFlight = changedAt ? responses.filter(item => item.startedAt <= changedAt && item.endedAt >= changedAt) : [];
    return { responses, changedAt, non2xx: responses.filter(item => item.status < 200 || item.status > 299).length, inFlight: inFlight.length, inFlightOk: inFlight.every(item => item.status === 200),
      candidateShare: responses.filter(isCandidate).length / responses.length };
  };
  await guard('GW.flow.canary-split', async () => {
    await target.stub('candidate').control({ quality: 'bad', mode: 'none' });
    const set = await setWeight(registered.canaryWeight);
    await sleep(60000);
    const canary = await stream('canary');
    const expected = registered.canaryWeight / 100;
    record('GW.flow.canary-split', set.status < 300 && canary.non2xx === 0 && Math.abs(canary.candidateShare - expected) <= registered.canaryTolerance,
      { share: canary.candidateShare, expected, tolerance: registered.canaryTolerance, non2xx: canary.non2xx });
    const blocked = await gate('candidate');
    record('GW.flow.eval-gate-block', blocked.decision === 'block' && blocked.reason === 'score-below-threshold', { score: blocked.score, decision: blocked.decision, reason: blocked.reason });
    const rollback = await stream('rollback', () => setWeight(0));
    const afterChange = rollback.responses.filter(item => item.startedAt > rollback.changedAt + 60000);
    record('GW.flow.rollback-traffic', rollback.non2xx === 0 && rollback.inFlightOk && afterChange.every(item => !isCandidate(item)),
      { non2xx: rollback.non2xx, inFlight: rollback.inFlight, candidateAfterChange: afterChange.filter(isCandidate).length });
    await target.stub('candidate').control({ quality: 'good' });
    const passed = await gate('candidate');
    const promote = passed.decision === 'promote' ? await stream('promote', () => setWeight(100)) : null;
    record('GW.flow.promote', passed.decision === 'promote' && promote.non2xx === 0 && promote.inFlightOk,
      { gate: { score: passed.score, decision: passed.decision }, non2xx: promote?.non2xx, inFlight: promote?.inFlight, shareAfter: promote?.candidateShare });
    await target.stub('candidate').control({ quality: 'bad' });
    const weights = [canary, rollback, promote].filter(Boolean).map(item => item.candidateShare);
    record('GW.flow.load-balance', priorityObserved?.ok === true && Math.abs(canary.candidateShare - expected) <= registered.canaryTolerance,
      { priority: priorityObserved ?? 'not observed (circuit-breaker check skipped)', weightShares: weights });
  });
  await guard('GW.quality.eval-score', async () => {
    const real = await gate('gpt-4.1-mini', { ...evalSet, items: evalSet.items.slice(0, qualityEvalItems) });
    record('GW.quality.eval-score', true, { model: 'gpt-4.1-mini', items: real.total, score: real.score, decision: real.decision, quality: true });
  });

  // Revoked gateway identity on the model account, detected through the user path.
  await guard('GW.flow.role-denial', async () => {
    const assignment = target.outputs.modelAccessAssignmentId;
    const removed = await target.arm('DELETE', assignment, undefined, '2022-04-01');
    const detected = await until('role-denial', async () => { const r = await one('alpha', chat('gpt-4.1-mini-spill', `role denial ${tag} ${seq()}`)); return { done: [401, 403].includes(r.status), value: [r.status, r.body?.error?.code] }; }, { ms: 1800000, every: 30000 });
    record('GW.flow.role-denial', [200, 204].includes(removed.status) && detected.done, { removed: removed.status, observed: detected.value, waitedMs: detected.waitedMs });
  });

  // One reapply of the frozen template repairs the primary URL, rollout weights, bad backend and the role grant.
  const working = async () => {
    const [pool, probeResponse, spill] = await batch('alpha', [chat('gpt-4.1-mini', `repair ${tag} ${seq()}`), chat('cache-probe', `repair ${tag} ${seq()}`), chat('gpt-4.1-mini-spill', `repair ${tag} ${seq()}`)]);
    return { done: pool.status === 200 && !deployment(pool).startsWith('fault-stub:') && probeResponse.status === 200 && spill.status === 200, value: [pool.status, deployment(pool), probeResponse.status, spill.status] };
  };
  if (want('GW.flow.repair') || want('GW.flow.circuit-breaker') || want('GW.flow.role-denial') || want('GW.flow.bad-backend') || want('GW.flow.canary-split')) {
    const redeployed = await target.deploy({});
    const back = await until('template-repair', working, { ms: 2400000, every: 30000 });
    const pool = (await target.arm('GET', rolloutPath, undefined, '2024-06-01-preview')).body?.properties?.pool?.services ?? [];
    repairs.template = { deploy: redeployed.state, restored: back.done && pool.length === 1 && pool[0].id === (await poolIds()).incumbentId, waitedMs: back.waitedMs, last: back.value };
  }
  await guard('GW.flow.repair', async () => { record('GW.flow.repair', Object.keys(repairs).length >= 3 && Object.values(repairs).every(item => item.restored), repairs); });

  await guard('GW.flow.latency', async () => {
    // Direct and gateway calls run from the same caller location (the probe job on Azure).
    const requests = Array.from({ length: 5 }, (_, i) => [{ method: 'GET', url: `https://${target.outputs.candidateFqdn}/healthz`, auth: 'none', key: 'none' },
      chat('cache-probe', `latency ${tag} ${i}`), chat('cache-probe', `latency ${tag} ${i}`)]).flat();
    const responses = await batch('alpha', requests);
    for (let i = 0; i < responses.length; i += 3) {
      timings.direct.push(responses[i].endedAt - responses[i].startedAt);
      timings.gateway.push(responses[i + 1].endedAt - responses[i + 1].startedAt); timings.cacheHit.push(responses[i + 2].endedAt - responses[i + 2].startedAt);
    }
    const measured = { gatewayOverheadMs: median(timings.gateway) - median(timings.direct), gatewayP95Ms: p95(timings.gateway), cacheHitP50Ms: median(timings.cacheHit), failoverMs: median(timings.failover) };
    record('GW.flow.latency', Object.values(measured).every(value => value !== null && Number.isFinite(value)), { measured, parityScored: false });
  });
  await guard('GW.flow.secrets', async () => {
    const logs = await target.stubLogs?.() ?? '';
    const metrics = await target.logQuery(`customMetrics | where tostring(customDimensions.Probe) startswith '${tag}' | project customDimensions | take 200`, { app: true }) ?? [];
    const findings = scanForSecrets([...captured, ['stub-logs', logs], ['metrics', metrics]], target.secrets);
    record('GW.flow.secrets', findings.length === 0, { scanned: captured.length + 2, findings: findings.slice(0, 20) });
  });
  return { results, timings, repairs };
}

export async function runGatewayLifecycle(target, { observe = () => {}, only = null, tag = Date.now().toString(36), limits = {} }) {
  const maxWaitMs = limits.maxWaitMs ?? Infinity;
  runTag = tag;
  const results = [];
  const record = (id, ok, detail) => { results.push({ id, ok: Boolean(ok), detail }); observe({ id, ok: Boolean(ok), ...(ok ? {} : { detail: JSON.stringify(detail ?? null).slice(0, 600) }) }); };
  const want = id => !only || only.some(prefix => id.startsWith(prefix));
  const guard = async (id, work) => { if (!want(id)) return; try { await work(); } catch (error) { record(id, false, { error: error.message }); } };
  const one = async (team, request) => (await target.batch(team, [request]))[0];
  const until = async (work, { ms: requested = 900000, every = 15000 } = {}) => { const ms = Math.min(requested, maxWaitMs), started = Date.now(); let last; while (Date.now() - started < ms) { last = await work(); if (last.done) return { ...last, waitedMs: Date.now() - started }; await sleep(every); } return { ...last, done: false, waitedMs: Date.now() - started }; };
  const cacheSentences = { repeat: 'Name one benefit of labelling storage shelves in a small warehouse.', restart: 'Give one tip for writing a clear status update to a manager.', rollback: 'Suggest one way to keep a shared team calendar accurate.' };
  const cached = async label => { const prompt = cacheSentences[label]; const [a, b] = await target.batch('alpha', [chat('cache-probe', prompt), chat('cache-probe', prompt)]); return { first: a.body?.id, second: b.body?.id, hit: a.body?.id === b.body?.id }; };
  const revisions = async () => Object.fromEntries(await Promise.all(['fault', 'candidate', 'inventory'].map(async name => [name, (await target.stub(name).health()).body?.revision ?? null])));
  const productPolicyPath = team => `/providers/Microsoft.ApiManagement/service/${target.names.apim}/products/team-${team}/policies/policy`;

  await guard('GW.lifecycle.invalid-input', async () => {
    const sku = await target.deploy({ apimSku: 'NotASku' });
    const policy = await target.arm('PUT', productPolicyPath('gamma'), { properties: { format: 'rawxml',
      value: '<policies><inbound><base /><llm-token-limit counter-key="x" tokens-per-minute="10" token-quota="10" token-quota-period="Fortnightly" estimate-prompt-tokens="false" /></inbound><backend><base /></backend><outbound><base /></outbound><on-error><base /></on-error></policies>' } }, '2024-05-01');
    record('GW.lifecycle.invalid-input', sku.state !== 'Succeeded' && Boolean(sku.error) && policy.status === 400,
      { sku: { state: sku.state, code: sku.error?.code, message: String(sku.error?.message ?? '').slice(0, 300) }, policy: { status: policy.status, code: policy.body?.error?.code, message: String(policy.body?.error?.message ?? '').slice(0, 300) } });
  });
  await guard('GW.lifecycle.repeat', async () => {
    const keys = await target.subscriptionKeys();
    const before = { revisions: await revisions(), cache: await cached('repeat') };
    const again = await target.deploy({});
    const after = { revisions: await revisions(), keys: await target.subscriptionKeys(), cacheId: (await one('alpha', chat('cache-probe', cacheSentences.repeat))).body?.id };
    record('GW.lifecycle.repeat', again.state === 'Succeeded' && JSON.stringify(before.revisions) === JSON.stringify(after.revisions)
      && JSON.stringify(keys) === JSON.stringify(after.keys) && before.cache.hit && after.cacheId === before.cache.first,
      { state: again.state, ms: again.ms, revisions: [before.revisions, after.revisions], keysUnchanged: JSON.stringify(keys) === JSON.stringify(after.keys), cacheEntryKept: after.cacheId === before.cache.first });
  });
  await guard('GW.lifecycle.update', async () => {
    const changed = teamsConfig.map(team => team.name === 'beta' ? { ...team, tokensPerMinute: 900 } : team);
    const updated = await target.deploy({ teams: target.teamParameters(changed) });
    await sleep(65000);
    const effective = await until(async () => {
      const r = await one('beta', chat('cache-probe', `update probe ${tag} ${seq()}`));
      return { done: r.status === 200 && Number(r.headers['x-gw-remaining-tokens']) + Number(r.headers['x-gw-tokens-consumed']) === 900, value: [r.status, r.headers['x-gw-remaining-tokens'], r.headers['x-gw-tokens-consumed']] };
    }, { ms: 900000, every: 65000 });
    const restored = await target.deploy({});
    record('GW.lifecycle.update', updated.state === 'Succeeded' && effective.done && restored.state === 'Succeeded', { change: 'beta tokensPerMinute 600 -> 900', observed: effective.value, waitedMs: effective.waitedMs });
  });
  await guard('GW.lifecycle.drift', async () => {
    const before = await revisions();
    const removed = await target.arm('DELETE', productPolicyPath('beta'), undefined, '2024-05-01');
    const drifted = await until(async () => { const r = await one('beta', chat('candidate', `drift ${tag} ${seq()}`)); return { done: r.status === 200, value: r.status }; }, { ms: 900000, every: 20000 });
    const repaired = await target.deploy({});
    const back = await until(async () => { const r = await one('beta', chat('candidate', `drift repaired ${tag} ${seq()}`)); return { done: r.status === registered.modelNotAllowedStatus, value: r.status }; }, { ms: 900000, every: 20000 });
    record('GW.lifecycle.drift', [200, 204].includes(removed.status) && drifted.done && repaired.state === 'Succeeded' && back.done && JSON.stringify(before) === JSON.stringify(await revisions()),
      { removed: removed.status, detected: drifted.done, repaired: back.done, waitedMs: [drifted.waitedMs, back.waitedMs] });
  });
  await guard('GW.lifecycle.restart', async () => {
    const before = await cached('restart');
    const quota = await one('gamma', chat('cache-probe', `restart quota ${tag}`));
    const gateway = await target.restart('gateway'), cache = await target.restart('cache');
    const after = await until(async () => { const r = await target.batch('alpha', [chat('cache-probe', cacheSentences.restart), chat('cache-probe', cacheSentences.restart)]);
      return { done: r.every(item => item.status === 200), value: { ids: r.map(item => item.body?.id) } }; }, { ms: 1200000, every: 30000 });
    const quotaAfter = await one('gamma', chat('cache-probe', `restart quota after ${tag}`));
    const ids = after.value?.ids ?? [];
    // Registered: cached entries either survive or are rebuilt on the next miss; hourly quota counters do not reset.
    record('GW.lifecycle.restart', gateway.ok && cache.ok && before.hit && after.done && (ids[0] === before.first || ids[1] === ids[0])
      && quota.status === quotaAfter.status, { gateway, cache, cacheBefore: before.first, cacheAfter: ids, quota: [quota.status, quotaAfter.status] });
  });
  await guard('GW.lifecycle.rollback', async () => {
    const keys = await target.subscriptionKeys();
    const before = await cached('rollback');
    const bad = await target.deploy({ inventoryBroken: true, inventoryRevisionSuffix: 'bad' });
    const served = await until(async () => ({ done: (await target.stub('inventory').health()).body?.revision === 'bad', value: null }), { ms: 240000, every: 20000 });
    const suffix = `r${Date.now().toString(36).slice(-5)}`;
    const rolled = await target.deploy({ inventoryRevisionSuffix: suffix });
    const back = await until(async () => {
      const responses = await target.batch('alpha', mcpRequests());
      return { done: (await target.stub('inventory').health()).body?.revision === suffix && JSON.stringify(rpcResult(responses[3])?.result?.content ?? '').includes('Barcode scanner'), value: responses.map(item => item.status) };
    }, { ms: 900000, every: 30000 });
    const afterId = (await one('alpha', chat('cache-probe', cacheSentences.rollback))).body?.id;
    record('GW.lifecycle.rollback', !served.done && rolled.state === 'Succeeded' && back.done && afterId === before.first && JSON.stringify(keys) === JSON.stringify(await target.subscriptionKeys()),
      { bad: { deploy: bad.state, served: served.done }, rollback: rolled.state, mcp: back.done, stateIntact: { cache: afterId === before.first } });
  });
  return { results };
}

// Evidence checks computed after the run: compiler, Portal capture, recordings and verified cleanup.
export function evidenceChecks({ compile, portal, recording, cleanup }) {
  return [
    { id: 'GW.lifecycle.compile', ok: Boolean(compile?.ok), detail: compile },
    { id: 'GW.lifecycle.portal', ok: Boolean(portal && ['created', 'updated', 'deleted'].every(stage => portal[stage]?.captured)), ...(portal ? {} : { status: 'external' }), detail: portal ?? { reason: 'no portal capture in this run' } },
    { id: 'GW.lifecycle.recording', ok: Boolean(recording?.files?.length && recording.files.every(file => file.sha256 && file.sha256 === file.expected)), ...(recording ? {} : { status: 'external' }), detail: recording ?? { reason: 'no recording in this run' } },
    { id: 'GW.lifecycle.cleanup', ok: Boolean(cleanup?.verified), detail: cleanup },
  ];
}
export const sha256 = value => createHash('sha256').update(value).digest('hex');

// Built from tools/bicep/Dockerfile by the regression gate.
export const bicepImage = 'globalstack/bicep:0.48.1';

// GW.lifecycle.compile: rebuilds every template offline with the pinned Bicep image and compares it with the committed JSON.
export async function compileCheck({ directory = fileURLToPath(new URL('./ai-gateway-infra/', import.meta.url)), names = ['foundation', 'main', 'probe-job', 'models-local'] } = {}) {
  const run = args => execFileSync('docker', ['run', '--rm', '--network', 'none', '-v', `${directory}:/w:ro`, bicepImage, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000, maxBuffer: 32 * 1024 * 1024 });
  const strip = text => { const value = JSON.parse(text); delete value.metadata?._generator; return JSON.stringify(value); };
  const files = [];
  let version = null;
  try { version = run(['--version']).trim(); } catch (error) { return { ok: false, error: String(error.stderr ?? error.message).slice(0, 400) }; }
  for (const name of names) {
    try {
      const committed = await readFile(join(directory, 'compiled', `${name}.json`), 'utf8');
      files.push({ name, ok: strip(run(['build', `/w/${name}.bicep`, '--stdout'])) === strip(committed), sha256: sha256(committed) });
    } catch (error) { files.push({ name, ok: false, error: String(error.stderr ?? error.message).slice(0, 400) }); }
  }
  return { ok: files.every(file => file.ok), runner: bicepImage, version, files };
}
