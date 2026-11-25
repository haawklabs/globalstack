// Registered ticket states and approval decisions. Transitions outside these tables are rejected.
export const ticketStates = Object.freeze(['received', 'triage', 'investigate', 'propose', 'approve', 'act', 'reply', 'closed', 'parked']);
const ticketTransitions = {
  received: ['triage', 'parked'],
  triage: ['investigate', 'reply', 'parked'],
  investigate: ['propose', 'reply', 'parked'],
  propose: ['approve', 'act', 'reply', 'parked'],
  approve: ['act', 'reply', 'parked'],
  act: ['reply', 'parked'],
  reply: ['closed', 'parked'],
  closed: [],
  parked: ['triage', 'act', 'reply'],
};
export class TransitionError extends Error {
  constructor(from, to) { super(`transition ${from} -> ${to} is not registered`); Object.assign(this, { from, to }); }
}
export function nextTicketState(from, to) {
  if (!ticketTransitions[from]?.includes(to)) throw new TransitionError(from, to);
  return to;
}

// Approval: pending -> approved | denied | expired. Only a mapped approver with a delegated token, obtained
// through the approval app, can decide; workload identities (including the agent) never can.
export const approvalStates = Object.freeze(['pending', 'approved', 'denied', 'expired']);
export function decideApproval(proposal, decision, caller, { approvers, approvalAppId }) {
  if (!['approve', 'deny'].includes(decision)) return { status: 400, error: 'invalid-decision' };
  if (!caller?.delegated) return { status: 403, error: 'approver-role-required' };
  const mapped = approvers[caller.oid];
  if (mapped?.role !== 'approver') return { status: 403, error: 'approver-role-required' };
  if (!approvalAppId || caller.clientApp !== approvalAppId) return { status: 403, error: 'approval-app-required' };
  if (!proposal) return { status: 404, error: 'proposal-not-found' };
  if (proposal.status !== 'pending') return { status: 409, error: 'proposal-not-pending', current: proposal.status };
  return { status: 200, next: decision === 'approve' ? 'approved' : 'denied', approver: caller.oid, via: caller.clientApp };
}

export function expireApproval(proposal) {
  return proposal?.status === 'pending' ? 'expired' : proposal?.status;
}

// The orchestrator's decision after waiting: an event wins only if it names this proposal.
export function approvalOutcome(event, proposalId) {
  if (!event) return { decision: 'expired', refund: false };
  if (event.proposalId !== proposalId) return { decision: 'expired', refund: false, mismatched: true };
  return { decision: event.decision, refund: event.decision === 'approved', approver: event.approver };
}
