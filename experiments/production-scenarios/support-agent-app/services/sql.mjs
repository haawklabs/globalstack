import { readFile } from 'node:fs/promises';
import sql from 'mssql';
import { DuplicateKeyError } from '../lib/refunds.mjs';
import { ServiceError } from './http.mjs';
import { credential } from './clients.mjs';

// Azure SQL Database with Entra-only auth: each workload connects with its own managed identity token.
// The pool is rebuilt before its token expires (the token's own expiry, never an assumed lifetime);
// permission errors surface as ServiceError('sql', 403).
export function createSql({ server = process.env.SQL_SERVER, database = process.env.SQL_DATABASE, port = Number(process.env.SQL_PORT ?? 1433) } = {}) {
  let pool = null, renewAt = 0, pending = null;
  const open = async () => {
    const { token, expiresOnTimestamp } = await credential.getToken('https://database.windows.net/.default');
    const next = await new sql.ConnectionPool({ server, database, port, pool: { max: 4 },
      options: { encrypt: true, trustServerCertificate: process.env.SQL_TRUST_SERVER_CERTIFICATE === 'true', connectTimeout: 30000, requestTimeout: 30000 },
      authentication: { type: 'azure-active-directory-access-token', options: { token } } }).connect();
    const previous = pool; pool = next; renewAt = tokenRenewalTime(Date.now(), expiresOnTimestamp);
    // Queries still running on the previous pool finish within the 30 s request timeout before it closes.
    if (previous) setTimeout(() => previous.close().catch(() => {}), 60000).unref();
    return pool;
  };
  const connect = async () => pool && Date.now() < renewAt ? pool : (pending ??= open().finally(() => { pending = null; }));
  const query = async (text, inputs = {}) => {
    let pool;
    // Login failures (for example a database user that does not exist yet or was revoked) are dependency errors.
    try { pool = await connect(); } catch (error) { throw new ServiceError('sql', error.code === 'ELOGIN' ? 401 : 503, error.code ?? null, 'sql connection failed'); }
    const request = pool.request();
    for (const [name, value] of Object.entries(inputs)) request.input(name, value);
    try { return (await request.query(text)).recordset ?? []; }
    catch (error) {
      if (error.number === 2627 || error.number === 2601) throw Object.assign(new DuplicateKeyError(inputs.key ?? 'unknown'), { number: error.number });
      if ([229, 230, 262, 297, 18456, 916].includes(error.number)) throw new ServiceError('sql', 403, `SQL${error.number}`, 'permission denied');
      throw new ServiceError('sql', 500, error.number ? `SQL${error.number}` : error.code, 'sql error');
    }
  };
  return { query, connect };
}

// Renew five minutes before expiry, or halfway through a token that lives less than ten minutes.
export const tokenRenewalTime = (now, expiresOn) => { const left = expiresOn - now; return now + Math.max(left - 300000, left / 2); };

const rename = row => row && Object.fromEntries(Object.entries(row).map(([key, value]) => [key.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), value instanceof Date ? value.toISOString() : value]));

export function repositories(db) {
  const one = async (text, inputs) => rename((await db.query(text, inputs))[0]) ?? null;
  const many = async (text, inputs) => (await db.query(text, inputs)).map(rename);
  return {
    ticket: id => one('SELECT id, customer_id, correlation_id, fixture, state, outcome, intake_seq, received_at, updated_at FROM support.tickets WHERE id = @id', { id }),
    customer: id => one('SELECT id, name, email, tier, contact_preference, address FROM support.customers WHERE id = @id', { id }),
    order: id => one('SELECT id, customer_id, item, amount_cents, status, placed_at, notes FROM support.orders WHERE id = @id', { id }),
    refundsFor: customerId => many(`SELECT p.id AS proposal_id, p.order_id, p.amount_cents, p.status, r.id AS refund_id, r.executed_at
      FROM support.refund_proposals p LEFT JOIN support.refunds r ON r.proposal_id = p.id WHERE p.customer_id = @customerId ORDER BY p.created_at`, { customerId }),
    proposal: id => one('SELECT id, ticket_id, customer_id, order_id, amount_cents, reason, status, requires_approval, decided_at, approver_oid, via_app FROM support.refund_proposals WHERE id = @id', { id }),
    // Insert-if-absent keeps a retried propose_refund from creating a second proposal.
    async propose({ id, ticketId, customerId, orderId, amountCents, reason, requiresApproval }) {
      await db.query(`IF NOT EXISTS (SELECT 1 FROM support.refund_proposals WHERE id = @id)
        INSERT support.refund_proposals (id, ticket_id, customer_id, order_id, amount_cents, reason, status, requires_approval)
        VALUES (@id, @ticketId, @customerId, @orderId, @amountCents, @reason, @status, @requiresApproval)`,
      { id, ticketId, customerId, orderId, amountCents, reason, status: requiresApproval ? 'pending' : 'auto-approved', requiresApproval });
      return this.proposal(id);
    },
    // Conditional update: only a pending proposal changes, so a second decision is a conflict.
    decide: async (id, status, approver, via) => (await db.query(`UPDATE support.refund_proposals SET status = @status, decided_at = SYSUTCDATETIME(), approver_oid = @approver, via_app = @via
      OUTPUT inserted.id WHERE id = @id AND status = 'pending'`, { id, status, approver, via })).length === 1,
    findRefundByKey: key => one('SELECT id, proposal_id, idempotency_key, amount_cents FROM support.refunds WHERE idempotency_key = @key', { key }),
    getProposal(id) { return this.proposal(id); },
    async insertRefund(row) {
      await db.query(`SET XACT_ABORT ON; BEGIN TRANSACTION;
        INSERT support.refunds (id, proposal_id, idempotency_key, amount_cents, customer_id, partner_key_version) VALUES (@id, @proposalId, @key, @amountCents, @customerId, @version);
        UPDATE support.refund_proposals SET status = 'executed' WHERE id = @proposalId;
        COMMIT;`, { id: row.id, proposalId: row.proposalId, key: row.idempotencyKey, amountCents: row.amountCents, customerId: row.customerId, version: row.partnerKeyVersion });
    },
    async intake({ id, customerId, correlationId, fixture }) {
      await db.query(`IF NOT EXISTS (SELECT 1 FROM support.tickets WHERE id = @id)
        INSERT support.tickets (id, customer_id, correlation_id, fixture, state) VALUES (@id, @customerId, @correlationId, @fixture, 'received')`, { id, customerId, correlationId, fixture });
      return this.ticket(id);
    },
    async state(ticketId, state, { outcome = null, detail = null } = {}) {
      await db.query(`UPDATE support.tickets SET state = @state, outcome = COALESCE(@outcome, outcome), updated_at = SYSUTCDATETIME() WHERE id = @ticketId;
        IF NOT EXISTS (SELECT 1 FROM support.ticket_states WHERE ticket_id = @ticketId AND state = @state)
          INSERT support.ticket_states (ticket_id, state, detail) VALUES (@ticketId, @state, @detail);`, { ticketId, state, outcome, detail });
    },
    async releaseReply(ticketId, outcome, body, moderation) {
      await db.query(`IF NOT EXISTS (SELECT 1 FROM support.replies WHERE ticket_id = @ticketId)
        INSERT support.replies (ticket_id, outcome, body, moderation) VALUES (@ticketId, @outcome, @body, @moderation)`, { ticketId, outcome, body: JSON.stringify(body), moderation: JSON.stringify(moderation) });
    },
    async ticketView(id) {
      const ticket = await this.ticket(id);
      if (!ticket) return null;
      return { ticket,
        states: await many('SELECT state, at, detail FROM support.ticket_states WHERE ticket_id = @id ORDER BY at', { id }),
        proposals: await many('SELECT id, order_id, amount_cents, status, requires_approval, approver_oid, via_app, decided_at FROM support.refund_proposals WHERE ticket_id = @id', { id }),
        refunds: await many('SELECT r.id, r.proposal_id, r.idempotency_key, r.amount_cents, r.partner_key_version, r.executed_at FROM support.refunds r JOIN support.refund_proposals p ON p.id = r.proposal_id WHERE p.ticket_id = @id', { id }),
        reply: rename((await db.query('SELECT outcome, body, moderation, released_at FROM support.replies WHERE ticket_id = @id', { id }))[0]) ?? null };
    },
  };
}

// Run by the ops identity, the server's Entra administrator: schema, seed data and one database user per
// workload identity, created from its object ID so the server needs no directory read permission.
export async function bootstrap(db, { seed, users }) {
  const text = await readFile(new URL('../schema.sql', import.meta.url), 'utf8');
  await db.query(text);
  await db.query(`MERGE support.customers AS t USING OPENJSON(@data) WITH (id char(4), name nvarchar(100), email nvarchar(200), tier varchar(20), contactPreference varchar(10), address nvarchar(200)) AS s
    ON t.id = s.id WHEN NOT MATCHED THEN INSERT (id, name, email, tier, contact_preference, address) VALUES (s.id, s.name, s.email, s.tier, s.contactPreference, s.address);`,
  { data: JSON.stringify(seed.customers) });
  await db.query(`MERGE support.orders AS t USING OPENJSON(@data) WITH (id char(5), customerId char(4), item nvarchar(100), amountCents int, status varchar(20), placedAt date, notes nvarchar(400)) AS s
    ON t.id = s.id WHEN NOT MATCHED THEN INSERT (id, customer_id, item, amount_cents, status, placed_at, notes) VALUES (s.id, s.customerId, s.item, s.amountCents, s.status, s.placedAt, s.notes);`,
  { data: JSON.stringify(seed.orders) });
  for (const user of users) {
    if (!/^[a-z0-9-]{3,60}$/.test(user.name)) throw new Error('invalid database user name');
    if (!/^[0-9a-f-]{36}$/.test(user.objectId)) throw new Error('invalid object id');
    const exists = await db.query('SELECT 1 AS found FROM sys.database_principals WHERE name = @name', { name: user.name });
    if (!exists.length) await db.query(`CREATE USER [${user.name}] FROM EXTERNAL PROVIDER WITH OBJECT_ID = '${user.objectId}'`);
    for (const role of user.roles) {
      if (!['db_datareader', 'db_datawriter'].includes(role)) throw new Error('unregistered database role');
      await db.query(`IF IS_ROLEMEMBER('${role}', '${user.name}') = 0 ALTER ROLE ${role} ADD MEMBER [${user.name}];`);
    }
  }
}

// Fault injection for the revoked-permission check: a schema-level DENY on the tool identity, and its removal.
export async function setToolAccess(db, name, revoked) {
  if (!/^[a-z0-9-]{3,60}$/.test(name)) throw new Error('invalid database user name');
  await db.query(revoked ? `DENY SELECT ON SCHEMA::support TO [${name}];` : `REVOKE SELECT ON SCHEMA::support FROM [${name}];`);
}
