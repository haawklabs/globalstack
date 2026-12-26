// Regular expressions without backtracking, for patterns an agent chooses. The engine of Node can take minutes to compile a
// pattern of 100 characters, and nothing interrupts that. Here all states advance together over the text, in plain JavaScript
// that a timeout can stop. JavaScript syntax with the `i` flag; lookaround and backreferences have no such form.
// What it does not have is refused by name, an escape it does not know included: a guess would be a wrong verdict.

/** Most states of a compiled pattern. Counted repeats are written out, so `(a{100}){100}` takes 10,000. */
const maxStates = 5000;
const maxPatternLength = 2048;

/** Raised for a valid pattern that this matcher does not run: it is too large, or uses a construct it does not have. */
export class PatternRefusedError extends Error {}

const canonical = code => {
  const upper = String.fromCharCode(code).toUpperCase();
  if (upper.length !== 1) return code;
  const folded = upper.charCodeAt(0);
  return code >= 128 && folded < 128 ? code : folded;
};
let foldings = null;
// The characters that equal this one without regard to case, itself included.
function variants(code) {
  if (!foldings) {
    // Assigned once complete: a timeout may stop this at any point.
    const groups = new Map();
    for (let other = 0; other < 65536; other += 1) {
      const folded = canonical(other);
      if (folded === other) continue;
      if (!groups.has(folded)) groups.set(folded, [folded]);
      groups.get(folded).push(other);
    }
    for (const group of [...groups.values()]) for (const member of group) groups.set(member, group);
    foldings = groups;
  }
  return foldings.get(code) ?? [code];
}

const complement = ranges => {
  const result = [];
  let next = 0;
  for (const [low, high] of ranges) { if (low > next) result.push([next, low - 1]); next = high + 1; }
  if (next <= 0xffff) result.push([next, 0xffff]);
  return result;
};
const digit = [[48, 57]], word = [[48, 57], [65, 90], [95, 95], [97, 122]];
const space = [[9, 13], [32, 32], [160, 160], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]];
const sets = { d: digit, D: complement(digit), w: word, W: complement(word), s: space, S: complement(space) };
const anyCharacter = complement([[10, 10], [13, 13], [0x2028, 0x2029]]);
const controls = { t: 9, n: 10, f: 12, r: 13 };

// A test costs the same however many ranges there are, but for the binary search among them.
function characterTest(ranges, negated = false) {
  const sorted = [];
  for (const [low, high] of [...ranges].sort((left, right) => left[0] - right[0])) {
    const last = sorted.at(-1);
    if (last && low <= last[1] + 1) last[1] = Math.max(last[1], high); else sorted.push([low, high]);
  }
  const holds = code => {
    let from = 0, to = sorted.length;
    while (from < to) { const middle = (from + to) >> 1; if (sorted[middle][1] < code) from = middle + 1; else to = middle; }
    return from < sorted.length && sorted[from][0] <= code;
  };
  const decide = code => variants(code).some(holds) !== negated;
  const known = new Uint8Array(256);
  return code => {
    if (code > 255) return decide(code);
    if (known[code] === 0) known[code] = decide(code) ? 2 : 1;
    return known[code] === 2;
  };
}

// Constructs of other engines after `(?`. The first that fits names the group.
const groups = [
  [/^(?::|<[^=!])/, null],
  [/^(?:[=!]|<[=!])/, 'a zero-width assertion (lookaround)'],
  [/^(?:R\)|[+-]?\d|&|P>)/, 'a subroutine reference or recursive pattern'],
  [/^P=/, 'a backreference'],
  [/^P</, 'a (?P<name>) group'],
  [/^'/, "a (?'name') group"],
  [/^\(/, 'a conditional pattern'],
  [/^(?:C|\{|\?\{)/, 'a callout or embedded code'],
  [/^>/, 'an atomic group'],
  [/^\|/, 'a branch reset group'],
  [/^#/, 'a comment'],
  [/^/, 'an inline modifier'],
];

// Behind the inner bracket of `[[:alpha:]]`: closed by `:]` before any other unescaped `]` and before another `[:`.
const posix = /([:.=])(?:\\[^]|(?!\[\1)[^\\\]])*?\1\]/y;

/** Names the first construct in the text that the matcher does not have, or null. Reads any text, valid as a pattern or not. */
function unsupportedConstruct(source) {
  let at = 0;
  // `at` is behind the backslash, and afterwards behind the escape.
  function escape(inClass) {
    const char = source[at++] ?? '', rest = source.slice(at, at + 4);
    if (!/[A-Za-z0-9]/.test(char) || (inClass ? /[dDwWsSbtnfr]/ : /[dDwWsSbBtnfr]/).test(char)) return null;
    if (char === '0' && !/^\d/.test(rest)) return null;
    if (/\d/.test(char)) return char === '0' || inClass ? 'an octal escape' : 'a backreference';
    if (char === 'x' && /^[0-9a-f]{2}/i.test(rest)) { at += 2; return null; }
    if (char === 'u' && /^[0-9a-f]{4}/i.test(rest)) { at += 4; return null; }
    if (char === 'c' && /^[a-z]/i.test(rest)) { at += 1; return null; }
    if (char === 'g' && !inClass && /^[<']/.test(rest)) return 'a subroutine reference or recursive pattern';
    if ((char === 'k' || char === 'g') && !inClass) return 'a backreference';
    return `the escape \\${char}`;
  }
  while (at < source.length) {
    const char = source[at++];
    if (char === '\\') {
      const problem = escape(false);
      if (problem) return problem;
    } else if (char === '[') {
      if (source[at] === '^') at += 1;
      if (source[at] === ']') return 'an empty character class or a class that starts with ]';
      while (at < source.length && source[at] !== ']') {
        const member = source[at++];
        if (member === '[') {
          posix.lastIndex = at;
          if (posix.test(source)) return 'a POSIX character class';
        }
        const problem = member === '\\' ? escape(true) : null;
        if (problem) return problem;
      }
      at += 1;
    } else if (char === '(' && source[at] === '*') return 'a backtracking control verb';
    else if (char === '(' && source[at] === '?') {
      const rest = source.slice(at + 1, at + 5), [, problem] = groups.find(([start]) => start.test(rest));
      if (problem) return problem;
      at += 1;
    } else if ('*+?{'.includes(char)) {
      if (char === '{') {
        const counted = /\{\d+(?:,\d*)?\}/y;
        counted.lastIndex = at - 1;
        if (!counted.test(source)) continue;
        at = counted.lastIndex;
      }
      if (source[at] === '+') return 'a possessive quantifier';
      if (source[at] === '?') at += 1;
    }
  }
  return null;
}

// The pattern is known to be valid and to hold only what is supported.
function parse(source) {
  let at = 0;
  function match(expression) {
    expression.lastIndex = at;
    const found = expression.exec(source);
    if (found) at += found[0].length;
    return found;
  }
  function escape(inClass) {
    const char = source[at++];
    if (sets[char]) return sets[char];
    if (controls[char]) return controls[char];
    if (char === 'b' && inClass) return 8;
    if (char === '0') return 0;
    if (char === 'c') return source.charCodeAt(at++) % 32;
    const digits = char === 'x' ? 2 : char === 'u' ? 4 : 0;
    if (digits) { at += digits; return Number.parseInt(source.slice(at - digits, at), 16); }
    return char.charCodeAt(0);
  }
  function characterClass() {
    const negated = source[at] === '^', ranges = [];
    if (negated) at += 1;
    const member = () => (source[at] === '\\' ? (at += 1, escape(true)) : source.charCodeAt(at++));
    const add = item => { if (Array.isArray(item)) ranges.push(...item); else ranges.push([item, item]); };
    while (source[at] !== ']') {
      const low = member();
      if (source[at] !== '-' || source[at + 1] === ']') { add(low); continue; }
      at += 1;
      const high = member();
      if (Array.isArray(low) || Array.isArray(high)) { add(low); add(45); add(high); } else ranges.push([low, high]);
    }
    at += 1;
    return { test: characterTest(ranges, negated) };
  }
  function atom() {
    const char = source[at++];
    if (char === '^' || char === '$') return { assert: char };
    if (char === '.') return { test: characterTest(anyCharacter) };
    if (char === '[') return characterClass();
    if (char === '(') {
      match(/\?(?::|<[^>]*>)/y);
      const inner = alternatives();
      at += 1;
      return inner;
    }
    if (char === '\\') {
      if (source[at] === 'b' || source[at] === 'B') return { assert: source[at++] };
      const item = escape(false);
      return { test: characterTest(Array.isArray(item) ? item : [[item, item]]) };
    }
    const code = char.charCodeAt(0);
    return { test: characterTest([[code, code]]) };
  }
  function alternatives() {
    const options = [[]];
    while (at < source.length && source[at] !== ')') {
      if (source[at] === '|') { at += 1; options.push([]); continue; }
      const item = atom();
      const repeat = match(/(?:[*+?]|\{(\d+)(,(\d*))?\})\??/y);
      if (!repeat) { options.at(-1).push(item); continue; }
      const [text, least, comma, most] = repeat;
      const min = least !== undefined ? Number(least) : text[0] === '+' ? 1 : 0;
      const max = least !== undefined ? (!comma ? min : most ? Number(most) : Infinity) : text[0] === '?' ? 1 : Infinity;
      options.at(-1).push({ repeat: item, min, max });
    }
    return { options };
  }
  return alternatives();
}

// States: { test, next }, { assert, next }, { fork: [next, next] } or { match: true }, linked by index.
function compile(source) {
  const states = [{ match: true }];
  const state = made => {
    if (states.length >= maxStates) throw new PatternRefusedError(`The pattern takes more than ${maxStates} states.`);
    return states.push(made) - 1;
  };
  // Built from the end: `next` is the state that follows the node.
  function build(node, next) {
    if (node.test) return state({ test: node.test, next });
    if (node.assert) return state({ assert: node.assert, next });
    if (node.options) {
      const entries = node.options.map(items => items.reduceRight((after, item) => build(item, after), next));
      return entries.reduceRight((rest, entry) => state({ fork: [entry, rest] }));
    }
    let entry = next;
    if (node.max === Infinity) {
      const loop = state({ fork: [next, next] });
      states[loop].fork = [build(node.repeat, loop), next];
      entry = loop;
    } else for (let count = node.min; count < node.max; count += 1) entry = state({ fork: [build(node.repeat, entry), next] });
    for (let count = 0; count < node.min; count += 1) {
      const before = entry;
      entry = build(node.repeat, entry);
      // An empty group adds no state, however often it repeats.
      if (entry === before) break;
    }
    return entry;
  }
  const start = build(parse(source), 0);
  return { states, start };
}

const isWord = code => word.some(([low, high]) => code >= low && code <= high);

function prepare(source) {
  // Matching ignores case anyway, and firewall rules may say so in this form, which JavaScript does not have.
  const pattern = source.startsWith('(?i)') ? source.slice(4) : source;
  if (pattern.length > maxPatternLength) throw new PatternRefusedError(`The pattern is longer than ${maxPatternLength} characters.`);
  const unsupported = unsupportedConstruct(pattern);
  if (unsupported) throw new PatternRefusedError(`The pattern uses ${unsupported}, which is not supported.`);
  // Checks the syntax only: the engine compiles a pattern when it first runs, which it never does.
  void new RegExp(pattern, 'i');
  return compile(pattern);
}

/** Why `linearRegexTest` would not run this pattern, or null when it would. */
export function linearRegexProblem(source) {
  try { prepare(source); return null; } catch (error) {
    if (error instanceof PatternRefusedError || error instanceof SyntaxError) return error.message;
    throw error;
  }
}

/**
 * `new RegExp(source, 'i').test(text)` in time proportional to the text length times the states of the pattern,
 * at most 5,000, each with a binary search among the at most 2,048 ranges of a class.
 * Throws a SyntaxError for text that is no pattern and a PatternRefusedError for one it does not run.
 */
export function linearRegexTest(source, text) {
  const { states, start } = prepare(source);
  const seen = new Int32Array(states.length).fill(-1);
  let current = [], following = [];
  const stack = [];
  let plain = true;
  // Adds the states reachable without reading a character. True when one of them is the match.
  function enter(entry, position) {
    stack.push(entry);
    while (stack.length) {
      const index = stack.pop();
      if (seen[index] === position) continue;
      seen[index] = position;
      const state = states[index];
      if (state.match) return true;
      if (state.fork) stack.push(state.fork[1], state.fork[0]);
      else if (state.test) following.push(state);
      else if (position < 0) plain = false;
      else {
        const before = position > 0 && isWord(text.charCodeAt(position - 1)), after = position < text.length && isWord(text.charCodeAt(position));
        const holds = { '^': position === 0, $: position === text.length, b: before !== after, B: before === after }[state.assert];
        if (holds) stack.push(state.next);
      }
    }
    return false;
  }
  // Most positions of ordinary text start no match. This finds them without building a list, unless the pattern starts with an assertion.
  if (enter(start, -2)) return true;
  const firsts = following;
  for (let position = 0; position <= text.length; position += 1) {
    if (plain && !current.length) {
      while (position < text.length && !firsts.some(state => state.test(text.charCodeAt(position)))) position += 1;
      if (position === text.length) return false;
    }
    following = [];
    for (const state of current) if (state.test(text.charCodeAt(position - 1)) && enter(state.next, position)) return true;
    if (enter(start, position)) return true;
    current = following;
  }
  return false;
}
