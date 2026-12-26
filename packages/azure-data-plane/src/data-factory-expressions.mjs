import { createHash, randomUUID } from 'node:crypto';
import { JsonShapeError, parseBoundedJson } from '../../core/src/json-limits.mjs';
import { linearIndexOf, linearLastIndexOf } from '../../core/src/linear-search.mjs';
import { replaceText, splitText, unmetered } from './data-factory-meter.mjs';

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

/** Azure's limit on the characters of one expression. */
const maxExpressionLength = 8192;
const parsedCache = new Map();
let cachedLength = 0;
function parseCached(text) {
  if (text.length > maxExpressionLength) {
    throw new ExpressionError(`The expression is not valid: its length of ${text.length} characters exceeds the limit of ${maxExpressionLength}.`);
  }
  if (!parsedCache.has(text)) {
    // A parsed expression takes many times the memory of its text.
    if (parsedCache.size > 2000 || cachedLength > 262144) { parsedCache.clear(); cachedLength = 0; }
    parsedCache.set(text, parse(text));
    cachedLength += text.length;
  }
  return parsedCache.get(text);
}

export function stringify(value, meter = unmetered) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return String(value);
  return meter.json(value);
}

function describe(value) {
  if (value === null || value === undefined) return 'Null';
  if (Array.isArray(value)) return 'Array';
  if (typeof value === 'string') return 'String';
  if (typeof value === 'boolean') return 'Boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'Integer' : 'Float';
  return 'Object';
}

// What listing one name of a large object costs.
const namesWork = 64;

function member(target, key, safe, source, meter) {
  if (typeof key === 'string') meter.work(key.length);
  else if (key !== null && typeof key === 'object') meter.compare([key]);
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
  const names = Object.keys(target);
  meter.work(namesWork * names.length);
  meter.names(names);
  const wanted = lowered(name, meter);
  const match = names.find(candidate => candidate.toLowerCase() === wanted);
  if (match !== undefined) return target[match];
  if (safe) return null;
  throw new ExpressionError(`The expression '${source}' cannot be evaluated because property '${name}' doesn't exist, available properties are '${names.join(', ')}'.`);
}

export function parseTimestamp(value, functionName = 'formatDateTime') {
  if (value instanceof Date) return value;
  if (value !== null && typeof value === 'object') throw new ExpressionError(`In function '${functionName}', the value provided for date time string must be a string. The provided value is of type '${describe(value)}'.`);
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

/** The date in the format of an optional argument, for the functions of the expression language. */
function formatted(name, date, format, meter) {
  const pattern = format ?? 'o';
  if (typeof pattern !== 'string') throw new ExpressionError(`The template language function '${name}' expects its format to be a string. The provided value is of type '${describe(pattern)}'.`);
  meter.format(pattern);
  return formatDateTime(date, pattern);
}

function toNumber(value, functionName, integer) {
  if (typeof value === 'number') return integer ? Math.trunc(value) : value;
  if (typeof value === 'boolean' && !integer) return value ? 1 : 0;
  // An array would be joined to one text, however large.
  const text = value !== null && typeof value === 'object' ? '' : String(value ?? '').trim();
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

// Equal for exactly the values `deepEqual` calls equal.
function identity(value) {
  if (typeof value === 'number') return `n${value === 0 ? 0 : value}`;
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null || typeof value !== 'object') return String(value);
  if (Array.isArray(value)) return `[${value.map(identity).join()}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${identity(value[key])}`).join()}}`;
}

/** A set of values, equal as in `deepEqual`. */
class ValueSet {
  constructor(values = []) {
    this.simple = new Set();
    this.objects = new Set();
    for (const value of values) this.add(value);
  }

  #place(value) {
    if (value === null || typeof value !== 'object') return [this.simple, value];
    const text = identity(value);
    // The hash keeps the set small when the items are large.
    return [this.objects, text.length > 64 ? createHash('sha256').update(text).digest('latin1') : text];
  }

  has(value) {
    const [set, key] = this.#place(value);
    return set.has(key);
  }

  /** False when an equal value was there. */
  add(value) {
    const [set, key] = this.#place(value), before = set.size;
    return set.add(key).size > before;
  }
}

function compare(name, left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  if (typeof left === 'string' && typeof right === 'string') return left < right ? -1 : left > right ? 1 : 0;
  throw new ExpressionError(`The template language function '${name}' expects parameters of matching numeric or string types.`);
}

function addTime(name, args, unitMs, meter) {
  arity(name, args, 2, 3);
  const date = new Date(parseTimestamp(args[0], name).getTime() + toNumber(args[1], name, false) * unitMs);
  return formatted(name, date, args[2], meter);
}

function sequence(name, value) {
  if (typeof value === 'string' || Array.isArray(value)) return value;
  throw new ExpressionError(`The template language function '${name}' expects its first parameter to be an array or a string. The provided value is of type '${describe(value)}'.`);
}

const cut = (piece, meter) => (typeof piece === 'string' ? meter.piece(piece) : piece);

function extreme(name, args, pick, start, meter) {
  let result = start;
  for (const value of args.length === 1 && Array.isArray(args[0]) ? args[0] : args) {
    meter.work(32 + (typeof value === 'string' ? value.length : 0));
    result = pick(result, toNumber(value, name, false));
  }
  return result;
}

function lowered(value, meter) {
  const text = stringify(value, meter);
  meter.convert(text);
  return text.toLowerCase();
}

// Whether a text starts or ends with another without regard to case. No character gets shorter in lower case, so as many
// characters as the other text has are enough. Two more keep a pair that is cut in half away from what is compared.
function hasEdge(args, meter, atEnd) {
  const text = stringify(args[0], meter), wanted = lowered(args[1], meter), length = wanted.length + 2;
  let edge = atEnd ? text.slice(-length) : text.slice(0, length);
  // How a capital sigma is converted depends on the text around it.
  if (edge.includes('\u03a3')) edge = text;
  const converted = lowered(edge, meter);
  return atEnd ? converted.endsWith(wanted) : converted.startsWith(wanted);
}

const functions = {
  concat: (args, meter) => {
    let text = '';
    for (const arg of args) { text += stringify(arg, meter); meter.text(text.length); }
    return text;
  },
  equals: (args, meter) => { arity('equals', args, 2); meter.compare(args); return deepEqual(args[0], args[1]); },
  not: args => { arity('not', args, 1); return !args[0]; },
  greater: args => { arity('greater', args, 2); return compare('greater', args[0], args[1]) > 0; },
  greaterorequals: args => { arity('greaterOrEquals', args, 2); return compare('greaterOrEquals', args[0], args[1]) >= 0; },
  less: args => { arity('less', args, 2); return compare('less', args[0], args[1]) < 0; },
  lessorequals: args => { arity('lessOrEquals', args, 2); return compare('lessOrEquals', args[0], args[1]) <= 0; },
  string: (args, meter) => { arity('string', args, 1); return stringify(args[0], meter); },
  int: args => { arity('int', args, 1); return toNumber(args[0], 'int', true); },
  float: args => { arity('float', args, 1); return toNumber(args[0], 'float', false); },
  bool: args => {
    arity('bool', args, 1);
    const value = args[0];
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    if (typeof value === 'string' && /^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
    throw new ExpressionError(`The template language function 'bool' was invoked with a parameter that is not valid. The value cannot be converted to the target type.`);
  },
  json: (args, meter) => {
    arity('json', args, 1);
    if (typeof args[0] !== 'string') return args[0];
    meter.work(4 * args[0].length);
    try { return parseBoundedJson(args[0]); }
    catch (error) { if (error instanceof JsonShapeError) throw new ExpressionError(`The template language function 'json' parameter is not valid. ${error.message}`); throw new ExpressionError(`The template language function 'json' parameter is not valid. The provided value '${args[0]}' cannot be parsed.`); }
  },
  array: args => { arity('array', args, 1); return [args[0]]; },
  createarray: args => [...args],
  length: (args, meter) => {
    arity('length', args, 1);
    const value = args[0];
    if (typeof value === 'string' || Array.isArray(value)) return value.length;
    if (plain(value)) { const names = Object.keys(value); meter.work(namesWork * names.length); return names.length; }
    throw new ExpressionError(`The template language function 'length' expects its parameter to be an array or a string. The provided value is of type '${describe(value)}'.`);
  },
  empty: (args, meter) => {
    arity('empty', args, 1);
    const value = args[0];
    if (value === null || value === undefined) return true;
    if (typeof value === 'string' || Array.isArray(value)) return value.length === 0;
    if (plain(value)) { const names = Object.keys(value); meter.work(namesWork * names.length); return names.length === 0; }
    return false;
  },
  contains: (args, meter) => {
    arity('contains', args, 2);
    const [collection, item] = args;
    if (typeof collection === 'string') { meter.work(4 * collection.length); return linearIndexOf(collection, stringify(item, meter)) >= 0; }
    if (Array.isArray(collection)) { if (item !== null && typeof item === 'object') meter.compare(args); else meter.lookups(collection); }
    if (Array.isArray(collection)) return collection.some(entry => deepEqual(entry, item));
    if (plain(collection)) return Object.hasOwn(collection, stringify(item, meter));
    throw new ExpressionError(`The template language function 'contains' expects its first parameter to be a dictionary, an array, or a string. The provided value is of type '${describe(collection)}'.`);
  },
  first: args => { arity('first', args, 1); return args[0]?.[0] ?? null; },
  last: args => { arity('last', args, 1); const value = args[0]; return value?.length ? value[value.length - 1] : null; },
  join: (args, meter) => {
    arity('join', args, 2);
    if (!Array.isArray(args[0])) throw new ExpressionError('The template language function \'join\' expects its first parameter to be an array.');
    const separator = stringify(args[1], meter), parts = [];
    let length = 0;
    meter.work(24 * args[0].length);
    for (const item of args[0]) {
      parts.push(stringify(item, meter));
      length += parts.at(-1).length;
      meter.text(length + separator.length * (parts.length - 1));
    }
    return parts.join(separator);
  },
  split: (args, meter) => { arity('split', args, 2); return splitText(stringify(args[0], meter), stringify(args[1], meter), meter); },
  substring: (args, meter) => {
    arity('substring', args, 2, 3);
    const text = stringify(args[0], meter), start = toNumber(args[1], 'substring', true);
    const length = args.length === 3 ? toNumber(args[2], 'substring', true) : text.length - start;
    if (start < 0 || length < 0 || start + length > text.length) {
      throw new ExpressionError('The template language function \'substring\' parameters are out of range: \'start index\' and \'length\' must be non-negative integers and their sum must be no larger than the length of the string.');
    }
    return meter.piece(text.slice(start, start + length));
  },
  replace: (args, meter) => { arity('replace', args, 3); return replaceText(...args.map(arg => stringify(arg, meter)), meter); },
  tolower: (args, meter) => { arity('toLower', args, 1); return lowered(args[0], meter); },
  toupper: (args, meter) => { arity('toUpper', args, 1); const text = stringify(args[0], meter); meter.convert(text); return text.toUpperCase(); },
  trim: (args, meter) => { arity('trim', args, 1); return meter.piece(stringify(args[0], meter).trim()); },
  indexof: (args, meter) => { arity('indexOf', args, 2); meter.call(args); return linearIndexOf(lowered(args[0], meter), lowered(args[1], meter)); },
  lastindexof: (args, meter) => { arity('lastIndexOf', args, 2); meter.call(args); return linearLastIndexOf(lowered(args[0], meter), lowered(args[1], meter)); },
  startswith: (args, meter) => { arity('startsWith', args, 2); return hasEdge(args, meter, false); },
  endswith: (args, meter) => { arity('endsWith', args, 2); return hasEdge(args, meter, true); },
  guid: () => randomUUID(),
  base64: (args, meter) => {
    arity('base64', args, 1);
    const text = stringify(args[0], meter);
    meter.text(Math.ceil(Buffer.byteLength(text) / 3) * 4);
    return Buffer.from(text).toString('base64');
  },
  base64tostring: (args, meter) => { arity('base64ToString', args, 1); return Buffer.from(stringify(args[0], meter), 'base64').toString(); },
  uricomponent: (args, meter) => {
    arity('uriComponent', args, 1);
    const text = stringify(args[0], meter);
    // Every byte may become three characters.
    meter.text(3 * Buffer.byteLength(text));
    return encodeURIComponent(text);
  },
  uricomponenttostring: (args, meter) => {
    arity('uriComponentToString', args, 1);
    const text = stringify(args[0], meter);
    meter.work(4 * text.length);
    try { return decodeURIComponent(text); }
    catch { throw new ExpressionError("The template language function 'uriComponentToString' was invoked with a parameter that is not valid. The value cannot be decoded."); }
  },
  coalesce: args => args.find(value => value !== null && value !== undefined) ?? null,
  union: (args, meter) => {
    if (args.every(Array.isArray)) {
      const seen = new ValueSet(), items = [];
      for (const list of args) {
        meter.lookups(list);
        for (const value of list) {
          if (!seen.add(value)) continue;
          items.push(value);
          meter.list(items.length);
        }
      }
      return items;
    }
    meter.compare(args);
    return Object.assign({}, ...args);
  },
  intersection: (args, meter) => {
    if (args.length && args.every(Array.isArray)) {
      for (const list of args) meter.lookups(list);
      const others = args.slice(1).map(list => new ValueSet(list));
      return args[0].filter(value => others.every(values => values.has(value)));
    }
    meter.compare(args);
    if (!args.length || !args.every(plain)) throw new ExpressionError("The template language function 'intersection' expects its parameters to be all arrays or all objects.");
    return Object.fromEntries(Object.entries(args[0]).filter(([key, value]) => args.every(item => deepEqual(item[key], value))));
  },
  skip: (args, meter) => { arity('skip', args, 2); return cut(sequence('skip', args[0]).slice(toNumber(args[1], 'skip', true)), meter); },
  take: (args, meter) => { arity('take', args, 2); return cut(sequence('take', args[0]).slice(0, toNumber(args[1], 'take', true)), meter); },
  range: (args, meter) => {
    arity('range', args, 2);
    const start = toNumber(args[0], 'range', true), count = toNumber(args[1], 'range', true);
    if (count < 0 || count > 100000) throw new ExpressionError('The template language function \'range\' count is out of range.');
    meter.list(count);
    meter.work(4 * count);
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
  min: (args, meter) => extreme('min', args, Math.min, Infinity, meter),
  max: (args, meter) => extreme('max', args, Math.max, -Infinity, meter),
  formatdatetime: (args, meter) => { arity('formatDateTime', args, 1, 2); return formatted('formatDateTime', parseTimestamp(args[0]), args[1], meter); },
  adddays: (args, meter) => addTime('addDays', args, 86400000, meter),
  addhours: (args, meter) => addTime('addHours', args, 3600000, meter),
  addminutes: (args, meter) => addTime('addMinutes', args, 60000, meter),
  addseconds: (args, meter) => addTime('addSeconds', args, 1000, meter),
  startofday: (args, meter) => {
    arity('startOfDay', args, 1, 2);
    const date = parseTimestamp(args[0], 'startOfDay');
    return formatted('startOfDay', new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())), args[1], meter);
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

// context: { now(), pipeline, variables, activity(name), item, dataset, linkedService, trigger, meter }
export function evaluateExpression(text, context) {
  const root = parseCached(text);
  const source = text;
  const meter = context.meter ?? unmetered;
  function evaluate(node) {
    meter.work(64);
    if (node.kind === 'literal') return node.value;
    if (node.kind === 'member') {
      const target = evaluate(node.target);
      return member(target, evaluate(node.property), node.safe, source, meter);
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
        return meter.value(formatted('utcNow', context.now ? context.now() : new Date(), args[0], meter));
      default: {
        const fn = functions[name];
        if (!fn) throw new ExpressionError(`The template function '${node.name}' is not defined or not valid.`);
        meter.call(args);
        return meter.value(fn(args, meter));
      }
    }
  }
  return evaluate(root);
}

function interpolate(text, context) {
  const meter = context.meter ?? unmetered;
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
    output += stringify(evaluateExpression(text.slice(start + 2, cursor), context), meter);
    meter.text(output.length);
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
  const meter = context.meter ?? unmetered;
  return meter.evaluate(() => meter.value(evaluateParts(value, context)));
}

function evaluateParts(value, context) {
  (context.meter ?? unmetered).work(typeof value === 'string' ? 32 + value.length : 32);
  if (typeof value === 'string') return evaluateString(value, context);
  if (Array.isArray(value)) return value.map(item => evaluateParts(item, context));
  if (!plain(value)) return value;
  if (isExpressionObject(value)) {
    const text = value.value.startsWith('@') ? value.value : `@${value.value}`;
    return evaluateString(text, context);
  }
  if (value.type === 'AzureKeyVaultSecret' || value.type === 'SecureString') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, evaluateParts(item, context)]));
}
