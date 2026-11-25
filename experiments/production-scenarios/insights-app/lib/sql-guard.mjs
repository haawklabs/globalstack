import { parse, toSql } from 'pgsql-ast-parser';

export const allowedTables = Object.freeze(['transcripts', 'transcript_embeddings']);
const deniedFunctions = new Set(['set_config', 'current_setting', 'pg_sleep', 'pg_sleep_for', 'pg_sleep_until', 'pg_terminate_backend',
  'pg_cancel_backend', 'pg_reload_conf', 'pg_notify', 'pg_read_file', 'pg_read_binary_file', 'pg_ls_dir', 'pg_stat_file',
  'query_to_xml', 'table_to_xml', 'cursor_to_xml', 'lo_import', 'lo_export', 'lo_get', 'lo_put', 'txid_current', 'pg_current_xact_id']);
const deniedPrefixes = ['dblink', 'pg_advisory', 'pg_try_advisory', 'lo_', 'pg_ls_', 'pg_read_'];
const selectTypes = new Set(['select', 'union', 'union all']);
const leadingKeyword = sql => sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').trim().split(/[\s(;]+/)[0]?.toLowerCase() ?? '';

export class GuardRejection extends Error {
  constructor(reason, detail) { super(`${reason}${detail ? `: ${detail}` : ''}`); Object.assign(this, { code: 'sql-rejected', reason, detail }); }
}

// Accepts exactly one read-only SELECT over the registered tables and returns its canonical form, which is
// what runs: the database never sees text the parser did not produce.
export function guardSql(sql, { maxLength = 4000 } = {}) {
  if (typeof sql !== 'string' || !sql.trim()) throw new GuardRejection('empty');
  if (sql.length > maxLength) throw new GuardRejection('too-long');
  if (/\u0000/.test(sql)) throw new GuardRejection('invalid-character');
  let statements;
  try { statements = parse(sql); } catch {
    const keyword = leadingKeyword(sql);
    throw new GuardRejection(['set', 'reset', 'copy', 'do', 'call', 'begin', 'commit', 'rollback', 'discard', 'grant', 'insert', 'update', 'delete', 'create', 'drop', 'alter', 'truncate', 'execute', 'prepare', 'listen', 'notify', 'load', 'vacuum', 'lock']
      .includes(keyword) ? 'statement-not-allowed' : 'parse-error', keyword || undefined);
  }
  if (statements.length !== 1) throw new GuardRejection('multiple-statements', String(statements.length));
  const [statement] = statements;
  const ctes = new Set();
  checkReadOnly(statement, ctes);
  walk(statement, ctes);
  return { canonical: toSql.statement(statement).replace(/\s+/g, ' ').trim(), type: statement.type };
}

function checkReadOnly(node, ctes) {
  if (node.type === 'with' || node.type === 'with recursive') {
    for (const bind of node.bind) { ctes.add(bind.alias.name.toLowerCase()); checkReadOnly(bind.statement, ctes); }
    return checkReadOnly(node.in, ctes);
  }
  if (!selectTypes.has(node.type)) throw new GuardRejection('statement-not-allowed', node.type);
  if (node.type !== 'select') { checkReadOnly(node.left, ctes); return checkReadOnly(node.right, ctes); }
  if (node.for) throw new GuardRejection('locking-clause');
  if (node.into) throw new GuardRejection('select-into');
}

function walk(node, ctes) {
  if (Array.isArray(node)) { for (const item of node) walk(item, ctes); return; }
  if (!node || typeof node !== 'object') return;
  if (node.type === 'call' && node.function) {
    const name = String(node.function.name).toLowerCase();
    if (deniedFunctions.has(name) || deniedPrefixes.some(prefix => name.startsWith(prefix))) throw new GuardRejection('function-not-allowed', name);
    if (node.function.schema && node.function.schema.toLowerCase() !== 'pg_catalog') throw new GuardRejection('function-not-allowed', `${node.function.schema}.${name}`);
  }
  if (node.type === 'table' && node.name) {
    const name = String(node.name.name).toLowerCase(), schema = node.name.schema?.toLowerCase();
    if (schema ? !(schema === 'public' && allowedTables.includes(name)) : !(allowedTables.includes(name) || ctes.has(name))) {
      throw new GuardRejection('table-not-allowed', schema ? `${schema}.${name}` : name);
    }
  }
  if (['select', 'with', 'with recursive'].includes(node.type) && node.for) throw new GuardRejection('locking-clause');
  if ((node.type === 'with' || node.type === 'with recursive') && Array.isArray(node.bind)) checkReadOnly(node, ctes);
  if (node.type === 'statement' && node.statement) checkReadOnly(node.statement, ctes);
  for (const value of Object.values(node)) if (value && typeof value === 'object') walk(value, ctes);
}

export function cappedQuery(canonical, rowCap) {
  if (!Number.isInteger(rowCap) || rowCap < 1 || rowCap > 5000) throw new Error('Invalid row cap');
  return `SELECT * FROM (${canonical}) AS guarded_query LIMIT ${rowCap + 1}`;
}
