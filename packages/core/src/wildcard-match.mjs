/** How many wildcard patterns one route keeps, and how long each may be. The emulator's own bound, not an Azure limit. */
export const wildcardLimits = Object.freeze({ patterns: 64, length: 256 });

/** True when a list holds only strings and is within `wildcardLimits`. */
export function withinWildcardLimits(patterns) {
  return patterns.length <= wildcardLimits.patterns && patterns.every(pattern => typeof pattern === 'string' && pattern.length <= wildcardLimits.length);
}

/**
 * True when `text` fits `pattern`, where `*` matches any run of characters and everything else is literal, without
 * regard to case. A pattern longer than `wildcardLimits.length` matches nothing. No backtracking: the cost is at most
 * the text length times the pattern length.
 */
export function wildcardMatches(pattern, text) {
  const source = String(pattern ?? '');
  if (source.length > wildcardLimits.length) return false;
  return literalPartsMatch(source.toLowerCase().split('*'), String(text ?? '').toLowerCase());
}

/** True when `text` is the literal `parts` in order with any run of characters between each pair. Compares case as given. */
export function literalPartsMatch(parts, text) {
  const first = parts[0], last = parts.at(-1);
  if (parts.length === 1) return text === first;
  if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last)) return false;
  let from = first.length;
  const end = text.length - last.length;
  // The earliest place each middle part fits leaves the most room for the parts after it.
  for (let index = 1; index < parts.length - 1; index++) {
    const at = text.indexOf(parts[index], from);
    if (at < 0 || at + parts[index].length > end) return false;
    from = at + parts[index].length;
  }
  return true;
}

/** How long a glob may be. The emulator's own bound, not an Azure limit. */
export const globLimit = 1024;

/**
 * True when `text` fits `pattern`, where `*` matches any run of characters, `?` matches one, and everything else is
 * literal, comparing case as given. A pattern longer than `globLimit` matches nothing. No regular expression: the
 * cost is at most the text length times the pattern length.
 */
export function globMatches(pattern, text) {
  if (pattern.length > globLimit) return false;
  if (!pattern.includes('?')) return literalPartsMatch(pattern.split('*'), text);
  let at = 0, from = 0, star = -1, mark = 0;
  while (from < text.length) {
    if (at < pattern.length && pattern[at] !== '*' && (pattern[at] === '?' || pattern[at] === text[from])) { at++; from++; }
    else if (pattern[at] === '*') { star = at++; mark = from; }
    else if (star >= 0) { at = star + 1; from = ++mark; }
    else return false;
  }
  while (pattern[at] === '*') at++;
  return at === pattern.length;
}
