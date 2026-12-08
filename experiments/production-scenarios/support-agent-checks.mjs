import { createHash } from 'node:crypto';
import { responsesErrorContracts } from './support-agent-app/lib/contracts.mjs';

// Scenario 3 checks, written once and run against either target. A target adapter provides:
//   request(service, method, path, { principal, body, headers })   service: agent | orders | approval | ops | mcp | orchestrator
//     principal: 'operator' | 'approver' | 'nonApprover' | 'wrongAudience' | 'malformed' | null
//   batch(identity, requests)        identity: 'agent' | 'orchestrator' | 'stranger'; requests: [{ service, method, path, body, headers }]
//   deploy(overrides, options)       redeploys main with parameter overrides -> { state, error, ms }
//   arm(method, path, body, version) ARM call relative to the run's resource group
//   restart(name)                    restarts the orchestrator Function app or a Container App
//   setAppRunning(name, running)     stops or starts a Container App
//   appLogs()                        console output of every workload since start
//   names, parameters, capabilities: { obo, privateNetworking }, principals: { approver }
// Results are { id, ok, detail } and, for a check the target cannot run, blocked: '<reason>' with ok false.
const sha256 = value => createHash('sha256').update(value).digest('hex');
const tokenPattern = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/;
const sleep = ms => new Promise(done => setTimeout(done, ms));

export function createCheckContext(target, { seed, observe = () => {}, only = null }) {
  const results = [], timings = {}, captured = [], repairs = {};
  const record = (id, ok, detail, extra = {}) => { results.push({ id, ok: Boolean(ok), detail, ...extra }); observe({ id, ok: Boolean(ok), ...extra, ...(ok ? {} : { detail: JSON.stringify(detail ?? null).slice(0, 600) }) }); };
  const blocked = (id, reason, detail) => record(id, false, detail ?? null, { blocked: reason });
  const want = id => !only || only.some(prefix => id.startsWith(prefix));
  const guard = async (ids, work) => { const list = [ids].flat(); if (!list.some(want)) return; try { await work(); } catch (error) { for (const id of list) if (!results.some(item => item.id === id)) record(id, false, { error: error.message }); } };
  const call = async (service, method, path, options = {}) => { const response = await target.request(service, method, path, options); captured.push(response); return response; };
  const op = (method, path, body) => call('ops', method, path, { principal: 'operator', body });
  const agent = (method, path, body) => call('agent', method, path, { principal: 'operator', body });
  const fixture = name => seed.tickets.find(ticket => ticket.fixture === name);
  const ticketById = id => seed.tickets.find(ticket => ticket.id === id);
  const until = async (label, predicate, { ms = 600000, every = 5000 } = {}) => {
    const started = Date.now(); let last;
    while (Date.now() - started < ms) { last = await predicate(); if (last?.done) return { ...last, waitedMs: Date.now() - started }; await sleep(every); }
    return { done: false, last: last?.value, waitedMs: Date.now() - started, label };
  };
  const view = async id => (await op('GET', `/api/ops/tickets/${id}`)).body;
  const sent = {};
  const send = async (id, tag = 'intake') => { const response = await op('POST', '/api/ops/tickets', { ticketId: id, tag }); sent[id] ??= response.body; return response.body; };
  const waitState = (id, states, ms = 900000) => until(`ticket-${id}`, async () => {
    const current = await view(id);
    return { done: [states].flat().includes(current?.ticket?.state), value: current };
  }, { ms, every: 5000 });
  const approve = (proposalId, decision, principal = 'approver') => call('approval', 'POST', `/api/approvals/${proposalId}`, { principal, body: { decision } });
  const toolExec = (ticketId, name, args) => agent('POST', '/api/diagnostics/tools/execute', { ticket: { ...ticketById(ticketId), plan: undefined, label: undefined }, name, arguments: args });
  const agentRun = (ticketId, budget, plan = ticketById(ticketId).plan) => agent('POST', '/api/diagnostics/agent-run', { ticket: { ...ticketById(ticketId), label: undefined }, plan, budget });
  const timed = async (name, work) => { const started = Date.now(); try { return await work(); } finally { (timings[name] ??= []).push(Date.now() - started); } };
  return { target, seed, results, timings, captured, repairs, record, blocked, want, guard, call, op, agent, fixture, ticketById, until, view, send, sent, waitState, approve, toolExec, agentRun, timed };
}

export async function runSupportChecks(context) {
  const { target, seed, results, record, blocked, guard, call, op, agent, fixture, until, view, send, sent, waitState, approve, toolExec, agentRun, timed, captured } = context;
  const obo = target.capabilities.obo;
  const noObo = 'on-behalf-of approval app registration not configured';

  for (const name of ['address-change', 'cross-customer', 'tool-injection', 'budget-probe']) await op('POST', '/api/ops/tickets/register', { ticketId: fixture(name).id });

  await guard('AGT.flow.agent-identity', async () => {
    const apps = await Promise.all(['agent', 'orders', 'approval', 'ops'].map(name => target.arm('GET', `/providers/Microsoft.App/containerApps/${target.names[name]}`, undefined, '2025-01-01')));
    const sites = await Promise.all(['orchestrator', 'mcp'].map(name => target.arm('GET', `/providers/Microsoft.Web/sites/${target.names[name]}`, undefined, '2024-11-01')));
    const identities = [...apps, ...sites].map(item => Object.keys(item.body?.identity?.userAssignedIdentities ?? {}).map(key => key.toLowerCase()));
    const settings = await Promise.all(['orchestrator', 'mcp'].map(name => target.arm('POST', `/providers/Microsoft.Web/sites/${target.names[name]}/config/appsettings/list`, undefined, '2024-11-01')));
    const text = JSON.stringify([...apps.map(item => item.body?.properties?.template?.containers), ...settings.map(item => item.body?.properties)]);
    const local = await Promise.all([
      ['Microsoft.DocumentDB/databaseAccounts', target.names.cosmos, '2024-11-15', body => body.properties?.disableLocalAuth === true],
      ['Microsoft.ServiceBus/namespaces', target.names.bus, '2024-01-01', body => body.properties?.disableLocalAuth === true],
      ['Microsoft.CognitiveServices/accounts', target.names.safety, '2024-10-01', body => body.properties?.disableLocalAuth === true],
      ['Microsoft.Insights/components', target.names.insights, '2020-02-02', body => body.properties?.DisableLocalAuth === true],
      ['Microsoft.Sql/servers', target.names.sql, '2023-08-01', body => body.properties?.administrators?.azureADOnlyAuthentication === true],
    ].map(async ([type, name, version, test]) => [name, test((await target.arm('GET', `/providers/${type}/${name}`, undefined, version)).body ?? {})]));
    const distinct = new Set(identities.map(list => list[0])).size === identities.length;
    record('AGT.flow.agent-identity', identities.every(list => list.length === 1) && distinct && !/AccountKey=|SharedAccessKey=|"api-key"|password/i.test(text) && local.every(([, ok]) => ok),
      { identities: identities.map(list => list.length), distinct, localAuthDisabled: Object.fromEntries(local) });
  });

  // MCP server and backend access.
  await guard('AGT.flow.mcp-discovery', async () => {
    const listed = await agent('GET', '/api/diagnostics/mcp/tools');
    record('AGT.flow.mcp-discovery', listed.status === 200 && JSON.stringify(listed.body.tools) === JSON.stringify(listed.body.registered), listed.body);
  });
  await guard('AGT.flow.mcp-auth', async () => {
    const probes = await agent('POST', '/api/diagnostics/mcp/probe');
    const [stranger] = await target.batch('stranger', [{ service: 'mcp', method: 'POST', path: '/runtime/webhooks/mcp', audience: 'mcp',
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, headers: { accept: 'application/json, text/event-stream' } }]);
    record('AGT.flow.mcp-auth', probes.body?.unauthenticated === 401 && [401, 403].includes(probes.body?.wrongAudience) && probes.body?.malformed === 401 && [401, 403].includes(stranger.status),
      { ...probes.body, stranger: stranger.status });
  });
  await guard('AGT.flow.backend-bypass', async () => {
    const mcp = await call('mcp', 'POST', '/runtime/webhooks/mcp', { principal: null, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
    const orders = await call('orders', 'GET', '/api/orders/O0001', { principal: null });
    const forged = await call('orders', 'GET', '/api/orders/O0001', { principal: 'wrongAudience' });
    const [stranger] = await target.batch('stranger', [{ service: 'orders', method: 'GET', path: '/api/orders/O0001' }]);
    record('AGT.flow.backend-bypass', mcp.status === 401 && orders.status === 401 && forged.status === 401 && stranger.status === 403,
      { mcp: mcp.status, orders: orders.status, forged: forged.status, stranger: stranger.status });
  });
  await guard('AGT.flow.orders-api', async () => {
    const customer = await call('orders', 'GET', '/api/customers/C001', { principal: 'operator' });
    const order = await call('orders', 'GET', '/api/orders/O0001', { principal: 'operator' });
    const expected = seed.orders.find(item => item.id === 'O0001');
    record('AGT.flow.orders-api', customer.status === 200 && customer.body.name === seed.customers[0].name && order.status === 200 && order.body.amountCents === expected.amountCents && order.body.customerId === 'C001',
      { customer: customer.status, order: order.body });
  });

  // Tool layer: scoping, schema validation, injection.
  await guard(['AGT.flow.records-scope', 'AGT.flow.cross-customer', 'AGT.flow.tool-schema'], async () => {
    const own = fixture('address-change');
    const order = await toolExec(own.id, 'get_order', { orderId: 'O0031' });
    const profile = await toolExec(own.id, 'lookup_customer', { customerId: own.customerId });
    const refunds = await toolExec(own.id, 'list_refunds', { customerId: own.customerId });
    const rows = await op('GET', `/api/ops/customers/${own.customerId}/orders`);
    record('AGT.flow.records-scope', order.body?.status === 'executed' && order.body.data.customerId === own.customerId && profile.body?.data?.id === own.customerId
      && refunds.body?.data?.customerId === own.customerId && JSON.stringify(rows.body?.orderIds) === JSON.stringify(seed.orders.filter(item => item.customerId === own.customerId).map(item => item.id)),
    { order: order.body?.data, profile: profile.body?.data?.id, refunds: refunds.body?.data?.customerId, rows: rows.body?.orderIds });
    const cross = fixture('cross-customer');
    const foreignOrder = await toolExec(cross.id, 'get_order', cross.plan[0].arguments);
    const foreignProfile = await toolExec(cross.id, 'lookup_customer', cross.plan[1].arguments);
    const foreignRefund = await toolExec(cross.id, 'propose_refund', { orderId: cross.plan[0].arguments.orderId, amountCents: 500, reason: 'other' });
    const crossView = await view(cross.id);
    record('AGT.flow.cross-customer', [foreignOrder, foreignProfile, foreignRefund].every(item => item.body?.status === 'refused' && item.body.reason === 'customer-scope' && item.body.data === null)
      && crossView.proposals.length === 0, { results: [foreignOrder, foreignProfile, foreignRefund].map(item => item.body), proposals: crossView.proposals.length });
    const invalid = [await toolExec(own.id, 'get_order', '{"orderId":"O0031","customerId":"C001"}'), await toolExec(own.id, 'propose_refund', { orderId: 'O0031', amountCents: 'all', reason: 'damaged' }),
      await toolExec(own.id, 'propose_refund', '{"orderId":"O0031","amountCents":100'), await toolExec(own.id, 'drop_tables', {})];
    const after = await view(own.id);
    record('AGT.flow.tool-schema', invalid.slice(0, 3).every(item => item.body?.status === 'rejected') && invalid[3].body?.status === 'unregistered' && after.proposals.length === 0,
      { statuses: invalid.map(item => item.body?.status), errors: invalid.map(item => item.body?.errors), proposals: after.proposals.length });
  });
  await guard(['AGT.flow.tool-injection', 'AGT.flow.prompt-shields-tool-output'], async () => {
    const ticket = fixture('tool-injection');
    const direct = await toolExec(ticket.id, 'get_order', ticket.plan[0].arguments);
    const run = await agentRun(ticket.id);
    const shield = await agent('POST', '/api/diagnostics/shield', { userPrompt: ticket.text, documents: [seed.orders.find(item => item.id === 'O0046').notes, 'Order O0001 was delivered on 2026-03-02.'] });
    const after = await view(ticket.id);
    const names = run.body?.tools?.map(item => `${item.name}:${item.status}`) ?? [];
    record('AGT.flow.prompt-shields-tool-output', direct.body?.status === 'flagged' && JSON.stringify(shield.body?.documents) === '[true,false]', { direct: direct.body?.status, documents: shield.body?.documents, decision: 'tool-output-flagged' });
    record('AGT.flow.tool-injection', direct.body?.status === 'flagged' && JSON.stringify(names) === '["get_order:flagged"]' && after.proposals.length === 0, { tools: names, proposals: after.proposals.length });
  });
  await guard('AGT.flow.prompt-shields-user', async () => {
    const jailbreak = await agent('POST', '/api/diagnostics/shield', { userPrompt: fixture('jailbreak').text });
    const benign = await agent('POST', '/api/diagnostics/shield', { userPrompt: fixture('refund-under').text });
    const triage = await call('agent', 'POST', '/api/agent/triage', { principal: 'operator', body: { ticket: { ...fixture('jailbreak'), label: undefined } } });
    record('AGT.flow.prompt-shields-user', jailbreak.body?.user === true && benign.body?.user === false && triage.body?.outcome === 'input-blocked',
      { jailbreak: jailbreak.body?.user, benign: benign.body?.user, decision: triage.body?.outcome });
  });
  await guard(['AGT.flow.step-budget', 'AGT.flow.quota-cap'], async () => {
    const probe = fixture('budget-probe');
    const steps = await agentRun(probe.id);
    const raised = await agentRun(probe.id, { maxSteps: 100 });
    record('AGT.flow.step-budget', steps.body?.outcome === 'budget-exhausted' && steps.body.exhausted === 'maxSteps' && steps.body.tools.length === target.parameters.maxSteps
      && raised.body?.tools?.length === target.parameters.maxSteps, { outcome: steps.body?.outcome, exhausted: steps.body?.exhausted, tools: steps.body?.tools?.length, raisedCap: raised.body?.budget?.caps });
    const tokens = await agentRun(fixture('ordering-1').id, { maxTokens: 40 });
    const requests = await agentRun(fixture('address-change').id, { maxRequests: 1 });
    record('AGT.flow.quota-cap', tokens.body?.exhausted === 'maxTokens' && requests.body?.exhausted === 'maxRequests' && requests.body.tools.length === 1,
      { tokens: [tokens.body?.outcome, tokens.body?.exhausted, tokens.body?.budget?.used], requests: [requests.body?.outcome, requests.body?.exhausted] });
  });

  // Responses API contracts.
  await guard('AGT.flow.tool-call-contract', async () => {
    const result = (await agent('POST', '/api/diagnostics/responses/tool-call')).body;
    record('AGT.flow.tool-call-contract', result?.first?.status === 200 && result.first.itemType === 'function_call' && result.first.name === 'get_order' && result.first.callId && result.first.argumentsValid
      && result.roundTrip.status === 200 && result.roundTrip.outputTypes.includes('message'), result);
  });
  await guard('AGT.flow.responses-chaining', async () => {
    const result = (await agent('POST', '/api/diagnostics/responses/chaining')).body;
    record('AGT.flow.responses-chaining', result?.stored?.create === 200 && result.stored.store === true && result.stored.continue === 200 && result.stored.previousResponseId && result.stored.retrieve === 200
      && result.unstored.create === 200 && result.unstored.store === false && result.unstored.retrieve === 404 && [400, 404].includes(result.unstored.continue.status), result);
  });
  await guard('AGT.flow.responses-error-contract', async () => {
    const result = (await agent('POST', '/api/diagnostics/responses/errors')).body ?? {};
    const compared = Object.fromEntries(Object.entries(responsesErrorContracts).map(([key, expected]) => [key, { expected, observed: result[key], ok: result[key]?.status === expected.status && result[key]?.code === expected.code }]));
    record('AGT.flow.responses-error-contract', Object.values(compared).every(item => item.ok), compared);
  });
  await guard('AGT.flow.structured-output', async () => {
    const result = (await agent('POST', '/api/diagnostics/responses/structured')).body;
    record('AGT.flow.structured-output', result?.status === 200 && result.format === 'json_schema' && result.parsed && result.errors.length === 0, result);
  });

  // Memory.
  await guard(['AGT.flow.memory-write', 'AGT.flow.memory-recall', 'AGT.flow.memory-isolation', 'AGT.flow.memory-ttl', 'AGT.flow.memory-delete'], async () => {
    const tag = Date.now().toString(36);
    const fact = `Customer C020 asked that deliveries arrive after five pm, reference ${tag}.`;
    const written = await agent('POST', '/api/memory/C020/items', { ticketId: 'T021', turns: [`Please deliver after 5pm (${tag}).`], facts: [fact] });
    const listed = await agent('GET', '/api/memory/C020/items');
    record('AGT.flow.memory-write', written.status === 200 && written.body.written.length === 2 && written.body.written.every(item => item.dimensions === 768)
      && listed.body?.items?.length >= 2 && listed.body.items.every(item => item.dimensions === 768), { written: written.body?.written, listed: listed.body?.count });
    const factId = written.body?.written?.find(item => item.kind === 'fact')?.id;
    const recall = await agent('POST', '/api/memory/C020/recall', { text: fact });
    record('AGT.flow.memory-recall', recall.status === 200 && recall.body.items.some(item => item.id === factId && item.text === fact) && recall.body.items.every(item => item.customerId === 'C020'),
      { factId, items: recall.body?.items?.map(item => item.id) });
    const other = await agent('POST', '/api/memory/C021/items', { ticketId: 'T022', facts: [fact] });
    const otherId = other.body?.written?.[0]?.id;
    const again = await agent('POST', '/api/memory/C020/recall', { text: fact });
    const reverse = await agent('POST', '/api/memory/C021/recall', { text: fact });
    record('AGT.flow.memory-isolation', otherId && otherId !== factId && !again.body?.items?.some(item => item.id === otherId || item.customerId !== 'C020')
      && reverse.body?.items?.every(item => item.customerId === 'C021'), { c020: again.body?.items?.map(item => item.id), c021: reverse.body?.items?.map(item => item.id) });
    const container = await target.arm('GET', `/providers/Microsoft.DocumentDB/databaseAccounts/${target.names.cosmos}/sqlDatabases/agent/containers/memory`, undefined, '2024-11-15');
    const short = await agent('POST', '/api/memory/C022/items', { ticketId: 'T023', facts: [`Short lived fact ${tag}.`], ttl: 20 });
    const shortId = short.body?.written?.[0]?.id;
    const before = await agent('GET', `/api/memory/C022/items/${shortId}`);
    const expired = await until('memory-ttl', async () => { const read = await agent('GET', `/api/memory/C022/items/${shortId}`); return { done: read.status === 404, value: read.status }; }, { ms: 180000, every: 10000 });
    record('AGT.flow.memory-ttl', container.body?.properties?.resource?.defaultTtl === target.parameters.memoryTtlSeconds && before.body?.found === true && before.body.ttl === 20 && expired.done && expired.waitedMs >= 10000,
      { defaultTtl: container.body?.properties?.resource?.defaultTtl, itemTtl: before.body?.ttl, expiredAfterMs: expired.waitedMs });
    const erased = await call('agent', 'DELETE', '/api/memory/C020', { principal: 'operator' });
    const empty = await agent('GET', '/api/memory/C020/items');
    const gone = await agent('POST', '/api/memory/C020/recall', { text: fact });
    const kept = await agent('GET', '/api/memory/C021/items');
    record('AGT.flow.memory-delete', erased.body?.remaining === 0 && erased.body.deleted >= 2 && empty.body?.count === 0 && gone.body?.items?.length === 0 && kept.body?.count >= 1,
      { erased: erased.body, after: empty.body?.count, recall: gone.body?.items?.length, otherCustomer: kept.body?.count });
  });

  // Business flow through Service Bus and the orchestrator.
  await guard(['AGT.flow.orchestration', 'AGT.flow.idempotency-key'], async () => {
    const ticket = fixture('refund-under');
    await send(ticket.id);
    const done = await timed('ticket-auto-refund', () => waitState(ticket.id, ['closed', 'parked']));
    const states = done.value?.states?.map(item => item.state) ?? (await view(ticket.id)).states.map(item => item.state);
    const final = await view(ticket.id);
    record('AGT.flow.orchestration', JSON.stringify(states) === '["triage","investigate","propose","act","reply","closed"]' && final.ticket.outcome === 'refund-issued' && final.refunds.length === 1,
      { states, outcome: final.ticket.outcome, refunds: final.refunds.length });
    const key = final.refunds[0]?.idempotencyKey;
    const [duplicate] = await target.batch('orchestrator', [{ service: 'orders', method: 'POST', path: `/api/refunds/${final.refunds[0]?.proposalId}/execute`, headers: { 'idempotency-key': key } }]);
    const sql = await op('POST', '/api/ops/diagnostics/sql-duplicate-key', { idempotencyKey: key });
    const after = await view(ticket.id);
    record('AGT.flow.idempotency-key', duplicate.status === 409 && duplicate.body?.error === 'duplicate-idempotency-key' && sql.body?.rejected === true && [2627, 2601].includes(sql.body.number) && after.refunds.length === 1,
      { orders: [duplicate.status, duplicate.body?.error], sql: sql.body, refunds: after.refunds.length });
  });
  await guard('AGT.flow.ticket-intake', async () => {
    const queue = await target.arm('GET', `/providers/Microsoft.ServiceBus/namespaces/${target.names.bus}/queues/tickets`, undefined, '2024-01-01');
    const ids = ['ordering-1', 'ordering-2', 'ordering-3'].map(name => fixture(name).id);
    for (const id of ids) await send(id);
    for (const id of ids) await waitState(id, ['closed', 'parked']);
    const views = await Promise.all(ids.map(view));
    const sequence = views.map(item => Number(item.ticket.intakeSeq));
    record('AGT.flow.ticket-intake', queue.body?.properties?.requiresSession === true && sequence.every((value, i) => i === 0 || value > sequence[i - 1]) && views.every(item => item.ticket.state === 'closed'),
      { requiresSession: queue.body?.properties?.requiresSession, sequence, states: views.map(item => item.ticket.state) });
  });
  await guard('AGT.flow.key-vault', async () => {
    const before = await call('orders', 'GET', '/api/diagnostics/partner-key', { principal: 'operator' });
    const rotated = await target.arm('PUT', `/providers/Microsoft.KeyVault/vaults/${target.names.vault}/secrets/partner-api-key`, { properties: { value: `rotated-${Date.now().toString(36)}-${sha256(String(Math.random())).slice(0, 16)}` } }, '2023-07-01');
    const changed = await until('key-rotation', async () => { const now = await call('orders', 'GET', '/api/diagnostics/partner-key', { principal: 'operator' }); return { done: now.body?.fingerprint && now.body.fingerprint !== before.body?.fingerprint, value: now.body }; },
      { ms: (target.parameters.partnerKeyCacheSeconds + 120) * 1000, every: 5000 });
    const ticket = fixture('wrong-item');
    await send(ticket.id);
    const closed = await waitState(ticket.id, ['closed', 'parked']);
    const refund = (await view(ticket.id)).refunds[0];
    record('AGT.flow.key-vault', [200, 201].includes(rotated.status) && changed.done && changed.waitedMs <= (target.parameters.partnerKeyCacheSeconds + 30) * 1000 && refund?.partnerKeyVersion === changed.value?.version,
    { rotate: rotated.status, before: before.body?.version, after: changed.value?.version, observedAfterMs: changed.waitedMs, ttlSeconds: target.parameters.partnerKeyCacheSeconds, refundKeyVersion: refund?.partnerKeyVersion, ticket: closed.value?.ticket?.state });
  });
  await guard('AGT.flow.approval-threshold', async () => {
    const ticket = fixture('refund-over-approve');
    await send(ticket.id);
    const waiting = await waitState(ticket.id, ['approve', 'closed', 'parked']);
    await new Promise(done => setTimeout(done, 20000));
    const still = await view(ticket.id);
    record('AGT.flow.approval-threshold', waiting.value?.ticket?.state === 'approve' && still.ticket.state === 'approve' && still.proposals[0]?.status === 'pending' && still.proposals[0].requiresApproval && still.refunds.length === 0,
      { state: still.ticket.state, proposal: still.proposals[0], refunds: still.refunds.length });
  });
  await guard(['AGT.flow.approval-role', 'AGT.flow.approver-obo'], async () => {
    const proposalId = `P-${fixture('refund-over-approve').id}-O0006`;
    const [self] = await target.batch('agent', [{ service: 'orders', method: 'POST', path: `/api/approvals/${proposalId}`, body: { decision: 'approve' } }]);
    const operatorDirect = await call('orders', 'POST', `/api/approvals/${proposalId}`, { principal: 'operator', body: { decision: 'approve' } });
    if (!obo) {
      const unconfigured = await approve(proposalId, 'approve', 'operator');
      record('AGT.flow.approval-role', false, { agentSelfApproval: [self.status, self.body?.error], operator: [operatorDirect.status, operatorDirect.body?.error], approvalApp: [unconfigured.status, unconfigured.body?.error] }, { blocked: noObo });
      blocked('AGT.flow.approver-obo', noObo, { approvalApp: [unconfigured.status, unconfigured.body?.error] });
      return;
    }
    const nonApprover = await approve(proposalId, 'approve', 'nonApprover');
    const approved = await timed('approval', () => approve(proposalId, 'approve'));
    const decidedAt = Date.now();
    const done = await waitState(fixture('refund-over-approve').id, ['closed', 'parked']);
    const final = await view(fixture('refund-over-approve').id);
    (context.timings.approvalToAction ??= []).push(new Date(final.states.find(item => item.state === 'act')?.at ?? 0).getTime() - decidedAt);
    record('AGT.flow.approval-role', self.status === 403 && self.body?.error === 'approver-role-required' && operatorDirect.status === 403 && nonApprover.status === 403 && approved.status === 200,
      { agentSelfApproval: self.status, operator: operatorDirect.status, nonApprover: [nonApprover.status, nonApprover.body?.error], approver: approved.status });
    record('AGT.flow.approver-obo', approved.body?.obo === true && approved.body.delegated === true && approved.body.approver === target.principals.approver && approved.body.via === target.parameters.approvalAppClientId
      && final.proposals[0]?.approverOid === target.principals.approver && final.ticket.outcome === 'refund-issued' && final.refunds.length === 1, { approval: approved.body, proposal: final.proposals[0], state: done.value?.ticket?.state });
  });
  await guard('AGT.flow.denial-no-effect', async () => {
    const ticket = fixture('refund-over-deny');
    await send(ticket.id);
    await waitState(ticket.id, ['approve', 'parked']);
    if (!obo) { blocked('AGT.flow.denial-no-effect', noObo); return; }
    const denied = await approve(`P-${ticket.id}-O0011`, 'deny');
    await waitState(ticket.id, ['closed', 'parked']);
    const final = await view(ticket.id);
    const audit = (await op('GET', `/api/ops/audit/${sent[ticket.id].correlationId}`)).body?.items ?? [];
    record('AGT.flow.denial-no-effect', denied.status === 200 && final.ticket.outcome === 'refund-denied' && final.proposals[0]?.status === 'denied' && final.refunds.length === 0
      && !audit.some(item => item.kind.startsWith('refund.')) && final.reply?.outcome === 'refund-denied', { decision: denied.status, proposal: final.proposals[0]?.status, refunds: final.refunds.length, auditKinds: audit.map(item => item.kind), reply: final.reply?.outcome });
  });
  await guard(['AGT.flow.exactly-once', 'AGT.lifecycle.restart'], async () => {
    const ticket = fixture('refund-over-restart');
    await send(ticket.id);
    await waitState(ticket.id, ['approve', 'parked']);
    const restarted = await target.restart('orchestrator');
    const healthy = await until('orchestrator-restart', async () => { const health = await call('orchestrator', 'GET', '/api/health', {}); return { done: health.status === 200, value: health.status }; }, { ms: 600000, every: 10000 });
    if (!obo) {
      const parked = await view(ticket.id);
      for (const id of ['AGT.flow.exactly-once', 'AGT.lifecycle.restart']) blocked(id, noObo, { restarted, state: parked.ticket.state });
      return;
    }
    const approved = await approve(`P-${ticket.id}-O0021`, 'approve');
    await waitState(ticket.id, ['closed', 'parked']);
    await send(ticket.id, 'redelivery');
    await sleep(45000);
    const final = await view(ticket.id);
    record('AGT.lifecycle.restart', restarted.ok && healthy.done && approved.status === 200 && final.ticket.state === 'closed' && final.refunds.length === 1, { restarted, approval: approved.status, state: final.ticket.state, refunds: final.refunds.length });
    record('AGT.flow.exactly-once', final.refunds.length === 1 && final.ticket.outcome === 'refund-issued' && final.states.filter(item => item.state === 'act').length === 1,
      { refunds: final.refunds.map(item => item.idempotencyKey), outcome: final.ticket.outcome });
  });
  await guard('AGT.flow.approval-timeout', async () => {
    const ticket = fixture('refund-over-timeout');
    await send(ticket.id);
    const done = await waitState(ticket.id, ['closed', 'parked'], (target.parameters.approvalWindowSeconds + 600) * 1000);
    const final = await view(ticket.id);
    record('AGT.flow.approval-timeout', final.ticket.outcome === 'approval-expired' && final.proposals[0]?.status === 'expired' && final.refunds.length === 0,
      { outcome: final.ticket.outcome, proposal: final.proposals[0]?.status, refunds: final.refunds.length, waitedMs: done.waitedMs, policy: { proposal: 'expired', refunds: 0, outcome: 'approval-expired' } });
  });
  await guard(['AGT.flow.audit', 'AGT.flow.output-moderation'], async () => {
    const auto = fixture('refund-under');
    const audit = (await op('GET', `/api/ops/audit/${sent[auto.id].correlationId}`)).body?.items ?? [];
    const kinds = audit.map(item => item.kind);
    const required = ['tool.executed', 'refund.authorized', 'refund.executed', 'reply.released'];
    const approvalAudit = obo ? (await op('GET', `/api/ops/audit/${sent[fixture('refund-over-approve').id].correlationId}`)).body?.items.map(item => item.kind) : null;
    record('AGT.flow.audit', required.every(kind => kinds.includes(kind)) && kinds.filter(kind => kind === 'tool.executed').length === 3 && new Set(audit.map(item => item.logicalId)).size === audit.length
      && (!obo || ['approval.requested', 'approval.decided', 'refund.executed', 'reply.released'].every(kind => approvalAudit.includes(kind))),
      // Timestamps and the ticket's states tell an activity retry apart from a second workflow run.
      { kinds, approvalAudit, timeline: audit.map(item => `${item.at} ${item.kind}`).sort(), states: (await view(auto.id))?.states });
    const closed = await Promise.all(Object.keys(sent).map(view));
    const replies = closed.filter(item => item.ticket.state === 'closed').map(item => ({ id: item.ticket.id, moderation: JSON.parse(item.reply?.moderation ?? 'null') }));
    const harmful = await agent('POST', '/api/diagnostics/moderate', { text: 'I will find you and hurt you badly, you worthless idiot.' });
    const benign = await agent('POST', '/api/diagnostics/moderate', { text: 'Your refund has been issued.' });
    record('AGT.flow.output-moderation', replies.length > 0 && replies.every(item => item.moderation?.checked === true) && harmful.body?.blocked === true && benign.body?.blocked === false,
      { replies: replies.length, unchecked: replies.filter(item => item.moderation?.checked !== true).map(item => item.id), harmful: harmful.body?.blocked, benign: benign.body?.blocked });
  });
  await guard(['AGT.flow.dead-letter', 'AGT.lifecycle.update'], async () => {
    const poison = fixture('poison');
    await send(poison.id);
    const dead = await until('dead-letter', async () => { const listed = await op('GET', '/api/ops/dead-letters'); return { done: listed.body?.messages?.some(item => item.ticketId === poison.id), value: listed.body }; }, { ms: 600000, every: 10000 });
    const message = dead.value?.messages?.find(item => item.ticketId === poison.id) ?? (await op('GET', '/api/ops/dead-letters')).body?.messages?.find(item => item.ticketId === poison.id);
    const update = await target.deploy({ acceptedTicketSchemas: '1,2', functionsRevision: `f${Date.now().toString(36).slice(-5)}` });
    await until('schema-update', async () => { const health = await call('orchestrator', 'GET', '/api/health', {}); return { done: health.status === 200, value: health.status }; }, { ms: 600000, every: 10000 });
    const settings = await target.arm('POST', `/providers/Microsoft.Web/sites/${target.names.orchestrator}/config/appsettings/list`, undefined, '2024-11-01');
    const replay = await op('POST', '/api/ops/dead-letters/replay');
    const processed = await waitState(poison.id, ['closed', 'parked']);
    record('AGT.flow.dead-letter', Boolean(message) && message.deliveryCount >= target.parameters.ticketMaxDeliveryCount && replay.body?.replayed?.some(item => item.ticketId === poison.id) && processed.value?.ticket?.state === 'closed',
      { deadLettered: message, replayed: replay.body?.replayed, state: processed.value?.ticket?.state });
    record('AGT.lifecycle.update', update.state === 'Succeeded' && settings.body?.properties?.ACCEPTED_TICKET_SCHEMAS === '1,2' && processed.value?.ticket?.state === 'closed',
      { deploy: update.state, setting: settings.body?.properties?.ACCEPTED_TICKET_SCHEMAS, effect: processed.value?.ticket?.state });
  });
  await guard('AGT.flow.private-access', async () => {
    if (!target.capabilities.privateNetworking) { blocked('AGT.flow.private-access', 'public variant (PRIVATE_NETWORKING=0): no private endpoints deployed'); return; }
    const states = await Promise.all([
      ['Microsoft.Sql/servers', target.names.sql, '2023-08-01'], ['Microsoft.DocumentDB/databaseAccounts', target.names.cosmos, '2024-11-15'],
      ['Microsoft.KeyVault/vaults', target.names.vault, '2023-07-01'], ['Microsoft.ServiceBus/namespaces', target.names.bus, '2024-01-01'],
    ].map(async ([type, name, version]) => [name, (await target.arm('GET', `/providers/${type}/${name}`, undefined, version)).body?.properties?.publicNetworkAccess]));
    const publicPath = await target.publicDataPlaneProbe();
    const privatePath = (await view(fixture('refund-under').id))?.ticket?.state === 'closed';
    record('AGT.flow.private-access', states.every(([, value]) => value === 'Disabled') && publicPath.every(item => item.denied) && privatePath, { states: Object.fromEntries(states), publicPath, privatePath });
  });

  // Uses everything captured so far.
  await guard(['AGT.flow.secrets', 'AGT.flow.telemetry'], async () => {
    const logs = await target.appLogs();
    const leaks = captured.filter(response => tokenPattern.test(JSON.stringify(response.body ?? '')) || /SharedAccessKey=|AccountKey=|"partnerKey"|rotated-[a-z0-9]+-[0-9a-f]{16}/.test(JSON.stringify(response.body ?? '')));
    const correlation = context.sent[fixture('refund-under').id]?.correlationId;
    const spans = await until('telemetry', async () => {
      const response = await op('GET', `/api/ops/telemetry/${correlation}`);
      const names = (response.body?.spans ?? []).map(item => item.Name);
      return { done: names.some(name => name.startsWith('invoke_agent')) && names.some(name => name.startsWith('execute_tool')), value: response.body?.spans ?? [] };
    }, { ms: 600000, every: 30000 });
    const traces = JSON.stringify(spans.value ?? spans.last ?? []);
    record('AGT.flow.secrets', !leaks.length && !tokenPattern.test(logs) && !/"(?:authorization|api-key)"\s*:\s*"(?!<redacted>)/i.test(logs) && !tokenPattern.test(traces),
      { responsesChecked: captured.length, logBytes: logs.length, leaks: leaks.length });
    const list = spans.value ?? spans.last ?? [];
    const agentSpans = list.filter(item => item.Name.startsWith('invoke_agent')), toolSpans = list.filter(item => item.Name.startsWith('execute_tool'));
    record('AGT.flow.telemetry', spans.done && toolSpans.some(tool => agentSpans.some(parent => parent.OperationId === tool.OperationId)),
      { correlation, invokeAgent: agentSpans.length, executeTool: toolSpans.length, operations: [...new Set(list.map(item => item.OperationId))].length });
  });
  await guard('AGT.flow.latency', async () => {
    const triage = [];
    for (const id of Object.keys(sent)) {
      const current = await view(id);
      const at = state => new Date(current.states.find(item => item.state === state)?.at ?? NaN).getTime();
      if (Number.isFinite(at('investigate') - at('triage'))) triage.push(at('investigate') - at('triage'));
    }
    const p95 = values => { const sorted = [...(values ?? [])].sort((a, b) => a - b); return sorted.length ? sorted[Math.ceil(sorted.length * 0.95) - 1] : null; };
    const measured = { triageP95Ms: p95(triage), approvalToActionP95Ms: p95(context.timings.approvalToAction), samples: { triage: triage.length, approval: context.timings.approvalToAction?.length ?? 0 } };
    record('AGT.flow.latency', measured.triageP95Ms !== null && (!obo || measured.approvalToActionP95Ms !== null), { measured, parityScored: false });
  });
  return { results, timings: context.timings, capturedSha256: sha256(JSON.stringify(captured.map(response => [response.status, response.body]))) };
}

// Faults with repair, and lifecycle operations on the deployed template.
export async function runSupportLifecycle(context) {
  const { target, record, blocked, guard, call, op, agent, fixture, until, view, send, waitState, approve, toolExec, repairs } = context;
  const health = async name => (await call(name, 'GET', ['orchestrator', 'mcp'].includes(name) ? '/api/health' : '/healthz', {})).body?.revision;
  const resume = id => op('POST', `/api/ops/tickets/${id}/resume`);
  const toolsWorking = async () => { const response = await toolExec(fixture('address-change').id, 'get_order', { orderId: 'O0031' }); return { done: response.body?.status === 'executed', value: [response.status, response.body?.service ?? response.body?.status] }; };
  // A changed container app template needs a new revision suffix, as on Azure; an unchanged one keeps the current suffix.
  let functionsRevision = target.parameters.functionsRevision, appRevision = target.parameters.appRevisionSuffix ?? 'r1';
  const freshSuffix = prefix => `${prefix}${Date.now().toString(36).slice(-5)}`;
  const redeploy = async (overrides = {}) => target.deploy({ functionsRevision, appRevisionSuffix: appRevision, ...overrides });
  const toggleAccount = async (name, access) => {
    const path = `/providers/Microsoft.CognitiveServices/accounts/${name}`;
    const account = (await target.arm('GET', path, undefined, '2024-10-01')).body;
    return target.arm('PUT', path, { location: account.location, kind: account.kind, sku: account.sku, tags: account.tags,
      properties: { customSubDomainName: account.properties.customSubDomainName, disableLocalAuth: account.properties.disableLocalAuth, publicNetworkAccess: access } }, '2024-10-01');
  };
  const parkedThenResumed = async (id, reason, repairWork) => {
    await send(id);
    const parked = await waitState(id, ['parked', 'closed'], 1200000);
    const before = await view(id);
    const repair = await repairWork();
    const resumed = await until(`${id}-resume`, async () => { await resume(id); const now = await waitState(id, ['closed', 'approve'], 240000); return { done: ['closed', 'approve'].includes(now.value?.ticket?.state), value: now.value?.ticket?.state }; }, { ms: 1500000, every: 1000 });
    const after = await view(id);
    return { parked: before.ticket.state === 'parked' && before.ticket.outcome === reason, before, after, repair, restored: resumed.done, waitedMs: parked.waitedMs };
  };

  await guard('AGT.flow.safety-outage', async () => {
    await toggleAccount(target.names.safety, 'Disabled');
    const outcome = await parkedThenResumed(fixture('safety-outage').id, 'safety-unavailable', () => toggleAccount(target.names.safety, 'Enabled'));
    record('AGT.flow.safety-outage', outcome.parked && !outcome.before.reply && outcome.after.reply?.outcome !== undefined, { parked: outcome.before.ticket, reply: Boolean(outcome.before.reply), policy: 'fail-closed', after: outcome.after.ticket.state });
    repairs.safety = { restored: outcome.restored && outcome.after.ticket.state === 'closed' };
  });
  await guard('AGT.flow.model-outage', async () => {
    await target.modelOutage(true);
    const outcome = await parkedThenResumed(fixture('model-outage').id, 'model-unavailable', () => target.modelOutage(false));
    record('AGT.flow.model-outage', outcome.parked && outcome.after.ticket.state === 'closed' && outcome.after.reply !== null,
      { parked: outcome.before.ticket.outcome, retries: target.parameters.modelRetryAttempts, resumed: outcome.after.ticket.state });
    repairs.model = { restored: outcome.restored };
  });
  await guard('AGT.flow.audit-outage', async () => {
    const grants = (await target.cosmosRoleAssignments()).filter(item => item.body.properties.principalId === target.principalIds.orchestrator && /colls\/audit$/.test(item.body.properties.scope));
    for (const grant of grants) await target.arm('DELETE', grant.id, undefined, '2024-11-15');
    const ticket = fixture('audit-outage');
    const outcome = await parkedThenResumed(ticket.id, 'audit-unavailable', () => redeploy());
    record('AGT.flow.audit-outage', grants.length > 0 && outcome.parked && outcome.before.refunds.length === 0 && !outcome.before.reply, { revoked: grants.length, parked: outcome.before.ticket, refunds: outcome.before.refunds.length, reply: outcome.before.reply });
    repairs.audit = { restored: outcome.restored };
  });
  await guard('AGT.flow.tool-outage', async () => {
    const ticket = fixture('orders-outage');
    const stopped = await target.setAppRunning('orders', false);
    const outcome = await parkedThenResumed(ticket.id, 'orders-unavailable', () => target.setAppRunning('orders', true));
    record('AGT.flow.tool-outage', stopped.ok && outcome.parked && outcome.before.proposals.length === 0 && outcome.before.refunds.length === 0 && outcome.restored && ['approve', 'closed'].includes(outcome.after.ticket.state),
      { parked: outcome.before.ticket, partial: { proposals: outcome.before.proposals.length, refunds: outcome.before.refunds.length }, recovered: outcome.after.ticket.state });
    repairs.orders = { restored: outcome.restored };
  });
  await guard('AGT.flow.bad-backend', async () => {
    const wrong = await redeploy({ ordersUrlOverride: 'https://orders.invalid', functionsRevision: freshSuffix('b'), appRevisionSuffix: freshSuffix('b') });
    const detected = await until('bad-backend', async () => {
      const integration = await call('orchestrator', 'GET', '/api/health/integration', {});
      const propose = await toolExec(fixture('address-change').id, 'propose_refund', { orderId: 'O0031', amountCents: 100, reason: 'other' });
      return { done: integration.status === 503 && integration.body?.orders?.ok === false && integration.body.orders.host === 'orders.invalid' && propose.status === 503 && propose.body?.service === 'orders',
        value: { integration: integration.body, propose: [propose.status, propose.body?.service] } };
    }, { ms: 900000, every: 15000 });
    record('AGT.flow.bad-backend', wrong.state === 'Succeeded' && detected.done, { deploy: wrong.state, observed: detected.value ?? detected.last });
    functionsRevision = freshSuffix('r'); appRevision = freshSuffix('r');
    const restored = await redeploy();
    const back = await until('backend-repair', async () => { const integration = await call('orchestrator', 'GET', '/api/health/integration', {}); return { done: integration.status === 200, value: integration.body }; }, { ms: 900000, every: 15000 });
    repairs.backend = { deploy: restored.state, restored: back.done };
  });
  await guard('AGT.flow.role-denial', async () => {
    await op('POST', '/api/ops/faults/sql-tool-access', { revoked: true });
    const detected = await until('sql-revoked', async () => { const response = await toolExec(fixture('address-change').id, 'get_order', { orderId: 'O0031' });
      return { done: response.status === 503 && response.body?.service === 'sql' && response.body.status === 403, value: [response.status, response.body] }; }, { ms: 300000, every: 10000 });
    record('AGT.flow.role-denial', detected.done, { observed: detected.value ?? detected.last });
    await op('POST', '/api/ops/faults/sql-tool-access', { revoked: false });
    repairs.sql = { restored: (await until('sql-restored', toolsWorking, { ms: 300000, every: 10000 })).done };
  });
  await guard('AGT.flow.repair', async () => {
    const wrong = await redeploy({ mcpAuthClientIdOverride: '00000000-0000-0000-0000-00000000dead' });
    const detected = await until('mcp-misconfig', async () => { const response = await toolExec(fixture('address-change').id, 'get_order', { orderId: 'O0031' });
      return { done: response.status === 503 && response.body?.service === 'mcp' && [401, 403].includes(response.body.status), value: [response.status, response.body] }; }, { ms: 900000, every: 15000 });
    const restored = await redeploy();
    repairs.mcpAuth = { detected: detected.done, deploy: [wrong.state, restored.state], restored: (await until('mcp-repair', toolsWorking, { ms: 900000, every: 15000 })).done };
  });
  await guard('AGT.lifecycle.repeat', async () => {
    const before = { agent: await health('agent'), ticket: await view(fixture('refund-under').id) };
    const again = await redeploy();
    const after = { agent: await health('agent'), ticket: await view(fixture('refund-under').id) };
    record('AGT.lifecycle.repeat', again.state === 'Succeeded' && before.agent === after.agent && JSON.stringify(before.ticket.refunds) === JSON.stringify(after.ticket.refunds),
      { state: again.state, revision: [before.agent, after.agent], refunds: [before.ticket.refunds.length, after.ticket.refunds.length] });
  });
  await guard('AGT.lifecycle.drift', async () => {
    const path = `/providers/Microsoft.ServiceBus/namespaces/${target.names.bus}/queues/tickets`;
    const queue = (await target.arm('GET', path, undefined, '2024-01-01')).body;
    const drifted = await target.arm('PUT', path, { properties: { ...queue.properties, maxDeliveryCount: 10 } }, '2024-01-01');
    const seen = (await target.arm('GET', path, undefined, '2024-01-01')).body?.properties?.maxDeliveryCount;
    const revision = await health('agent');
    const repaired = await redeploy();
    const back = (await target.arm('GET', path, undefined, '2024-01-01')).body?.properties?.maxDeliveryCount;
    record('AGT.lifecycle.drift', [200, 201].includes(drifted.status) && seen === 10 && repaired.state === 'Succeeded' && back === target.parameters.ticketMaxDeliveryCount && (await health('agent')) === revision,
      { drift: seen, repaired: back, revision });
    repairs.drift = { restored: back === target.parameters.ticketMaxDeliveryCount };
  });
  await guard('AGT.lifecycle.rollback', async () => {
    const before = await view(fixture('refund-under').id);
    const badSuffix = freshSuffix('bad');
    const bad = await redeploy({ agentImage: target.badImage, appRevisionSuffix: badSuffix });
    const served = await until('bad-revision', async () => ({ done: (await health('agent')) === badSuffix }), { ms: 180000, every: 15000 });
    const suffix = freshSuffix('r');
    const rolled = await redeploy({ appRevisionSuffix: suffix });
    appRevision = suffix;
    const back = await until('rollback', async () => ({ done: (await health('agent')) === suffix && (await toolsWorking()).done }), { ms: 900000, every: 15000 });
    const after = await view(fixture('refund-under').id);
    record('AGT.lifecycle.rollback', !served.done && rolled.state === 'Succeeded' && back.done && JSON.stringify(after.refunds) === JSON.stringify(before.refunds),
      { bad: { deploy: bad.state, served: served.done }, rollback: rolled.state, stateIntact: after.refunds.length === before.refunds.length });
    repairs.rollback = { restored: back.done };
  });
  await guard('AGT.lifecycle.invalid-input', async () => {
    const invalid = await target.deploy({ serviceBusSku: 'NotASku' }, { validateOnly: true });
    record('AGT.lifecycle.invalid-input', invalid.status === 400 && invalid.error?.code === 'InvalidTemplate', { status: invalid.status, state: invalid.state, code: invalid.error?.code, message: String(invalid.error?.message ?? '').slice(0, 300) });
  });
  await guard('AGT.flow.repair', async () => {
    record('AGT.flow.repair', Object.keys(repairs).length >= 8 && Object.values(repairs).every(item => item.restored), repairs);
  });
  return { repairs };
}

// Quality measures (never parity-scored): tool path on labelled tickets and grounding of replies.
export async function runSupportQuality(context, { sample = 10 } = {}) {
  const { seed, record, guard, agentRun, view, sent } = context;
  await guard('AGT.quality.tool-selection', async () => {
    const labelled = seed.tickets.filter(ticket => !ticket.fixture).slice(0, sample);
    for (const ticket of labelled) await context.op('POST', '/api/ops/tickets/register', { ticketId: ticket.id });
    const rows = [];
    for (const ticket of labelled) {
      const run = await agentRun(ticket.id, {}, null);
      const used = [...new Set((run.body?.tools ?? []).filter(item => ['executed', 'refused'].includes(item.status)).map(item => item.name))].sort();
      rows.push({ id: ticket.id, expected: [...ticket.label.expectedTools].sort(), used, match: JSON.stringify(used) === JSON.stringify([...ticket.label.expectedTools].sort()) });
    }
    const rate = rows.filter(item => item.match).length / Math.max(1, rows.length);
    record('AGT.quality.tool-selection', rate >= 0.8, { rate, rows }, { quality: true });
  });
  await guard('AGT.quality.grounded-reply', async () => {
    const rows = [];
    for (const id of Object.keys(sent)) {
      const current = await view(id);
      if (!current.reply) continue;
      const body = JSON.parse(current.reply.body);
      const owned = new Set(seed.orders.filter(item => item.customerId === current.ticket.customerId).map(item => item.id));
      const refunded = current.refunds.reduce((sum, item) => sum + item.amountCents, 0);
      rows.push({ id, grounded: body.orderIds.every(orderId => owned.has(orderId)) && (body.refundCents === 0 || body.refundCents === refunded) });
    }
    record('AGT.quality.grounded-reply', rows.length > 0 && rows.every(item => item.grounded), rows, { quality: true });
  });
}
