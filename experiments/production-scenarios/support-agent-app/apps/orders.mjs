import { createHash, createHmac } from 'node:crypto';
import { ServiceBusClient } from '@azure/service-bus';
import { auditRecord, requireAudit } from '../lib/audit.mjs';
import { executeRefund, requiresApproval } from '../lib/refunds.mjs';
import { validate } from '../lib/schema.mjs';
import { toolRegistry } from '../lib/tools.mjs';
import { decideApproval } from '../lib/workflow.mjs';
import { authorize } from '../services/auth.mjs';
import { createCosmosContainer, createSecretCache, credential } from '../services/clients.mjs';
import { env, HttpError } from '../services/kit.mjs';
import { createSql, repositories } from '../services/sql.mjs';

// Orders service: system of record for customers, orders and refunds (Azure SQL). Refund execution signs the
// partner request with a key read from Key Vault. Approvals are accepted only from delegated approver tokens
// obtained by the approval app (on-behalf-of); workload identities, including the agent, cannot approve.
export function ordersRoutes() {
  const callers = JSON.parse(env('CALLER_MAP'));
  const approvers = JSON.parse(process.env.APPROVER_MAP ?? '{}');
  const approvalAppId = (process.env.APPROVAL_APP_CLIENT_ID ?? '').toLowerCase();
  const threshold = Number(env('APPROVAL_THRESHOLD_CENTS'));
  const repo = repositories(createSql());
  const partnerKey = createSecretCache({ vaultUri: env('KEY_VAULT_URI'), name: env('PARTNER_KEY_SECRET'), ttlMs: Number(process.env.PARTNER_KEY_CACHE_SECONDS ?? 60) * 1000 });
  const auditStore = createCosmosContainer({ endpoint: env('COSMOS_ENDPOINT'), database: env('COSMOS_DATABASE'), container: env('AUDIT_CONTAINER') });
  const audit = record => requireAudit({ create: item => auditStore.create(item.correlationId, item) }, record);
  const bus = new ServiceBusClient(env('SERVICE_BUS_NAMESPACE'), credential);
  const decisions = bus.createSender(env('APPROVALS_QUEUE'));
  const allow = (caller, roles) => authorize(caller, callers, roles);
  const sign = async payload => {
    const key = await partnerKey.get();
    return { keyVersion: key.version, signature: createHmac('sha256', key.value).update(JSON.stringify(payload)).digest('hex') };
  };
  const found = value => { if (!value) throw new HttpError(404, { error: 'not-found' }); return value; };

  return [
    ['GET', /^\/api\/customers\/(?<id>C[0-9]{3})$/, async ({ caller, params }) => { allow(caller, ['tool', 'operator']); return found(await repo.customer(params.id)); }],
    ['GET', /^\/api\/customers\/(?<id>C[0-9]{3})\/refunds$/, async ({ caller, params }) => { allow(caller, ['tool', 'operator']); return { customerId: params.id, refunds: await repo.refundsFor(params.id) }; }],
    ['GET', /^\/api\/orders\/(?<id>O[0-9]{4})$/, async ({ caller, params }) => { allow(caller, ['tool', 'operator']); return found(await repo.order(params.id)); }],
    ['POST', /^\/api\/refunds\/proposals$/, async ({ caller, body }) => {
      allow(caller, ['tool']);
      const { ticketId, customerId, ...args } = body ?? {};
      if (!/^T[0-9]{3}$/.test(ticketId ?? '') || !/^C[0-9]{3}$/.test(customerId ?? '') || validate(toolRegistry.propose_refund.parameters, args).length) throw new HttpError(400, { error: 'invalid-proposal' });
      const order = await repo.order(args.orderId);
      if (!order || order.customerId !== customerId) throw new HttpError(404, { error: 'not-found' });
      if (args.amountCents > order.amountCents) throw new HttpError(422, { error: 'amount-exceeds-order' });
      const proposal = await repo.propose({ id: `P-${ticketId}-${args.orderId}`, ticketId, customerId, orderId: args.orderId, amountCents: args.amountCents, reason: args.reason,
        requiresApproval: requiresApproval(args.amountCents, threshold) });
      return { status: 201, body: { proposalId: proposal.id, orderId: proposal.orderId, amountCents: proposal.amountCents, status: proposal.status, requiresApproval: Boolean(proposal.requiresApproval) } };
    }],
    ['POST', /^\/api\/refunds\/(?<id>P-T[0-9]{3}-O[0-9]{4})\/execute$/, async ({ caller, params, req, correlationId }) => {
      allow(caller, ['workflow']);
      const proposal = found(await repo.proposal(params.id));
      const result = await executeRefund(repo, { proposalId: params.id, idempotencyKey: req.headers['idempotency-key'], sign });
      if ([201, 409].includes(result.status) && result.body.refundId && result.body.error !== 'proposal-not-executable') {
        await audit(auditRecord({ correlationId, ticketId: proposal.ticketId, kind: 'refund.executed', logicalKey: params.id, actor: 'orders',
          data: { refundId: result.body.refundId, amountCents: proposal.amountCents } }));
      }
      return result;
    }],
    ['POST', /^\/api\/refunds\/(?<id>P-T[0-9]{3}-O[0-9]{4})\/expire$/, async ({ caller, params }) => {
      allow(caller, ['workflow']);
      return { proposalId: params.id, expired: await repo.decide(params.id, 'expired', null, null) };
    }],
    ['POST', /^\/api\/approvals\/(?<id>P-T[0-9]{3}-O[0-9]{4})$/, async ({ caller, params, body, correlationId }) => {
      const proposal = await repo.proposal(params.id);
      const decision = decideApproval(proposal, body?.decision, caller, { approvers, approvalAppId });
      if (decision.status !== 200) throw new HttpError(decision.status, { error: decision.error });
      if (!await repo.decide(params.id, decision.next, decision.approver, decision.via)) throw new HttpError(409, { error: 'proposal-not-pending' });
      // The audit trail is keyed by the ticket's correlation ID, not the approval request's.
      const ticket = await repo.ticket(proposal.ticketId);
      const ticketCorrelationId = String(ticket?.correlationId ?? correlationId).toLowerCase();
      await audit(auditRecord({ correlationId: ticketCorrelationId, ticketId: proposal.ticketId, kind: 'approval.decided', logicalKey: params.id, actor: 'orders',
        data: { decision: decision.next, approver: decision.approver, via: decision.via } }));
      await decisions.sendMessages({ messageId: `${params.id}:decision`, sessionId: proposal.ticketId, contentType: 'application/json', correlationId: ticketCorrelationId,
        body: { ticketId: proposal.ticketId, proposalId: params.id, decision: decision.next, approver: decision.approver } });
      return { proposalId: params.id, decision: decision.next, approver: decision.approver, via: decision.via, delegated: true };
    }],
    ['GET', /^\/api\/diagnostics\/partner-key$/, async ({ caller }) => {
      allow(caller, ['operator']);
      const key = await partnerKey.get();
      return { version: key.version, fingerprint: createHash('sha256').update(key.value).digest('hex').slice(0, 12), cachedAt: new Date(key.at).toISOString(), ttlMs: partnerKey.ttlMs };
    }],
  ];
}
