import { sensitiveField } from '../../packages/azure-control-plane/src/policy-rules.mjs';
import { looksSecret, referenceNames, secretUnder } from '../../packages/core/src/security-rules.mjs';

const mask = '********';
/** The largest result in characters of JSON. */
export const maxResult = 40_000;

/** `text` itself or its first `size` characters. What may be a part of a key at the cut is left out. */
export function start(text, size) {
  if (text.length <= size) return text;
  let end = size;
  while (end > 0 && /[a-z0-9+/_~=-]/i.test(text[end - 1])) end -= 1;
  return `${text.slice(0, end)}... (${text.length} characters)`;
}

/** Whether 32 or more characters of base64, hex or the like look random and not like a name. */
function generated(run) {
  const count = pattern => run.match(pattern)?.length ?? 0, upper = count(/[A-Z]/g), lower = count(/[a-z]/g), digits = count(/\d+/g);
  // Base64 can hold slashes, but so does a path.
  if (run.includes('/') && !run.endsWith('=')) return Math.min(upper, lower) >= run.length / 4;
  return /^[0-9a-f]+$/i.test(run) || (run.endsWith('=') && upper > 0 && lower > 0) || (upper > 0 && lower > 0 && digits > 1) || (digits > 3 && !/[_~-]/.test(run))
    // Names in camel case have fewer capitals.
    || Math.min(upper, lower) >= run.length / 5;
}

/** `text` with every part masked that has the form of a generated key, whatever it is called. */
function withoutKeys(text) {
  return text.replace(/[a-z0-9+/_~-]{32,}={0,2}/gi, run => {
    if (generated(run)) return mask;
    return run.includes('/') ? run.split('/').map(withoutKeys).join('/') : run;
  });
}

/** A reference to a vault or a configuration store with its names judged, or null when `text` is not exactly one. */
function reference(text) {
  const names = referenceNames(text);
  if (!names) return null;
  let result = '', at = 0;
  for (const { start, end, secret } of names) {
    const name = text.slice(start, end);
    result += text.slice(at, start) + (secret ? mask : withoutKeys(name));
    at = end;
  }
  return result + text.slice(at);
}

/** `text` as a person can read it. It is cut first, because each character that is escaped takes several. */
function shown(text) {
  // Characters that are invisible or change the writing direction could hide text from a person who reads the result.
  return start(text, maxResult).replace(/[^\P{C}\n\t]|[\u2028\u2029]/gu, character => `\\u{${character.codePointAt(0).toString(16)}}`);
}

/** A text that the server took from a field known to hold a name, an ID, a type or the like. It is shown even if it has the form of a key. */
class Known { constructor(text) { this.text = text; } }

/** A text, or the texts in the fields of an object, as known ones. Only for fields whose meaning Azure or the emulator defines, never for what an author named. */
export function known(value) {
  if (typeof value === 'string') return new Known(value);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, typeof item === 'string' ? new Known(item) : item]));
}

/** An object from entries with their names judged. Names that become the same are numbered, so that no entry is lost. */
function named(entries) {
  const names = entries.map(([name]) => shown(withoutKeys(start(name, maxResult)))), taken = new Set(names.filter((name, index) => name === entries[index][0])), repeats = new Map();
  return Object.fromEntries(entries.map(([original, item], index) => {
    const name = names[index];
    if (name === original) return [name, item];
    let count = repeats.get(name) ?? 1, free = count === 1 ? name : `${name} (${count})`;
    while (taken.has(free)) free = `${name} (${count += 1})`;
    repeats.set(name, count);
    taken.add(free);
    return [free, item];
  }));
}

// The end of a name says what it holds.
const fieldOf = name => { const end = String(name).slice(-1000); return { looksSecret: secretUnder(end), sensitive: sensitiveField(end) }; };

/**
 * A copy of `value` in which what looks like a secret is masked, by its name and by its form, except for known texts. What is under a sensitive name or in a secure parameter or output is masked whole.
 * A setting `{ name, value }` is judged by its own name, and a parameter or output `{ type, value }` by the name that holds it.
 */
export const withoutSecrets = value => masked(value, fieldOf(''), false);

function masked(value, field, secret) {
  if (value instanceof Known) return secretUnder('')(value.text) ? mask : shown(value.text);
  if (typeof value === 'string') {
    const referred = reference(value);
    if (referred !== null) return referred;
    return secret || field.looksSecret(value) ? mask : shown(withoutKeys(start(value, maxResult)));
  }
  if (typeof value === 'number') return secret ? mask : value;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => masked(item, field, secret));
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  if (typeof value.type === 'string' && /^secure(string|object)$/i.test(value.type)) return named(entries.map(([key, item]) => [key, key === 'type' ? item : mask]));
  const name = value.name instanceof Known ? value.name.text : value.name;
  return named(entries.map(([key, item]) => {
    const under = key.toLowerCase() !== 'value' ? fieldOf(key) : typeof name === 'string' ? fieldOf(name) : field;
    return [key, masked(item, under, secret || under.sensitive || key === 'secureValue')];
  }));
}

/** The path of a recorded call without its query and without keys. The recorder cuts a path at 200 characters, perhaps within a key. */
export function callPath(path) {
  const whole = path.split('?')[0], kept = path.length < 200 ? whole : `${whole.slice(0, whole.lastIndexOf('/') + 1)}...`;
  return kept.replace(/[^/:.]+/g, part => {
    let text = part;
    try { text = decodeURIComponent(part); } catch { /* judged as it is */ }
    return withoutKeys(text) !== text || looksSecret('', text) ? mask : part;
  });
}

/** `value` itself, or a copy whose JSON fits the limit and that says in `cut` what was left out. */
export function fitted(value, limit = maxResult) {
  let result = value;
  for (let room = limit - 2000; JSON.stringify(result).length > limit; room = Math.floor(room / 2)) result = shortened(value, room);
  return result;
}

function shortened(value, size) {
  let left = size;
  const cut = [];
  const take = (item, path) => {
    if (item === null || typeof item !== 'object') {
      const length = JSON.stringify(item).length, room = Math.max(left, 0);
      left -= length;
      if (length <= room || typeof item !== 'string') return item;
      cut.push(`${path}: the first ${Math.floor(room / 2)} of ${item.length} characters`);
      return item.slice(0, Math.floor(room / 2));
    }
    const entries = Object.entries(item), kept = [];
    left -= 2;
    for (const [key, child] of entries) {
      left -= Array.isArray(item) ? 1 : JSON.stringify(key).length + 2;
      if (left <= 0) { cut.push(`${path}: ${kept.length} of ${entries.length} entries`); break; }
      kept.push([key, take(child, Array.isArray(item) ? `${path}[${key}]` : `${path}.${key}`)]);
    }
    return Array.isArray(item) ? kept.map(([, child]) => child) : Object.fromEntries(kept);
  };
  const result = take(value, '$');
  return { ...result, cut: `This result was too long. Shown are ${cut.slice(-3).map(text => text.slice(-300)).join('; ')}. Ask for less, for example with a filter.` };
}
