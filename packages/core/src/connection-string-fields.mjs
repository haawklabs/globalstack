export function* connectionStringFields(input) {
  const text = String(input ?? '');
  let start = 0, equals = -1;
  for (let end = 0; end <= text.length; end++) {
    const char = text.charCodeAt(end);
    if (char === 61 && equals === -1) equals = end;
    if (char !== 59 && end !== text.length) continue;
    if (equals > start) {
      const field = text.slice(equals + 1, end), value = field.trim();
      const valueStart = end - field.trimStart().length;
      yield { name: text.slice(start, equals).trim().toLowerCase(), value, start: valueStart, end: valueStart + value.length };
    }
    start = end + 1;
    equals = -1;
  }
}
