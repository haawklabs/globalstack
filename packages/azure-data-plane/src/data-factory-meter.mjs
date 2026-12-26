import { checkJsonShape, indexSlots, JsonShapeError } from '../../core/src/json-limits.mjs';
import { linearIndexOf } from '../../core/src/linear-search.mjs';

const mib = 1024 ** 2;

/** Limits of a Data Factory pipeline run in evaluation mode. Bytes are charged by the rules of `measure`. */
export const runLimits = Object.freeze({
  /** Any one value: the result of an expression, or the output of an activity. */
  valueBytes: 16 * mib,
  valueDepth: 160,
  /** Files, tables and written output of one activity, counted together. */
  dataBytes: 96 * mib,
  /** Inputs, outputs, parameters and errors a run keeps for the run queries. */
  runBytes: 32 * mib,
  /** The same for all runs together. The oldest finished runs lose their inputs and outputs to make room. */
  historyBytes: 48 * mib,
  /** Response bytes that activities read at the same time, and one file read over HTTP. */
  fetchedBytes: 32 * mib,
  fileBytes: 16 * mib,
  /** Characters of a date format. A formatted date takes at most three characters for each. */
  formatLength: 1024,
  /** Work units of one activity, and of a run with every run it starts. A unit is about one byte copied. */
  activityWork: 192 * mib,
  runWork: 1024 * mib,
  /** Work units of the expressions evaluated in one turn of the event loop, during which nothing else runs. */
  expressionWork: 24 * mib,
});

/** Raised when a run passes one of `runLimits`. The activity ends as Failed with this code and message. */
export class RunLimitError extends Error {
  constructor(message) {
    super(message);
    this.code = this.errorCode = 'GlobalStackRunLimitExceeded';
    this.failureType = 'UserError';
  }
}

const shown = bytes => `${bytes / mib} MiB`;

// Characters as they are held in memory, two bytes each when one does not fit in a byte, plus what JSON escapes add.
function textBytes(text) {
  const length = /[^\x00-\xff]/.test(text) ? text.length * 2 : text.length;
  if (!/[\x00-\x1f"\\]/.test(text)) return length;
  let escapes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20) escapes += 5;
    else if (code === 0x22 || code === 0x5c) escapes += 1;
  }
  return length + escapes;
}

// Some characters outside ASCII take many times as long to convert.
const caseUnits = text => (/[^\x00-\x7f]/.test(text) ? 8 : 1) * text.length;

// Array slots V8 sets aside for integer names, such as status codes.
function slotBytes(names) {
  const indexes = names.filter(name => /^(?:0|[1-9]\d{0,9})$/.test(name)).map(Number);
  return indexes.length ? 8 * indexSlots(indexes) : 0;
}

/** Bytes of one table row with these column names, without its texts. */
export const rowBytes = names => 64 + 56 * names.length + slotBytes(names);

/**
 * Deep size of a value: { bytes, values, depth }. A part that is referenced twice counts twice, as it does once the value is
 * written as JSON. Two bytes per contained value and level stand for the indentation of a response.
 */
const measured = new WeakMap();
function measure(value, spend) {
  if (typeof value === 'string') { spend(value.length); return { bytes: 32 + textBytes(value), values: 1, depth: 0 }; }
  if (value === null || typeof value !== 'object') return { bytes: 16, values: 1, depth: 0 };
  const known = measured.get(value);
  if (known) return known;
  let bytes = 64, values = 1, depth = 0;
  const add = child => {
    if (child !== null && typeof child === 'object') {
      const inner = measure(child, spend);
      bytes += inner.bytes + 2 * inner.values;
      values += inner.values;
      if (inner.depth > depth) depth = inner.depth;
    } else {
      if (typeof child === 'string') { spend(child.length); bytes += 34 + textBytes(child); } else bytes += 18;
      values += 1;
    }
  };
  if (Array.isArray(value)) { spend(16 * value.length); for (const child of value) add(child); }
  else {
    const names = Object.keys(value);
    spend(64 * names.length);
    bytes += slotBytes(names);
    for (const name of names) { spend(name.length); bytes += 32 + textBytes(name); add(value[name]); }
  }
  const size = { bytes, values, depth: depth + 1 };
  // Small values are cheaper to measure again than to remember.
  if (values >= 16) measured.set(value, size);
  return size;
}

/** A copy of a piece cut from a longer text. Without it the piece keeps the whole text in memory. */
export function detach(text) {
  if (text.length < 13) return text;
  const encoding = /[^\x00-\xff]/.test(text) ? 'utf16le' : 'latin1';
  return Buffer.from(text, encoding).toString(encoding);
}

/**
 * Counts what one pipeline run builds, keeps and computes, and throws a RunLimitError before a limit is passed.
 * `shared` belongs to the runner: { kept, fetched, makeRoom(bytes) }. A run started by another shares its work budget.
 */
export class RunMeter {
  constructor({ limits = runLimits, shared = { kept: 0, fetched: 0, makeRoom: () => {} }, parent = null } = {}) {
    this.limited = true;
    this.limits = limits;
    this.shared = shared;
    this.tree = parent?.tree ?? { work: 0, failure: null };
    this.run = { kept: 0, failure: null, forgotten: false };
    this.spent = 0;
    this.held = 0;
    this.fetching = 0;
    this.evaluating = false;
    this.evaluated = 0;
    this.spend = units => this.work(units);
  }

  /** A meter for one activity: its own work and data, the same run. */
  activity() {
    const meter = new RunMeter({ limits: this.limits, shared: this.shared, parent: this });
    meter.run = this.run;
    return meter;
  }

  /** Throws again once the run as a whole is past a limit, so that nothing more of it starts. */
  check() {
    const failure = this.run.failure ?? this.tree.failure;
    if (failure) throw failure;
  }

  work(units) {
    this.spent += units;
    this.tree.work += units;
    if (this.tree.work > this.limits.runWork) {
      this.tree.failure ??= new RunLimitError(`The pipeline run and the runs it started need more than the ${this.limits.runWork / mib} million units of work GlobalStack allows a run in evaluation mode.`);
      throw this.tree.failure;
    }
    if (this.spent > this.limits.activityWork) {
      throw new RunLimitError(`The activity needs more than the ${this.limits.activityWork / mib} million units of work GlobalStack allows one activity in evaluation mode.`);
    }
    if (this.evaluating && (this.evaluated += units) > this.limits.expressionWork) {
      throw new RunLimitError(`The expressions of the activity need more than the ${this.limits.expressionWork / mib} million units of work GlobalStack evaluates at once in evaluation mode.`);
    }
  }

  /** Runs `work` with its cost counted as that of an expression. */
  evaluate(work) {
    const outer = this.evaluating;
    this.evaluating = true;
    try { return work(); } finally { this.evaluating = outer; }
  }

  /** The event loop has turned, so expressions may use their whole budget again. */
  turned() {
    this.evaluated = 0;
  }

  /** The cost of calling a function: a fixed part and one pass over its arguments. */
  call(args) {
    let units = 128;
    for (const arg of args) units += typeof arg === 'string' ? arg.length : Array.isArray(arg) ? 8 * arg.length : 8;
    this.work(units);
  }

  /** The cost of comparing the names of an object without regard to case. */
  names(names) {
    let units = 16 * names.length;
    for (const name of names) units += caseUnits(name);
    this.work(units);
  }

  /** Charges the conversion of a text to lower or upper case. */
  convert(text) {
    this.work(caseUnits(text));
  }

  /** Charges a date format before the date is formatted. */
  format(text) {
    if (text.length > this.limits.formatLength) {
      throw new RunLimitError(`A date format is longer than the ${this.limits.formatLength} characters GlobalStack allows in evaluation mode.`);
    }
    this.work(16 * text.length);
  }

  /** The cost of looking up items by value: one unit for a number, the length of a text, and all parts of anything else. */
  lookups(items) {
    let units = items.length;
    for (const item of items) {
      if (typeof item === 'string') units += item.length;
      else if (item !== null && typeof item === 'object') units += 4 * this.size(item).bytes;
    }
    this.work(units);
  }

  /** The cost of reading every part of the arguments, as a comparison may. */
  compare(args) {
    for (const arg of args) this.work(4 * this.size(arg).bytes);
  }

  #tooLarge() {
    return new RunLimitError(`A value is larger than the ${shown(this.limits.valueBytes)} GlobalStack allows one value of a pipeline run in evaluation mode.`);
  }

  /** Refuses a text of this length before it is built. */
  text(length) {
    if (length > this.limits.valueBytes) throw this.#tooLarge();
  }

  /** Refuses a list of this many items, holding this many characters, before it is built. */
  list(count, characters = 0) {
    if (32 * count + characters > this.limits.valueBytes) throw this.#tooLarge();
  }

  size(value) {
    return measure(value, this.spend);
  }

  /** Returns the value if it is within the size and depth of one value. */
  value(value) {
    if (value === null || (typeof value !== 'object' && typeof value !== 'string')) return value;
    const { bytes, depth } = this.size(value);
    if (bytes > this.limits.valueBytes) throw this.#tooLarge();
    if (depth > this.limits.valueDepth) throw new RunLimitError(`A value is nested deeper than the ${this.limits.valueDepth} levels GlobalStack allows in a pipeline run in evaluation mode.`);
    return value;
  }

  /** Charges a value that stays with the run, and `extra` bytes for what holds it. Returns the value. */
  keep(value, extra = 0) {
    this.value(value);
    const bytes = this.size(value).bytes + extra;
    if (this.run.forgotten) return value;
    if (this.run.kept + bytes > this.limits.runBytes) {
      this.run.failure ??= new RunLimitError(`The inputs and outputs of the pipeline run are larger than the ${shown(this.limits.runBytes)} GlobalStack keeps for one run in evaluation mode.`);
      throw this.run.failure;
    }
    if (this.shared.kept + bytes > this.limits.historyBytes) this.shared.makeRoom(bytes);
    if (this.shared.kept + bytes > this.limits.historyBytes) {
      this.run.failure ??= new RunLimitError(`The inputs and outputs of the pipeline runs in progress are larger than the ${shown(this.limits.historyBytes)} GlobalStack keeps for all runs in evaluation mode.`);
      throw this.run.failure;
    }
    this.run.kept += bytes;
    this.shared.kept += bytes;
    return value;
  }

  /** Lowers what a finished run is charged, once the runner has dropped some of its data. */
  reduce(bytes) {
    if (this.run.forgotten || bytes >= this.run.kept) return;
    this.shared.kept += bytes - this.run.kept;
    this.run.kept = bytes;
  }

  /** Gives back what the run kept, once the runner has forgotten the run. */
  forget() {
    if (!this.run.forgotten) this.shared.kept -= this.run.kept;
    this.run.forgotten = true;
  }

  /** Charges files, tables and output of this activity before they are built. */
  hold(bytes) {
    this.held += bytes;
    if (this.held > this.limits.dataBytes) {
      throw new RunLimitError(`The files, tables and output of the activity are larger than the ${shown(this.limits.dataBytes)} GlobalStack allows one activity in evaluation mode.`);
    }
    this.work(bytes);
  }

  holdValue(value) {
    this.hold(this.size(value).bytes);
  }

  /** Reserves response bytes until `end`, before they are allocated. A negative number gives some back. */
  fetched(bytes) {
    if (this.shared.fetched + bytes > this.limits.fetchedBytes) {
      throw new RunLimitError(`The responses that activities read at the same time are larger than the ${shown(this.limits.fetchedBytes)} GlobalStack allows in evaluation mode.`);
    }
    this.fetching += bytes;
    this.shared.fetched += bytes;
  }

  /** Ends an activity meter. */
  end() {
    this.shared.fetched -= this.fetching;
    this.fetching = 0;
  }

  /** A piece of a longer text, copied so that it does not keep the longer text alive. */
  piece(text) {
    this.work(64 + text.length);
    return detach(text);
  }

  /** `JSON.stringify`. A value within the limit takes at most six characters for each byte it is charged. */
  json(value) {
    this.value(value);
    this.work(2 * this.size(value).bytes);
    return JSON.stringify(value);
  }

  /** The shape check that request bodies get, for JSON a run reads. */
  checkJson(text) {
    this.work(4 * text.length);
    try { checkJsonShape(text); } catch (error) {
      throw error instanceof JsonShapeError ? new RunLimitError(error.message) : error;
    }
  }

  parseJson(text) {
    this.checkJson(text);
    return JSON.parse(text);
  }
}

const none = () => {};

/** The meter of runs without limits: every check passes and nothing is measured. It has each method of RunMeter. */
export const unmetered = Object.freeze({
  ...Object.fromEntries(Object.getOwnPropertyNames(RunMeter.prototype).filter(name => name !== 'constructor').map(name => [name, none])),
  limited: false,
  size: () => ({ bytes: 0, values: 0, depth: 0 }),
  evaluate: work => work(),
  value: value => value,
  keep: value => value,
  piece: text => text,
  json: value => JSON.stringify(value),
  parseJson: text => JSON.parse(text),
  activity() { return this; },
});

/** `text.split(separator)`, with the list charged as it grows. */
export function splitText(text, separator, meter) {
  if (!meter.limited) return text.split(separator);
  meter.work(4 * text.length);
  if (separator === '') { meter.list(text.length, text.length); return text.split(separator); }
  const first = linearIndexOf(text, separator), parts = [];
  if (first < 0) return [text];
  let from = 0;
  for (let at = first; at >= 0; at = linearIndexOf(text, separator, from)) {
    parts.push(meter.piece(text.slice(from, at)));
    meter.list(parts.length, text.length);
    from = at + separator.length;
  }
  parts.push(meter.piece(text.slice(from)));
  return parts;
}

/** Replaces every occurrence, with the length of the result charged before it is built. */
export function replaceText(text, from, to, meter) {
  const parts = splitText(text, from, meter);
  const kept = text.length - (parts.length - 1) * from.length;
  meter.text(kept + (parts.length - 1) * to.length);
  meter.work(kept + (parts.length - 1) * to.length);
  return parts.join(to);
}

/** Reads a response body, inflated by `fetch`, up to `limit` bytes. `tooLarge` makes the error for a longer one. */
export async function readResponse(response, { limit, meter = unmetered, tooLarge }) {
  let body = Buffer.alloc(0), size = 0;
  for await (const chunk of response.body ?? []) {
    if (size + chunk.length > limit) throw tooLarge();
    if (size + chunk.length > body.length) {
      const length = Math.max(Math.min(2 * body.length, limit), size + chunk.length, Math.min(16384, limit)), before = body.length;
      // Both exist while the bytes are copied.
      meter.fetched(length);
      const grown = Buffer.allocUnsafeSlow(length);
      body.copy(grown, 0, 0, size);
      body = grown;
      meter.fetched(-before);
    }
    body.set(chunk, size);
    size += chunk.length;
  }
  return body.subarray(0, size);
}
