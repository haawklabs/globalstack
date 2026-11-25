import { ServiceError } from '../services/http.mjs';
import { validate } from './schema.mjs';
import { checkScope, refusal, ScopeError, scopedOrder } from './scope.mjs';
import { toolRegistry } from './tools.mjs';

// Tool execution behind the MCP server: arguments are validated again and every call is bound to the ticket's
// customer from SQL. Dependency failures come back as data so the agent can surface them.
const customerView = row => row && { id: row.id, name: row.name, tier: row.tier, contactPreference: row.contactPreference };
const orderView = row => row && { id: row.id, customerId: row.customerId, item: row.item, amountCents: row.amountCents, status: row.status, placedAt: row.placedAt, notes: row.notes };

export async function runTool(name, input, { repo, orders }) {
  const { ticketId, ...args } = input ?? {};
  if (Number.isFinite(args.amountCents)) args.amountCents = Math.trunc(args.amountCents) === args.amountCents ? args.amountCents : NaN;
  if (!/^T[0-9]{3}$/.test(ticketId ?? '') || validate(toolRegistry[name].parameters, args).length) return { refused: true, reason: 'invalid-arguments', data: null };
  try {
    const ticket = await repo.ticket(ticketId);
    const scope = checkScope(ticket, name, args);
    if (name === 'lookup_customer') return { refused: false, data: customerView(await repo.customer(scope.customerId)) };
    if (name === 'list_refunds') return { refused: false, data: { customerId: scope.customerId, refunds: await repo.refundsFor(scope.customerId) } };
    if (name === 'get_order') return { refused: false, data: orderView(scopedOrder(ticket, await repo.order(args.orderId))) };
    scopedOrder(ticket, await repo.order(args.orderId));
    const response = await orders('POST', '/api/refunds/proposals', { body: { ticketId, customerId: scope.customerId, ...args } });
    if (response.status !== 201) return { refused: false, error: 'dependency-unavailable', service: 'orders', status: response.status, data: null };
    return { refused: false, data: response.body };
  } catch (error) {
    if (error instanceof ScopeError) return refusal(error);
    if (error instanceof ServiceError) return { refused: false, error: 'dependency-unavailable', service: error.service, status: error.status, data: null };
    throw error;
  }
}

