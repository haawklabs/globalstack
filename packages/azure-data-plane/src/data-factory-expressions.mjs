import { randomUUID } from 'node:crypto';
import { parseBoundedJson } from '../../core/src/json-limits.mjs';

// Azure Data Factory expression language: a bounded subset of the workflow
// definition language functions plus the ADF system functions.

export class ExpressionError extends Error {
  constructor(message) {
    super(message);
    this.code = 'InvalidTemplate';
  }
}

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function tokenize(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) { index += 1; continue; }
    if (char === '\'') {
      let value = '';
      index += 1;
      for (;;) {
        if (index >= text.length) throw new ExpressionError(`The expression '${text}' is not valid: the string literal is not terminated.`);
        if (text[index] === '\'') {
          if (text[index + 1] === '\'') { value += '\''; index += 2; continue; }
          index += 1;
          break;
        }
        value += text[index];
        index += 1;
      }
      tokens.push({ type: 'string', value });
      continue;
    }
    const number = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(index));
    if (number && (char !== '-' || !tokens.length || ['(', ',', '['].includes(tokens.at(-1).value))) {
      tokens.push({ type: 'number', value: Number(number[0]) });
      index += number[0].length;
      continue;
    }
    const identifier = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(index));
    if (identifier) {
      tokens.push({ type: 'identifier', value: identifier[0] });
      index += identifier[0].length;
      continue;
    }
    if (char === '?' && (text[index + 1] === '.' || text[index + 1] === '[')) {
      tokens.push({ type: 'punct', value: `?${text[index + 1]}` });
      index += 2;
      continue;
    }
    if ('(),.[]'.includes(char)) {
      tokens.push({ type: 'punct', value: char });
      index += 1;
      continue;
    }
    throw new ExpressionError(`The expression '${text}' is not valid: unexpected character '${char}'.`);
  }
  return tokens;
}

function parse(text) {
  const tokens = tokenize(text);
  let position = 0;
  const peek = () => tokens[position];
  const expect = value => {
    const token = tokens[position];
    if (!token || token.value !== value) throw new ExpressionError(`The expression '${text}' is not valid: expected '${value}'.`);
    position += 1;
  };
  function expression() {
    const token = tokens[position];
    if (!token) throw new ExpressionError(`The expression '${text}' is not valid: unexpected end.`);
    let node;
    position += 1;
    if (token.type === 'string' || token.type === 'number') node = { kind: 'literal', value: token.value };
    else if (token.type === 'identifier') {
      const lowered = token.value.toLowerCase();
      if (peek()?.value === '(') {
        position += 1;
        const args = [];
        if (peek()?.value !== ')') {
          for (;;) {
            args.push(expression());
            if (peek()?.value === ',') { position += 1; continue; }
            break;
          }
        }
        expect(')');
        node = { kind: 'call', name: lowered, args };
      } else if (['true', 'false', 'null'].includes(lowered)) {
        node = { kind: 'literal', value: lowered === 'null' ? null : lowered === 'true' };
      } else throw new ExpressionError(`The expression '${text}' is not valid: '${token.value}' is not a function call.`);
    } else throw new ExpressionError(`The expression '${text}' is not valid: unexpected '${token.value}'.`);
    for (;;) {
      const next = peek();
      if (!next) break;
      if (next.value === '.' || next.value === '?.') {
        position += 1;
        const name = tokens[position];
        if (!name || name.type !== 'identifier') throw new ExpressionError(`The expression '${text}' is not valid: expected a property name.`);
        position += 1;
        node = { kind: 'member', target: node, property: { kind: 'literal', value: name.value }, safe: next.value === '?.' };
      } else if (next.value === '[' || next.value === '?[') {
        position += 1;
        const property = expression();
        expect(']');
        node = { kind: 'member', target: node, property, safe: next.value === '?[' };
      } else break;
    }
    return node;
  }
  const root = expression();
  if (position !== tokens.length) throw new ExpressionError(`The expression '${text}' is not valid: unexpected '${tokens[position].value}'.`);
  return root;
}

const parsedCache = new Map();
function parseCached(text) {
  if (!parsedCache.has(text)) {
    if (parsedCache.size > 2000) parsedCache.clear();
    parsedCache.set(text, parse(text));
  }
  return parsedCache.get(text);
}

export function stringify(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return String(value);
  return JSON.stringify(value);
}

function describe(value) {
  if (value === null || value === undefined) return 'Null';
  if (Array.isArray(value)) return 'Array';
  if (typeof value === 'string') return 'String';
  if (typeof value === 'boolean') return 'Boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'Integer' : 'Float';
  return 'Object';
}

function member(target, key, safe, source) {
  if (target === null || target === undefined) {
    if (safe) return null;
    throw new ExpressionError(`The expression '${source}' cannot be evaluated because property '${key}' cannot be selected. Property selection is not supported on values of type 'Null'.`);
  }
  if (Array.isArray(target) || typeof target === 'string') {
    if (typeof key === 'number' || /^\d+$/.test(String(key))) {
      const index = Number(key);
      if (index < target.length) return target[index];
      if (safe) return null;
      throw new ExpressionError(`The template language expression '${source}' cannot be evaluated because array index '${index}' is outside bounds (0, ${target.length - 1}) of array.`);
    }
    if (safe) return null;
    throw new ExpressionError(`The expression '${source}' cannot be evaluated because property '${key}' cannot be selected. Property selection is not supported on values of type '${describe(target)}'.`);
  }
  if (!plain(target)) {
    if (safe) return null;
    throw new ExpressionError(`The expression '${source}' cannot be evaluated because property '${key}' cannot be selected. Property selection is not supported on values of type '${describe(target)}'.`);
  }
  const name = String(key);
  if (Object.hasOwn(target, name)) return target[name];
  const match = Object.keys(target).find(candidate => candidate.toLowerCase() === name.toLowerCase());
  if (match !== undefined) return target[match];
  if (safe) return null;
  throw new ExpressionError(`The expression '${source}' cannot be evaluated because property '${name}' doesn't exist, available properties are '${Object.keys(target).join(', ')}'.`);
}

export function parseTimestamp(value, functionName = 'formatDateTime') {
  if (value instanceof Date) return value;
  const text = String(value ?? '');
  const trimmed = text.trim().replace(/(\.\d{3})\d+/, '$1');
  // Data Factory reads a timestamp without an offset as UTC; JavaScript would read it as local time.
  const normalized = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed) ? `${trimmed}Z` : trimmed;
  const date = new Date(normalized);
  if (!trimmed || Number.isNaN(date.getTime())) {
    throw new ExpressionError(`In function '${functionName}', the value provided for date time string '${text}' was not valid. The datetime string must match ISO 8601 format.`);
  }
  return date;
}

const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const standardFormats = {
  o: 'yyyy-MM-ddTHH:mm:ss.fffffffK',
  O: 'yyyy-MM-ddTHH:mm:ss.fffffffK',
  s: 'yyyy-MM-ddTHH:mm:ss',
  u: 'yyyy-MM-dd HH:mm:ssZ',
  R: 'ddd, dd MMM yyyy HH:mm:ss \'GMT\'',
  r: 'ddd, dd MMM yyyy HH:mm:ss \'GMT\'',
  d: 'MM/dd/yyyy',
  D: 'dddd, dd MMMM yyyy',
  t: 'h:mm tt',
  T: 'h:mm:ss tt',
  g: 'MM/dd/yyyy h:mm tt',
  G: 'MM/dd/yyyy h:mm:ss tt',
};

// .NET custom date and time format strings, rendered in UTC.
export function formatDateTime(date, format = 'o') {
  const pattern = standardFormats[format] ?? format;
  const pad = (value, width) => String(value).padStart(width, '0');
  const ticks = String(date.getUTCMilliseconds()).padStart(3, '0') + '0000';
  let output = '';
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index];
    if (char === '\'' || char === '"') {
      const end = pattern.indexOf(char, index + 1);
      output += pattern.slice(index + 1, end < 0 ? pattern.length : end);
      index = end < 0 ? pattern.length : end + 1;
      continue;
    }
    if (char === '\\') { output += pattern[index + 1] ?? ''; index += 2; continue; }
    let run = 1;
    while (pattern[index + run] === char) run += 1;
    const hours = date.getUTCHours();
    switch (char) {
      case 'y': output += run <= 2 ? pad(date.getUTCFullYear() % 100, run) : pad(date.getUTCFullYear(), run); break;
      case 'M': output += run >= 4 ? monthNames[date.getUTCMonth()] : run === 3 ? monthNames[date.getUTCMonth()].slice(0, 3) : pad(date.getUTCMonth() + 1, run); break;
      case 'd': output += run >= 4 ? dayNames[date.getUTCDay()] : run === 3 ? dayNames[date.getUTCDay()].slice(0, 3) : pad(date.getUTCDate(), run); break;
      case 'H': output += pad(hours, Math.min(run, 2)); break;
      case 'h': output += pad(hours % 12 || 12, Math.min(run, 2)); break;
      case 'm': output += pad(date.getUTCMinutes(), Math.min(run, 2)); break;
      case 's': output += pad(date.getUTCSeconds(), Math.min(run, 2)); break;
      case 'f': output += ticks.slice(0, Math.min(run, 7)); break;
      case 'F': output += ticks.slice(0, Math.min(run, 7)).replace(/0+$/, ''); break;
      case 't': output += (hours < 12 ? 'AM' : 'PM').slice(0, run === 1 ? 1 : 2); break;
      case 'K': output += 'Z'; break;
      case 'z': output += run >= 3 ? '+00:00' : run === 2 ? '+00' : '+0'; break;
      default: output += char.repeat(run);
    }
    index += run;
  }
  return output;
}

function toNumber(value, functionName, integer) {
  if (typeof value === 'number') return integer ? Math.trunc(value) : value;
  if (typeof value === 'boolean' && !integer) return value ? 1 : 0;
  const text = String(value ?? '').trim();
  if (integer ? /^[+-]?\d+$/.test(text) : /^[+-]?(\d+(?:\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(text)) return Number(text);
  throw new ExpressionError(`The template language function '${functionName}' was invoked with a parameter that is not valid. The value cannot be converted to the target type.`);
}

function arity(name, args, min, max = min) {
  if (args.length < min || args.length > max) {
    throw new ExpressionError(`The template language function '${name}' must have ${min === max ? min : `between ${min} and ${max}`} parameter(s).`);
  }
}

function deepEqual(left, right) {
  if (left === right) return true;
  if (typeof left !== typeof right || left === null || right === null || typeof left !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left), rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every(key => deepEqual(left[key], right[key]));
}

function compare(name, left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left === 'string' && typeof right === 'string') return left < right ? -1 : left > right ? 1 : 0;
  throw new ExpressionError(`The template language function '${name}' expects parameters of matching numeric or string types.`);
}

function addTime(name, args, unitMs) {
  arity(name, args, 2, 3);
  const date = new Date(parseTimestamp(args[0], name).getTime() + toNumber(args[1], name, false) * unitMs);
  return formatDateTime(date, args[2] ?? 'o');
}

function sequence(name, value) {
  if (typeof value === 'string' || Array.isArray(value)) return value;
  throw new ExpressionError(`The template language function '${name}' expects its first parameter to be an array or a string. The provided value is of type '${describe(value)}'.`);
}

const functions = {
  concat: args => args.map(stringify).join(''),
  equals: args => { arity('equals', args, 2); return deepEqual(args[0], args[1]); },
  not: args => { arity('not', args, 1); return !args[0]; },
  greater: args => { arity('greater', args, 2); return compare('greater', args[0], args[1]) > 0; },
  greaterorequals: args => { arity('greaterOrEquals', args, 2); return compare('greaterOrEquals', args[0], args[1]) >= 0; },
  less: args => { arity('less', args, 2); return compare('less', args[0], args[1]) < 0; },
  lessorequals: args => { arity('lessOrEquals', args, 2); return compare('lessOrEquals', args[0], args[1]) <= 0; },
  string: args => { arity('string', args, 1); return stringify(args[0]); },
  int: args => { arity('int', args, 1); return toNumber(args[0], 'int', true); },
  float: args => { arity('float', args, 1); return toNumber(args[0], 'float', false); },
  bool: args => {
    arity('bool', args, 1);
    const value = args[0];
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (/^(true|false)$/i.test(String(value))) return String(value).toLowerCase() === 'true';
    throw new ExpressionError(`The template language function 'bool' was invoked with a parameter that is not valid. The value cannot be converted to the target type.`);
  },
  json: args => {
    arity('json', args, 1);
    if (typeof args[0] !== 'string') return args[0];
    try { return parseBoundedJson(args[0]); }
    catch { throw new ExpressionError(`The template language function 'json' parameter is not valid. The provided value '${args[0]}' cannot be parsed.`); }
  },
  array: args => { arity('array', args, 1); return [args[0]]; },
  createarray: args => [...args],
  length: args => {
    arity('length', args, 1);
    const value = args[0];
    if (typeof value === 'string' || Array.isArray(value)) return value.length;
    if (plain(value)) return Object.keys(value).length;
    throw new ExpressionError(`The template language function 'length' expects its parameter to be an array or a string. The provided value is of type '${describe(value)}'.`);
  },
  empty: args => {
    arity('empty', args, 1);
    const value = args[0];
    if (value === null || value === undefined) return true;
    if (typeof value === 'string' || Array.isArray(value)) return value.length === 0;
    if (plain(value)) return Object.keys(value).length === 0;
    return false;
  },
  contains: args => {
    arity('contains', args, 2);
    const [collection, item] = args;
    if (typeof collection === 'string') return collection.includes(stringify(item));
    if (Array.isArray(collection)) return collection.some(entry => deepEqual(entry, item));
    if (plain(collection)) return Object.hasOwn(collection, stringify(item));
    throw new ExpressionError(`The template language function 'contains' expects its first parameter to be a dictionary, an array, or a string. The provided value is of type '${describe(collection)}'.`);
  },
  first: args => { arity('first', args, 1); return args[0]?.[0] ?? null; },
  last: args => { arity('last', args, 1); const value = args[0]; return value?.length ? value[value.length - 1] : null; },
  join: args => {
    arity('join', args, 2);
    if (!Array.isArray(args[0])) throw new ExpressionError('The template language function \'join\' expects its first parameter to be an array.');
    return args[0].map(stringify).join(stringify(args[1]));
  },
  split: args => { arity('split', args, 2); return stringify(args[0]).split(stringify(args[1])); },
  substring: args => {
    arity('substring', args, 2, 3);
    const text = stringify(args[0]), start = toNumber(args[1], 'substring', true);
    const length = args.length === 3 ? toNumber(args[2], 'substring', true) : text.length - start;
    if (start < 0 || length < 0 || start + length > text.length) {
      throw new ExpressionError('The template language function \'substring\' parameters are out of range: \'start index\' and \'length\' must be non-negative integers and their sum must be no larger than the length of the string.');
    }
    return text.slice(start, start + length);
  },
  replace: args => { arity('replace', args, 3); return stringify(args[0]).split(stringify(args[1])).join(stringify(args[2])); },
  tolower: args => { arity('toLower', args, 1); return stringify(args[0]).toLowerCase(); },
  toupper: args => { arity('toUpper', args, 1); return stringify(args[0]).toUpperCase(); },
  trim: args => { arity('trim', args, 1); return stringify(args[0]).trim(); },
  indexof: args => { arity('indexOf', args, 2); return stringify(args[0]).toLowerCase().indexOf(stringify(args[1]).toLowerCase()); },
  lastindexof: args => { arity('lastIndexOf', args, 2); return stringify(args[0]).toLowerCase().lastIndexOf(stringify(args[1]).toLowerCase()); },
  startswith: args => { arity('startsWith', args, 2); return stringify(args[0]).toLowerCase().startsWith(stringify(args[1]).toLowerCase()); },
  endswith: args => { arity('endsWith', args, 2); return stringify(args[0]).toLowerCase().endsWith(stringify(args[1]).toLowerCase()); },
  guid: () => randomUUID(),
  base64: args => { arity('base64', args, 1); return Buffer.from(stringify(args[0])).toString('base64'); },
  base64tostring: args => { arity('base64ToString', args, 1); return Buffer.from(stringify(args[0]), 'base64').toString(); },
  uricomponent: args => { arity('uriComponent', args, 1); return encodeURIComponent(stringify(args[0])); },
  uricomponenttostring: args => {
    arity('uriComponentToString', args, 1);
    try { return decodeURIComponent(stringify(args[0])); }
    catch { throw new ExpressionError("The template language function 'uriComponentToString' was invoked with a parameter that is not valid. The value cannot be decoded."); }
  },
  coalesce: args => args.find(value => value !== null && value !== undefined) ?? null,
  union: args => {
    if (args.every(Array.isArray)) return args.flat().filter((value, index, all) => all.findIndex(other => deepEqual(other, value)) === index);
    return Object.assign({}, ...args);
  },
  intersection: args => {
    if (args.length && args.every(Array.isArray)) return args[0].filter(value => args.every(list => list.some(other => deepEqual(other, value))));
    if (!args.length || !args.every(plain)) throw new ExpressionError("The template language function 'intersection' expects its parameters to be all arrays or all objects.");
    return Object.fromEntries(Object.entries(args[0]).filter(([key, value]) => args.every(item => deepEqual(item[key], value))));
  },
  skip: args => { arity('skip', args, 2); return sequence('skip', args[0]).slice(toNumber(args[1], 'skip', true)); },
  take: args => { arity('take', args, 2); return sequence('take', args[0]).slice(0, toNumber(args[1], 'take', true)); },
  range: args => {
    arity('range', args, 2);
    const start = toNumber(args[0], 'range', true), count = toNumber(args[1], 'range', true);
    if (count < 0 || count > 100000) throw new ExpressionError('The template language function \'range\' count is out of range.');
    return Array.from({ length: count }, (_, index) => start + index);
  },
  add: args => { arity('add', args, 2); return toNumber(args[0], 'add', false) + toNumber(args[1], 'add', false); },
  sub: args => { arity('sub', args, 2); return toNumber(args[0], 'sub', false) - toNumber(args[1], 'sub', false); },
  mul: args => { arity('mul', args, 2); return toNumber(args[0], 'mul', false) * toNumber(args[1], 'mul', false); },
  div: args => {
    arity('div', args, 2);
    const left = toNumber(args[0], 'div', false), right = toNumber(args[1], 'div', false);
    if (right === 0) throw new ExpressionError('The template language function \'div\' cannot divide by zero.');
    return Number.isInteger(left) && Number.isInteger(right) ? Math.trunc(left / right) : left / right;
  },
  mod: args => {
    arity('mod', args, 2);
    const right = toNumber(args[1], 'mod', false);
    if (right === 0) throw new ExpressionError('The template language function \'mod\' cannot divide by zero.');
    return toNumber(args[0], 'mod', false) % right;
  },
  min: args => Math.min(...(args.length === 1 && Array.isArray(args[0]) ? args[0] : args).map(value => toNumber(value, 'min', false))),
  max: args => Math.max(...(args.length === 1 && Array.isArray(args[0]) ? args[0] : args).map(value => toNumber(value, 'max', false))),
  formatdatetime: args => { arity('formatDateTime', args, 1, 2); return formatDateTime(parseTimestamp(args[0]), args[1] ?? 'o'); },
  adddays: args => addTime('addDays', args, 86400000),
  addhours: args => addTime('addHours', args, 3600000),
  addminutes: args => addTime('addMinutes', args, 60000),
  addseconds: args => addTime('addSeconds', args, 1000),
  startofday: args => {
    arity('startOfDay', args, 1, 2);
    const date = parseTimestamp(args[0], 'startOfDay');
    return formatDateTime(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())), args[1] ?? 'o');
  },
  dayofweek: args => { arity('dayOfWeek', args, 1); return parseTimestamp(args[0], 'dayOfWeek').getUTCDay(); },
  dayofmonth: args => { arity('dayOfMonth', args, 1); return parseTimestamp(args[0], 'dayOfMonth').getUTCDate(); },
  dayofyear: args => {
    arity('dayOfYear', args, 1);
    const date = parseTimestamp(args[0], 'dayOfYear');
    return Math.floor((date - Date.UTC(date.getUTCFullYear(), 0, 1)) / 86400000) + 1;
  },
  ticks: args => { arity('ticks', args, 1); return parseTimestamp(args[0], 'ticks').getTime() * 10000 + 621355968000000000; },
};

const lazy = new Set(['if', 'and', 'or']);

// context: { now(), pipeline, variables, activity(name), item, dataset, linkedService, trigger }
export function evaluateExpression(text, context) {
  const root = parseCached(text);
  const source = text;
  function evaluate(node) {
    if (node.kind === 'literal') return node.value;
    if (node.kind === 'member') {
      const target = evaluate(node.target);
      return member(target, evaluate(node.property), node.safe, source);
    }
    const name = node.name;
    if (lazy.has(name)) {
      if (name === 'if') {
        arity('if', node.args, 3);
        const condition = evaluate(node.args[0]);
        if (typeof condition !== 'boolean') throw new ExpressionError('The template language function \'if\' expects its first parameter to be of type boolean.');
        return evaluate(node.args[condition ? 1 : 2]);
      }
      if (node.args.length < 1) throw new ExpressionError(`The template language function '${name}' must have at least one parameter.`);
      for (const arg of node.args) {
        const value = evaluate(arg);
        if (typeof value !== 'boolean') throw new ExpressionError(`The template language function '${name}' expects all of its parameters to be of type boolean.`);
        if (name === 'and' && !value) return false;
        if (name === 'or' && value) return true;
      }
      return name === 'and';
    }
    const args = node.args.map(evaluate);
    switch (name) {
      case 'pipeline':
        arity('pipeline', args, 0);
        return context.pipeline ?? {};
      case 'variables': {
        arity('variables', args, 1);
        const variables = context.variables ?? {};
        if (!Object.hasOwn(variables, args[0])) throw new ExpressionError(`The expression 'variables('${args[0]}')' cannot be evaluated because the variable '${args[0]}' is not defined.`);
        return variables[args[0]];
      }
      case 'activity':
        arity('activity', args, 1);
        if (!context.activity) throw new ExpressionError(`The output of activity '${args[0]}' can't be referenced since it is either not an ancestor to the current activity or does not exist`);
        return context.activity(String(args[0]));
      case 'item':
        arity('item', args, 0);
        if (!context.hasItem) throw new ExpressionError('The template function \'item\' is not defined or not valid outside a ForEach activity.');
        return context.item;
      case 'dataset':
        arity('dataset', args, 0);
        return context.dataset ?? {};
      case 'linkedservice':
        arity('linkedService', args, 0);
        return context.linkedService ?? {};
      case 'trigger':
        arity('trigger', args, 0);
        return context.trigger ?? {};
      case 'utcnow':
        arity('utcNow', args, 0, 1);
        return formatDateTime(context.now ? context.now() : new Date(), args[0] ?? 'o');
      default: {
        const fn = functions[name];
        if (!fn) throw new ExpressionError(`The template function '${node.name}' is not defined or not valid.`);
        return fn(args);
      }
    }
  }
  return evaluate(root);
}

function interpolate(text, context) {
  let output = '';
  let index = 0;
  while (index < text.length) {
    const start = text.indexOf('@{', index);
    if (start < 0) { output += text.slice(index); break; }
    if (text[start - 1] === '@') { output += text.slice(index, start - 1) + '@{'; index = start + 2; continue; }
    output += text.slice(index, start);
    let depth = 1, cursor = start + 2, quote = false;
    for (; cursor < text.length; cursor += 1) {
      const char = text[cursor];
      if (char === '\'') quote = !quote;
      else if (!quote && char === '{') depth += 1;
      else if (!quote && char === '}' && --depth === 0) break;
    }
    if (depth !== 0) throw new ExpressionError(`The expression '${text}' is not valid: the string interpolation is not closed.`);
    output += stringify(evaluateExpression(text.slice(start + 2, cursor), context));
    index = cursor + 1;
  }
  return output;
}

export function evaluateString(text, context) {
  if (text.startsWith('@@')) return text.slice(1);
  if (text.startsWith('@') && !text.startsWith('@{')) return evaluateExpression(text.slice(1), context);
  if (text.includes('@{')) return interpolate(text, context);
  return text;
}

function isExpressionObject(value) {
  return plain(value) && value.type === 'Expression' && typeof value.value === 'string';
}

// Resolves dynamic content in a JSON value. Key Vault secret references and
// SecureString wrappers are left for connectors to resolve.
export function evaluateValue(value, context) {
  if (typeof value === 'string') return evaluateString(value, context);
  if (Array.isArray(value)) return value.map(item => evaluateValue(item, context));
  if (!plain(value)) return value;
  if (isExpressionObject(value)) {
    const text = value.value.startsWith('@') ? value.value : `@${value.value}`;
    return evaluateString(text, context);
  }
  if (value.type === 'AzureKeyVaultSecret' || value.type === 'SecureString') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, evaluateValue(item, context)]));
}
