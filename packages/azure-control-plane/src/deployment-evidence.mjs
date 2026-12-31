import { parameterDeclaration, suppliedParameters, templateDefinition } from './server-support.mjs';

const deploymentBytes = 2 * 1024 * 1024, storeBytes = 32 * 1024 * 1024;

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isExpression = value => typeof value === 'string' && value.trimStart().startsWith('[');

/** The first list*() function that a string calls as a template expression, or null. */
export function listFunctionIn(value) {
  // `[[` escapes a literal, and quoted text calls nothing. A doubled quote inside it reads as two quoted texts.
  const text = value.trim();
  return /^\[(?!\[)/.test(text) && text.endsWith(']') ? /(?<![\w.])list[a-z0-9]*(?=\s*\()/i.exec(text.replace(/'[^']*'|"[^"]*"/g, "''"))?.[0] ?? null : null;
}

/**
 * Whether the text of a deployment may handle a secret: its template, or one nested in it, declares a secure type or calls a
 * list*() function. A type or a nested template given by an expression is not looked at: the emulator refuses it or does not take it as secure.
 */
export function mayHandleSecrets(template, parameters) {
  const waiting = [template, parameters];
  while (waiting.length) {
    const value = waiting.pop();
    if (typeof value === 'string') {
      if (listFunctionIn(value)) return true;
    } else if (Array.isArray(value)) { for (const item of value) waiting.push(item); } else if (plain(value)) {
      for (const [name, item] of Object.entries(value)) {
        if (/^type$/i.test(name) && typeof item === 'string' && /^\s*secure(string|object)\s*$/i.test(item)) return true;
        if (/^(\$ref|definitions)$/i.test(name) && isExpression(item)) return true;
        if (/^(templateLink|parametersLink)$/i.test(name) && plain(item)) return true;
        waiting.push(name, item);
      }
    }
  }
  return false;
}

/** Tells whether a declaration of a template has a secure type, in itself or in the definitions that it reaches. */
export function secretDeclarations(template) {
  const read = ({ defaultValue: _value, allowedValues: _allowed, metadata: _metadata, ...declaration }) => ({
    secret: mayHandleSecrets(declaration),
    names: [...JSON.stringify(declaration).matchAll(/"\$ref":("(?:[^"\\]|\\.)*")/g)].map(([, name]) => JSON.parse(name)),
  });
  // A part called `metadata` may be a property, so nothing inside is skipped: in doubt the value is hidden.
  // Every definition is read once, however many parameters reach it.
  const known = new Map();
  const definition = (name, options) => known.get(name) ?? known.set(name, read(templateDefinition(template, name, options) ?? {})).get(name);
  return (declaration, options) => {
    const { secret, names } = read(declaration), reached = new Set(names);
    if (secret) return true;
    for (const name of reached) {
      const entry = definition(name, options);
      if (entry.secret) return true;
      for (const next of entry.names) reached.add(next);
    }
    return false;
  };
}

/** The compact JSON of a value, or null when it takes more than `limit` bytes. It is measured first and only as far as the limit. */
function boundedJson(value, limit) {
  const waiting = [value];
  let bytes = 0;
  const text = item => { bytes += item.length > limit - bytes ? Infinity : Buffer.byteLength(JSON.stringify(item)); };
  while (waiting.length) {
    const item = waiting.pop();
    if (typeof item === 'string') text(item);
    else if (Array.isArray(item)) {
      bytes += 2 + Math.max(0, item.length - 1);
      if (bytes <= limit) for (const entry of item) waiting.push(entry);
    } else if (plain(item)) {
      bytes += 1;
      for (const name in item) {
        bytes += 2;
        text(name);
        if (bytes > limit) return null;
        waiting.push(item[name]);
      }
    } else bytes += String(item).length;
    if (bytes > limit) return null;
  }
  try { return JSON.stringify(value) ?? 'null'; } catch { return null; /* nested too deeply to write down, which must not fail the deployment */ }
}

/** What is kept for the deployments of one store. It is apart from their records, so that no answer, portal page or state file can hold a body. */
class DeploymentEvidence {
  #kept = new Map();
  #bytes = 0;
  set(id, record, { bytes, ...evidence }) {
    this.delete(id);
    const fits = this.#bytes + bytes <= storeBytes;
    this.#kept.set(id, fits ? { record, bytes, ...evidence } : { record, bytes: 0, bodies: evidence.bodies.map(() => null) });
    if (fits) this.#bytes += bytes;
  }
  get(id, record) { const kept = this.#kept.get(id); return kept?.record === record ? kept : null; }
  delete(id) { this.#bytes -= this.#kept.get(id)?.bytes ?? 0; this.#kept.delete(id); }
}

/** Records the resolved body of each step of a deployment for the grader, or that it may hold a secret: also when `vaultRead()` says one was read. It evaluates nothing. */
export function recordStepBodies(store, template, parameters, vaultRead = () => false) {
  const secure = mayHandleSecrets(template, parameters), bodies = [];
  let bytes = 0;
  return {
    /** The body the step at `index` is about to write. */
    resolved(index, body) {
      if (secure) return;
      const text = bodies[index] = boundedJson(body, deploymentBytes - bytes);
      if (text !== null) bytes += Buffer.byteLength(text);
    },
    /** Keeps the bodies for as long as the stored deployment `record` exists. */
    keep(record) {
      store.deploymentEvidence ??= new DeploymentEvidence();
      store.deploymentEvidence.set(record.id.toLowerCase(), record, { secure: secure || vaultRead(), bodies, bytes });
    },
  };
}

/**
 * The properties of a stored deployment for the grader: each step has the `body` it resolved, or `bodyAbsent`, which says
 * why there is none. Neither is taken from the record itself.
 */
export function propertiesWithStepBodies(store, record) {
  const steps = record.properties?.globalstackDeploymentSteps;
  if (!Array.isArray(steps)) return record.properties ?? {};
  const kept = store.deploymentEvidence?.get(record.id.toLowerCase(), record);
  return { ...record.properties, globalstackDeploymentSteps: steps.map((step, index) => {
    if (!plain(step)) return step;
    const { body: _body, bodyAbsent: _absent, ...own } = step, text = kept?.bodies[index];
    const absent = !kept ? 'notKept' : kept.secure ? 'secure' : text === undefined ? 'notEvaluated' : text === null ? 'tooLarge' : null;
    return absent ? { ...own, bodyAbsent: absent } : { ...own, body: JSON.parse(text) };
  }) };
}

/** The parameters in the answer to a deployment or its validation. A value from Key Vault is given as its reference, never as the secret. */
export function deploymentParameterValues(template, supplied, values) {
  const given = suppliedParameters(template, supplied);
  const declaresSecret = secretDeclarations(template);
  return Object.fromEntries(Object.entries(template.parameters ?? {}).map(([name, own]) => {
    const { type } = parameterDeclaration(template, own);
    return [name, {
      type: type[0].toUpperCase() + type.slice(1),
      ...(given[name]?.reference && !Object.hasOwn(given[name], 'value') ? { reference: given[name].reference }
        : declaresSecret(own) ? {} : { value: values[name] }),
    }];
  }));
}
