// Validator for the JSON Schema subset used by tool and reply schemas: object, string, integer,
// number, boolean and array types with required, additionalProperties, enum, pattern, length and range.
export function validate(schema, value, path = '$') {
  const errors = [];
  const fail = message => errors.push(`${path}: ${message}`);
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const typeOf = item => item === null ? 'null' : Array.isArray(item) ? 'array' : Number.isInteger(item) ? 'integer' : typeof item;
  const actual = typeOf(value);
  const matches = types.some(type => type === actual || (type === 'number' && actual === 'integer'));
  if (schema.type && !matches) { fail(`expected ${types.join('|')}, got ${actual}`); return errors; }
  if (schema.enum && !schema.enum.some(item => item === value)) fail('not in enum');
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) fail('too short');
    if (schema.maxLength !== undefined && value.length > schema.maxLength) fail('too long');
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) fail('pattern mismatch');
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) fail('below minimum');
    if (schema.maximum !== undefined && value > schema.maximum) fail('above maximum');
  }
  if (actual === 'array') {
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail('too many items');
    if (schema.items) value.forEach((item, i) => errors.push(...validate(schema.items, item, `${path}[${i}]`)));
  }
  if (actual === 'object') {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) if (!(key in value)) fail(`missing ${key}`);
    for (const [key, item] of Object.entries(value)) {
      if (properties[key]) errors.push(...validate(properties[key], item, `${path}.${key}`));
      else if (schema.additionalProperties === false) fail(`unexpected ${key}`);
    }
  }
  return errors;
}

// Model tool arguments arrive as a JSON string; anything unparsable or invalid is rejected before execution.
export function parseArguments(schema, text) {
  let value;
  try { value = typeof text === 'string' ? JSON.parse(text) : text; } catch { return { ok: false, errors: ['$: not JSON'] }; }
  const errors = validate(schema, value);
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

// Strict mode on Azure requires every property to be required and no additional properties, recursively.
export function isStrictCompatible(schema) {
  if (schema.type !== 'object') return schema.type !== 'array' || isStrictCompatible(schema.items ?? {});
  const keys = Object.keys(schema.properties ?? {});
  return schema.additionalProperties === false && keys.every(key => schema.required?.includes(key))
    && Object.values(schema.properties ?? {}).every(isStrictCompatible);
}
