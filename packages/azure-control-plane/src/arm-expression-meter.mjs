const mebibyte = 1024 * 1024;

/**
 * Limits of one deployment request. The counts and the expression length are Azure's, for each template. The
 * bytes are those of compact JSON in UTF-8; a value used twice counts twice.
 */
export const templateLimits = Object.freeze({
  parameters: 256, variables: 512, resources: 800, outputs: 64, expressionCharacters: 24576,
  // The result: every single value, and each expanded template. No value takes less than two bytes with its comma.
  outputBytes: 4 * mebibyte, outputValues: 2 * mebibyte,
  // The work: everything the evaluation makes on the way there, and the steps it takes.
  workBytes: 32 * mebibyte, steps: 2000000,
  valueDepth: 128, templateDepth: 256, evaluationDepth: 512, deploymentDepth: 32,
});

/**
 * What is stricter in evaluation mode, where a long or large deployment would hold up or end the grader. There the
 * resources and the expanded size are those of all nested templates together; Azure gives each template its own.
 */
export const evaluationLimits = Object.freeze({ resources: templateLimits.resources, outputValues: 250000 });

// Evaluation is synchronous, so the request being evaluated is the only one that can have a meter.
let active = null;

const freshTotals = () => ({ steps: 0, workBytes: 0, outputs: new Map() });

/**
 * Runs an evaluation under the meter of the request, or under a new one when none is running. `run` gets true
 * when the meter is new. `evaluationMode` adds the evaluation limits to a new one.
 */
export function withTemplateMeter(run, evaluationMode = false) {
  return active ? run(false) : withOwnTemplateMeter(run, evaluationMode);
}

/** Runs an evaluation under a meter of its own, also inside a request that has one. */
export function withOwnTemplateMeter(run, evaluationMode = false) {
  const outer = active;
  active = { ...freshTotals(), evaluationMode, depth: 0, resources: 0, writing: false, exceeded: null, sizes: new WeakMap() };
  try { return run(true); } finally { active = outer; }
}

export const hasTemplateMeter = () => active !== null;

export function templateLimitError(message) {
  return Object.assign(new Error(message), { code: 'InvalidTemplate', status: 400 });
}

// Some callers go on after a failed expression, so a request that passed a limit stays refused.
function exceed(message) {
  active.exceeded ??= templateLimitError(message);
  throw active.exceeded;
}

/** The error of the limit this request passed, or null. */
export const exceededTemplateLimit = () => active?.exceeded ?? null;

/** Counts evaluation steps; one is about a microsecond of work. */
export function step(count = 1) {
  if (!active) return;
  if (active.exceeded) throw active.exceeded;
  active.steps += count;
  if (!(active.steps <= templateLimits.steps)) exceed(`The deployment template exceeds the evaluation limit. Limit: '${templateLimits.steps}' steps.`);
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
  if (!needsEscape.test(text)) return Buffer.byteLength(text);
  step(Math.floor(text.length / 64));
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code < 0x80) bytes += code === 0x22 || code === 0x5c ? 2 : 1;
    else if (code < 0x20) bytes += (code >= 8 && code <= 10) || code === 12 || code === 13 ? 2 : 6;
    else if (code < 0x800) bytes += 2;
    else if (code < 0xd800 || code > 0xdfff) bytes += 3;
    else if (code < 0xdc00 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) { bytes += 4; i += 1; }
    else bytes += 6;
  }
  return bytes;
}

/** The most values one result may hold. */
export const outputValueLimit = () => (active?.evaluationMode ? evaluationLimits : templateLimits).outputValues;

function checkOutput(total, what) {
  if (total.bytes > templateLimits.outputBytes) exceed(`${what} exceeds the size limit. Limit: '${templateLimits.outputBytes}' bytes.`);
  if (total.values > outputValueLimit()) exceed(`${what} exceeds the size limit. Limit: '${outputValueLimit()}' values.`);
}
const oneValue = 'The result of a template language expression';

// Adds the size of a value to `total`, which `capped` names when it has the output limit. Returns how deep the value nests.
function measure(value, total, level, { capped, depth }) {
  total.values += 1;
  if (typeof value === 'string') total.bytes += textBytes(value) + 2;
  else if (value === null || typeof value !== 'object') total.bytes += typeof value === 'number' && Number.isFinite(value) ? String(value).length : value === false ? 5 : 4;
  let height = 0;
  if (value !== null && typeof value === 'object') {
    if (level > depth) exceed(`A template value nests too deeply. Limit: '${depth}' levels.`);
    const known = active.sizes.get(value);
    if (known) {
      if (level + known.height - 1 > depth) exceed(`A template value nests too deeply. Limit: '${depth}' levels.`);
      total.bytes += known.bytes; total.values += known.values - 1;
      height = known.height;
    } else {
      const before = { ...total };
      const isArray = Array.isArray(value);
      let members = 0;
      for (const key of isArray ? value.keys() : Object.keys(value)) {
        const item = value[key];
        if (!isArray) {
          if (item === undefined) continue;
          total.bytes += textBytes(key) + 3;
        }
        members += 1;
        height = Math.max(height, measure(item, total, level + 1, { capped, depth }));
      }
      total.bytes += 2 + Math.max(0, members - 1);
      height += 1;
      if (total.values - before.values > 32) active.sizes.set(value, { bytes: total.bytes - before.bytes, values: total.values - before.values + 1, height });
    }
  }
  if (capped) checkOutput(total, capped);
  return height;
}

const single = { capped: oneValue, depth: templateLimits.valueDepth };
function sizeOf(value, options = single) {
  const total = { bytes: 0, values: 0 };
  measure(value, total, 1, options);
  step(1 + Math.floor(total.values / 8 + total.bytes / 256));
  return total;
}

// A value takes memory beyond its text, so each counts a few bytes more than it takes as JSON.
function addWork({ bytes, values }) {
  active.workBytes += bytes + 16 * values;
  if (active.workBytes > templateLimits.workBytes) exceed(`The deployment template produces too much intermediate data. Limit: '${templateLimits.workBytes}' bytes.`);
}

/** The compact JSON size of a value, { bytes, values }, checked against the limit of a single value. */
export const templateValueSize = value => withTemplateMeter(() => sizeOf(value));

/** Checks a value that is already there against the limit of a single value. */
export function checkValue(value) {
  if (active) sizeOf(value);
  return value;
}

/** Charges a value the evaluation makes, and returns it. */
export function produced(value) {
  if (active) addWork(sizeOf(value));
  return value;
}

/** Charges a string of `bytes` bytes that is about to be made, or grown by `added` of them. */
export function producing(bytes, added = bytes) {
  if (!active) return;
  checkOutput({ bytes: bytes + 2, values: 1 }, oneValue);
  step(1 + Math.floor(added / 256));
  addWork({ bytes: added, values: 1 });
}

/** Charges the list items() makes of an object: each property becomes an object of two. */
export function producingItems(value, count) {
  const { bytes, values } = sizeOf(value);
  const size = { bytes: bytes + 16 * count, values: values + 2 * count };
  checkOutput(size, oneValue);
  addWork(size);
}

/** Charges a value from outside the template, such as a stored resource, or one that is copied whole. */
export function copied(value) {
  if (active) addWork(sizeOf(value, { capped: null, depth: templateLimits.templateDepth }));
  return value;
}

/**
 * Charges a value that is put together from parts, one part at a time: `base` bytes, and for each part its own
 * size and `each` bytes. Returns the function that takes a part and gives it back.
 */
export function assembling(base, each) {
  if (!active) return part => part;
  const total = { bytes: base, values: 1 };
  return part => {
    const before = { ...total };
    total.bytes += each;
    measure(part, total, 2, single);
    const added = { bytes: total.bytes - before.bytes, values: total.values - before.values };
    addWork(added);
    step(1 + Math.floor(added.values / 8 + added.bytes / 256));
    return part;
  };
}
/** `assembling` for parts that are all there. */
export function assembled(parts, base, each) {
  const add = assembling(base, each);
  for (const part of parts) add(part);
}

/** Counts the steps of looking for `needle` in `text`, whose worst case is every position times every character. */
export function searching(text, needle) {
  step(1 + Math.floor(text.length / 1024 + needle.length / 1024 + Math.max(0, text.length - needle.length) * needle.length / 4096));
}

/** Refuses a JSON text that would parse to too many or too deeply nested values. */
export function checkJsonText(text) {
  const total = { bytes: 0, values: 1 };
  let quoted = false, depth = 0, opened = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) { if (char === '\\') i += 1; else if (char === '"') quoted = false; continue; }
    if (char === ' ' || char === '\n' || char === '\r' || char === '\t') continue;
    // Values are counted by the commas between them and the first one of each container.
    if (char === ',' || (opened && char !== ']' && char !== '}')) total.values += 1;
    opened = char === '[' || char === '{';
    if (char === '"') quoted = true;
    else if (opened) {
      depth += 1;
      if (depth > templateLimits.valueDepth) exceed(`A template value nests too deeply. Limit: '${templateLimits.valueDepth}' levels.`);
    } else if (char === ']' || char === '}') depth -= 1;
  }
  checkOutput(total, oneValue);
  step(Math.floor(text.length / 256));
}

const expanded = { capped: 'The expanded deployment template', depth: templateLimits.valueDepth };
function addOutput(value, template) {
  const key = active.evaluationMode ? null : template;
  const total = active.outputs.get(key) ?? { bytes: 0, values: 0 };
  active.outputs.set(key, total);
  const { bytes, values } = total;
  measure(value, total, 1, expanded);
  step(1 + Math.floor((total.values - values) / 8 + (total.bytes - bytes) / 256));
}

/** Adds a part of an expanded template to the total of that template, which `template` identifies; in evaluation mode all share one. */
export function expandedPart(value, template) {
  // While resources are written each one is counted as it is written.
  if (active && !active.writing) addOutput(value, template);
}

/** Starts the second pass, which evaluates what is written. It has the same limits as the first. */
export function startTemplateWrites() {
  Object.assign(active, freshTotals(), { writing: true });
}

export const writingTemplate = () => active.writing;

/** Adds an evaluated resource body, or the outputs, to what its template and the deployment write. */
export function writtenPart(value, template) {
  if (active) addOutput(value, template);
  return value;
}

/** Counts a resource the deployment writes, for the limit evaluation mode has on all templates together. */
export function writtenResource() {
  active.resources += 1;
  if (active.evaluationMode && active.resources > evaluationLimits.resources) exceed(`The number of template resources limit of evaluation mode exceeded, nested templates included. Limit: '${evaluationLimits.resources}'.`);
}

/** Checks the counts Azure limits in one template. */
export function checkTemplateCounts(template) {
  const loops = Array.isArray(template.variables?.copy) ? template.variables.copy.length - 1 : 0;
  for (const [section, actual] of [['parameters', Object.keys(template.parameters ?? {}).length],
    ['variables', Object.keys(template.variables ?? {}).length + loops], ['outputs', Object.keys(template.outputs ?? {}).length]]) {
    if (actual > templateLimits[section]) throw templateLimitError(`The number of template ${section} limit exceeded. Limit: '${templateLimits[section]}' and actual: '${actual}'.`);
  }
}
