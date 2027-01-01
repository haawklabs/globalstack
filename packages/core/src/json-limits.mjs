/** Limits on the shape of JSON an agent sends. Each kind of value has its own count, as a number takes far less memory than an object. */
export const maxJsonDepth = 128;
export const maxJsonValues = 250_000;
export const maxJsonNames = 250_000;
export const maxJsonScalars = 250_000;
/** For routes that take vectors, where 1,000 documents of 1,536 dimensions are one ordinary upload. */
export const maxVectorScalars = 2_000_000;

/** Array slots of 8 bytes that objects with integer names, such as status codes, may take when copied: 16 MiB in one body. */
export const maxJsonIndexSlots = 2 * 1024 ** 2;

/** Raised for JSON nested too deeply or holding too many values. `publicMessage` lets routers show the text. */
export class JsonShapeError extends Error {
  constructor(message) {
    super(message);
    Object.assign(this, { status: 400, code: 'RequestContentTooComplex', publicMessage: message });
  }
}

/** The array index a property name in JSON text stands for, or -1. It may be written with escapes. */
export function arrayIndex(name) {
  if (name.length > 60) return -1;
  if (name.includes('\\')) { try { name = JSON.parse(`"${name}"`); } catch { return -1; } }
  return /^(?:0|[1-9]\d{0,9})$/.test(name) ? Number(name) : -1;
}

/**
 * Array slots V8 sets aside when an object with these integer names is copied: it extends one array up to the largest name until
 * a gap reaches 1,024 or the array would be mostly holes, and then keeps a dictionary of three slots an entry instead.
 * The object `{"1020":0}` takes 1,546 slots of 8 bytes, and `{"1024":0}` takes 18.
 */
export function indexSlots(indexes) {
  const dictionary = used => 3 * Math.max(4, 2 ** Math.ceil(Math.log2(used * 1.5)));
  let slots = 0;
  indexes.sort((left, right) => left - right);
  for (let used = 0; used < indexes.length; used += 1) {
    const index = indexes[used];
    if (index < slots) continue;
    const grown = index + (index >> 1) + 16;
    if (index - slots >= 1024 || (grown > 5000 && 3 * dictionary(used + 1) <= grown)) return 6 + dictionary(indexes.length);
    slots = grown;
  }
  return slots;
}

/** Counts for checkJsonShape that start at zero. Passing the same object again counts several texts together. */
export const newJsonCounts = () => ({ values: 0, names: 0, scalars: 0, slots: 0 });

/**
 * Counts nesting, values (objects, arrays and strings), property names, scalars (numbers and literals) and the array slots that
 * integer names cost in JSON text in one pass, without building anything, and throws a JsonShapeError past a limit.
 * It does not check the grammar: up to the first syntax error its count is exact, and JSON.parse builds nothing after that.
 */
export function checkJsonShape(input, { maxScalars = maxJsonScalars, counts = newJsonCounts() } = {}) {
  const text = String(input);
  // The integer names of each open object.
  const indexes = [];
  let { values, names, scalars, slots } = counts, depth = 0, inScalar = false, start = -1, end = -1;
  const addValue = () => {
    if (++values > maxJsonValues) throw new JsonShapeError(`The JSON content holds more than the ${maxJsonValues} objects, arrays and strings GlobalStack accepts.`);
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charCodeAt(index);
    if (char === 0x20 || char === 0x0a || char === 0x0d || char === 0x09) { inScalar = false; continue; }
    // A string is a name when a colon follows it, and a value otherwise.
    if (start >= 0) {
      if (char === 0x3a) {
        if (++names > maxJsonNames) throw new JsonShapeError(`The JSON content holds more than the ${maxJsonNames} property names GlobalStack accepts.`);
        const first = text.charCodeAt(start);
        if ((first >= 0x30 && first <= 0x39) || first === 0x5c) {
          const name = arrayIndex(text.slice(start, end));
          if (name >= 0) (indexes[depth] ??= []).push(name);
        }
      } else addValue();
      start = -1;
    }
    if (char === 0x22) {
      start = index + 1;
      while (++index < text.length) {
        const inside = text.charCodeAt(index);
        if (inside === 0x5c) index += 1;
        else if (inside === 0x22) break;
      }
      end = index;
      inScalar = false;
    } else if (char === 0x7b || char === 0x5b) {
      inScalar = false;
      addValue();
      if (++depth > maxJsonDepth) throw new JsonShapeError(`The JSON content is nested deeper than the ${maxJsonDepth} levels GlobalStack accepts.`);
    } else if (char === 0x7d || char === 0x5d) {
      inScalar = false;
      if (indexes[depth]) {
        slots += indexSlots(indexes[depth]);
        indexes[depth] = undefined;
        if (slots > maxJsonIndexSlots) throw new JsonShapeError('The JSON content holds more objects with integer property names than GlobalStack accepts.');
      }
      depth -= 1;
    } else if (char === 0x2c || char === 0x3a) inScalar = false;
    else if (!inScalar) {
      inScalar = true;
      if (++scalars > maxScalars) throw new JsonShapeError(`The JSON content holds more than the ${maxScalars} numbers and literals GlobalStack accepts.`);
    }
  }
  if (start >= 0) addValue();
  return Object.assign(counts, { values, names, scalars, slots });
}

/** JSON.parse for text an agent controls: the shape is checked before any object is built. */
export function parseBoundedJson(text, options) {
  checkJsonShape(text, options);
  return JSON.parse(text);
}

/** Wraps a request handler so that a JsonShapeError becomes the service's own error answer. */
export function refuseComplexJson(handler, sendError) {
  return async (req, res) => {
    try { return await handler(req, res); } catch (error) {
      if (!(error instanceof JsonShapeError)) throw error;
      return sendError(res, error.status, error.code, error.message);
    }
  };
}

/** True for the error of a call stack that is full, which nested input causes. Other range errors have their own meaning. */
export const isStackOverflow = error => error instanceof RangeError && /call stack/i.test(error.message);

/**
 * A request body as a Buffer, at most `maxBytes` long. The rest of a longer one is read but not kept, so that the caller can
 * read the error, which `refuseComplexJson` sends.
 */
export async function readRequestBody(req, maxBytes = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= maxBytes) chunks.push(Buffer.from(chunk));
    else chunks.length = 0;
  }
  if (size > maxBytes) throw Object.assign(new JsonShapeError(`The request body exceeds the local limit of ${maxBytes} bytes.`), { status: 413, code: 'RequestBodyTooLarge' });
  return Buffer.concat(chunks);
}
