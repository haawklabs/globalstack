import { readableResource } from './arm-response.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { arrayIndex, indexSlots, maxJsonIndexSlots } from '../../core/src/json-limits.mjs';

const mebibyte = 1024 * 1024;

/**
 * Limits of one deployment request. The counts, the expression length and the levels of nested templates are Azure's. The
 * bytes are those of compact JSON in UTF-8; a value used twice counts twice.
 */
export const templateLimits = Object.freeze({
  parameters: 256, variables: 512, resources: 800, outputs: 64, expressionCharacters: 24576, policyExpressionCharacters: 81920,
  // The result: every single value, and each expanded template. No value takes less than two bytes with its comma.
  outputBytes: 4 * mebibyte, outputValues: 2 * mebibyte,
  // The work: everything the evaluation makes on the way there, and the steps it takes.
  workBytes: 32 * mebibyte, steps: 2000000,
  // What objects, arrays and integer property names take beyond that in one result or expanded template.
  outputStructure: 32 * mebibyte, indexSlots: maxJsonIndexSlots,
  valueDepth: 128, evaluationDepth: 512, deploymentDepth: 5,
});

/**
 * What is stricter in evaluation mode, where a long or large deployment would hold up or end the grader. There the
 * resources and the expanded size are those of all nested templates together; Azure gives each template its own.
 */
export const evaluationLimits = Object.freeze({ resources: templateLimits.resources, outputValues: 250000 });

// Evaluation is synchronous, so the request being evaluated is the only one that can have a meter.
let active = null;

const freshTotals = () => ({ steps: 0, workBytes: 0, outputs: new Map() });
const newMeter = options => ({ totals: freshTotals(), writes: freshTotals(), count: { resources: 0 }, evaluationMode: false, policy: false, depth: 0, writing: false, exceeded: null, sizes: new WeakMap(), ...options });
function runWith(meter, run) {
  const outer = active;
  active = meter;
  try { return run(); } finally { active = outer; }
}

/**
 * Runs an evaluation under the meter of the request, or under a new one when none is running. `run` gets true
 * when the meter is new. `evaluationMode` adds the evaluation limits to a new one.
 */
export function withTemplateMeter(run, evaluationMode = false) {
  return active ? run(false) : withOwnTemplateMeter(run, evaluationMode);
}

function withOwnTemplateMeter(run, evaluationMode) {
  return runWith(newMeter({ evaluationMode }), () => run(true));
}

// The meters all policies and all remediations of one HTTP request share, although it may wait in between.
const requests = new AsyncLocalStorage();

// What policy evaluation keeps for the rest of a request: at most this much, and only small values.
const memoryBytes = mebibyte, memorySlotBytes = 65536;

/**
 * Gives a request a budget of its own for policies and remediations, or a part of one that is not to share it. What
 * the request remembers stays shared.
 */
export const withRequestBudget = run => requests.run({ memory: requests.getStore()?.memory ?? { values: new WeakMap(), bytes: 0 } }, run);

/** The value `make` gives, made once for `owner` and `key` in a request when it is small enough to keep. */
export function remembered(owner, key, make) {
  const memory = requests.getStore()?.memory;
  const known = memory?.values.get(owner);
  if (known?.has(key)) return known.get(key);
  const value = make();
  if (!memory || !active) return value;
  const size = sizeOf(value, uncapped), bytes = 2 * key.length + size.bytes + 16 * size.values + size.structure;
  if (bytes > memorySlotBytes || memory.bytes + bytes > memoryBytes) return value;
  memory.bytes += bytes;
  if (known) known.set(key, value); else memory.values.set(owner, new Map([[key, value]]));
  return value;
}

/**
 * Evaluates policies under the limits of evaluation mode. All policies of a request share the steps; the intermediate
 * data is that of one call, because its values are dropped at the end. Policies that are not enforced have a budget of
 * their own, `unenforced`.
 */
export function withPolicyMeter(run, name = 'policy') {
  if (active?.policy) return run();
  const budget = requests.getStore() ?? {};
  const meter = budget[name] ??= newMeter({ evaluationMode: true, policy: true });
  meter.totals.workBytes = 0;
  meter.sizes = new WeakMap();
  return runWith(meter, run);
}

// What two meters count together.
const shared = ({ totals, writes, count }) => ({ totals, writes, count });

/**
 * Runs a deployment a policy starts, and the policies that evaluates, apart from what caused it. In evaluation mode all
 * of them in a request share the limits of one deployment, but the size of one that failed, and the resources of one
 * refused before it wrote anything, do not count. Otherwise each has the limits of a deployment.
 */
export function withRemediationMeter(run, evaluationMode = false) {
  const budget = evaluationMode ? requests.getStore() ?? {} : {};
  const remediation = budget.remediation ??= { deployments: newMeter(), policies: newMeter() };
  const meter = newMeter({ evaluationMode, ...shared(remediation.deployments) });
  const policy = newMeter({ evaluationMode: true, policy: true, ...shared(remediation.policies) });
  const { totals, writes, count } = meter, { resources } = count, { workBytes } = writes;
  const outputs = structuredClone(totals.outputs), written = structuredClone(writes.outputs);
  totals.workBytes = 0;
  try { return requests.run({ memory: requests.getStore()?.memory, remediation, policy }, () => runWith(meter, run)); } finally {
    writes.workBytes = workBytes;
    if (meter.exceeded) writes.outputs = written;
    if (!meter.writing) { totals.outputs = outputs; count.resources = resources; }
  }
}

export const hasTemplateMeter = () => active !== null;

export function templateLimitError(message) {
  return Object.assign(new Error(message), { code: 'InvalidTemplate', status: 400, templateLimit: true });
}

export const deploymentDepthLimitError = () =>
  templateLimitError(`The nested deployment depth limit exceeded. Limit: '${templateLimits.deploymentDepth}'.`);
export const resourceCountLimitError = () =>
  templateLimitError(`The number of template resources limit exceeded. Limit: '${templateLimits.resources}'.`);

/** Whether an error says that an evaluation passed a limit, which no caller may treat as an ordinary failure. */
export const isTemplateLimit = error => error?.templateLimit === true;

/**
 * Refuses what is being evaluated. Some callers go on after a failed expression, so a template that passed a limit stays
 * refused. A policy that is not enforced may fail without an effect on the next one.
 */
export function exceed(message) {
  const error = active.exceeded ?? templateLimitError(message);
  if (!active.policy) active.exceeded = error;
  throw error;
}

/** The error of the limit this request passed, or null. */
export const exceededTemplateLimit = () => active?.exceeded ?? null;

/** Counts evaluation steps, a rough measure of the time an evaluation takes: about a microsecond each. */
export function step(count = 1) {
  if (!active) return;
  if (active.exceeded) throw active.exceeded;
  active.totals.steps += count;
  if (!(active.totals.steps <= templateLimits.steps)) exceed(`${active.policy ? 'The policies of the request exceed' : 'The deployment template exceeds'} the evaluation limit. Limit: '${templateLimits.steps}' steps.`);
}

/** The property names of an object, charged for listing and comparing them. */
export function keysOf(object) {
  const keys = Object.keys(object);
  if (active) step(keys.length / 2 + slotsOf(keys) / 8);
  return keys;
}

/** Runs one level of a recursive evaluation. */
export function nesting(run) {
  if (active.depth >= templateLimits.evaluationDepth) exceed(`The deployment template nests values and expressions too deeply. Limit: '${templateLimits.evaluationDepth}' levels.`);
  active.depth += 1;
  try { return run(); } finally { active.depth -= 1; }
}

// Characters JSON may escape. Without one the size is that of the UTF-8 text, which is much faster to get.
const needsEscape = /["\\\x00-\x1f\ud800-\udfff]/;

/** The bytes a string takes inside the quotes of a JSON document. */
export function textBytes(text) {
  return needsEscape.test(text) ? Buffer.byteLength(JSON.stringify(text)) - 2 : Buffer.byteLength(text);
}

/** The most values one result may hold. */
const outputValueLimit = () => (active?.evaluationMode ? evaluationLimits : templateLimits).outputValues;

function checkOutput(total, what) {
  if (total.bytes > templateLimits.outputBytes) exceed(`${what} exceeds the size limit. Limit: '${templateLimits.outputBytes}' bytes.`);
  if (total.values > outputValueLimit()) exceed(`${what} exceeds the size limit. Limit: '${outputValueLimit()}' values.`);
  if (total.slots > templateLimits.indexSlots) exceed(`${what} holds too many objects with integer property names. Limit: '${templateLimits.indexSlots}' array slots.`);
  if (total.structure > templateLimits.outputStructure) exceed(`${what} holds too many objects and arrays. Limit: '${templateLimits.outputStructure}' bytes.`);
}
const nothing = () => ({ bytes: 0, values: 0, structure: 0, slots: 0, known: 0 });
const oneValue = 'The result of a template language expression';

// What an object takes beyond its JSON and 16 bytes a value. V8 uses at most twice the sum, measured for each shape of value;
// objects with integer names take one array up to the largest of them.
const arrayBytes = 56, objectBytes = 32, propertyBytes = 40;

// Integer names come first in the keys of an object, in ascending order.
function slotsOf(keys) {
  const indexes = [];
  for (const key of keys) {
    const code = key.charCodeAt(0), index = code >= 0x30 && code <= 0x39 ? arrayIndex(key) : -1;
    if (index < 0) break;
    indexes.push(index);
  }
  return indexes.length ? indexSlots(indexes) : 0;
}

// Adds the size of a value to `total`, which `capped` names when it has the output limit. Returns how deep the value nests.
function measure(value, total, level, options) {
  total.values += 1;
  if (typeof value === 'string') total.bytes += textBytes(value) + 2;
  else if (value === null || typeof value !== 'object') total.bytes += typeof value === 'number' && Number.isFinite(value) ? String(value).length : value === false ? 5 : 4;
  else return measureMembers(value, total, level, options);
  if (options.capped) checkOutput(total, options.capped);
  return 0;
}

function measureMembers(value, total, level, options) {
  const { depth, capped } = options;
  if (level > depth) exceed(`A template value nests too deeply. Limit: '${depth}' levels.`);
  const known = active.sizes.get(value);
  let height = 0;
  if (known) {
    if (level + known.height - 1 > depth) exceed(`A template value nests too deeply. Limit: '${depth}' levels.`);
    total.bytes += known.bytes; total.values += known.values - 1; total.structure += known.structure; total.slots += known.slots; total.known += stepsFor(known);
    height = known.height;
  } else {
    const { bytes, values, structure, slots } = total;
    let members = 0;
    if (Array.isArray(value)) {
      members = value.length;
      total.structure += arrayBytes;
      for (let i = 0; i < members; i += 1) height = Math.max(height, measure(value[i], total, level + 1, options));
    } else {
      const keys = Object.keys(value), indexed = slotsOf(keys);
      total.structure += objectBytes + propertyBytes * keys.length + 8 * indexed;
      total.slots += indexed;
      for (const key of keys) {
        const item = value[key];
        if (item === undefined) continue;
        total.bytes += textBytes(key) + 3;
        members += 1;
        height = Math.max(height, measure(item, total, level + 1, options));
      }
    }
    total.bytes += 2 + Math.max(0, members - 1);
    height += 1;
    if (total.values - values > 32) active.sizes.set(value, { bytes: total.bytes - bytes, values: total.values - values + 1,
      structure: total.structure - structure, slots: total.slots - slots, height });
  }
  if (capped) checkOutput(total, capped);
  return height;
}

const uncapped = { capped: null, depth: Infinity };
const single = { capped: oneValue, depth: templateLimits.valueDepth };
// Calibrated so that a step takes about a microsecond of processor time.
const stepsFor = ({ values, bytes, structure }) => 1 + values / 4 + bytes / 256 + structure / 64;
function sizeOf(value, options = single) {
  const total = nothing();
  measure(value, total, 1, options);
  step(stepsFor(total));
  return total;
}

/** Refuses a request whose intermediate values do not fit. */
export const tooMuchWork = () => exceed(`The deployment template produces too much intermediate data. Limit: '${templateLimits.workBytes}' bytes.`);

// A value takes memory beyond its text, so it counts more than it takes as JSON.
function addWork({ bytes, values, structure }) {
  active.totals.workBytes += bytes + 16 * values + structure;
  if (active.totals.workBytes > templateLimits.workBytes) tooMuchWork();
}

/** How many more values the work budget has room for. */
export const workValuesLeft = () => (active ? Math.floor((templateLimits.workBytes - active.totals.workBytes) / 16) : 2 ** 31);

/** The compact JSON size of a value, { bytes, values }, checked against the limit of a single value. */
export const templateValueSize = value => withTemplateMeter(() => sizeOf(value));

/** Charges the time it takes to go through an input, which has no limit of its own here. */
export function examined(value) {
  if (active) sizeOf(value, uncapped);
  return value;
}

/** Checks a value that is already there against the limit of a single value. Parts measured before cost nothing. */
export function checkValue(value) {
  if (active) {
    const total = nothing();
    measure(value, total, 1, single);
    step(Math.max(1, stepsFor(total) - total.known));
  }
  return value;
}

/** Charges a value the evaluation makes, and returns it. */
export function produced(value) {
  if (active) addWork(sizeOf(value));
  return value;
}

/**
 * Refuses a string of `length` characters before it is made. No character takes less than a byte, so this never
 * refuses one that fits; `produced` then checks its real size.
 */
export function makingText(length) {
  if (active) checkOutput({ ...nothing(), bytes: length + 2, values: 1 }, oneValue);
}

/** Charges the list items() makes of an object: each property becomes an object of two. */
export function producingItems(value, count) {
  const own = sizeOf(value);
  const size = { ...own, bytes: own.bytes + 16 * count, values: own.values + 2 * count, structure: own.structure + (objectBytes + 2 * propertyBytes) * count };
  checkOutput(size, oneValue);
  addWork(size);
}

/** Charges a value as work only: one from outside the template, one that is copied whole, or an input whose size says little about the result. */
export function copied(value) {
  if (active) addWork(sizeOf(value, uncapped));
  return value;
}

/** Charges a deep copy of a value, and makes it. */
export function cloned(value) {
  if (active) {
    const size = sizeOf(value, uncapped);
    step(4 * size.values);
    addWork(size);
  }
  return structuredClone(value);
}

/**
 * A resource lookup for the evaluation of one resource body, which reads each resource once: the store copies it for
 * every reader. The copy is charged.
 */
export function rememberingLookup(lookup, project = readableResource) {
  const read = new Map();
  return id => {
    if (!read.has(id)) {
      const resource = lookup(id);
      if (active) {
        const size = sizeOf(resource, uncapped);
        step(size.values / 2);
        addWork(size);
      }
      read.set(id, resource && project(resource));
    }
    step(4);
    return read.get(id);
  };
}

/** Runs an evaluation whose intermediate data and result are dropped after it. */
export function passing(run) {
  const { totals } = active, { workBytes } = totals;
  try { return run(); } finally { totals.workBytes = workBytes; }
}

/** Charges what the deployment keeps next to its result: a number of bytes, or a text such as the names a dependency may use. */
export function kept(value) {
  if (active) addWork(typeof value === 'number' ? { bytes: value, values: 0, structure: 0 } : { bytes: 2 * value.length, values: 2, structure: 0 });
  return value;
}

/** The most characters of an expression. That of a policy is checked before its policy functions are replaced. */
export const expressionLimit = () => active?.policy ? Infinity : templateLimits.expressionCharacters;

/**
 * Charges a value that is put together from parts, one part at a time: `base` bytes, and for each part its own
 * size and `each` bytes. Returns the function that takes a part and gives it back.
 */
export function assembling(base, each) {
  if (!active) return part => part;
  const total = { ...nothing(), bytes: base, values: 1 };
  addWork({ bytes: base, values: 1, structure: arrayBytes });
  return part => {
    const before = { ...total };
    total.bytes += each;
    measure(part, total, 2, single);
    const added = { bytes: total.bytes - before.bytes, values: total.values - before.values, structure: total.structure - before.structure };
    addWork(added);
    step(stepsFor(added));
    return part;
  };
}
const expanded = { capped: 'The expanded deployment template', depth: templateLimits.valueDepth };
function addOutput(value, template) {
  const key = active.evaluationMode ? null : template;
  const total = active.totals.outputs.get(key) ?? nothing();
  active.totals.outputs.set(key, total);
  const { bytes, values, structure } = total;
  measure(value, total, 1, expanded);
  step(stepsFor({ bytes: total.bytes - bytes, values: total.values - values, structure: total.structure - structure }));
}

/** Adds a part of an expanded template to the total of that template, which `template` identifies; in evaluation mode all share one. */
export function expandedPart(value, template) {
  // While resources are written each one is counted as it is written.
  if (active && !active.writing) addOutput(value, template);
}

/**
 * Starts the second pass, which evaluates what is written. It has the same limits as the first, for policies too: what
 * they would refuse is refused before the first write.
 */
export function startTemplateWrites() {
  // Earlier remediations may have left no steps for writing.
  if (active.writes.steps > templateLimits.steps) exceed(`The deployment template exceeds the evaluation limit. Limit: '${templateLimits.steps}' steps.`);
  const policy = requests.getStore()?.policy;
  if (policy) policy.totals = policy.writes;
  Object.assign(active, { totals: active.writes, writing: true });
}

export const writingTemplate = () => active.writing;

/**
 * Evaluates a resource body, or the outputs, and adds it to what its template and the deployment write. What the
 * evaluation makes on the way is dropped after it, so each resource has the whole work budget.
 */
export function writtenPart(evaluate, template) {
  const value = passing(evaluate);
  addOutput(value, template);
  return value;
}

/** Counts a resource the deployment writes, for the limit evaluation mode has on all templates together. */
export function writtenResource() {
  active.count.resources += 1;
  if (active.evaluationMode && active.count.resources > evaluationLimits.resources) exceed(`The number of template resources limit of evaluation mode exceeded, nested templates included. Limit: '${evaluationLimits.resources}'.`);
}

/** Checks the counts Azure limits in one template. */
export function checkTemplateCounts(template) {
  const loops = Array.isArray(template.variables?.copy) ? template.variables.copy.length - 1 : 0;
  for (const [section, actual] of [['parameters', Object.keys(template.parameters ?? {}).length],
    ['variables', Object.keys(template.variables ?? {}).length + loops], ['outputs', Object.keys(template.outputs ?? {}).length]]) {
    if (actual > templateLimits[section]) throw templateLimitError(`The number of template ${section} limit exceeded. Limit: '${templateLimits[section]}' and actual: '${actual}'.`);
  }
}
