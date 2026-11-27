// Refund execution with an idempotency key. The repository enforces a unique key (SQL unique constraint);
// a duplicate key is reported as a conflict carrying the original refund, never as a second refund.
export class DuplicateKeyError extends Error {
  constructor(key) { super(`duplicate idempotency key ${key}`); this.name = 'DuplicateKeyError'; this.key = key; }
}

export const refundKey = proposalId => `refund:${proposalId}`;

export function requiresApproval(amountCents, thresholdCents) {
  return amountCents > thresholdCents;
}

export async function executeRefund(repo, { proposalId, idempotencyKey, sign, now = () => new Date().toISOString() }) {
  if (!/^[A-Za-z0-9:_-]{8,120}$/.test(idempotencyKey ?? '')) return { status: 400, body: { error: 'invalid-idempotency-key' } };
  const existing = await repo.findRefundByKey(idempotencyKey);
  if (existing) return { status: 409, body: { error: 'duplicate-idempotency-key', refundId: existing.id, proposalId: existing.proposalId } };
  const proposal = await repo.getProposal(proposalId);
  if (!proposal) return { status: 404, body: { error: 'proposal-not-found' } };
  if (!['approved', 'auto-approved'].includes(proposal.status)) return { status: 409, body: { error: 'proposal-not-executable', status: proposal.status } };
  const signature = await sign({ proposalId, amountCents: proposal.amountCents, idempotencyKey });
  const row = { id: `R-${proposalId}`, proposalId, idempotencyKey, amountCents: proposal.amountCents, customerId: proposal.customerId,
    partnerKeyVersion: signature.keyVersion, executedAt: now() };
  try {
    await repo.insertRefund(row);
  } catch (error) {
    if (!(error instanceof DuplicateKeyError)) throw error;
    const winner = await repo.findRefundByKey(idempotencyKey);
    return { status: 409, body: { error: 'duplicate-idempotency-key', refundId: winner?.id, proposalId } };
  }
  return { status: 201, body: { refundId: row.id, proposalId, amountCents: row.amountCents, partnerKeyVersion: row.partnerKeyVersion } };
}

// Activity view of the Orders response: a duplicate of this proposal's own key means the refund already happened.
export function settleExecution(response, proposalId) {
  if (response.status === 201) return { executed: true, refundId: response.body.refundId, replayed: false };
  if (response.status === 409 && response.body?.error === 'duplicate-idempotency-key' && response.body.proposalId === proposalId) {
    return { executed: true, refundId: response.body.refundId, replayed: true };
  }
  const error = new Error(`orders execute returned ${response.status} ${response.body?.error ?? ''}`.trim());
  error.status = response.status;
  throw error;
}

export function memoryRefundRepo() {
  const proposals = new Map(), refunds = new Map();
  return {
    proposals, refunds,
    async getProposal(id) { return proposals.get(id) ?? null; },
    async findRefundByKey(key) { return refunds.get(key) ?? null; },
    async insertRefund(row) {
      if (refunds.has(row.idempotencyKey)) throw new DuplicateKeyError(row.idempotencyKey);
      refunds.set(row.idempotencyKey, row);
      proposals.get(row.proposalId).status = 'executed';
    },
  };
}
