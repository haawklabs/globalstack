import { writeOnlyProperties } from './arm-response.mjs';
import { copied, examined, exceed, keysOf, nesting, remembered, step, templateLimits, withPolicyMeter } from './arm-expression-meter.mjs';
import { textIndexOf } from './arm-text-search.mjs';
import { evaluateArmExpression, splitArmArgs, unquoteArm } from './server-support.mjs';
import { aliasPath, isAliasName, parsePath, propertyOf, readPath } from './policy-aliases.mjs';

const lower = value => String(value ?? '').toLowerCase();
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Remembers what a function makes of a short text. The result depends on nothing else and is never changed.
function byText(make, characters = 512, most = 1000) {
  const known = new Map();
  return text => {
    if (known.has(text)) return known.get(text);
    const made = make(text);
    if (text.length <= characters) {
      if (known.size >= most) known.delete(known.keys().next().value);
      known.set(text, made);
    }
    return made;
  };
}
const pathSegments = byText(parsePath);

export const policyEffects = ['append', 'audit', 'auditIfNotExists', 'deny', 'denyAction', 'deployIfNotExists', 'disabled', 'manual', 'modify', 'mutate', 'addToNetworkGroup'];
const effectNames = new Map(policyEffects.map(name => [name.toLowerCase(), name]));
const operators = ['equals', 'notEquals', 'like', 'notLike', 'match', 'notMatch', 'matchInsensitively', 'notMatchInsensitively', 'contains', 'notContains',
  'in', 'notIn', 'containsKey', 'notContainsKey', 'less', 'lessOrEquals', 'greater', 'greaterOrEquals', 'exists'];
const operatorNames = new Map(operators.map(name => [name.toLowerCase(), name]));
const parameterTypes = ['string', 'array', 'object', 'boolean', 'integer', 'float', 'datetime'];

/** A policy definition or assignment request that Azure would reject; code and message are the ARM error. */
export class PolicyRequestError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

/** Canonical effect name, or null for an unknown effect. */
export function canonicalEffect(value) {
  return effectNames.get(lower(value)) ?? null;
}

const ruleError = message => new PolicyRequestError('InvalidPolicyRule', `Failed to parse policy rule: '${message}'.`);

function isExpression(value) {
  return typeof value === 'string' && value.startsWith('[') && value.endsWith(']') && !value.startsWith('[[');
}

function* stringsIn(value) {
  if (typeof value === 'string') yield value;
  else if (Array.isArray(value)) for (const item of value) yield* stringsIn(item);
  else if (plain(value)) for (const item of Object.values(value)) yield* stringsIn(item);
}

/** Names passed to parameters('...') in the expressions of a value. */
export function parameterReferences(value) {
  const names = new Set();
  for (const text of stringsIn(value)) {
    if (!isExpression(text)) continue;
    for (const match of text.matchAll(/\bparameters\(\s*'((?:[^']|'')+)'\s*\)/gi)) names.add(match[1].replaceAll("''", "'"));
  }
  return names;
}

const simpleFields = new Set(['name', 'fullname', 'type', 'location', 'id', 'kind', 'tags', 'identity.type', 'identity.userassignedidentities', 'apiversion']);
const tagField = name => /^tags(\[\s*'(.+)'\s*\]|\[([^'\]]+)\]|\.(.+))$/i.exec(name);
function tagName(name) {
  const match = tagField(name);
  return match ? (match[2]?.replaceAll("''", "'") ?? match[3] ?? match[4]) : null;
}

function validField(name) {
  return isExpression(name) || simpleFields.has(lower(name)) || tagName(name) !== null || isAliasName(name);
}

/** Validates parameter definitions of a policy or initiative. */
export function validateParameterDefinitions(parameters) {
  if (parameters === undefined || parameters === null) return;
  if (!plain(parameters)) throw new PolicyRequestError('InvalidPolicyParameters', 'The policy parameters must be an object.');
  for (const [name, definition] of Object.entries(parameters)) {
    if (!plain(definition) || !parameterTypes.includes(lower(definition.type))) {
      throw new PolicyRequestError('InvalidPolicyParameters', `The policy parameter '${name}' has an invalid type '${definition?.type}'. Allowed types are String, Array, Object, Boolean, Integer, Float and DateTime.`);
    }
    if (definition.allowedValues !== undefined && !Array.isArray(definition.allowedValues)) {
      throw new PolicyRequestError('InvalidPolicyParameters', `The allowed values of policy parameter '${name}' must be an array.`);
    }
    if (definition.defaultValue !== undefined) checkParameterValue(name, definition, definition.defaultValue);
  }
}

/** Throws when a parameter value does not match its declared type or allowed values. */
export function checkParameterValue(name, definition, value) {
  if (isExpression(value)) return;
  const type = lower(definition.type);
  const ok = { string: typeof value === 'string', array: Array.isArray(value), object: plain(value), boolean: typeof value === 'boolean',
    integer: Number.isInteger(value), float: typeof value === 'number', datetime: typeof value === 'string' && !Number.isNaN(Date.parse(value)) }[type];
  if (!ok) throw new PolicyRequestError('InvalidPolicyParameters', `The value of policy parameter '${name}' does not match its type '${definition.type}'.`);
  if (Array.isArray(definition.allowedValues) && definition.allowedValues.length) {
    const allowed = type === 'array' ? value.every(item => definition.allowedValues.some(option => sameValue(option, item))) : definition.allowedValues.some(option => sameValue(option, value));
    if (!allowed) throw new PolicyRequestError('InvalidPolicyParameters', `The value of policy parameter '${name}' is not one of the allowed values.`);
  }
}

function validateCondition(condition, path, countDepth) {
  if (!plain(condition)) throw ruleError(`The condition at path '${path}' must be an object`);
  const keys = Object.keys(condition);
  const logical = keys.find(key => ['allof', 'anyof', 'not'].includes(lower(key)));
  if (logical) {
    if (keys.length !== 1) throw ruleError(`The logical operator '${logical}' cannot be combined with other members. Path '${path}'`);
    const value = condition[logical];
    if (lower(logical) === 'not') return validateCondition(value, `${path}.not`, countDepth);
    if (!Array.isArray(value) || !value.length) throw ruleError(`The '${logical}' operator requires a non-empty array. Path '${path}.${logical}'`);
    value.forEach((item, index) => validateCondition(item, `${path}.${logical}[${index}]`, countDepth));
    return;
  }
  const subjects = keys.filter(key => ['field', 'value', 'count'].includes(lower(key)));
  const ops = keys.filter(key => operatorNames.has(lower(key)));
  const unknown = keys.find(key => !subjects.includes(key) && !ops.includes(key));
  if (unknown) throw ruleError(`Could not find member '${unknown}' on object of type 'LeafExpressionDefinition'. Path '${path}.${unknown}'`);
  if (subjects.length !== 1) throw ruleError(`The condition must contain exactly one of 'field', 'value' or 'count'. Path '${path}'`);
  if (ops.length !== 1) throw ruleError(`The condition must contain exactly one operator. Path '${path}'`);
  const subject = lower(subjects[0]);
  if (subject === 'field') {
    const field = condition[subjects[0]];
    if (typeof field !== 'string' || !validField(field)) {
      throw new PolicyRequestError('InvalidPolicyAlias', `The policy rule field '${field}' at path '${path}.field' is not a supported field or alias.`);
    }
  }
  if (subject === 'count') {
    const count = condition[subjects[0]];
    if (!plain(count)) throw ruleError(`The count expression must be an object. Path '${path}.count'`);
    if (countDepth >= 5) throw ruleError(`Count expressions can be nested at most five levels deep. Path '${path}.count'`);
    const countKeys = Object.keys(count).map(lower);
    const bad = countKeys.find(key => !['field', 'value', 'name', 'where'].includes(key));
    if (bad) throw ruleError(`Could not find member '${bad}' on object of type 'CountExpressionDefinition'. Path '${path}.count.${bad}'`);
    if (countKeys.includes('field') === countKeys.includes('value')) throw ruleError(`The count expression must contain exactly one of 'field' or 'value'. Path '${path}.count'`);
    const field = propertyOf(count, 'field');
    if (field !== undefined && (typeof field !== 'string' || (!isExpression(field) && !/\[\*\]$/.test(field)))) {
      throw ruleError(`The count field '${field}' must be an array alias ending in [*]. Path '${path}.count.field'`);
    }
    const where = propertyOf(count, 'where');
    if (where !== undefined) validateCondition(where, `${path}.count.where`, countDepth + 1);
    const op = lower(ops[0]);
    if (!['equals', 'notequals', 'less', 'lessorequals', 'greater', 'greaterorequals', 'in', 'notin'].includes(op)) {
      throw ruleError(`The operator '${ops[0]}' is not supported with a count expression. Path '${path}.${ops[0]}'`);
    }
  }
}

/** Validates a policy rule against Azure's policy language and the declared parameters; throws PolicyRequestError. */
export function validatePolicyRule(rule, parameterDefinitions = {}, definitionName = '') {
  if (!plain(rule)) throw new PolicyRequestError('InvalidPolicyRule', `The policy definition '${definitionName}' is missing the policy rule.`);
  const ifKey = Object.keys(rule).find(key => lower(key) === 'if'), thenKey = Object.keys(rule).find(key => lower(key) === 'then');
  const extra = Object.keys(rule).find(key => !['if', 'then'].includes(lower(key)));
  if (extra) throw ruleError(`Could not find member '${extra}' on object of type 'PolicyRuleDefinition'. Path '${extra}'`);
  if (!ifKey) throw ruleError("Required property 'if' not found in JSON. Path ''");
  if (!thenKey || !plain(rule[thenKey])) throw ruleError("Required property 'then' not found in JSON. Path ''");
  validateCondition(rule[ifKey], 'if', 0);
  const then = rule[thenKey];
  const effect = propertyOf(then, 'effect');
  if (typeof effect !== 'string' || !effect) throw ruleError("Required property 'effect' not found in JSON. Path 'then'");
  const declared = new Set(Object.keys(parameterDefinitions ?? {}));
  // An embedded deployment template has its own parameters; only the values passed to it use the policy's.
  const template = propertyOf(propertyOf(propertyOf(propertyOf(then, 'details'), 'deployment'), 'properties'), 'template');
  const scanned = template === undefined ? rule : JSON.parse(JSON.stringify(rule, (key, value) => value === template ? undefined : value));
  for (const name of parameterReferences(scanned)) {
    if (!declared.has(name)) {
      throw new PolicyRequestError('UndefinedPolicyParameter', `The policy definition '${definitionName}' rule is invalid. The parameter '${name}' is referenced but not defined in the policy parameters.`);
    }
  }
  let effects;
  if (isExpression(effect)) {
    const parameter = /^\[\s*parameters\(\s*'((?:[^']|'')+)'\s*\)\s*\]$/i.exec(effect)?.[1];
    const definition = parameter ? parameterDefinitions?.[parameter] : null;
    effects = [definition?.defaultValue, ...(definition?.allowedValues ?? [])].filter(value => typeof value === 'string');
  } else effects = [effect];
  for (const value of effects) {
    if (!canonicalEffect(value)) {
      throw new PolicyRequestError('InvalidPolicyRule', `Failed to parse policy rule: 'The policy effect '${value}' is not supported. Supported effects are ${policyEffects.join(', ')}.'.`);
    }
  }
  if (!isExpression(effect)) validateEffectDetails(canonicalEffect(effect), propertyOf(then, 'details'), definitionName);
}

function validateEffectDetails(effect, details, definitionName) {
  const fail = message => new PolicyRequestError('InvalidPolicyRuleEffectDetails', `The policy definition '${definitionName}' rule is invalid. ${message}`);
  if (effect === 'append') {
    if (!Array.isArray(details) || !details.length || !details.every(item => plain(item) && typeof propertyOf(item, 'field') === 'string' && propertyOf(item, 'value') !== undefined)) {
      throw fail("The 'append' effect requires 'details' to be a non-empty array of field and value pairs.");
    }
  }
  if (effect === 'modify') {
    const operations = propertyOf(details, 'operations');
    if (!plain(details) || !Array.isArray(operations) || !operations.length) throw fail("The 'modify' effect requires 'details.operations'.");
    if (!Array.isArray(propertyOf(details, 'roleDefinitionIds')) || !propertyOf(details, 'roleDefinitionIds').length) throw fail("The 'modify' effect requires 'details.roleDefinitionIds'.");
    for (const operation of operations) {
      const kind = lower(propertyOf(operation, 'operation'));
      if (!['add', 'addorreplace', 'remove'].includes(kind)) throw fail(`The modify operation '${propertyOf(operation, 'operation')}' is not supported. Supported operations are add, addOrReplace and remove.`);
      if (typeof propertyOf(operation, 'field') !== 'string') throw fail('Each modify operation requires a field.');
      if (kind !== 'remove' && propertyOf(operation, 'value') === undefined) throw fail(`The modify operation '${propertyOf(operation, 'operation')}' requires a value.`);
    }
  }
  if (effect === 'auditIfNotExists' || effect === 'deployIfNotExists') {
    if (!plain(details) || typeof propertyOf(details, 'type') !== 'string') throw fail(`The '${effect}' effect requires 'details.type'.`);
    const condition = propertyOf(details, 'existenceCondition');
    if (condition !== undefined) validateCondition(condition, 'then.details.existenceCondition', 0);
  }
  if (effect === 'deployIfNotExists') {
    if (!plain(propertyOf(propertyOf(propertyOf(details, 'deployment'), 'properties'), 'template'))) throw fail("The 'deployIfNotExists' effect requires 'details.deployment.properties.template'.");
    if (!Array.isArray(propertyOf(details, 'roleDefinitionIds')) || !propertyOf(details, 'roleDefinitionIds').length) throw fail("The 'deployIfNotExists' effect requires 'details.roleDefinitionIds'.");
  }
}

/** Azure policy equality: scalars compare as case-insensitive strings, arrays and objects member by member. */
export function sameValue(a, b) {
  if (a === undefined || a === null || b === undefined || b === null) return (a ?? null) === (b ?? null);
  const scalar = value => ['string', 'number', 'boolean'].includes(typeof value);
  // Azure compares scalars as case-insensitive strings, so "true" equals true and "TLS1_2" equals "tls1_2".
  if (scalar(a) && scalar(b)) return lower(a) === lower(b);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  if (plain(a) && plain(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => sameValue(a[key], propertyOf(b, key)));
  }
  return false;
}

// Policy patterns are matched directly rather than compiled to regular expressions, so no value is ever read as regex syntax.
function likeWildcard(pattern, value) {
  step(String(pattern).length / 4);
  const parts = String(pattern).toLowerCase().split('*'), text = value.toLowerCase(), last = parts.at(-1);
  if (parts.length === 1) return text === last;
  if (!text.startsWith(parts[0])) return false;
  let position = parts[0].length;
  for (const part of parts.slice(1, -1)) {
    const index = textIndexOf(text.slice(position), part);
    if (index < 0) return false;
    position += index + part.length;
  }
  return text.length - last.length >= position && text.endsWith(last);
}

// match: '#' is a digit, '?' a letter, '.' any character; everything else matches itself.
function matchPattern(pattern, value, insensitive) {
  // No character takes more than two units, so these lengths can never match.
  if (String(pattern).length > 2 * value.length || value.length > 2 * String(pattern).length) return false;
  step(value.length);
  const expected = [...String(pattern)], actual = [...value];
  const same = (a, b) => insensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
  return expected.length === actual.length && expected.every((ch, index) => {
    const c = actual[index];
    return ch === '#' ? c >= '0' && c <= '9' : ch === '?' ? /^[A-Za-z]$/.test(c) : ch === '.' || same(ch, c);
  });
}

function ordered(a, b) {
  const number = value => typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : null;
  if (number(a) !== null && number(b) !== null) return Math.sign(number(a) - number(b));
  if (typeof a === 'string' && typeof b === 'string') {
    const dates = [a, b].map(value => /^\d{4}-\d{2}-\d{2}/.test(value) ? Date.parse(value) : Number.NaN);
    if (!dates.some(Number.isNaN)) return Math.sign(dates[0] - dates[1]);
    return Math.sign(a.toLowerCase().localeCompare(b.toLowerCase()));
  }
  return null;
}

// Every comparison reads one side for each member of the other.
function compared(value, target) {
  const size = item => typeof item === 'string' ? item.length / 32 : 0;
  examined(value); examined(target);
  step(1 + size(value) + size(target) + (Array.isArray(target) ? target.length * (1 + size(value)) : 0) + (Array.isArray(value) ? value.length * (1 + size(target)) : 0));
}

/** Applies a policy condition operator to a value. */
export function applyOperator(operator, value, target) {
  compared(value, target);
  return holds(operator, value, target);
}

function holds(operator, value, target) {
  const op = lower(operator);
  const present = value !== undefined && value !== null;
  const negated = { notequals: 'equals', notlike: 'like', notmatch: 'match', notmatchinsensitively: 'matchinsensitively', notcontains: 'contains', notin: 'in', notcontainskey: 'containskey' }[op];
  if (negated) return !holds(negated, value, target);
  switch (op) {
    case 'equals': return sameValue(value, target);
    case 'in': return Array.isArray(target) && target.some(item => sameValue(value, item));
    case 'like': return typeof value === 'string' && likeWildcard(target, value);
    case 'match': return typeof value === 'string' && matchPattern(target, value, false);
    case 'matchinsensitively': return typeof value === 'string' && matchPattern(target, value, true);
    case 'contains':
      if (typeof value === 'string') return typeof target === 'string' && textIndexOf(value.toLowerCase(), target.toLowerCase()) >= 0;
      if (Array.isArray(value)) return value.some(item => sameValue(item, target));
      return false;
    case 'containskey': return plain(value) && keysOf(value).some(key => lower(key) === lower(target));
    case 'exists': return (lower(target) === 'true') === present;
    case 'less': case 'lessorequals': case 'greater': case 'greaterorequals': {
      if (!present) return false;
      const order = ordered(value, target);
      if (order === null) return false;
      return { less: order < 0, lessorequals: order <= 0, greater: order > 0, greaterorequals: order >= 0 }[op];
    }
    default: return false;
  }
}

/**
 * The policy view of a resource: the fields policy rules read. Child resource names are the leaf name; fullName keeps
 * the parent path.
 */
export function policyResourceView(resource) {
  const fullName = String(resource.name ?? '');
  return { ...resource, name: fullName.split('/').at(-1), fullName, tags: resource.tags ?? undefined };
}

export const unknownPolicyValue = Symbol();

function readsUnknownMountKey({ resource, unknownMountKeys, presenceOnly }, segments) {
  const [root, collection, mount, key] = segments.map(part => lower(part.key));
  if (root !== 'properties' || collection !== 'azurestorageaccounts' || key && key !== 'accesskey') return false;
  const mounts = propertyOf(resource.properties, collection);
  const inherited = unknownMountKeys === 'inherited';
  if (mounts == null) return inherited;
  const omitted = value => plain(value) && propertyOf(value, 'accessKey') === undefined;
  if (!mount) return presenceOnly !== 'exists' && (inherited || !presenceOnly && Object.values(mounts).some(omitted));
  const item = propertyOf(mounts, mount);
  return item === undefined ? inherited : (presenceOnly !== 'exists' || Boolean(key)) && omitted(item);
}

export function resolvePolicyPath(path, context) {
  const segments = pathSegments(path);
  if (context.unknownMountKeys && (readsUnknownMountKey(context, segments) || context.deferredField?.(path))) {
    throw unknownPolicyValue;
  }
  const lowered = lower(path);
  for (let i = context.counts.length - 1; i >= 0; i -= 1) {
    const frame = context.counts[i];
    if (!frame.prefix) continue;
    if (lowered === frame.prefix) return { values: [frame.element], fanned: false, missing: false };
    if (lowered.startsWith(`${frame.prefix}.`) || lowered.startsWith(`${frame.prefix}[`)) {
      return readPath(frame.element, pathSegments(path.slice(frame.prefix.length)));
    }
  }
  return readPath(context.resource, segments);
}

function fieldPath(name, resource) {
  const low = lower(name);
  if (low === 'identity.userassignedidentities') return 'identity.userAssignedIdentities';
  if (simpleFields.has(low)) return low === 'fullname' ? 'fullName' : low === 'apiversion' ? 'apiVersion' : low;
  return isAliasName(name) ? aliasPath(name, resource.type) : null;
}

const fieldsOfType = byText(type => byText(name => {
  const tag = tagName(name);
  return { tag, path: tag === null ? fieldPath(name, { type }) : `tags['${tag}']` };
}, 512, 200), 512, 20);

/** Whether the name of a property, or its path, says that it holds a secret. */
export function sensitiveField(path, type) {
  if (writeOnlyProperties.get(lower(type))?.some(field => !field.show && lower(path) === 'properties.' + lower(field.path))) return true;
  if (/^tags\b/i.test(path) || /name$/i.test(path)) return false;
  return /password|secret|key(s|data|value|material|bytes)?\d*(?:[.\[]|$)|connectionstring|sasur[li]|token|certificate|pfxblob|appsettings|https?proxy$/i.test(path.replace(/[-_ ]/g, ''));
}

// A switch such as disablePasswordAuthentication is no secret.
const hidden = value => value != null && typeof value !== 'boolean';

function holdsSecret(value, seen) {
  if (!value || typeof value !== 'object') return false;
  if (!seen.has(value)) {
    seen.set(value, Object.keys(value).some(name => name !== 'tags' && (sensitiveField(name) && hidden(value[name]) || holdsSecret(value[name], seen))));
  }
  return seen.get(value);
}

// What was found in the objects of one trace. The next trace looks again, as a policy may have changed them. The size of
// the body bounds a pass, which is not part of the evaluation budget.
const inspected = new WeakMap();

// Judged by what an evaluation read and not by its text, so that literals and tags stay visible.
const readsSecret = (reads, seen) => reads.some(({ path, type, values }) => !/^tags\b/i.test(path)
  && (sensitiveField(path, type) && values.some(hidden) || values.some(value => holdsSecret(value, seen))));

/** Resolves a field (tags forms, top-level fields or an alias) against the resource or the current count element. */
export function resolveField(name, context, resource = context.resource) {
  step(1 + name.length / 32);
  const { tag, path } = fieldsOfType(String(resource.type ?? ''))(name);
  if (tag !== null) {
    if (context.deferredField?.(`tags.${tag}`)) throw unknownPolicyValue;
    return { values: [propertyOf(resource.tags, tag)], fanned: false, missing: false, path };
  }
  if (path === null) return { values: [undefined], fanned: false, missing: false, path: name };
  const resolved = resolvePolicyPath(path, resource === context.resource ? context : { ...context, resource });
  step(resolved.values.length);
  context.reads?.push({ path, type: resource.type, values: resolved.values });
  return { ...resolved, path };
}

const fieldValueOf = result => result.fanned ? result.values : (result.values[0] ?? null);

function ipv4(value) {
  const parts = String(value).split('.');
  if (parts.length !== 4 || !parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return null;
  return parts.reduce((total, part) => total * 256 + Number(part), 0);
}
function ipv4Range(text) {
  const [address, bits = '32'] = String(text).split('/');
  const base = ipv4(address), size = Number(bits);
  if (base === null || !Number.isInteger(size) || size < 0 || size > 32) return null;
  const span = 2 ** (32 - size);
  const start = Math.floor(base / span) * span;
  return [start, start + span - 1];
}

const policyFunctions = {
  field: ([name], context) => fieldValueOf(resolveField(String(name), { ...context, counts: [] }, context.functionResource ?? context.resource)),
  current: (args, context) => {
    if (!args.length) return context.counts.at(-1)?.element ?? null;
    const name = String(args[0]);
    const frame = [...context.counts].reverse().find(item => item.name && item.name === lower(name));
    if (frame) return frame.element;
    return fieldValueOf(resolveField(name, context));
  },
  policy: (_args, context) => context.policyInfo ?? {},
  requestcontext: (_args, context) => ({ apiVersion: context.apiVersion ?? null }),
  utcnow: () => new Date().toISOString(),
  adddays: ([date, days]) => new Date(Date.parse(date) + Number(days) * 86400000).toISOString(),
  iprangecontains: ([range, target]) => {
    const outer = ipv4Range(range), inner = ipv4Range(target);
    if (!outer || !inner) {
      const error = new Error('ipRangeContains supports only IPv4 addresses and CIDR ranges locally.');
      error.code = 'GlobalStackPolicyFunctionNotImplemented'; error.status = 501; throw error;
    }
    return inner[0] >= outer[0] && inner[1] <= outer[1];
  },
};

function closingParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'") { i += 1; while (i < text.length && !(text[i] === "'" && text[i + 1] !== "'")) i += text[i] === "'" ? 2 : 1; continue; }
    if (ch === '(') depth += 1;
    if (ch === ')') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

// Finds the policy-only functions. They are evaluated here and their results passed to the template evaluator as parameters.
function parsePolicyExpression(text) {
  const trimmed = text.trim();
  if (/^'(?:[^']|'')*'$/s.test(trimmed)) return { literal: unquoteArm(trimmed) };
  if (/^-?\d+$/.test(trimmed)) return { literal: Number(trimmed) };
  const calls = [];
  let out = '', i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === "'") {
      let j = i + 1;
      while (j < trimmed.length && !(trimmed[j] === "'" && trimmed[j + 1] !== "'")) j += trimmed[j] === "'" ? 2 : 1;
      out += trimmed.slice(i, j + 1); i = j + 1; continue;
    }
    wordAt.lastIndex = i;
    const word = wordAt.exec(trimmed)?.[0];
    if (word) {
      const after = i + word.length;
      const fn = Object.hasOwn(policyFunctions, word.toLowerCase()) ? policyFunctions[word.toLowerCase()] : null;
      if (fn && trimmed[after] === '(' && trimmed[i - 1] !== '.') {
        const close = closingParen(trimmed, after);
        if (close < 0) throw Object.assign(new Error(`The policy language expression '${trimmed}' is not valid.`), { code: 'InvalidPolicyRule', status: 400 });
        const inner = trimmed.slice(after + 1, close);
        out += `parameters('__gsPolicy${calls.length}')`;
        calls.push({ fn, args: inner.trim() ? splitArmArgs(inner) : [] });
        i = close + 1; continue;
      }
      out += word; i = after; continue;
    }
    out += ch; i += 1;
  }
  // A name starts where no other name goes on, so that each is read once.
  const placeless = [...out.matchAll(/(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)].every(match => placelessFunctions.has(match[1].toLowerCase()));
  return { calls, rewritten: out, placeless, only: calls.length === 1 && out === "parameters('__gsPolicy0')" };
}
const wordAt = /[A-Za-z_][A-Za-z0-9_]*/y;
// Functions whose value is the same in every subscription and resource group.
const placelessFunctions = new Set(['parameters', 'concat', 'tolower', 'toupper', 'split', 'first', 'last', 'if', 'equals', 'not', 'and', 'or', 'string', 'int',
  'add', 'sub', 'length', 'contains', 'createarray', 'union', 'empty', 'replace', 'substring', 'format']);

const parsed = byText(parsePolicyExpression, 2048);

function evaluatePolicyExpression(text, context) {
  if (text.length > templateLimits.policyExpressionCharacters) {
    return withPolicyMeter(() => exceed(`The policy expression length limit exceeded. Limit: '${templateLimits.policyExpressionCharacters}' and actual: '${text.length}'.`));
  }
  // The arguments of a policy function are expressions of their own.
  return withPolicyMeter(() => step(1 + text.length / 16) ?? nesting(() => evaluateMeteredExpression(text, context)));
}

function evaluateMeteredExpression(text, context) {
  const expression = parsed(text);
  if (!expression.calls) return expression.literal;
  const { subscriptionId, resourceGroupName, resourceGroupLocation } = context;
  const evaluate = bag => evaluateArmExpression(expression.rewritten, { ...context.parameters, ...bag, __subscriptionId: subscriptionId,
    __resourceGroupName: resourceGroupName, __resourceGroupLocation: resourceGroupLocation });
  // Without a policy function the value depends only on the assignment and the resource group.
  if (!expression.calls.length) {
    if (!context.parameters) return evaluate({});
    const key = expression.placeless ? text : JSON.stringify([subscriptionId, resourceGroupName, resourceGroupLocation, text]);
    return remembered(context.parameters, key, () => evaluate({}));
  }
  const bag = {};
  expression.calls.forEach(({ fn, args }, index) => { bag[`__gsPolicy${index}`] = fn(args.map(arg => evaluatePolicyExpression(arg, context)), context); });
  return expression.only ? bag.__gsPolicy0 : evaluate(bag);
}

/** Evaluates policy language expressions ("[...]") in a value; other values are returned unchanged. */
export function policyValue(value, context) {
  step(1 / 4);
  if (Array.isArray(value)) return value.map(item => policyValue(item, context));
  if (plain(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, policyValue(item, context)]));
  if (typeof value !== 'string') return value;
  if (value.startsWith('[[')) return value.slice(1);
  if (isExpression(value)) {
    try { return evaluatePolicyExpression(value.slice(1, -1), context); }
    // A function can fail on a hidden value. What it gives is hidden too.
    catch (error) { if (!context.hidden) throw error; return '********'; }
  }
  return value;
}

const capitalized = name => name[0].toUpperCase() + name.slice(1);

function countOf(spec, context) {
  const field = propertyOf(spec, 'field'), where = propertyOf(spec, 'where');
  let elements, frame;
  if (field !== undefined) {
    const name = String(policyValue(field, context));
    const path = fieldPath(name, context.resource);
    if (path === null) return 0;
    const result = resolvePolicyPath(path, context);
    elements = result.values;
    frame = element => ({ prefix: lower(path), element });
  } else {
    const list = policyValue(propertyOf(spec, 'value'), context);
    if (!Array.isArray(list) && context.hidden) return null;
    if (!Array.isArray(list)) throw Object.assign(new Error('The value of a count expression must be an array.'), { code: 'InvalidPolicyRule', status: 400 });
    const name = propertyOf(spec, 'name');
    elements = list;
    frame = element => ({ name: name === undefined ? null : lower(name), element });
  }
  if (where === undefined) return elements.length;
  step(4 * elements.length);
  return elements.filter(element => {
    const matches = evaluateCondition(where, { ...context, trace: null, counts: [...context.counts, frame(element)] });
    if (matches === undefined) throw unknownPolicyValue;
    return matches;
  }).length;
}

// The members of a condition by what they are. A stored rule is replaced and never changed.
const shapes = new WeakMap();
function shapeOf(condition) {
  if (!shapes.has(condition)) {
    const keys = Object.keys(condition);
    const operatorKey = keys.find(key => operatorNames.has(lower(key)));
    const logicalKey = keys.find(key => ['allof', 'anyof', 'not'].includes(lower(key)));
    shapes.set(condition, { logicalKey, logical: logicalKey && lower(logicalKey), operatorKey, operator: operatorNames.get(lower(operatorKey)),
      subject: keys.find(key => ['field', 'value', 'count'].includes(lower(key))) });
  }
  return shapes.get(condition);
}

function evaluateLeaf(condition, context) {
  const { operatorKey, operator, subject } = shapeOf(condition);
  const targetReads = [], reads = [];
  const target = policyValue(condition[operatorKey], context.trace ? { ...context, reads: targetReads } : context);
  const watched = context.trace ? { ...context, reads } : context;
  let result, kind, expression, expressionValue, path;
  if (lower(subject) === 'field') {
    const name = String(policyValue(condition[subject], context));
    const presenceOnly = operator === 'exists' || operator === 'containsKey' || operator === 'notContainsKey';
    const resolved = resolveField(name, presenceOnly && context.unknownMountKeys ? { ...watched, presenceOnly: operator } : watched);
    kind = 'Field'; expression = name; path = resolved.path;
    if (resolved.fanned) {
      expressionValue = resolved.values;
      result = resolved.values.length ? resolved.values.every(value => applyOperator(operator, value, target)) : (resolved.missing ? applyOperator(operator, undefined, target) : true);
    } else {
      expressionValue = resolved.values[0];
      result = applyOperator(operator, expressionValue, target);
    }
  } else if (lower(subject) === 'value') {
    kind = 'Value'; expression = condition[subject]; path = null;
    expressionValue = policyValue(condition[subject], watched);
    result = applyOperator(operator, expressionValue, target);
  } else {
    kind = 'Count'; expression = null; path = null;
    expressionValue = countOf(condition[subject], context);
    result = applyOperator(operator, expressionValue, target);
  }
  if (!context.trace) return result;
  // The trace holds these until the write is answered.
  copied(expressionValue);
  if (!inspected.has(context.trace)) inspected.set(context.trace, new Map());
  const seen = inspected.get(context.trace);
  const secretTarget = readsSecret(targetReads, seen), secret = secretTarget || readsSecret(reads, seen);
  context.trace.push({ result: result ? 'True' : 'False', expressionKind: kind, expression, ...(path ? { path } : {}),
    expressionValue: secret ? '********' : expressionValue ?? null,
    targetValue: secretTarget || (secret && operator !== 'exists') ? '********' : target ?? null, operator: capitalized(operator) });
  return result;
}

/**
 * Evaluates a policy condition. context: { resource, functionResource, parameters, counts, trace, subscriptionId,
 * resourceGroupName, resourceGroupLocation, policyInfo, apiVersion }.
 */
export function evaluateCondition(condition, context) {
  step();
  const ctx = context.counts ? context : { counts: [], ...context };
  const { logicalKey: key, logical } = shapeOf(condition);
  if (key) return logicalResult(logical, condition[key], item => evaluateCondition(item, ctx));
  try { return ctx.decided ? explainLeaf(condition, ctx) : evaluateLeaf(condition, ctx); }
  catch (error) { if (error !== unknownPolicyValue) throw error; return undefined; }
}

function logicalResult(logical, children, evaluate) {
  if (logical === 'not') {
    const result = evaluate(children);
    return result === undefined ? undefined : !result;
  }
  const decisive = logical === 'anyof';
  let unknown = false;
  for (const child of children) {
    const result = evaluate(child);
    if (result === decisive) return decisive;
    unknown ||= result === undefined;
  }
  return unknown ? undefined : !decisive;
}

// Follows the results of an earlier evaluation. A value that would not give the same result here is left out.
function explainLeaf(condition, { decided, ...context }) {
  const { result } = decided[context.trace.length];
  const same = evaluateLeaf(condition, context) === (result === 'True');
  const entry = context.trace.at(-1);
  entry.result = result;
  if (!same && entry.expressionValue !== '********') delete entry.expressionValue;
  return result === 'True';
}

/** The trace of an evaluation with the values of another view of the resource, which can hide some. */
export function explainCondition(condition, context, decided) {
  const trace = [];
  // What is past the limits is not explained.
  try { evaluateCondition(condition, { ...context, functionResource: context.resource, trace, decided, hidden: true }); } catch { /* The denial stands. */ }
  return trace;
}

/**
 * The single conditions that decided the result of a rule, from the trace of its evaluation: every one of an allOf that held,
 * the one that made an anyOf hold, and below a not the ones that did not hold. Each is { condition, entry }.
 */
export function decidingConditions(rule, trace) {
  let next = 0;
  const visit = condition => {
    const { logicalKey: key, logical } = shapeOf(condition);
    if (!key) {
      const entry = trace[next++];
      return { result: entry.result === 'True', decided: [{ condition, entry }] };
    }
    if (logical === 'not') {
      const { result, decided } = visit(condition[key]);
      return { result: !result, decided };
    }
    // As in the evaluation, the first item that settles the result ends the list.
    const settles = logical === 'anyof', all = [];
    for (const item of condition[key]) {
      const { result, decided } = visit(item);
      if (result === settles) return { result, decided };
      all.push(...decided);
    }
    return { result: !settles, decided: all };
  };
  return visit(rule).decided;
}

function hasApplicabilityField(condition) {
  const key = Object.keys(condition).find(name => ['allof', 'anyof', 'not'].includes(lower(name)));
  if (key) return [].concat(condition[key]).some(hasApplicabilityField);
  const field = propertyOf(condition, 'field');
  return typeof field === 'string' && ['type', 'name', 'kind'].includes(lower(field));
}

/**
 * Applicability as Azure determines it for Resource Manager modes: only conditions on type, name and kind are
 * evaluated, and everything else counts as true. A resource that is not applicable is not reported in compliance.
 */
export function isApplicable(condition, context) {
  step();
  const { logicalKey: key, logical } = shapeOf(condition);
  if (logical && logical !== 'not') return logicalResult(logical, condition[key], item => isApplicable(item, context));
  if (key) return hasApplicabilityField(condition[key])
    ? logicalResult(logical, condition[key], item => evaluateCondition(item, { ...context, trace: null })) : true;
  return hasApplicabilityField(condition) ? evaluateCondition(condition, { ...context, trace: null }) : true;
}

/** Tag name addressed by a tags field (tags['x'], tags.x or tags[x]), or null. */
export function policyTagName(field) {
  return tagName(field);
}

/** Property path a field writes to for append and modify, or null when it does not apply to the resource type. */
export function writableFieldPath(field, resourceType) {
  if (lower(field) === 'tags') return 'tags';
  if (!isAliasName(field)) return null;
  return aliasPath(field, resourceType);
}
