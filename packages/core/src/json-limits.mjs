/** Limits on the shape of JSON an agent sends. Each kind of value has its own count, as a number takes far less memory than an object. */
export const maxJsonDepth = 128;
export const maxJsonValues = 250_000;
export const maxJsonNames = 250_000;
export const maxJsonScalars = 250_000;
/** For routes that take vectors, where 1,000 documents of 1,536 dimensions are one ordinary upload. */
export const maxVectorScalars = 2_000_000;

/** Raised for JSON nested too deeply or holding too many values. `publicMessage` lets routers show the text. */
export class JsonShapeError extends Error {
  constructor(message) {
    super(message);
    Object.assign(this, { status: 400, code: 'RequestContentTooComplex', publicMessage: message });
  }
}

/**
 * Counts nesting, values (objects, arrays and strings), property names and scalars (numbers and literals) in JSON text in one pass,
 * without building anything, and throws a JsonShapeError past a limit. Pass the same `counts` to count several texts together.
 * It does not check the grammar: up to the first syntax error its count is exact, and JSON.parse builds nothing after that.
 */
export function checkJsonShape(input, { maxScalars = maxJsonScalars, counts = { values: 0, names: 0, scalars: 0 } } = {}) {
  const text = String(input);
  let { values, names, scalars } = counts, depth = 0, inScalar = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charCodeAt(index);
    if (char > 0x20 && char !== 0x2c && char !== 0x3a && char !== 0x5d && char !== 0x7d) {
      if (char === 0x22) {
        while (++index < text.length) {
          const inside = text.charCodeAt(index);
          if (inside === 0x5c) index += 1;
          else if (inside === 0x22) break;
        }
        inScalar = false;
        values += 1;
      } else if (char === 0x7b || char === 0x5b) {
        inScalar = false;
        values += 1;
        if (++depth > maxJsonDepth) throw new JsonShapeError(`The JSON content is nested deeper than the ${maxJsonDepth} levels GlobalStack accepts.`);
      } else if (!inScalar) {
        inScalar = true;
        if (++scalars > maxScalars) throw new JsonShapeError(`The JSON content holds more than the ${maxScalars} numbers and literals GlobalStack accepts.`);
      }
      if (values > maxJsonValues) throw new JsonShapeError(`The JSON content holds more than the ${maxJsonValues} objects, arrays and strings GlobalStack accepts.`);
    } else {
      inScalar = false;
      if (char === 0x5d || char === 0x7d) depth -= 1;
      // The string before a colon was a key, not a value.
      else if (char === 0x3a) {
        values -= 1;
        if (++names > maxJsonNames) throw new JsonShapeError(`The JSON content holds more than the ${maxJsonNames} property names GlobalStack accepts.`);
      }
    }
  }
  return Object.assign(counts, { values, names, scalars });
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
