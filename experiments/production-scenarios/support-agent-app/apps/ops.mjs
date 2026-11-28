import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { ServiceBusClient } from '@azure/service-bus';
import { log } from '../lib/redact.mjs';
import { authorize } from '../services/auth.mjs';
import { call, createCosmosContainer, credential } from '../services/clients.mjs';
import { expectOk } from '../services/http.mjs';
import { env, HttpError } from '../services/kit.mjs';
import { bootstrap, createSql, repositories, setToolAccess } from '../services/sql.mjs';

// Operator API: ticket intake to the session queue, ticket and refund state from SQL, dead-letter inspection
// and replay, audit and telemetry queries, and the SQL fault switch. Its identity is the SQL Entra admin,
// so it also bootstraps the schema, seed data and per-workload database users.
export function opsRoutes() {
  const callers = JSON.parse(env('CALLER_MAP'));
  const db = createSql();
  const repo = repositories(db);
  const bus = new ServiceBusClient(env('SERVICE_BUS_NAMESPACE'), credential);
  const queue = env('TICKETS_QUEUE');
  const tickets = bus.createSender(queue);
  const auditStore = createCosmosContainer({ endpoint: env('COSMOS_ENDPOINT'), database: env('COSMOS_DATABASE'), container: env('AUDIT_CONTAINER') });
  const allow = caller => authorize(caller, callers, ['operator']);
  const seedReady = readFile(new URL('../data/seed.json', import.meta.url), 'utf8').then(JSON.parse);
  let ready = false;
  const setup = async () => {
    try {
      await bootstrap(db, { seed: await seedReady, users: JSON.parse(env('DB_USERS')) });
      ready = true;
      log('ops.bootstrap-completed');
    } catch (error) {
      log('ops.bootstrap-failed', { message: error.message, code: error.code ?? null });
      setTimeout(setup, 20000).unref();
    }
  };
  setup();
  // Dead-lettered tickets are moved into an operator hold (received and completed), then replayed from it.
  const held = new Map();
  const drainDeadLetters = async () => {
    const receiver = bus.createReceiver(queue, { subQueueType: 'deadLetter', receiveMode: 'peekLock' });
    try {
      for (;;) {
        const batch = await receiver.receiveMessages(20, { maxWaitTimeInMs: 3000 });
        if (!batch.length) break;
        for (const message of batch) {
          held.set(message.messageId, { messageId: message.messageId, ticketId: message.body?.id, reason: message.deadLetterReason ?? null, deliveryCount: message.deliveryCount,
            sessionId: message.sessionId, correlationId: message.correlationId, body: message.body });
          await receiver.completeMessage(message);
        }
      }
    } finally { await receiver.close(); }
  };
  const send = (ticket, correlationId, tag) => tickets.sendMessages({ messageId: `${ticket.id}:${tag}`, sessionId: ticket.customerId, contentType: 'application/json',
    correlationId, body: { ...ticket, correlationId } });
  const ticketBody = async (body, existing) => {
    const seed = await seedReady;
    const fixture = seed.tickets.find(item => item.id === (body?.ticketId ?? existing?.id));
    if (!fixture) throw new HttpError(404, { error: 'unknown-ticket' });
    const { label, ...ticket } = fixture;
    return ticket;
  };

  const routes = [
    ['POST', /^\/api\/ops\/tickets$/, async ({ caller, body }) => {
      allow(caller);
      const ticket = await ticketBody(body);
      const correlationId = body.correlationId ?? randomUUID();
      await send(ticket, correlationId, body.tag ?? 'intake');
      return { status: 202, body: { ticketId: ticket.id, customerId: ticket.customerId, correlationId, sentAt: new Date().toISOString() } };
    }],
    ['POST', /^\/api\/ops\/tickets\/register$/, async ({ caller, body }) => {
      allow(caller);
      const ticket = await ticketBody(body);
      return repo.intake({ id: ticket.id, customerId: ticket.customerId, correlationId: body.correlationId ?? randomUUID(), fixture: ticket.fixture });
    }],
    ['GET', /^\/api\/ops\/tickets\/(?<id>T[0-9]{3})$/, async ({ caller, params }) => {
      allow(caller);
      const view = await repo.ticketView(params.id);
      if (!view) throw new HttpError(404, { error: 'not-found' });
      return view;
    }],
    ['POST', /^\/api\/ops\/tickets\/(?<id>T[0-9]{3})\/resume$/, async ({ caller, params }) => {
      allow(caller);
      const existing = await repo.ticket(params.id);
      if (!existing) throw new HttpError(404, { error: 'not-found' });
      const ticket = { ...await ticketBody({}, existing), resume: true };
      // SQL returns uniqueidentifier values in upper case; intake accepts only the lower-case form.
      const correlationId = String(existing.correlationId).toLowerCase();
      await send(ticket, correlationId, `resume-${Date.now().toString(36)}`);
      return { status: 202, body: { ticketId: ticket.id, correlationId } };
    }],
    ['GET', /^\/api\/ops\/customers\/(?<id>C[0-9]{3})\/orders$/, async ({ caller, params }) => {
      allow(caller);
      return { customerId: params.id, orderIds: (await db.query('SELECT id FROM support.orders WHERE customer_id = @id ORDER BY id', { id: params.id })).map(row => row.id) };
    }],
    ['GET', /^\/api\/ops\/dead-letters$/, async ({ caller }) => {
      allow(caller);
      await drainDeadLetters();
      return { count: held.size, messages: [...held.values()].map(({ messageId, ticketId, reason, deliveryCount }) => ({ messageId, ticketId, reason, deliveryCount })) };
    }],
    ['POST', /^\/api\/ops\/dead-letters\/replay$/, async ({ caller }) => {
      allow(caller);
      await drainDeadLetters();
      const replayed = [];
      for (const [key, item] of held) {
        await tickets.sendMessages({ messageId: `${item.messageId}:replay`, sessionId: item.sessionId, contentType: 'application/json', correlationId: item.correlationId, body: item.body });
        held.delete(key);
        replayed.push({ messageId: item.messageId, ticketId: item.ticketId });
      }
      return { replayed };
    }],
    ['GET', /^\/api\/ops\/audit\/(?<id>[0-9a-f-]{36})$/, async ({ caller, params }) => {
      allow(caller);
      const items = await auditStore.query(params.id, { query: 'SELECT c.id, c.logicalId, c.kind, c.ticketId, c.actor, c.at FROM c WHERE c.correlationId = @id', parameters: [{ name: '@id', value: params.id }] });
      return { correlationId: params.id, items };
    }],
    ['GET', /^\/api\/ops\/telemetry\/(?<id>[0-9a-f-]{36})$/, async ({ caller, params }) => {
      allow(caller);
      const query = `union AppDependencies, AppRequests | where TimeGenerated > ago(2h) | where tostring(Properties['support.correlation_id']) == '${params.id}'
        | project Name, OperationId, Id, ParentId, AppRoleName | take 200`;
      const body = expectOk('loganalytics', await call('loganalytics', process.env.LOG_ANALYTICS_ENDPOINT ?? 'https://api.loganalytics.io/', `v1/workspaces/${env('LOG_ANALYTICS_WORKSPACE_ID')}/query`,
        { scope: 'https://api.loganalytics.io/.default', body: { query }, timeoutMs: 60000 }));
      const table = body.tables?.[0] ?? { columns: [], rows: [] };
      return { correlationId: params.id, spans: table.rows.map(row => Object.fromEntries(table.columns.map((column, i) => [column.name, row[i]]))) };
    }],
    ['POST', /^\/api\/ops\/faults\/sql-tool-access$/, async ({ caller, body }) => {
      allow(caller);
      await setToolAccess(db, env('TOOL_DATABASE_USER'), body?.revoked === true);
      return { user: env('TOOL_DATABASE_USER'), revoked: body?.revoked === true };
    }],
    ['POST', /^\/api\/ops\/diagnostics\/sql-duplicate-key$/, async ({ caller, body }) => {
      allow(caller);
      const existing = await repo.findRefundByKey(String(body?.idempotencyKey ?? ''));
      if (!existing) throw new HttpError(404, { error: 'no-refund-for-key' });
      try {
        await db.query(`INSERT support.refunds (id, proposal_id, idempotency_key, amount_cents, customer_id, partner_key_version)
          SELECT CONCAT(id, '-dup'), proposal_id, idempotency_key, amount_cents, customer_id, partner_key_version FROM support.refunds WHERE idempotency_key = @key`, { key: existing.idempotencyKey });
        return { rejected: false };
      } catch (error) { return { rejected: error.name === 'DuplicateKeyError', number: error.number ?? null }; }
    }],
  ];
  return { routes, health: async () => ({ bootstrapped: ready }) };
}
