import { makingText, step, tooMuchWork, workValuesLeft } from './arm-expression-meter.mjs';

// The engine compares up to text times needle characters for a repetitive needle: 400,000 by 100,000 took 44 seconds.
const cheap = (text, needle) => needle.length <= 16 || text.length * needle.length <= 4e6;

// The UTF-16 units of a text; reading them from an array is several times faster than charCodeAt.
const units = text => new Uint16Array(new Uint8Array(Buffer.from(text, 'utf16le')).buffer);

// Knuth, Morris and Pratt: linear for every input. Calls `found` with each match until it returns true.
function scan(text, needle, found, overlapping) {
  const source = units(text), wanted = units(needle), size = wanted.length, back = new Int32Array(size);
  for (let i = 1, k = 0; i < size; i += 1) {
    const char = wanted[i];
    while (k && wanted[k] !== char) k = back[k - 1];
    if (wanted[k] === char) k += 1;
    back[i] = k;
  }
  for (let i = 0, k = 0; i < source.length; i += 1) {
    const char = source[i];
    while (k && wanted[k] !== char) k = back[k - 1];
    if (wanted[k] === char) k += 1;
    if (k === size) {
      if (found(i + 1 - k)) return;
      k = overlapping ? back[k - 1] : 0;
    }
  }
}

function charge(text, needle) {
  step(1 + (cheap(text, needle) ? text.length / 256 + text.length * needle.length / 1024 : (text.length + needle.length) / 64));
}

/** `indexOf` or, with `last`, `lastIndexOf`, in linear time and charged to the template. */
export function textIndexOf(text, needle, last = false) {
  charge(text, needle);
  if (cheap(text, needle)) return last ? text.lastIndexOf(needle) : text.indexOf(needle);
  let at = -1;
  if (needle.length <= text.length) scan(text, needle, position => { at = position; return !last; }, true);
  return at;
}

/** The text with each match replaced, like `replaceAll`; refused before it is made when it is too long. */
export function textReplace(text, search, replacement) {
  const grow = replacement.length - search.length;
  if (!search) {
    makingText(text.length + Math.max(0, text.length - 1) * replacement.length);
    step(text.length / 4);
    return replacement ? text.split('').join(replacement) : text;
  }
  if (cheap(text, search)) {
    charge(text, search);
    let count = 0;
    for (let at = text.indexOf(search); at >= 0; at = text.indexOf(search, at + search.length)) count += 1;
    step(count / 2);
    makingText(text.length + count * grow);
    return text.replaceAll(search, () => replacement);
  }
  const parts = textSplit(text, search);
  makingText(text.length + Math.max(0, parts.length - 1) * grow);
  return parts.join(replacement);
}

/** The parts of a text between the matches of a delimiter, like `split`. More parts than the work budget holds are refused, never cut off. */
export function textSplit(text, delimiter) {
  const limit = workValuesLeft();
  charge(text, delimiter);
  if (cheap(text, delimiter)) {
    const parts = text.split(delimiter, limit + 1);
    step(parts.length / 4);
    return parts.length > limit ? tooMuchWork() : parts;
  }
  const parts = [];
  let from = 0;
  scan(text, delimiter, at => { parts.push(text.slice(from, at)); from = at + delimiter.length; return parts.length >= limit && tooMuchWork(); }, false);
  parts.push(text.slice(from));
  return parts;
}
