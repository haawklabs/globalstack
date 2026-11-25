IF SCHEMA_ID('support') IS NULL EXEC('CREATE SCHEMA support');
IF OBJECT_ID('support.customers') IS NULL CREATE TABLE support.customers (
  id char(4) NOT NULL PRIMARY KEY, name nvarchar(100) NOT NULL, email nvarchar(200) NOT NULL, tier varchar(20) NOT NULL,
  contact_preference varchar(10) NOT NULL, address nvarchar(200) NOT NULL);
IF OBJECT_ID('support.orders') IS NULL CREATE TABLE support.orders (
  id char(5) NOT NULL PRIMARY KEY, customer_id char(4) NOT NULL REFERENCES support.customers(id), item nvarchar(100) NOT NULL,
  amount_cents int NOT NULL, status varchar(20) NOT NULL, placed_at date NOT NULL, notes nvarchar(400) NOT NULL DEFAULT '');
IF OBJECT_ID('support.tickets') IS NULL CREATE TABLE support.tickets (
  id varchar(8) NOT NULL PRIMARY KEY, customer_id char(4) NOT NULL REFERENCES support.customers(id), correlation_id uniqueidentifier NOT NULL,
  fixture varchar(40) NULL, state varchar(16) NOT NULL, outcome varchar(40) NULL, intake_seq bigint IDENTITY(1,1) NOT NULL,
  received_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(), updated_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME());
IF OBJECT_ID('support.ticket_states') IS NULL CREATE TABLE support.ticket_states (
  ticket_id varchar(8) NOT NULL, state varchar(16) NOT NULL, at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(), detail nvarchar(400) NULL,
  CONSTRAINT PK_ticket_states PRIMARY KEY (ticket_id, state));
IF OBJECT_ID('support.refund_proposals') IS NULL CREATE TABLE support.refund_proposals (
  id varchar(40) NOT NULL PRIMARY KEY, ticket_id varchar(8) NOT NULL, customer_id char(4) NOT NULL, order_id char(5) NOT NULL REFERENCES support.orders(id),
  amount_cents int NOT NULL, reason varchar(20) NOT NULL, status varchar(16) NOT NULL, requires_approval bit NOT NULL,
  created_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME(), decided_at datetime2 NULL, approver_oid varchar(36) NULL, via_app varchar(36) NULL);
IF OBJECT_ID('support.refunds') IS NULL CREATE TABLE support.refunds (
  id varchar(48) NOT NULL PRIMARY KEY, proposal_id varchar(40) NOT NULL REFERENCES support.refund_proposals(id),
  idempotency_key varchar(120) NOT NULL CONSTRAINT UQ_refunds_idempotency_key UNIQUE, amount_cents int NOT NULL, customer_id char(4) NOT NULL,
  partner_key_version varchar(64) NOT NULL, executed_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME());
IF OBJECT_ID('support.replies') IS NULL CREATE TABLE support.replies (
  ticket_id varchar(8) NOT NULL PRIMARY KEY, outcome varchar(20) NOT NULL, body nvarchar(max) NOT NULL, moderation nvarchar(400) NOT NULL,
  released_at datetime2 NOT NULL DEFAULT SYSUTCDATETIME());
