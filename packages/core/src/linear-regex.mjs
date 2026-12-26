// Regular expressions without backtracking, for patterns an agent chooses. The engine of Node can take minutes to compile a
// pattern of 100 characters, and nothing interrupts that. Here all states advance together over the text, and each set of states
// met is kept with where a character leads from it, so ordinary text costs one lookup a character. JavaScript syntax with the `i` flag; lookaround and backreferences have no such form.
// What it does not have is refused by name, an escape it does not know included: a guess would be a wrong verdict.

import { linearIndexOf } from './linear-search.mjs';

/** Most states of a compiled pattern. Counted repeats are written out, so `(a{100}){100}` takes 10,000. */
const maxStates = 5000;
const maxPatternLength = 2048;

/** Raised for a valid pattern that this matcher does not run: it is too large, or uses a construct it does not have. */
export class PatternRefusedError extends Error {}

/** Raised by a `stepBudget` that is used up. */
export class StepLimitError extends Error {}

/** A function that takes steps from a budget of `limit`. A step is one state visited, or 8 characters read. */
export function stepBudget(limit) {
  let left = limit;
  return steps => { if ((left -= steps) < 0) throw new StepLimitError(`More than ${limit} steps.`); };
}
const unlimited = () => {};

const canonical = code => {
  const upper = String.fromCharCode(code).toUpperCase();
  if (upper.length !== 1) return code;
  const folded = upper.charCodeAt(0);
  return code >= 128 && folded < 128 ? code : folded;
};
let foldings = null, last = { code: -1, variants: [] };
// The characters that equal this one without regard to case, itself included.
function variants(code) {
  // Every test of a pattern asks for the same character.
  const latest = last;
  if (code === latest.code) return latest.variants;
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
  const found = foldings.get(code) ?? [code];
  // One assignment, as a timeout may stop this between two.
  last = Object.freeze({ code, variants: found });
  return found;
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

const invalid = reason => new SyntaxError(`Invalid regular expression: ${reason}.`);
// The engine of Node takes any larger count for this one.
const largestCount = 2 ** 31 - 1;

// The pattern is known to hold only what is supported. Accepts what the engine of Node accepts, so the pattern never has to go there.
function parse(source) {
  let at = 0;
  const names = new Set(), tests = new Map();
  // Equal tests are one object, so that a character is tried once.
  function tested(key, ranges, negated) {
    if (!tests.has(key)) tests.set(key, { test: characterTest(ranges, negated) });
    return tests.get(key);
  }
  function match(expression) {
    expression.lastIndex = at;
    const found = expression.exec(source);
    if (found) at += found[0].length;
    return found;
  }
  function escape(inClass) {
    if (at >= source.length) throw invalid('\\ at end of pattern');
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
    const from = at, negated = source[at] === '^', ranges = [];
    if (negated) at += 1;
    const member = () => {
      if (at >= source.length) throw invalid('Unterminated character class');
      return source[at] === '\\' ? (at += 1, escape(true)) : source.charCodeAt(at++);
    };
    const add = item => { if (Array.isArray(item)) ranges.push(...item); else ranges.push([item, item]); };
    while (source[at] !== ']') {
      const low = member();
      if (source[at] !== '-' || source[at + 1] === ']') { add(low); continue; }
      at += 1;
      const high = member();
      if (Array.isArray(low) || Array.isArray(high)) { add(low); add(45); add(high); continue; }
      if (low > high) throw invalid('Range out of order in character class');
      ranges.push([low, high]);
    }
    at += 1;
    return tested(source.slice(from - 1, at), ranges, negated);
  }
  const character = code => Object.assign(tested(canonical(code), [[code, code]]), code < 128 && { literal: String.fromCharCode(code).toLowerCase() });
  function groupName() {
    const name = match(/\?<([\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*)>/uy)?.[1];
    if (name === undefined) {
      if (/^[^>]*\\u/.test(source.slice(at))) throw new PatternRefusedError('The pattern uses an escape in a group name, which is not supported.');
      throw invalid('Invalid capture group name');
    }
    // Versions of the engine differ on a name in two alternatives.
    if (names.has(name)) throw new PatternRefusedError('The pattern uses a group name twice, which is not supported.');
    names.add(name);
  }
  function atom() {
    if (match(/[*+?]|\{\d+(?:,\d*)?\}/y)) throw invalid('Nothing to repeat');
    const char = source[at++];
    if (char === '^' || char === '$') return { assert: char };
    if (char === '.') return tested('.', anyCharacter);
    if (char === '[') return characterClass();
    if (char === '(') {
      if (!match(/\?:/y) && source[at] === '?') groupName();
      const inner = alternatives();
      if (source[at] !== ')') throw invalid('Unterminated group');
      at += 1;
      return inner;
    }
    if (char === '\\') {
      if (source[at] === 'b' || source[at] === 'B') return { assert: source[at++] };
      const item = escape(false);
      return Array.isArray(item) ? tested(`\\${source[at - 1]}`, item) : character(item);
    }
    return character(char.charCodeAt(0));
  }
  function alternatives() {
    const options = [[]];
    while (at < source.length && source[at] !== ')') {
      if (source[at] === '|') { at += 1; options.push([]); continue; }
      const item = atom();
      const repeat = match(/(?:[*+?]|\{(\d+)(,(\d*))?\})\??/y);
      if (!repeat) { options.at(-1).push(item); continue; }
      if (item.assert) throw invalid('Nothing to repeat');
      const [text, least, comma, most] = repeat;
      const min = least !== undefined ? Number(least) : text[0] === '+' ? 1 : 0;
      const max = least !== undefined ? (!comma ? min : most ? Number(most) : Infinity) : text[0] === '?' ? 1 : Infinity;
      if (Math.min(min, largestCount) > Math.min(max, largestCount)) throw invalid('Numbers out of order in {} quantifier');
      options.at(-1).push({ repeat: item, min, max });
    }
    return { options };
  }
  const whole = alternatives();
  if (at < source.length) throw invalid('Unmatched )');
  return whole;
}

const trigram = (first, second, third) => (961 * first + 31 * second + third) & 0xffff;

const lowerAscii = code => (code >= 65 && code <= 90 ? code + 32 : code);

const characterCounts = 65536;

/**
 * Counts every three characters that follow each other in the text, in lower case, and behind them every single character.
 * Some share a count, so a count may be too high and never too low.
 */
export function trigramsOf(text) {
  const counts = new Uint32Array(characterCounts + 256);
  let first = 0, second = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index), third = lowerAscii(code);
    counts[characterCounts + (code & 255)] += 1;
    if (index > 1) counts[trigram(first, second, third)] += 1;
    first = second;
    second = third;
  }
  return counts;
}

const shortest = literals => Math.min(...literals.map(literal => literal.length));
// ASCII texts of three characters or more, one of which every match holds, or null when there may be none.
// Ignoring case, an ASCII character equals no other than ASCII ones.
function requiredLiterals(node) {
  if (node.repeat) return node.min > 0 ? requiredLiterals(node.repeat) : null;
  if (!node.options) return null;
  const all = [];
  for (const items of node.options) {
    let best = null, run = '';
    const offer = literals => { if (literals && (!best || shortest(literals) > shortest(best))) best = literals; };
    const endRun = () => { if (run.length > 2) offer([run]); run = ''; };
    for (const item of items) {
      if (item.assert) continue;
      if (item.literal) { run += item.literal; continue; }
      endRun();
      offer(requiredLiterals(item));
    }
    endRun();
    if (!best || all.length + best.length > 64) return null;
    all.push(...best);
  }
  return all;
}

// Where the three characters of a literal start that the text has least often, and how often that is.
function rarest(trigrams, literal) {
  let at = 0, count = Infinity;
  for (let index = 2; index < literal.length && count; index += 1) {
    const found = trigrams[trigram(lowerAscii(literal.charCodeAt(index - 2)), lowerAscii(literal.charCodeAt(index - 1)), lowerAscii(literal.charCodeAt(index)))];
    if (found < count) { count = found; at = index - 2; }
  }
  return { at, count };
}

/** False when the text that `trigrams` were made of cannot hold this one, whatever the case of either. */
export const mayContain = (trigrams, literal) => rarest(trigrams, literal).count > 0;

/**
 * `text.includes(literal)` in time linear in the two lengths, with steps for the work that is really done: little for a literal
 * that is rare in the text, and more when its parts are everywhere. `trigrams` are those of the text, or null.
 */
export function linearIncludes(text, literal, spend, trigrams = null) {
  const { length } = literal;
  spend(16 + length);
  if (!trigrams) {
    // Up to 16 characters the search is that of the engine, which is faster.
    spend(text.length >> (length > 16 ? 1 : 3));
    return linearIndexOf(text, literal) >= 0;
  }
  const { at, count } = rarest(trigrams, literal);
  if (!count) return false;
  // The engine looks for the first character and compares the others where it is.
  const part = literal.slice(at, at + 8);
  spend((text.length >> 6) + (trigrams[characterCounts + (part.charCodeAt(0) & 255)] >> 3));
  if (length <= 8 && at === 0) return text.includes(literal);
  let left = text.length >> 1;
  for (let found = text.indexOf(part, at); found >= 0; found = text.indexOf(part, found + 1)) {
    const start = found - at;
    let same = 0;
    while (same < length && text.charCodeAt(start + same) === literal.charCodeAt(same)) same += 1;
    const steps = 4 + (same >> 3);
    spend(steps);
    if (same === length) return true;
    if ((left -= steps) < 0) {
      spend((text.length - start) >> 1);
      return linearIndexOf(text, literal, start + 1) >= 0;
    }
  }
  return false;
}

// States: { test, next }, { assert, next }, { fork: [next, next] } or { match: true }, linked by index.
function compile(source, spend) {
  spend(64 + 16 * source.length);
  const states = [{ match: true }];
  const state = made => {
    spend(4);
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
  const root = parse(source), start = build(root, 0);
  return { states, start, root };
}

const isWord = code => word.some(([low, high]) => code >= low && code <= high);

function prepare(source, spend = unlimited) {
  // Matching ignores case anyway, and firewall rules may say so in this form, which JavaScript does not have.
  const pattern = source.startsWith('(?i)') ? source.slice(4) : source;
  if (pattern.length > maxPatternLength) throw new PatternRefusedError(`The pattern is longer than ${maxPatternLength} characters.`);
  const unsupported = unsupportedConstruct(pattern);
  if (unsupported) throw new PatternRefusedError(`The pattern uses ${unsupported}, which is not supported.`);
  return compile(pattern, spend);
}

/** Why `linearRegexTest` would not run this pattern, or null when it would. */
export function linearRegexProblem(source, spend) {
  try { prepare(source, spend); return null; } catch (error) {
    if (error instanceof PatternRefusedError || error instanceof SyntaxError) return error.message;
    throw error;
  }
}

// Follows the known ways from set to set, and stops where one is missing or leads to the match. A function of its own, as the
// engine then optimizes it once and not for every pattern.
function follow(text, reached, kindOf) {
  const { length } = text;
  let { position, set } = reached;
  for (; position < length; position += 1) {
    const code = text.charCodeAt(position), next = set.next[code < kindOf.length ? kindOf[code] : 0];
    if (!next) break;
    set = next;
  }
  reached.position = position;
  reached.set = set;
}

/** Most states held in the sets that are kept, each set counted as 64 more. Past it they are dropped and made again. */
const maxKept = 200_000;

/**
 * `new RegExp(source, 'i').test(text)` in time proportional to the text length times the states of the pattern, at most 5,000.
 * `spend` is called with the steps taken, the same for the same arguments. With the `trigrams` of the text, a pattern whose
 * literal texts are not in it is decided without reading it.
 * Throws a SyntaxError for text that is no pattern and a PatternRefusedError for one it does not run.
 */
export function linearRegexTest(source, text, spend = unlimited, trigrams = null) {
  const { states, start, root } = prepare(source, spend);
  if (trigrams) {
    const literals = requiredLiterals(root);
    if (literals && !literals.some(literal => mayContain(trigrams, literal))) return false;
  }
  // The tables below take about as long as 1,000 states.
  spend(1000 + (text.length >> 3));
  const tests = [...new Set(states.map(state => state.test).filter(Boolean))], numberOf = new Map(tests.map((test, index) => [test, index + 1]));
  // The states as numbers: the test from 1, and the one or two states behind.
  const testOf = Uint16Array.from(states, state => numberOf.get(state.test) ?? 0);
  const nextOf = Uint16Array.from(states, state => state.fork?.[0] ?? state.next ?? 0), otherOf = Uint16Array.from(states, state => state.fork?.[1] ?? 0);
  const seen = new Int32Array(states.length), stack = new Uint16Array(2 * states.length + 2), found = new Uint16Array(states.length);
  let mark = 0, visited = 0, count = 0;
  // Adds to `found` the states reachable from `entry` without reading a character that read one or assert something.
  // True when the match is among them. `holds` decides assertions, which without it stay in the list.
  function enter(entry, holds) {
    let top = 0;
    stack[top++] = entry;
    while (top) {
      const index = stack[--top];
      if (seen[index] === mark) continue;
      seen[index] = mark;
      visited += 1;
      if (index === 0) return true;
      if (testOf[index]) found[count++] = index;
      else if (states[index].fork) { stack[top++] = otherOf[index]; stack[top++] = nextOf[index]; }
      else if (!holds) found[count++] = index;
      else if (holds[states[index].assert]) stack[top++] = nextOf[index];
    }
    return false;
  }
  const begin = () => { mark += 1; count = 0; };

  // Characters that pass the same tests of the pattern are one kind, numbered from 1.
  let kindOf = new Uint16Array(256);
  const kinds = [null], numbers = new Map();
  function kind(code) {
    spend(tests.length * (code < 256 ? 1 : 4));
    let passed = isWord(code) ? '1' : '0';
    for (const test of tests) passed += test(code) ? '1' : '0';
    if (!numbers.has(passed)) { numbers.set(passed, kinds.length); kinds.push(Uint8Array.from(passed, Number)); }
    if (code >= kindOf.length) { const few = kindOf; kindOf = new Uint16Array(65536); kindOf.set(few); }
    return kindOf[code] = numbers.get(passed);
  }

  let sets = new Map(), kept = 0;
  const asserting = states.some(state => state.assert);
  // The states in `found` as a set between two characters. `before` is 0 at the start of the text, 1 behind a word character and 2 behind another.
  function setOf(before) {
    const members = found.slice(0, count).sort();
    let key = String(before);
    for (let from = 0; from < members.length; from += 4096) key += String.fromCharCode(...members.subarray(from, from + 4096));
    const known = sets.get(key);
    if (known) return known;
    kept += members.length + 64;
    if (kept > maxKept) { sets = new Map(); kept = members.length + 64; }
    const made = { members, before, asserts: members.some(index => states[index].assert), next: Array(Math.max(16, 2 * kinds.length)).fill(null) };
    sets.set(key, made);
    return made;
  }
  // The members once their assertions are decided, or null when that reaches the match. `after` is as `before`, 0 at the end.
  function decided({ members, before, asserts }, after) {
    if (!asserts) return members;
    const boundary = (before === 1) !== (after === 1);
    const holds = { '^': before === 0, $: after === 0, b: boundary, B: !boundary };
    begin();
    for (const index of members) if (enter(index, holds)) return null;
    return found.slice(0, count);
  }
  const matched = { members: [], before: 0, asserts: false, next: [null] };
  function advance(set, number) {
    const passed = kinds[number], after = passed[0] ? 1 : 2;
    visited = 16 + set.members.length;
    const from = decided(set, after);
    let match = from === null;
    if (!match) {
      visited += from.length;
      begin();
      for (let at = 0; at < from.length && !match; at += 1) if (passed[testOf[from[at]]]) match = enter(nextOf[from[at]]);
      match ||= enter(start);
    }
    spend(visited + 4 * count);
    const next = match ? matched : setOf(asserting ? after : 0);
    if (number < 256) {
      while (set.next.length <= number) set.next.push(null);
      set.next[number] = next;
    }
    return next;
  }

  begin();
  if (enter(start)) return true;
  const reached = { position: 0, set: setOf(0) };
  for (;;) {
    follow(text, reached, kindOf);
    if (reached.set === matched) return true;
    if (reached.position === text.length) return decided(reached.set, 0) === null;
    const code = text.charCodeAt(reached.position);
    reached.set = advance(reached.set, kindOf[code] || kind(code));
    reached.position += 1;
  }
}
