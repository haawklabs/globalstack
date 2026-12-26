// Native search compares up to text length times pattern length characters on repetitive text, and nothing can interrupt it.
function search(text, pattern, from, last) {
  const fallback = new Int32Array(pattern.length);
  for (let index = 1, matched = 0; index < pattern.length; index += 1) {
    while (matched && pattern.charCodeAt(index) !== pattern.charCodeAt(matched)) matched = fallback[matched - 1];
    if (pattern.charCodeAt(index) === pattern.charCodeAt(matched)) matched += 1;
    fallback[index] = matched;
  }
  let found = -1;
  for (let index = from, matched = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    while (matched && code !== pattern.charCodeAt(matched)) matched = fallback[matched - 1];
    if (code === pattern.charCodeAt(matched)) matched += 1;
    if (matched < pattern.length) continue;
    found = index - pattern.length + 1;
    if (!last) return found;
    matched = fallback[matched - 1];
  }
  return found;
}

const short = (text, pattern) => pattern.length <= 16 || pattern.length > text.length || text.length * pattern.length <= 4096;

/** `text.indexOf(pattern, from)` in time linear in the two lengths, for text and patterns an agent chooses. */
export function linearIndexOf(text, pattern, from = 0) {
  return short(text, pattern) ? text.indexOf(pattern, from) : search(text, pattern, from, false);
}

/** `text.lastIndexOf(pattern)` in time linear in the two lengths. */
export function linearLastIndexOf(text, pattern) {
  return short(text, pattern) ? text.lastIndexOf(pattern) : search(text, pattern, 0, true);
}
