// Token counts for Azure OpenAI usage and rate limits.
// The pre-tokenizer regexes are the published cl100k_base and o200k_base split patterns, so text is cut
// into the same pieces tiktoken cuts it into. Without the BPE merge tables (megabytes of data) each piece
// is then sized by a rule: digit groups, whitespace runs, contractions and ASCII words of up to eight
// letters count as one token, which is exact for ordinary English; longer words, punctuation runs and
// non-ASCII text are estimated.

const contraction = "'(?:[sS]|[tT]|[rR][eE]|[vV][eE]|[mM]|[lL][lL]|[dD])";
const patterns = {
  cl100k_base: new RegExp(`${contraction}|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+`, 'gu'),
  o200k_base: new RegExp([
    `[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]*[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]+(?:${contraction})?`,
    `[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]+[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]*(?:${contraction})?`,
    '\\p{N}{1,3}', ' ?[^\\s\\p{L}\\p{N}]+[\\r\\n/]*', '\\s*[\\r\\n]+', '\\s+(?!\\S)', '\\s+',
  ].join('|'), 'gu'),
};

const ascii = /^[\x00-\x7f]*$/;
const letters = /\p{L}/u;

function pieceTokens(piece, encoding) {
  if (/^\s+$/.test(piece) || /^\p{N}+$/u.test(piece)) return 1;
  if (new RegExp(`^${contraction}$`).test(piece)) return 1;
  if (!ascii.test(piece)) {
    const wide = [...piece].filter(char => !ascii.test(char)).length;
    const narrow = piece.length - wide;
    // o200k has far more multilingual merges than cl100k.
    return Math.max(1, Math.ceil(wide / (encoding === 'o200k_base' ? 1.5 : 1)) + Math.ceil(narrow / 4));
  }
  if (letters.test(piece)) {
    const lead = /^[^\p{L}]/u.test(piece) ? piece[0] : '';
    const word = piece.slice(lead.length);
    const extra = lead && lead !== ' ' ? 1 : 0;
    const upper = word.length > 1 && word === word.toUpperCase();
    const size = upper ? Math.ceil(word.length / 3) : word.length <= 8 ? 1 : Math.ceil(word.length / 5);
    return size + extra;
  }
  return Math.max(1, Math.ceil(piece.trim().length / 3));
}

/** Splits text with the encoding's pre-tokenizer pattern. */
export function pretokenize(text, encoding = 'o200k_base') {
  return String(text ?? '').match(patterns[encoding] ?? patterns.o200k_base) ?? [];
}

/** Token count of a string under cl100k_base or o200k_base. */
export function countTokens(text, encoding = 'o200k_base') {
  return pretokenize(text, encoding).reduce((sum, piece) => sum + pieceTokens(piece, encoding), 0);
}

const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('') : content == null ? '' : JSON.stringify(content);

/** Prompt tokens of a chat request: 3 per message, 1 per name, 3 to prime the reply (the tiktoken cookbook formula). */
export function countChatPromptTokens(messages = [], { encoding = 'o200k_base', tools } = {}) {
  let total = 3;
  for (const message of Array.isArray(messages) ? messages : []) {
    total += 3 + countTokens(message?.role ?? '', encoding) + countTokens(textOf(message?.content), encoding);
    if (typeof message?.name === 'string') total += 1 + countTokens(message.name, encoding);
    for (const call of message?.tool_calls ?? []) total += countTokens(`${call?.function?.name ?? ''}${call?.function?.arguments ?? ''}`, encoding);
  }
  if (Array.isArray(tools) && tools.length) total += countTokens(JSON.stringify(tools), encoding);
  return total;
}
