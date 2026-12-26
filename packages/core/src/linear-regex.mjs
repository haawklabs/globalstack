// Regular expressions without backtracking, for patterns an agent chooses. The engine of Node can take minutes to compile a
// pattern of 100 characters, and nothing interrupts that. Here all states advance together over the text, in plain JavaScript
// that a timeout can stop. JavaScript syntax with the `i` flag; lookaround and backreferences have no such form.

/** Most states of a compiled pattern. Counted repeats are written out, so `(a{100}){100}` takes 10,000. */
const maxStates = 5000;
const maxPatternLength = 2048;

/** Raised for a valid pattern that this matcher does not run: it is too large, or uses lookaround or backreferences. */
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
const controls = { t: 9, n: 10, v: 11, f: 12, r: 13 };

function characterTest(ranges, negated = false) {
  const known = new Uint8Array(256);
  const decide = code => variants(code).some(variant => ranges.some(([low, high]) => variant >= low && variant <= high)) !== negated;
  return code => {
    if (code > 255) return decide(code);
    if (known[code] === 0) known[code] = decide(code) ? 2 : 1;
    return known[code] === 2;
  };
}

// The pattern is known to be valid, so only what a valid one may hold is told apart.
function parse(source) {
  let at = 0;
  const refuse = what => { throw new PatternRefusedError(`The pattern uses ${what}.`); };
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
    if (char >= '0' && char <= '9') {
      if (char === '0' && !/[0-7]/.test(source[at] ?? '')) return 0;
      refuse('a backreference or an octal escape');
    }
    if (char === 'k' && !inClass) refuse('a named backreference');
    if (char === 'c') {
      if (!/[A-Za-z]/.test(source[at] ?? '')) refuse('an incomplete control escape');
      return source.charCodeAt(at++) % 32;
    }
    const digits = char === 'x' ? 2 : char === 'u' ? 4 : 0;
    if (digits && /^[0-9a-f]+$/i.test(source.slice(at, at + digits)) && at + digits <= source.length) {
      at += digits;
      return Number.parseInt(source.slice(at - digits, at), 16);
    }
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
      if (source[at] === '?') {
        if (!match(/\?(?::|<[^=!>][^>]*>)/y)) refuse('lookaround or a modifier');
      }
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
 * `new RegExp(source, 'i').test(text)` in time proportional to the text length times the states of the pattern.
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
