// Audit records: one logical ID per event (unique key in the Cosmos container), partitioned by correlation.
// Release gates call `requireAudit`; if the write fails, nothing is released.
export const auditKinds = Object.freeze(['tool.executed', 'tool.rejected', 'tool.refused', 'tool.flagged', 'tool.unregistered',
  'approval.requested', 'approval.decided', 'approval.expired', 'refund.authorized', 'refund.executed', 'reply.released']);

export function auditRecord({ correlationId, ticketId, kind, logicalKey, actor, data = {}, at = new Date().toISOString() }) {
  if (!auditKinds.includes(kind)) throw new Error(`unregistered audit kind ${kind}`);
  if (!/^[0-9a-f-]{36}$/.test(correlationId)) throw new Error('invalid correlation id');
  const logicalId = `${ticketId}:${kind}:${logicalKey}`;
  return { id: logicalId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 200), logicalId, correlationId, ticketId, kind, actor, at, data };
}

// Audit writer for the tool calls of one agent run. The key is the call's position in the run, not the model's call ID:
// a retried activity then writes the same records again and the unique key turns them into conflicts, not duplicates.
export function toolAuditor({ correlationId, ticketId, write }) {
  const kinds = { executed: 'tool.executed', rejected: 'tool.rejected', refused: 'tool.refused', flagged: 'tool.flagged', unregistered: 'tool.unregistered' };
  let ordinal = 0;
  return outcome => write(auditRecord({ correlationId, ticketId, kind: kinds[outcome.status], logicalKey: `${++ordinal}-${outcome.name}`, actor: 'agent',
    data: { name: outcome.name, status: outcome.status, reason: outcome.reason ?? null, argumentsValid: outcome.argumentsValid ?? null } }));
}

export class AuditUnavailable extends Error {
  constructor(cause) { super('audit-unavailable'); this.cause = cause; this.status = 503; }
}

// Conflict on the same logical ID means the record already exists (a retried activity), which is fine.
export async function requireAudit(store, record) {
  let result;
  try { result = await store.create(record); } catch (error) { throw new AuditUnavailable(error); }
  if (![201, 409].includes(result.status)) throw new AuditUnavailable(new Error(`audit write returned ${result.status}`));
  return { id: record.id, created: result.status === 201 };
}
