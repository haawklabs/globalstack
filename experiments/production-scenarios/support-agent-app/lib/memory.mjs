import { createHash } from 'node:crypto';

// Agent memory in Cosmos DB: one partition per customer, an embedding of the registered dimensions on every
// item, a container TTL, hybrid recall restricted to the partition, and a per-customer erase.
export const embeddingDimensions = 768;
const customer = /^C[0-9]{3}$/;
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 24);

export function memoryItem({ customerId, kind, text, ticketId, role = null, embedding, ttl = undefined, at = new Date().toISOString() }) {
  if (!customer.test(customerId)) throw new Error('invalid customer');
  if (!['turn', 'fact'].includes(kind)) throw new Error('invalid kind');
  if (typeof text !== 'string' || !text.length || text.length > 4000) throw new Error('invalid text');
  if (!Array.isArray(embedding) || embedding.length !== embeddingDimensions || !embedding.every(Number.isFinite)) throw new Error('embedding dimensions differ from the registered policy');
  const id = kind === 'fact' ? `fact-${hash(`${customerId}:${text}`)}` : `turn-${hash(`${customerId}:${ticketId}:${role}:${text}:${at}`)}`;
  return { id, customerId, kind, ticketId, role, text, embedding, at, ...(ttl === undefined ? {} : { ttl }) };
}

// Facts derived from tool results are deterministic, so the same tool result always yields the same fact.
export function deriveFacts(tools) {
  const facts = [];
  for (const tool of tools ?? []) {
    if (tool.status !== 'executed' || !tool.data) continue;
    if (tool.name === 'get_order') facts.push(`Order ${tool.data.id} (${tool.data.item}) has status ${tool.data.status}.`);
    if (tool.name === 'lookup_customer') facts.push(`Customer ${tool.data.id} prefers contact by ${tool.data.contactPreference}.`);
    if (tool.name === 'propose_refund') facts.push(`Refund proposal ${tool.data.proposalId} for order ${tool.data.orderId} is ${tool.data.status}.`);
  }
  return facts;
}

export const searchTerms = text => [...new Set(String(text).toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])].slice(0, 8);

// Hybrid recall: reciprocal rank fusion of vector distance and full-text score inside one customer partition.
// Terms are restricted to [a-z0-9], so inlining them as literals is safe.
export function hybridQuery({ customerId, vector, text, top = 5 }) {
  if (!customer.test(customerId)) throw new Error('invalid customer');
  if (!Number.isInteger(top) || top < 1 || top > 20) throw new Error('invalid top');
  const terms = searchTerms(text);
  if (!terms.length) throw new Error('query has no searchable terms');
  return {
    query: `SELECT TOP ${top} c.id, c.customerId, c.kind, c.text FROM c WHERE c.customerId = @customerId `
      + `ORDER BY RANK RRF(VectorDistance(c.embedding, @vector), FullTextScore(c.text, ${terms.map(term => `"${term}"`).join(', ')}))`,
    parameters: [{ name: '@customerId', value: customerId }, { name: '@vector', value: vector }],
  };
}

export function partitionListing(customerId) {
  if (!customer.test(customerId)) throw new Error('invalid customer');
  return { query: 'SELECT c.id, c.customerId, c.kind, ARRAY_LENGTH(c.embedding) AS dimensions FROM c WHERE c.customerId = @customerId',
    parameters: [{ name: '@customerId', value: customerId }] };
}

// Erase deletes every listed item, then confirms the partition is empty.
export async function eraseCustomer(store, customerId) {
  const items = await store.query(customerId, partitionListing(customerId));
  let deleted = 0;
  for (const item of items) { await store.remove(customerId, item.id); deleted++; }
  const remaining = (await store.query(customerId, partitionListing(customerId))).length;
  return { customerId, deleted, remaining };
}
