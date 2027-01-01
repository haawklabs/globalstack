// Small KQL subset over in-memory rows: `Table | where | project | extend | take/limit | top | summarize | order/sort by | count`.
// Unsupported syntax fails with a KQL-shaped error instead of being approximated.

import { isStackOverflow } from '../../core/src/json-limits.mjs';

export class KqlError extends Error {
  constructor(message, code = 'SyntaxError') { super(message); this.code = code; }
}

function tokenize(text) {
  const tokens = [];
  const re = /\s+|\/\/[^\n]*|(\d+(?:\.\d+)?(?:ms|d|h|m|s)\b)|(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([A-Za-z_$][A-Za-z0-9_$]*)|(==|!=|<=|>=|=~|!~|[|=<>(),.[\]!*+-])/y;
  let index = 0;
  while (index < text.length) {
    re.lastIndex = index;
    const match = re.exec(text);
    if (!match) throw new KqlError(`Query could not be parsed at '${text.slice(index, index + 12)}'.`);
    index = re.lastIndex;
    if (match[1]) {
      const [, amount, unit] = /^(\d+(?:\.\d+)?)(ms|d|h|m|s)$/.exec(match[1]);
      tokens.push({ type: 'timespan', value: Number(amount) * { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[unit] });
    } else if (match[2] !== undefined) tokens.push({ type: 'number', value: Number(match[2]) });
    else if (match[3] !== undefined || match[4] !== undefined) tokens.push({ type: 'string', value: (match[3] ?? match[4]).replace(/\\(.)/g, (_, char) => (char === 'n' ? '\n' : char === 't' ? '\t' : char === 'r' ? '\r' : char)) });
    else if (match[5]) tokens.push({ type: 'ident', value: match[5] });
    else if (match[6]) tokens.push({ type: 'op', value: match[6] });
  }
  return tokens;
}

const stringOperators = new Set(['contains', 'has', 'startswith', 'endswith', '!contains', '!has', 'in', '!in']);
const aggregates = new Set(['count', 'sum', 'avg', 'min', 'max', 'dcount', 'countif', 'sumif']);

function parsePipeline(text) {
  const tokens = tokenize(text);
  let position = 0;
  const peek = (offset = 0) => tokens[position + offset];
  const isOp = (value, offset = 0) => peek(offset)?.type === 'op' && peek(offset).value === value;
  const isWord = (value, offset = 0) => peek(offset)?.type === 'ident' && peek(offset).value.toLowerCase() === value;
  const take = () => tokens[position++];
  const expectOp = value => { if (!isOp(value)) throw new KqlError(`Expected '${value}'.`); return take(); };
  const ident = () => { const token = take(); if (token?.type !== 'ident') throw new KqlError('Expected a name.'); return token.value; };

  function primary() {
    const token = peek();
    if (!token) throw new KqlError('Unexpected end of query.');
    if (['number', 'string', 'timespan'].includes(token.type)) { take(); return { kind: 'literal', value: token.value }; }
    if (isOp('(')) { take(); const inner = expression(); expectOp(')'); return inner; }
    if (isOp('-')) { take(); const inner = primary(); return { kind: 'negate', value: inner }; }
    if (token.type === 'ident') {
      take();
      const lowered = token.value.toLowerCase();
      if (['true', 'false'].includes(lowered)) return { kind: 'literal', value: lowered === 'true' };
      if (lowered === 'null') return { kind: 'literal', value: null };
      if (isOp('(')) {
        take(); const args = [];
        while (!isOp(')')) { args.push(isOp('*') ? (take(), { kind: 'literal', value: '*' }) : expression()); if (!isOp(')')) expectOp(','); }
        take();
        return { kind: 'call', name: lowered, args };
      }
      let node = { kind: 'column', name: token.value };
      for (;;) {
        if (isOp('.')) { take(); node = { kind: 'member', target: node, key: ident() }; }
        else if (isOp('[')) { take(); const key = take(); if (!['string', 'number'].includes(key?.type)) throw new KqlError('Expected a literal index.'); expectOp(']'); node = { kind: 'member', target: node, key: key.value }; }
        else break;
      }
      return node;
    }
    throw new KqlError(`Unexpected token '${token.value}'.`);
  }
  function additive() {
    let left = primary();
    while (isOp('+') || isOp('-')) { const op = take().value; left = { kind: 'arith', op, left, right: primary() }; }
    return left;
  }
  function comparison() {
    const left = additive();
    const token = peek();
    if (token?.type === 'op' && ['==', '!=', '<', '>', '<=', '>=', '=~', '!~'].includes(token.value)) {
      take(); return { kind: 'compare', op: token.value, left, right: additive() };
    }
    if (token?.type === 'op' && token.value === '!' && peek(1)?.type === 'ident') {
      take(); const op = '!' + take().value.toLowerCase();
      if (!stringOperators.has(op)) throw new KqlError(`Operator '${op}' is not supported.`);
      return stringOperator(op, left);
    }
    if (token?.type === 'ident' && stringOperators.has(token.value.toLowerCase())) { take(); return stringOperator(token.value.toLowerCase(), left); }
    return left;
  }
  function stringOperator(op, left) {
    if (op.endsWith('in')) {
      expectOp('('); const values = [];
      while (!isOp(')')) { values.push(additive()); if (!isOp(')')) expectOp(','); }
      take(); return { kind: 'in', negate: op.startsWith('!'), left, values };
    }
    return { kind: 'compare', op, left, right: additive() };
  }
  function negation() { if (isWord('not') && isOp('(', 1)) { take(); take(); const inner = expression(); expectOp(')'); return { kind: 'not', value: inner }; } return comparison(); }
  function conjunction() { let left = negation(); while (isWord('and')) { take(); left = { kind: 'and', left, right: negation() }; } return left; }
  function expression() { let left = conjunction(); while (isWord('or')) { take(); left = { kind: 'or', left, right: conjunction() }; } return left; }
  function namedList(allowExpressions) {
    const items = [];
    do {
      if (items.length) take();
      if (peek()?.type === 'ident' && isOp('=', 1)) { const name = ident(); take(); items.push({ name, expr: expression() }); }
      else {
        const expr = allowExpressions ? expression() : { kind: 'column', name: ident() };
        items.push({ name: null, expr });
      }
    } while (isOp(','));
    return items;
  }
  function orderList() {
    const items = [];
    do {
      if (items.length) take();
      const expr = expression();
      let descending = true;
      if (isWord('asc')) { take(); descending = false; } else if (isWord('desc')) take();
      items.push({ expr, descending });
    } while (isOp(','));
    return items;
  }

  // A source is one table or `union T1, T2, ...` (outer union of columns). union options are not modeled.
  const sources = [ident()];
  if (sources[0].toLowerCase() === 'union' && !isOp('|') && position < tokens.length) {
    sources.length = 0;
    if (isOp('=', 1)) throw new KqlError('union parameters (kind, withsource, isfuzzy) are not supported by the local query engine.', 'SemanticError');
    do { if (sources.length) take(); sources.push(ident()); } while (isOp(','));
  }
  const stages = [];
  while (position < tokens.length) {
    expectOp('|');
    const name = ident().toLowerCase();
    if (name === 'where') stages.push({ kind: 'where', expr: expression() });
    else if (name === 'project' || name === 'extend') stages.push({ kind: name, items: namedList(true) });
    else if (name === 'take' || name === 'limit') { const count = take(); if (count?.type !== 'number') throw new KqlError('take requires a number.'); stages.push({ kind: 'take', count: count.value }); }
    else if (name === 'count') stages.push({ kind: 'count' });
    else if (name === 'order' || name === 'sort') { if (!isWord('by')) throw new KqlError(`Expected 'by' after ${name}.`); take(); stages.push({ kind: 'order', items: orderList() }); }
    else if (name === 'top') {
      const count = take(); if (count?.type !== 'number' || !isWord('by', 0)) throw new KqlError('top requires a number and a by clause.');
      take(); stages.push({ kind: 'order', items: orderList() }, { kind: 'take', count: count.value });
    } else if (name === 'summarize') {
      const items = [];
      if (!isWord('by')) items.push(...namedList(true));
      let by = [];
      if (isWord('by')) { take(); by = namedList(true); }
      for (const item of items) if (item.expr.kind !== 'call' || !aggregates.has(item.expr.name)) throw new KqlError('summarize supports count, countif, sum, sumif, avg, min, max and dcount.', 'SemanticError');
      stages.push({ kind: 'summarize', items, by });
    } else throw new KqlError(`The operator '${name}' is not supported by the local query engine.`, 'SemanticError');
  }
  return { sources, stages };
}

function toNumber(value) { return typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : null; }
function asDynamic(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function evaluate(node, row, now) {
  switch (node.kind) {
    case 'literal': return node.value;
    case 'column': {
      if (!Object.hasOwn(row, node.name)) throw new KqlError(`Failed to resolve scalar expression named '${node.name}'`, 'SemanticError');
      return row[node.name];
    }
    case 'member': { const target = asDynamic(evaluate(node.target, row, now)); return target && typeof target === 'object' ? target[node.key] ?? null : null; }
    case 'negate': { const value = evaluate(node.value, row, now); return value === null || value === undefined ? null : -value; }
    case 'arith': {
      const left = evaluate(node.left, row, now), right = evaluate(node.right, row, now);
      if ([left, right].some(value => value === null || value === undefined)) return null;
      if (left instanceof Date || right instanceof Date) return new Date((left instanceof Date ? left.getTime() : left) + (node.op === '+' ? 1 : -1) * (right instanceof Date ? right.getTime() : right));
      return node.op === '+' ? left + right : left - right;
    }
    case 'not': return !evaluate(node.value, row, now);
    case 'and': return Boolean(evaluate(node.left, row, now)) && Boolean(evaluate(node.right, row, now));
    case 'or': return Boolean(evaluate(node.left, row, now)) || Boolean(evaluate(node.right, row, now));
    case 'in': {
      const left = evaluate(node.left, row, now);
      const found = node.values.some(value => evaluate(value, row, now) === left);
      return node.negate ? !found : found;
    }
    case 'compare': {
      let left = evaluate(node.left, row, now), right = evaluate(node.right, row, now);
      if (left instanceof Date || right instanceof Date || isIsoDate(left) && right instanceof Date) { left = timeOf(left); right = timeOf(right); }
      const text = value => value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
      switch (node.op) {
        case '==': return typeof left === 'number' || typeof right === 'number' ? toNumber(left) === toNumber(right) : left === right;
        case '!=': return typeof left === 'number' || typeof right === 'number' ? toNumber(left) !== toNumber(right) : left !== right;
        case '=~': return text(left).toLowerCase() === text(right).toLowerCase();
        case '!~': return text(left).toLowerCase() !== text(right).toLowerCase();
        case 'contains': return text(left).toLowerCase().includes(text(right).toLowerCase());
        case '!contains': return !text(left).toLowerCase().includes(text(right).toLowerCase());
        case 'has': case '!has': {
          const found = text(left).toLowerCase().split(/[^\p{L}\p{N}_]+/u).includes(text(right).toLowerCase());
          return node.op === 'has' ? found : !found;
        }
        case 'startswith': return text(left).toLowerCase().startsWith(text(right).toLowerCase());
        case 'endswith': return text(left).toLowerCase().endsWith(text(right).toLowerCase());
        default: {
          const [a, b] = typeof left === 'string' && typeof right === 'string' ? [left, right] : [toNumber(left), toNumber(right)];
          if (a === null || b === null) return false;
          return { '<': a < b, '>': a > b, '<=': a <= b, '>=': a >= b }[node.op];
        }
      }
    }
    case 'call': return call(node, row, now);
    default: throw new KqlError('Unsupported expression.');
  }
}

const isIsoDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value);
const timeOf = value => value instanceof Date ? value.getTime() : isIsoDate(value) ? Date.parse(value) : value;

function call(node, row, now) {
  const args = node.args.map(arg => evaluate(arg, row, now));
  switch (node.name) {
    case 'tostring': return args[0] === null || args[0] === undefined ? '' : typeof args[0] === 'object' ? JSON.stringify(args[0]) : String(args[0]);
    case 'todouble': case 'toreal': case 'toint': case 'tolong': {
      const value = toNumber(args[0]);
      return value === null ? null : node.name === 'toint' || node.name === 'tolong' ? Math.trunc(value) : value;
    }
    case 'todynamic': case 'parse_json': return asDynamic(args[0]);
    case 'tolower': return String(args[0] ?? '').toLowerCase();
    case 'toupper': return String(args[0] ?? '').toUpperCase();
    case 'isempty': return args[0] === null || args[0] === undefined || args[0] === '';
    case 'isnotempty': return !(args[0] === null || args[0] === undefined || args[0] === '');
    case 'isnull': return args[0] === null || args[0] === undefined;
    case 'isnotnull': return !(args[0] === null || args[0] === undefined);
    case 'now': return new Date(now + (args[0] ?? 0));
    case 'ago': return new Date(now - args[0]);
    case 'datetime': {
      if (args[0] === null || args[0] === undefined) return null;
      const date = new Date(String(args[0]));
      if (Number.isNaN(date.getTime())) throw new KqlError('The argument of datetime() is not a valid date.');
      return date;
    }
    default: throw new KqlError(`The function '${node.name}' is not supported by the local query engine.`, 'SemanticError');
  }
}

function aggregate(item, rows, now) {
  const { name, args } = item.expr;
  const values = () => rows.map(row => evaluate(args[0], row, now));
  switch (name) {
    case 'count': return rows.length;
    case 'countif': return rows.filter(row => evaluate(args[0], row, now)).length;
    case 'sum': return values().reduce((sum, value) => sum + (toNumber(value) ?? 0), 0);
    case 'sumif': return rows.filter(row => evaluate(args[1], row, now)).reduce((sum, row) => sum + (toNumber(evaluate(args[0], row, now)) ?? 0), 0);
    case 'avg': { const numbers = values().map(toNumber).filter(value => value !== null); return numbers.length ? numbers.reduce((a, b) => a + b, 0) / numbers.length : null; }
    case 'min': case 'max': {
      const numbers = values().filter(value => value !== null && value !== undefined);
      if (!numbers.length) return null;
      return numbers.reduce((best, value) => (name === 'min' ? value < best : value > best) ? value : best);
    }
    case 'dcount': return new Set(values().map(value => JSON.stringify(value))).size;
    default: throw new KqlError(`Unsupported aggregate '${name}'.`, 'SemanticError');
  }
}

const defaultName = (expr, index, prefix = 'Column') => expr.kind === 'column' ? expr.name
  : expr.kind === 'member' ? `${defaultName(expr.target, index, prefix)}_${expr.key}`
    : expr.kind === 'call' && aggregates.has(expr.name) ? `${expr.name}_${expr.args[0] ? defaultName(expr.args[0], index, prefix) : ''}`.replace(/_$/, '')
      : `${prefix}${index + 1}`;

function columnType(value) {
  if (value instanceof Date || isIsoDate(value)) return 'datetime';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'long' : 'real';
  if (value && typeof value === 'object') return 'dynamic';
  return 'string';
}

/**
 * Executes a query against `tables` (Map or object of table name to rows; lookup is case sensitive like KQL).
 * Returns the Log Analytics / Application Insights query API body.
 */
export function runKql(...given) {
  try { return run(...given); } catch (error) {
    if (isStackOverflow(error)) throw new KqlError('The query is nested too deeply.');
    throw error;
  }
}

function run(query, tables, { now = Date.now(), schemas = {} } = {}) {
  if (typeof query !== 'string' || !query.trim()) throw new KqlError('Query text is required.');
  const { sources, stages } = parsePipeline(query.trim());
  const lookup = tables instanceof Map ? tables : new Map(Object.entries(tables));
  for (const table of sources) if (!lookup.has(table)) throw new KqlError(`Failed to resolve table or column expression named '${table}'`, 'SemanticError');
  let columns = [...new Set(sources.flatMap(table => [...(schemas[table] ?? []), ...lookup.get(table).flatMap(row => Object.keys(row))]))];
  let rows = sources.flatMap(table => lookup.get(table)).map(row => Object.fromEntries(columns.map(name => [name, row[name] ?? null])));
  for (const stage of stages) {
    if (stage.kind === 'where') rows = rows.filter(row => evaluate(stage.expr, row, now) === true);
    else if (stage.kind === 'take') rows = rows.slice(0, stage.count);
    else if (stage.kind === 'count') { rows = [{ Count: rows.length }]; columns = ['Count']; }
    else if (stage.kind === 'project' || stage.kind === 'extend') {
      const named = stage.items.map((item, index) => ({ ...item, name: item.name ?? defaultName(item.expr, index) }));
      for (const item of named) if (item.expr.kind === 'column' && !columns.includes(item.expr.name)) throw new KqlError(`Failed to resolve scalar expression named '${item.expr.name}'`, 'SemanticError');
      rows = rows.map(row => {
        const values = Object.fromEntries(named.map(item => [item.name, evaluate(item.expr, row, now)]));
        return stage.kind === 'project' ? values : { ...row, ...values };
      });
      columns = stage.kind === 'project' ? named.map(item => item.name) : [...new Set([...columns, ...named.map(item => item.name)])];
    } else if (stage.kind === 'order') {
      rows = [...rows].sort((left, right) => {
        for (const item of stage.items) {
          const a = timeOf(evaluate(item.expr, left, now)), b = timeOf(evaluate(item.expr, right, now));
          if (a === b) continue;
          // KQL sorts nulls last in descending order and first in ascending order.
          const order = a === null || a === undefined ? -1 : b === null || b === undefined ? 1 : a < b ? -1 : 1;
          return item.descending ? -order : order;
        }
        return 0;
      });
    } else if (stage.kind === 'summarize') {
      const by = stage.by.map((item, index) => ({ ...item, name: item.name ?? defaultName(item.expr, index) }));
      const items = stage.items.map((item, index) => ({ ...item, name: item.name ?? defaultName(item.expr, index) }));
      const groups = new Map();
      for (const row of rows) {
        const keys = by.map(item => evaluate(item.expr, row, now));
        const id = JSON.stringify(keys);
        if (!groups.has(id)) groups.set(id, { keys, rows: [] });
        groups.get(id).rows.push(row);
      }
      if (!by.length && !groups.size) groups.set('[]', { keys: [], rows: [] });
      rows = [...groups.values()].map(group => Object.fromEntries([
        ...by.map((item, index) => [item.name, group.keys[index]]),
        ...items.map(item => [item.name, aggregate(item, group.rows, now)]),
      ]));
      columns = [...by.map(item => item.name), ...items.map(item => item.name)];
    }
  }
  const types = columns.map(name => columnType(rows.find(row => row[name] !== null && row[name] !== undefined)?.[name]));
  return { tables: [{ name: 'PrimaryResult', columns: columns.map((name, index) => ({ name, type: types[index] })),
    rows: rows.map(row => columns.map((name, index) => {
      const value = row[name] ?? null;
      if (value instanceof Date) return value.toISOString();
      // The query APIs return dynamic values as JSON text.
      return types[index] === 'dynamic' && value !== null ? JSON.stringify(value) : value;
    })) }] };
}
