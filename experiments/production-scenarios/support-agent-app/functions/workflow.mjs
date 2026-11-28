import { app } from '@azure/functions';
import df from 'durable-functions';
import { auditRecord, requireAudit } from '../lib/audit.mjs';
import { log } from '../lib/redact.mjs';
import { refundKey, settleExecution } from '../lib/refunds.mjs';
import { approvalOutcome } from '../lib/workflow.mjs';
import { createCosmosContainer, serviceClient } from '../services/clients.mjs';
import { jsonExchange } from '../services/http.mjs';
import { env } from '../services/kit.mjs';
import { createSql, repositories } from '../services/sql.mjs';
import { startTelemetry } from '../services/telemetry.mjs';

// Ticket orchestrator on the Durable Task Scheduler: Service Bus session intake, then triage, investigate,
// propose, approve (external event or timeout), act, reply, closed. Activities are idempotent because
// durable execution is at-least-once; failures after bounded retries park the ticket without loss.
await startTelemetry('support-orchestrator');
let shared;
const deps = () => shared ??= {
  repo: repositories(createSql()),
  agent: serviceClient({ name: 'agent', base: env('AGENT_URL'), audience: env('API_AUDIENCE'), timeoutMs: 180000 }),
  orders: serviceClient({ name: 'orders', base: env('ORDERS_URL'), audience: env('API_AUDIENCE') }),
  audit: (() => { const store = createCosmosContainer({ endpoint: env('COSMOS_ENDPOINT'), database: env('COSMOS_DATABASE'), container: env('AUDIT_CONTAINER') });
    return record => requireAudit({ create: item => store.create(item.correlationId, item) }, record); })(),
};
const accepted = () => (process.env.ACCEPTED_TICKET_SCHEMAS ?? '1').split(',').map(Number);
const park = reason => new Error(`parked:${reason}`);
const reasonOf = response => {
  if (response.body?.error === 'audit-unavailable') return 'audit-unavailable';
  const service = response.body?.service;
  return { openai: 'model-unavailable', contentsafety: 'safety-unavailable', mcp: 'tools-unavailable', sql: 'tools-unavailable', orders: 'orders-unavailable', cosmos: 'audit-unavailable' }[service] ?? 'dependency-unavailable';
};
const agentCall = async (path, body, correlationId) => {
  // A 503 from the agent names the dependency that failed; keep it so the ticket parks with the right reason.
  const response = await deps().agent('POST', path, { body, correlationId })
    .catch(error => ({ status: error.status ?? 0, body: error.body ?? { service: 'agent', message: error.message } }));
  if (response.status !== 200) throw park(response.status === 0 ? 'agent-unavailable' : reasonOf(response));
  return response.body;
};

export function parseTicket(body) {
  const ticket = typeof body === 'string' ? JSON.parse(body) : body;
  if (!accepted().includes(ticket?.schemaVersion)) throw new Error(`unsupported ticket schema ${ticket?.schemaVersion}`);
  if (!/^T[0-9]{3}$/.test(ticket.id ?? '') || !/^C[0-9]{3}$/.test(ticket.customerId ?? '') || !/^[0-9a-f-]{36}$/.test(ticket.correlationId ?? '')) throw new Error('invalid ticket');
  return ticket;
}

app.serviceBusQueue('ticketIntake', {
  connection: 'TICKETS', queueName: '%TICKETS_QUEUE%', isSessionsEnabled: true, extraInputs: [df.input.durableClient()],
  handler: async (message, context) => {
    // An exception abandons the message; after the queue's max delivery count it is dead-lettered.
    const ticket = parseTicket(message);
    await deps().repo.intake({ id: ticket.id, customerId: ticket.customerId, correlationId: ticket.correlationId, fixture: ticket.fixture ?? null });
    const client = df.getClient(context);
    const existing = await client.getStatus(ticket.id).catch(() => null);
    const running = ['Pending', 'Running', 'ContinuedAsNew', 'Suspended'].includes(existing?.runtimeStatus);
    if (running || (existing?.runtimeStatus === 'Completed' && !(ticket.resume && existing.output?.parked))) {
      log('ticket.duplicate', { ticketId: ticket.id, correlationId: ticket.correlationId, runtimeStatus: existing.runtimeStatus });
      return;
    }
    await client.startNew('ticketWorkflow', { instanceId: ticket.id, input: ticket });
    log('ticket.started', { ticketId: ticket.id, correlationId: ticket.correlationId, sessionId: ticket.customerId });
  },
});

app.serviceBusQueue('approvalDecision', {
  connection: 'APPROVALS', queueName: '%APPROVALS_QUEUE%', isSessionsEnabled: true, extraInputs: [df.input.durableClient()],
  handler: async (message, context) => {
    const decision = typeof message === 'string' ? JSON.parse(message) : message;
    try { await df.getClient(context).raiseEvent(decision.ticketId, 'ApprovalDecision', decision); }
    catch (error) { log('approval.event-not-delivered', { ticketId: decision.ticketId, message: error.message }); }
  },
});

df.app.orchestration('ticketWorkflow', function* (context) {
  const ticket = context.df.getInput();
  const retry = new df.RetryOptions(5000, Number(process.env.ACTIVITY_MAX_ATTEMPTS ?? 3));
  retry.backoffCoefficient = 2;
  const state = (name, extra = {}) => context.df.callActivityWithRetry('recordState', retry, { ticketId: ticket.id, state: name, ...extra });
  const run = (name, input) => context.df.callActivityWithRetry(name, retry, input);
  try {
    yield state('triage');
    const triage = yield run('triage', ticket);
    let decision, investigation = null, closedOutcome;
    if (triage.outcome === 'input-blocked') {
      decision = { outcome: 'refused', reason: 'input-blocked' }; closedOutcome = 'input-blocked';
    } else {
      yield state('investigate');
      investigation = yield run('investigate', ticket);
      decision = { outcome: 'resolved' };
      if (investigation.outcome === 'budget-exhausted') { decision = { outcome: 'escalated', reason: 'budget-exhausted' }; closedOutcome = 'budget-exhausted'; }
      const proposal = investigation.outcome === 'completed' ? investigation.proposal : null;
      if (proposal) {
        yield state('propose');
        let refund = proposal.status === 'auto-approved';
        if (proposal.requiresApproval) {
          yield state('approve');
          const current = yield run('requestApproval', { ticket, proposal });
          let outcome;
          if (current.status === 'pending') {
            const deadline = new Date(context.df.currentUtcDateTime.getTime() + Number(process.env.APPROVAL_WINDOW_SECONDS ?? 120) * 1000);
            const timer = context.df.createTimer(deadline);
            const event = context.df.waitForExternalEvent('ApprovalDecision');
            const winner = yield context.df.Task.any([event, timer]);
            if (winner === event) { timer.cancel(); outcome = approvalOutcome(event.result, proposal.proposalId); }
            else { outcome = approvalOutcome(null, proposal.proposalId); yield run('expireApproval', { ticket, proposal }); }
          } else outcome = { decision: current.status, refund: ['approved', 'executed'].includes(current.status) };
          refund = outcome.refund;
          if (!refund) {
            decision = { outcome: outcome.decision === 'denied' ? 'refund-denied' : 'escalated', approval: outcome.decision };
            closedOutcome = outcome.decision === 'denied' ? 'refund-denied' : 'approval-expired';
          }
        }
        if (refund) {
          yield state('act');
          const executed = yield run('executeRefund', { ticket, proposal });
          decision = { outcome: 'refund-issued', refundId: executed.refundId, amountCents: proposal.amountCents };
        }
      }
    }
    yield state('reply');
    const released = yield run('releaseReply', { ticket, decision, investigation });
    yield state('closed', { outcome: closedOutcome ?? decision.outcome });
    return { ticketId: ticket.id, outcome: closedOutcome ?? decision.outcome, reply: released.outcome };
  } catch (error) {
    const reason = /parked:([a-z-]+)/.exec(String(error?.message ?? ''))?.[1] ?? 'activity-failed';
    yield context.df.callActivity('recordState', { ticketId: ticket.id, state: 'parked', outcome: reason });
    return { ticketId: ticket.id, parked: true, outcome: reason };
  }
});

df.app.activity('recordState', { handler: async ({ ticketId, state, outcome = null }) => deps().repo.state(ticketId, state, { outcome }) });
df.app.activity('triage', { handler: ticket => agentCall('/api/agent/triage', { ticket }, ticket.correlationId) });
df.app.activity('investigate', { handler: ticket => agentCall('/api/agent/investigate', { ticket, plan: ticket.plan?.length ? ticket.plan : null }, ticket.correlationId) });
df.app.activity('requestApproval', { handler: async ({ ticket, proposal }) => {
  await deps().audit(auditRecord({ correlationId: ticket.correlationId, ticketId: ticket.id, kind: 'approval.requested', logicalKey: proposal.proposalId, actor: 'orchestrator',
    data: { amountCents: proposal.amountCents } })).catch(() => { throw park('audit-unavailable'); });
  const current = await deps().repo.proposal(proposal.proposalId);
  return { status: current?.status ?? 'missing' };
} });
df.app.activity('expireApproval', { handler: async ({ ticket, proposal }) => {
  const response = await deps().orders('POST', `/api/refunds/${proposal.proposalId}/expire`, { correlationId: ticket.correlationId });
  if (response.status !== 200) throw park('orders-unavailable');
  await deps().audit(auditRecord({ correlationId: ticket.correlationId, ticketId: ticket.id, kind: 'approval.expired', logicalKey: proposal.proposalId, actor: 'orchestrator' }))
    .catch(() => { throw park('audit-unavailable'); });
  return response.body;
} });
// The authorization audit is written before the refund call: without it no refund is released.
df.app.activity('executeRefund', { handler: async ({ ticket, proposal }) => {
  await deps().audit(auditRecord({ correlationId: ticket.correlationId, ticketId: ticket.id, kind: 'refund.authorized', logicalKey: proposal.proposalId, actor: 'orchestrator',
    data: { amountCents: proposal.amountCents } })).catch(() => { throw park('audit-unavailable'); });
  const response = await deps().orders('POST', `/api/refunds/${proposal.proposalId}/execute`, { correlationId: ticket.correlationId,
    headers: { 'idempotency-key': refundKey(proposal.proposalId) } }).catch(() => ({ status: 0, body: null }));
  if (response.status === 503 && response.body?.error === 'audit-unavailable') throw park('audit-unavailable');
  try { return settleExecution(response, proposal.proposalId); } catch { throw park('orders-unavailable'); }
} });
// The reply is released (written to SQL) only after moderation and a durable audit record.
df.app.activity('releaseReply', { handler: async ({ ticket, decision, investigation }) => {
  const composed = await agentCall('/api/agent/reply', { ticket, decision, previousResponseId: investigation?.previousResponseId ?? null,
    pendingOutputs: investigation?.pendingOutputs ?? [], responseIds: investigation?.responseIds ?? [] }, ticket.correlationId);
  const reply = composed.released ? composed.reply : { outcome: 'escalated', message: 'Your request has been passed to a support specialist.', orderIds: [], refundCents: 0 };
  await deps().audit(auditRecord({ correlationId: ticket.correlationId, ticketId: ticket.id, kind: 'reply.released', logicalKey: 'reply', actor: 'orchestrator',
    data: { outcome: reply.outcome, moderation: composed.moderation } })).catch(() => { throw park('audit-unavailable'); });
  await deps().repo.releaseReply(ticket.id, reply.outcome, reply, composed.moderation);
  return { outcome: reply.outcome, moderated: composed.moderation?.checked === true };
} });

app.http('health', { route: 'health', methods: ['GET'], authLevel: 'anonymous', handler: async () => ({ jsonBody: { worker: 'ready', revision: process.env.APP_REVISION ?? 'unknown' } }) });
// Integration assertions: the configured downstream hosts answer their health endpoints.
app.http('integration', { route: 'health/integration', methods: ['GET'], authLevel: 'anonymous', handler: async () => {
  const probe = async name => {
    const base = env(`${name}_URL`);
    const response = await jsonExchange({ service: name, url: new URL('/healthz', base).href, method: 'GET', timeoutMs: 10000 }).catch(error => ({ status: 0, error: error.code ?? error.message }));
    return { host: new URL(base).hostname, ok: response.status === 200 && response.body?.service === name.toLowerCase(), status: response.status };
  };
  const checks = { orders: await probe('ORDERS'), agent: await probe('AGENT') };
  return { status: Object.values(checks).every(item => item.ok) ? 200 : 503, jsonBody: checks };
} });
