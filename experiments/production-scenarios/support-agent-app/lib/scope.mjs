// The tool layer binds every call to the ticket's customer. Model-supplied customer IDs must match it,
// and order rows are only returned when the order belongs to it.
export class ScopeError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}

export function checkScope(ticket, tool, args) {
  if (!ticket?.customerId) throw new ScopeError('unknown-ticket');
  if ('customerId' in args && args.customerId !== ticket.customerId) throw new ScopeError('customer-scope');
  return { customerId: ticket.customerId, tool };
}

export function scopedRows(ticket, rows) {
  return rows.filter(row => row.customerId === ticket.customerId);
}

// Order lookups come back null rather than revealing that another customer's order exists.
export function scopedOrder(ticket, order) {
  if (!order) throw new ScopeError('not-found');
  if (order.customerId !== ticket.customerId) throw new ScopeError('customer-scope');
  return order;
}

export const refusal = error => ({ refused: true, reason: error.reason ?? 'refused', data: null });
