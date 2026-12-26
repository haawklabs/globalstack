// A trim written as an expression (`/\/+$/`) rescans a long run from each of its positions when the run does not reach the end,
// so its cost grows with the square of the run. These walk the text once.

/** Returns the text without the run of one character at its end. */
export function withoutTrailing(text, character) {
  let end = text.length;
  while (end > 0 && text[end - 1] === character) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

/** Returns the text without the runs of one character at its start and its end. */
export function withoutSurrounding(text, character) {
  let start = 0;
  while (start < text.length && text[start] === character) start += 1;
  return withoutTrailing(start ? text.slice(start) : text, character);
}
