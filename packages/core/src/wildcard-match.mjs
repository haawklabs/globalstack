/** How many wildcard patterns one route keeps, and how long each may be. The emulator's own bound, not an Azure limit. */
export const wildcardLimits = Object.freeze({ patterns: 64, length: 256 });

/** True when a list of patterns is within `wildcardLimits`. */
export function withinWildcardLimits(patterns) {
  return patterns.length <= wildcardLimits.patterns && patterns.every(pattern => String(pattern).length <= wildcardLimits.length);
}

/**
 * True when `text` fits `pattern`, where `*` matches any run of characters and everything else is literal, without
 * regard to case. No backtracking: the cost is at most the text length times the pattern length, so bound both.
 */
export function wildcardMatches(pattern, text) {
  const candidate = String(text ?? '').toLowerCase();
  const parts = String(pattern ?? '').toLowerCase().split('*');
  const first = parts[0], last = parts.at(-1);
  if (parts.length === 1) return candidate === first;
  if (candidate.length < first.length + last.length || !candidate.startsWith(first) || !candidate.endsWith(last)) return false;
  let from = first.length;
  const end = candidate.length - last.length;
  // The earliest place each middle part fits leaves the most room for the parts after it.
  for (let index = 1; index < parts.length - 1; index++) {
    const at = candidate.indexOf(parts[index], from);
    if (at < 0 || at + parts[index].length > end) return false;
    from = at + parts[index].length;
  }
  return true;
}
