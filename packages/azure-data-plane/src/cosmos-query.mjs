// Single-partition Cosmos DB for NoSQL query subset: SELECT [TOP n] (* | VALUE expr | projections) FROM alias
// [WHERE expr] [ORDER BY items | ORDER BY RANK expr] [OFFSET n LIMIT m], with comparisons, AND/OR/NOT, a few
// scalar functions, VectorDistance, the full-text functions and RRF. Anything else is reported as unsupported
// rather than approximated.

import { isStackOverflow } from '../../core/src/json-limits.mjs';

export class CosmosQueryError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const unsupported = message => new CosmosQueryError(501, message);
const bad = message => new CosmosQueryError(400, message);
const keywords = new Set(['SELECT', 'TOP', 'VALUE', 'FROM', 'WHERE', 'ORDER', 'BY', 'ASC', 'DESC', 'AND', 'OR', 'NOT',
  'AS', 'RANK', 'OFFSET', 'LIMIT', 'TRUE', 'FALSE', 'NULL', 'UNDEFINED', 'JOIN', 'GROUP', 'DISTINCT', 'IN', 'BETWEEN', 'LIKE']);
const scalarFunctions = new Set(['IS_DEFINED', 'ARRAY_CONTAINS', 'CONTAINS', 'STARTSWITH', 'LOWER', 'UPPER', 'ARRAY_LENGTH']);
const fullTextFunctions = new Set(['FULLTEXTCONTAINS', 'FULLTEXTCONTAINSALL', 'FULLTEXTCONTAINSANY']);

function tokenize(text) {
  const tokens = [];
  const re = /\s+|(@[A-Za-z_][A-Za-z0-9_]*)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|([A-Za-z_][A-Za-z0-9_]*)|(<=|>=|!=|<>|[=<>(),.[\]{}:*])/y;
  let index = 0;
  while (index < text.length) {
    re.lastIndex = index;
    const match = re.exec(text);
    if (!match) throw bad(`Syntax error near '${text.slice(index, index + 12)}'.`);
    index = re.lastIndex;
    if (match[1]) tokens.push({ type: 'param', value: match[1] });
    else if (match[2] !== undefined) tokens.push({ type: 'number', value: Number(match[2]) });
    else if (match[3] !== undefined || match[4] !== undefined) {
      tokens.push({ type: 'string', value: (match[3] ?? match[4]).replace(/\\(.)/g, (_, char) => ({ n: '\n', t: '\t', r: '\r' })[char] ?? char) });
    } else if (match[5]) tokens.push(keywords.has(match[5].toUpperCase()) ? { type: 'kw', value: match[5].toUpperCase(), raw: match[5] } : { type: 'ident', value: match[5] });
    else if (match[6]) tokens.push({ type: 'op', value: match[6] });
  }
  return tokens;
}

function parse(text, parameters) {
  const tokens = tokenize(text);
  let position = 0;
  const peek = (offset = 0) => tokens[position + offset];
  const isKw = (value, offset = 0) => peek(offset)?.type === 'kw' && peek(offset).value === value;
  const isOp = (value, offset = 0) => peek(offset)?.type === 'op' && peek(offset).value === value;
  const take = () => tokens[position++];
  const expectKw = value => { if (!isKw(value)) throw bad(`Syntax error: expected ${value}.`); return take(); };
  const expectOp = value => { if (!isOp(value)) throw bad(`Syntax error: expected '${value}'.`); return take(); };
  const param = name => {
    if (!parameters.has(name)) throw bad(`The parameter '${name}' was not supplied.`);
    return parameters.get(name);
  };
  let alias;

  function primary() {
    const token = peek();
    if (!token) throw bad('Syntax error: unexpected end of query.');
    if (token.type === 'number' || token.type === 'string') { take(); return { kind: 'literal', value: token.value }; }
    if (token.type === 'param') { take(); return { kind: 'literal', value: param(token.value) }; }
    if (token.type === 'kw' && ['TRUE', 'FALSE', 'NULL', 'UNDEFINED'].includes(token.value)) {
      take(); return { kind: 'literal', value: { TRUE: true, FALSE: false, NULL: null, UNDEFINED: undefined }[token.value] };
    }
    if (isOp('(')) { take(); const inner = expression(); expectOp(')'); return inner; }
    if (isOp('[')) {
      take(); const items = [];
      while (!isOp(']')) { items.push(expression()); if (!isOp(']')) expectOp(','); }
      take(); return { kind: 'array', items };
    }
    if (isOp('{')) {
      take(); const entries = [];
      while (!isOp('}')) {
        const key = take();
        if (!key || !['ident', 'string'].includes(key.type)) throw bad('Syntax error in object literal.');
        expectOp(':'); entries.push([key.value, expression()]);
        if (!isOp('}')) expectOp(',');
      }
      take(); return { kind: 'object', entries };
    }
    if (token.type === 'ident' && isOp('(', 1)) {
      take(); take();
      const name = token.value.toUpperCase(), args = [];
      while (!isOp(')')) { args.push(expression()); if (!isOp(')')) expectOp(','); }
      take();
      if (!['VECTORDISTANCE', 'FULLTEXTSCORE', 'RRF', 'COUNT', ...scalarFunctions, ...fullTextFunctions].includes(name)) {
        throw unsupported(`The function '${token.value}' is not supported by the local Cosmos evaluator.`);
      }
      if (name === 'IS_DEFINED' && args.length !== 1) throw bad('IS_DEFINED requires exactly one argument.');
      return { kind: 'call', name, args };
    }
    if (token.type === 'ident') {
      if (token.value !== alias) throw bad(`Identifier '${token.value}' could not be resolved.`);
      take(); const segments = [];
      for (;;) {
        if (isOp('.')) { take(); const name = take(); if (name?.type !== 'ident' && name?.type !== 'kw') throw bad('Syntax error in property path.'); segments.push(name.raw ?? name.value); }
        else if (isOp('[')) { take(); const key = take(); if (!['string', 'number'].includes(key?.type)) throw unsupported('Only literal property indexers are supported locally.'); segments.push(key.value); expectOp(']'); }
        else break;
      }
      return { kind: 'path', segments };
    }
    throw bad(`Syntax error near '${token.value}'.`);
  }
  function comparison() {
    const left = primary();
    if (isKw('IN') || isKw('BETWEEN') || isKw('LIKE')) throw unsupported(`${peek().value} is not supported by the local Cosmos evaluator.`);
    if (peek()?.type === 'op' && ['=', '!=', '<>', '<', '>', '<=', '>='].includes(peek().value)) {
      const op = take().value; return { kind: 'compare', op: op === '<>' ? '!=' : op, left, right: primary() };
    }
    return left;
  }
  function negation() { if (isKw('NOT')) { take(); return { kind: 'not', value: negation() }; } return comparison(); }
  function conjunction() { let left = negation(); while (isKw('AND')) { take(); left = { kind: 'and', left, right: negation() }; } return left; }
  function expression() { let left = conjunction(); while (isKw('OR')) { take(); left = { kind: 'or', left, right: conjunction() }; } return left; }
  function integer(label) {
    const token = take();
    const value = token?.type === 'param' ? param(token.value) : token?.value;
    if (!Number.isSafeInteger(value) || value < 0) throw bad(`${label} requires a non-negative integer.`);
    return value;
  }

  expectKw('SELECT');
  if (isKw('DISTINCT')) throw unsupported('DISTINCT is not supported by the local Cosmos evaluator.');
  let top = null;
  if (isKw('TOP')) { take(); top = integer('TOP'); }
  // The FROM alias is needed while parsing projections, so find it first.
  const fromIndex = tokens.findIndex((token, index) => index >= position && token.type === 'kw' && token.value === 'FROM');
  if (fromIndex < 0 || tokens[fromIndex + 1]?.type !== 'ident') throw bad('Syntax error: a FROM clause is required.');
  alias = tokens[fromIndex + 1].value;
  let select;
  if (isOp('*')) { take(); select = { kind: 'star' }; }
  else if (isKw('VALUE')) { take(); select = { kind: 'value', expr: expression() }; }
  else {
    const items = [];
    do {
      if (items.length) take();
      const expr = expression();
      let name = null;
      if (isKw('AS')) { take(); name = take()?.value; }
      else if (peek()?.type === 'ident') name = take().value;
      items.push({ expr, name });
    } while (isOp(','));
    select = { kind: 'list', items };
  }
  expectKw('FROM'); take();
  if (isKw('JOIN')) throw unsupported('JOIN is not supported by the local Cosmos evaluator.');
  let where = null, order = null, offset = 0, limit = null;
  if (isKw('WHERE')) { take(); where = expression(); }
  if (isKw('GROUP')) throw unsupported('GROUP BY is not supported by the local Cosmos evaluator.');
  if (isKw('ORDER')) {
    take(); expectKw('BY');
    if (isKw('RANK')) { take(); order = { rank: expression() }; }
    else {
      const items = [];
      do {
        if (items.length) take();
        const expr = expression();
        const descending = isKw('DESC') ? (take(), true) : isKw('ASC') ? (take(), false) : false;
        items.push({ expr, descending });
      } while (isOp(','));
      order = { items };
    }
  }
  if (isKw('OFFSET')) { take(); offset = integer('OFFSET'); expectKw('LIMIT'); limit = integer('LIMIT'); }
  if (position < tokens.length) throw bad(`Syntax error near '${peek().value}'.`);
  return { top, select, where, order, offset, limit };
}

function walk(node, visit) {
  if (!node || typeof node !== 'object' || node.kind === 'literal') return;
  visit(node);
  for (const child of [node.left, node.right, node.value, node.expr, ...(node.args ?? []), ...(node.items ?? []), ...(node.entries ?? []).map(entry => entry[1])]) walk(child, visit);
}

function validate(ast) {
  const allowedAtRoot = (node, where, context) => walk(node, child => {
    if (child.kind !== 'call') return;
    if (child.name === 'FULLTEXTSCORE' && where !== 'rank') throw bad('FullTextScore can only be used in an ORDER BY RANK clause.');
    if (child.name === 'RRF' && !(where === 'rank' && child === node)) throw bad('RRF can only be used as the ORDER BY RANK expression.');
    if (child.name === 'COUNT' && !(where === 'value' && child === node && context === 'count')) throw unsupported('Only SELECT VALUE COUNT(1) aggregates are supported locally.');
  });
  if (ast.select.kind === 'value') allowedAtRoot(ast.select.expr, 'value', ast.select.expr.kind === 'call' && ast.select.expr.name === 'COUNT' ? 'count' : null);
  if (ast.select.kind === 'list') ast.select.items.forEach(item => allowedAtRoot(item.expr, 'select'));
  allowedAtRoot(ast.where, 'where');
  if (ast.order?.items) ast.order.items.forEach(item => allowedAtRoot(item.expr, 'order'));
  if (ast.order?.rank) {
    const rank = ast.order.rank;
    if (rank.kind !== 'call' || !['FULLTEXTSCORE', 'RRF'].includes(rank.name)) throw bad('ORDER BY RANK requires FullTextScore or RRF.');
    allowedAtRoot(rank, 'rank');
    if (rank.name === 'RRF') {
      const components = rank.args.at(-1)?.kind === 'array' ? rank.args.slice(0, -1) : rank.args;
      if (components.length < 2 || components.some(arg => arg.kind !== 'call' || !['VECTORDISTANCE', 'FULLTEXTSCORE'].includes(arg.name))) {
        throw bad('RRF requires at least two VectorDistance or FullTextScore arguments.');
      }
    }
  }
}

function shallow(work) {
  try { return work(); } catch (error) { throw isStackOverflow(error) ? new CosmosQueryError(400, 'The query is nested too deeply.') : error; }
}

/** Parses a Cosmos SQL query spec ({ query, parameters }) into an executable form. */
export function compileQuery({ query, parameters = [] } = {}) {
  if (typeof query !== 'string' || query.length > 262144) throw new CosmosQueryError(400, 'A query string is required.');
  const values = new Map((Array.isArray(parameters) ? parameters : []).map(item => [item?.name, item?.value]));
  const ast = shallow(() => { const parsed = parse(query.trim(), values); validate(parsed); return parsed; });
  const count = ast.select.kind === 'value' && ast.select.expr.kind === 'call' && ast.select.expr.name === 'COUNT';
  return { ...ast, count };
}

const typeRank = value => value === undefined ? 0 : value === null ? 1 : typeof value === 'boolean' ? 2 : typeof value === 'number' ? 3 : typeof value === 'string' ? 4 : 5;
function compareValues(left, right) {
  const leftRank = typeRank(left), rightRank = typeRank(right);
  if (leftRank !== rightRank) return leftRank - rightRank;
  if (leftRank >= 5) return 0;
  return left === right ? 0 : left < right ? -1 : 1;
}

const stopWords = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it', 'of', 'on', 'or', 'the', 'to', 'was', 'with']);
/** Lower-cases, splits on non-alphanumerics, drops English stop words and folds simple plurals. */
export function fullTextTerms(text) {
  if (typeof text !== 'string') return [];
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(term => term && !stopWords.has(term))
    .map(term => term.length > 3 && term.endsWith('s') && !term.endsWith('ss') ? term.slice(0, -1) : term);
}

const policyPath = segments => '/' + segments.join('/');
function readPath(item, segments) {
  let value = item;
  for (const segment of segments) {
    if (value === null || typeof value !== 'object') return undefined;
    value = value[segment];
  }
  return value;
}

function vectorScore(left, right, distanceFunction) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length || !left.length
    || left.some(value => typeof value !== 'number') || right.some(value => typeof value !== 'number')) return undefined;
  let dot = 0, leftNorm = 0, rightNorm = 0, squared = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index]; leftNorm += left[index] ** 2; rightNorm += right[index] ** 2;
    squared += (left[index] - right[index]) ** 2;
  }
  if (distanceFunction === 'dotproduct') return dot;
  if (distanceFunction === 'euclidean') return Math.sqrt(squared);
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : undefined;
}

function createContext(items, container = {}) {
  const embeddings = new Map((container.vectorEmbeddingPolicy?.vectorEmbeddings ?? []).map(entry => [entry.path, entry]));
  const fullTextPaths = new Set((container.fullTextPolicy?.fullTextPaths ?? []).map(entry => entry.path));
  const stats = new Map();
  const corpus = path => {
    if (!stats.has(path)) {
      const segments = path.slice(1).split('/');
      const documents = items.map(item => fullTextTerms(readPath(item, segments)));
      const frequency = new Map();
      for (const terms of documents) for (const term of new Set(terms)) frequency.set(term, (frequency.get(term) ?? 0) + 1);
      const average = documents.reduce((sum, terms) => sum + terms.length, 0) / Math.max(1, documents.length);
      stats.set(path, { count: documents.length, frequency, average });
    }
    return stats.get(path);
  };
  return { embeddings, fullTextPaths, corpus, enforceFullTextPolicy: Boolean(container.fullTextPolicy || container.enforceFullTextPolicy) };
}

function evaluate(node, item, context) {
  switch (node.kind) {
    case 'literal': return node.value;
    case 'path': return readPath(item, node.segments);
    case 'array': return node.items.map(child => evaluate(child, item, context));
    case 'object': return Object.fromEntries(node.entries.map(([key, child]) => [key, evaluate(child, item, context)]));
    case 'not': { const value = evaluate(node.value, item, context); return typeof value === 'boolean' ? !value : undefined; }
    case 'and': case 'or': {
      const left = evaluate(node.left, item, context), right = evaluate(node.right, item, context);
      if (node.kind === 'and') return left === false || right === false ? false : left === true && right === true ? true : undefined;
      return left === true || right === true ? true : left === false && right === false ? false : undefined;
    }
    case 'compare': {
      const left = evaluate(node.left, item, context), right = evaluate(node.right, item, context);
      if (left === undefined || right === undefined) return undefined;
      if (node.op === '=' || node.op === '!=') {
        const equal = JSON.stringify(left) === JSON.stringify(right);
        return node.op === '=' ? equal : !equal;
      }
      if (typeRank(left) !== typeRank(right) || typeRank(left) >= 5 || typeRank(left) <= 1) return undefined;
      return { '<': left < right, '>': left > right, '<=': left <= right, '>=': left >= right }[node.op];
    }
    case 'call': return call(node, item, context);
    default: throw unsupported('This expression is not supported by the local Cosmos evaluator.');
  }
}

function fullTextPath(node, context) {
  const target = node.args[0];
  if (target?.kind !== 'path') throw bad(`${node.name} requires a property path as its first argument.`);
  const path = policyPath(target.segments);
  if (context.enforceFullTextPolicy && !context.fullTextPaths.has(path)) {
    throw bad(`The path '${path}' is not included in the container full text policy.`);
  }
  return { target, path };
}

function searchTerms(node, item, context) {
  return node.args.slice(1).flatMap(arg => {
    const value = evaluate(arg, item, context);
    return (Array.isArray(value) ? value : [value]).flatMap(fullTextTerms);
  });
}

function vectorDistance(node, item, context) {
  const [first, second, , optionsNode] = node.args;
  if (node.args.length < 2 || node.args.length > 4) throw bad('VectorDistance requires two vector arguments and optional bruteForce and options arguments.');
  const options = optionsNode ? evaluate(optionsNode, item, context) : {};
  const embedding = first.kind === 'path' ? context.embeddings.get(policyPath(first.segments)) : undefined;
  const query = evaluate(second, item, context);
  if (embedding && second.kind !== 'path' && Array.isArray(query) && query.length !== embedding.dimensions) {
    throw bad(`The query vector has ${query.length} dimensions but the vector embedding policy for path '${embedding.path}' specifies ${embedding.dimensions}.`);
  }
  const distanceFunction = String(options?.distanceFunction ?? embedding?.distanceFunction ?? 'cosine').toLowerCase();
  if (!['cosine', 'dotproduct', 'euclidean'].includes(distanceFunction)) throw bad(`The distance function '${options.distanceFunction}' is not valid.`);
  return { score: vectorScore(evaluate(first, item, context), query, distanceFunction), ascending: distanceFunction === 'euclidean' };
}

function fullTextScore(node, item, context) {
  const { target, path } = fullTextPath(node, context);
  const terms = [...new Set(searchTerms(node, item, context))];
  const documentTerms = fullTextTerms(readPath(item, target.segments));
  const { count, frequency, average } = context.corpus(path);
  let score = 0;
  for (const term of terms) {
    const occurrences = documentTerms.filter(value => value === term).length;
    if (!occurrences) continue;
    const documents = frequency.get(term) ?? 0;
    const idf = Math.log(1 + (count - documents + 0.5) / (documents + 0.5));
    score += idf * (occurrences * 2.2) / (occurrences + 1.2 * (0.25 + 0.75 * documentTerms.length / (average || 1)));
  }
  return score;
}

function call(node, item, context) {
  const args = () => node.args.map(arg => evaluate(arg, item, context));
  switch (node.name) {
    case 'VECTORDISTANCE': return vectorDistance(node, item, context).score;
    case 'FULLTEXTSCORE': return fullTextScore(node, item, context);
    case 'FULLTEXTCONTAINS': case 'FULLTEXTCONTAINSALL': case 'FULLTEXTCONTAINSANY': {
      const { target } = fullTextPath(node, context);
      if (node.args.length < 2) throw bad(`${node.name} requires at least one search term.`);
      const present = new Set(fullTextTerms(readPath(item, target.segments)));
      if (node.name === 'FULLTEXTCONTAINS') {
        if (node.args.length !== 2) throw bad('FullTextContains takes exactly one search string.');
        const terms = searchTerms(node, item, context);
        return terms.length > 0 && terms.every(term => present.has(term));
      }
      // Each argument is one keyword or phrase; a phrase matches when all of its terms are present.
      const phrases = node.args.slice(1).map(arg => fullTextTerms(evaluate(arg, item, context))).filter(terms => terms.length);
      const matches = phrases.map(terms => terms.every(term => present.has(term)));
      return node.name === 'FULLTEXTCONTAINSALL' ? matches.length > 0 && matches.every(Boolean) : matches.some(Boolean);
    }
    case 'IS_DEFINED': return evaluate(node.args[0], item, context) !== undefined;
    case 'ARRAY_CONTAINS': { const [array, value] = args(); return Array.isArray(array) ? array.some(entry => JSON.stringify(entry) === JSON.stringify(value)) : undefined; }
    case 'ARRAY_LENGTH': { const [array] = args(); return Array.isArray(array) ? array.length : undefined; }
    case 'CONTAINS': case 'STARTSWITH': {
      const [text, search, ignoreCase] = args();
      if (typeof text !== 'string' || typeof search !== 'string') return undefined;
      const [left, right] = ignoreCase === true ? [text.toLowerCase(), search.toLowerCase()] : [text, search];
      return node.name === 'CONTAINS' ? left.includes(right) : left.startsWith(right);
    }
    case 'LOWER': case 'UPPER': { const [text] = args(); return typeof text === 'string' ? (node.name === 'LOWER' ? text.toLowerCase() : text.toUpperCase()) : undefined; }
    default: throw unsupported(`The function '${node.name}' is not supported here.`);
  }
}

function rankComponent(node, rows, context) {
  const scored = rows.map(row => {
    if (node.name === 'VECTORDISTANCE') {
      const { score, ascending } = vectorDistance(node, row, context);
      return { row, score, ascending };
    }
    const score = fullTextScore(node, row, context);
    return { row, score: score > 0 ? score : undefined, ascending: false };
  }).filter(entry => entry.score !== undefined);
  scored.sort((left, right) => left.ascending ? left.score - right.score : right.score - left.score);
  return new Map(scored.map((entry, index) => [entry.row, index + 1]));
}

function project(ast, row, context) {
  if (ast.select.kind === 'star') return row;
  if (ast.select.kind === 'value') return evaluate(ast.select.expr, row, context);
  const output = {};
  ast.select.items.forEach((item, index) => {
    const name = item.name ?? (item.expr.kind === 'path' && item.expr.segments.length ? String(item.expr.segments.at(-1)) : `$${index + 1}`);
    const value = evaluate(item.expr, row, context);
    // Azure omits projected properties that are undefined on an item.
    if (value !== undefined) output[name] = value;
  });
  return output;
}

/**
 * Runs a compiled query over one partition's items. `container` is the container resource
 * (vectorEmbeddingPolicy, fullTextPolicy) used for vector defaults and policy checks.
 */
export const runQuery = (...given) => shallow(() => run(...given));

function run(compiled, items, container = {}) {
  const context = createContext(items, container);
  let rows = compiled.where ? items.filter(item => evaluate(compiled.where, item, context) === true) : [...items];
  if (compiled.count) return [rows.length];
  if (compiled.order?.rank) {
    const rank = compiled.order.rank;
    if (rank.name === 'FULLTEXTSCORE') {
      const scores = new Map(rows.map(row => [row, fullTextScore(rank, row, context)]));
      rows = [...rows].sort((left, right) => scores.get(right) - scores.get(left));
    } else {
      const last = rank.args.at(-1);
      const components = last.kind === 'array' ? rank.args.slice(0, -1) : rank.args;
      const weights = last.kind === 'array' ? evaluate(last, null, context) : components.map(() => 1);
      if (weights.length !== components.length || weights.some(weight => typeof weight !== 'number')) {
        throw bad('RRF weights must be an array of numbers with one weight per component.');
      }
      const ranks = components.map(component => rankComponent(component, rows, context));
      const fused = new Map(rows.map(row => [row, ranks.reduce((sum, ranking, index) =>
        ranking.has(row) ? sum + weights[index] / (60 + ranking.get(row)) : sum, 0)]));
      rows = rows.filter(row => ranks.some(ranking => ranking.has(row))).sort((left, right) => fused.get(right) - fused.get(left));
    }
  } else if (compiled.order?.items) {
    const keyed = rows.map(row => ({ row, keys: compiled.order.items.map(item => {
      if (item.expr.kind === 'call' && item.expr.name === 'VECTORDISTANCE') {
        const { score, ascending } = vectorDistance(item.expr, row, context);
        // Vector ordering is always most similar first, whatever direction is written.
        return { value: score, vector: true, descending: !ascending };
      }
      return { value: evaluate(item.expr, row, context), descending: item.descending };
    }) }));
    rows = keyed.filter(entry => entry.keys.every(key => !key.vector || key.value !== undefined)).sort((left, right) => {
      for (let index = 0; index < left.keys.length; index += 1) {
        const order = compareValues(left.keys[index].value, right.keys[index].value);
        if (order) return left.keys[index].descending ? -order : order;
      }
      return 0;
    }).map(entry => entry.row);
  }
  rows = rows.slice(compiled.offset, compiled.limit === null ? undefined : compiled.offset + compiled.limit);
  if (compiled.top !== null) rows = rows.slice(0, compiled.top);
  const output = rows.map(row => project(compiled, row, context));
  return compiled.select.kind === 'value' ? output.filter(value => value !== undefined) : output;
}
