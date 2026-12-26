import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildAzureLiveApiCatalog } from '../../core/src/azure-live-api-catalog.mjs';
import { boundedRegexTest } from '../../core/src/bounded-regex.mjs';
import { createWafEvaluator } from '../../azure-data-plane/src/waf-evaluator.mjs';
import { emulator, provider } from './support/limited-emulator.mjs';

// Loaded this way so that the stalls can be run against a tree without the limits.
const { linearRegexProblem, linearRegexTest, PatternRefusedError } = await import('../../core/src/linear-regex.mjs').catch(() => ({}));
const { linearIndexOf, linearLastIndexOf } = await import('../../core/src/linear-search.mjs').catch(() => ({}));

const incomplete = 'WebApplicationFirewallEvaluationIncomplete';
const { catastrophic } = JSON.parse(readFileSync(new URL('../fixtures/hostile-patterns.json', import.meta.url), 'utf8'));
// A policy write refuses these. The engine of Node does not come back from the first one, not even on an empty text.
const refused = {
  'many alternatives, repeated': [`(?:${'a|'.repeat(950)}b){5}`, /takes more than 5000 states/],
  'repeats of repeats': ['(?:a{100}){100}', /takes more than 5000 states/],
  'too long': ['a'.repeat(2049), /longer than 2048 characters/],
  backreference: ['(a+)\\1+b', /a backreference/],
  lookahead: ['a(?=b)', /lookaround/],
  'newline escape': ['a\\Rb', /the escape \\R/],
  syntax: ['(a', /Unterminated group/],
};
// Constructs of other engines, and escapes that a guess would read as a letter.
const unsupported = {
  'a backreference': ['(a)\\1', '(?<n>a)\\k<n>', '(a)\\g1', '(a)\\g{1}', 'a(?P=n)'],
  'a zero-width assertion (lookaround)': ['a(?=b)', 'a(?!b)', '(?<=a)b', '(?<!a)b'],
  'a subroutine reference or recursive pattern': ['(a)(?1)', '(a)(?+1)', '(a)(?-1)', 'a(?R)?', '(?<n>a)(?&n)', 'a(?P>n)', '(a)\\g<1>', "(a)\\g'1'"],
  'a conditional pattern': ['(a)?(?(1)b|c)'],
  'a backtracking control verb': ['a(*SKIP)b', '(*FAIL)', '(*UTF8)a'],
  'a callout or embedded code': ['a(?C1)b', 'a(?{ 1 })', 'a(??{ 1 })'],
  'an atomic group': ['(?>a+)b'],
  'a possessive quantifier': ['a++', 'a*+b', 'a?+', 'a{2,3}+b', '[ab]++', '(ab)*+'],
  'an inline modifier': ['a(?i)b', '(?i:a)b', '(?s).', '(?-i)a'],
  'a branch reset group': ['(?|a|b)'],
  'a comment': ['a(?#note)b'],
  'a (?P<name>) group': ['(?P<n>a)'],
  "a (?'name') group": ["(?'n'a)"],
  'a POSIX character class': ['[[:alpha:]]', '[^[:digit:]x]', '[[:^alpha:]]', '[[:][[:alpha:]]', '[a\\][:alpha:]]', '[[.a.]]', '[[=a=]]'],
  'an empty character class or a class that starts with ]': ['[]a]', '[]', '[^]', '[^]a]'],
  'an octal escape': ['\\012', '[\\07]'],
  ...Object.fromEntries([...'CRKQEAZzGhHNpPXaeLluUioqvxyM'].map(letter => [`the escape \\${letter}`, [`a\\${letter}`, `[\\${letter}]`]])),
  'the escape \\c': ['\\c', '[\\c1]'],
};
const rule = (operator, matchValue, index = 0) => ({ name: `rule${index}`, priority: index + 1, ruleType: 'MatchRule', action: 'Block', enabledState: 'Enabled',
  matchConditions: [{ matchVariable: 'QueryString', operator, negateCondition: false, matchValue }] });

async function firewall(t) {
  const env = await emulator(t);
  const policy = provider('Microsoft.Network/FrontDoorWebApplicationFirewallPolicies/waflimits'), profile = provider('Microsoft.Cdn/profiles/limits');
  const cdn = (path, properties) => env.ok('PUT', `${profile}/${path}`, '2024-02-01', { location: 'global', properties });
  const write = list => env.arm('PUT', policy, '2025-03-01', { location: 'global', sku: { name: 'Premium_AzureFrontDoor' }, properties: {
    policySettings: { enabledState: 'Enabled', mode: 'Prevention', requestBodyCheck: 'Enabled' }, customRules: { rules: list } } });
  const rules = async list => { const { status, text } = await write(list); assert.ok(status < 300, text); };
  await rules([]);
  await env.ok('PUT', profile, '2023-05-01', { location: 'global', sku: { name: 'Premium_AzureFrontDoor' }, properties: {} });
  await cdn('afdEndpoints/edge', { enabledState: 'Enabled' });
  await cdn('originGroups/group', { sessionAffinityState: 'Disabled' });
  await cdn('originGroups/group/origins/origin', { hostName: 'origin.example.org', httpPort: 80, httpsPort: 443, originHostHeader: 'origin.example.org', enabledState: 'Enabled' });
  await cdn('afdEndpoints/edge/routes/all', { originGroup: { id: `${profile}/originGroups/group` }, patternsToMatch: ['/*'], supportedProtocols: ['Http', 'Https'],
    forwardingProtocol: 'MatchRequest', enabledState: 'Enabled' });
  await cdn('securityPolicies/security', { parameters: { type: 'WebApplicationFirewall', wafPolicy: { id: policy },
    associations: [{ domains: [{ id: `${profile}/afdEndpoints/edge` }], patternsToMatch: ['/*'] }] } });
  async function ask(path) {
    const started = performance.now();
    const answer = await env.call('edge', 'GET', path, 'edge.azurefd.net', undefined, { 'x-forwarded-host': 'edge.azurefd.net' });
    return { ...answer, ms: performance.now() - started };
  }
  return { env, write, rules, ask };
}

test('a firewall pattern cannot hold the emulator, and a request it cannot judge is not forwarded', async t => {
  const { env, write, rules, ask } = await firewall(t);
  const long = `/?q=${'a'.repeat(12_000)}!`;
  assert.equal((await ask(long)).status, 200);
  for (const [name, pattern] of Object.entries({ ...catastrophic, 'a chain of wildcards': `${'.*'.repeat(500)}b` })) {
    await rules([rule('RegEx', [pattern])]);
    const answer = await ask(long);
    assert.ok(answer.ms < 1000, `${name}: ${answer.ms} ms`);
    // None of them matches the text, which ends in an exclamation mark.
    if (answer.status !== 200) assert.equal(answer.json.error.code, incomplete, name);
    await env.healthy(name);
  }
  for (const [name, [pattern, message]] of Object.entries(refused)) {
    const answer = await write([rule('RegEx', ['fine', pattern])]);
    assert.equal(answer.status, 400, name);
    assert.equal(answer.json.error.code, 'InvalidRequestFormat', name);
    assert.match(answer.json.error.message, /^Custom rule 'rule0' has an invalid or unsupported regular expression\./, name);
    assert.match(answer.json.error.message, message, name);
  }
  // A policy too large to check in time is stored or refused, and does not hold the process.
  const large = await write(Array.from({ length: 100 }, (_, index) => rule('RegEx', Array.from({ length: 60 }, () => '(?:a{70}){70}'), index)));
  assert.ok([200, 201, 400].includes(large.status), large.text);
  await env.healthy('a large policy');

  await rules(Array.from({ length: 100 }, (_, index) => rule('RegEx', [`(${'a?'.repeat(20)})+x${index}`], index)));
  const alone = await ask(long);
  assert.equal(alone.status, 500);
  assert.equal(alone.json.error.code, incomplete);
  assert.match(alone.json.error.message, /not forwarded\. The rules took longer than the 250 ms/);
  assert.equal(alone.json.originHost, undefined);
  assert.ok(alone.ms < 1000, `100 patterns: ${alone.ms} ms`);
  // Each of these uses the whole time, one after the other, and the grader answers in between.
  let done = false, slowest = 0;
  const grader = (async () => {
    while (!done) {
      const started = performance.now();
      assert.equal((await env.grader('/summary')).status, 200);
      slowest = Math.max(slowest, performance.now() - started);
      await delay(5);
    }
  })();
  const answers = await Promise.all(Array.from({ length: 20 }, () => ask(long)));
  done = true;
  await grader;
  assert.deepEqual(new Set(answers.map(answer => answer.status)), new Set([500]));
  assert.ok(slowest < 1000, `the grader took ${slowest} ms`);
  t.diagnostic(`100 patterns: ${Math.round(alone.ms)} ms, 20 requests at once: slowest grader answer ${Math.round(slowest)} ms`);

  await rules([rule('RegEx', ['union\\s+select', '<script[^>]*>', 'evil(?:one|two)\\d+']), rule('Contains', ['bad'], 1)]);
  assert.equal((await ask('/?q=bad')).status, 403);
  assert.equal((await ask('/?q=EvilTwo42')).status, 403);
  assert.equal((await ask('/?q=good')).status, 200);
});

const evaluator = (evaluationLimits, customRules, policySettings = {}) => {
  const waf = createWafEvaluator({ evaluationLimits });
  waf.registerPolicy({ policyName: 'p', properties: { policySettings: { state: 'Enabled', mode: 'Prevention', ...policySettings }, customRules } });
  return request => waf.evaluate({ policyName: 'p', request: { method: 'POST', headers: {}, ...request } });
};
const bodyRule = (operator, value) => [{ name: 'body', priority: 1, ruleType: 'MatchRule', action: 'Block',
  matchConditions: [{ matchVariables: [{ variableName: 'RequestBody' }], operator, matchValues: [value] }] }];

test('custom rules read the first 128 KB of a body, or what the policy asks for, with and without limits', () => {
  for (const limits of [false, true]) {
    for (const [settings, limit] of [[{}, 128 * 1024], [{ requestBodyInspectLimitInKB: 8 }, 8 * 1024]]) {
      const evaluate = evaluator(limits, bodyRule('Contains', 'attack'), settings);
      assert.equal(evaluate({ body: `${'x'.repeat(limit - 6)}attack` }).action, 'Block');
      assert.equal(evaluate({ body: `${'x'.repeat(limit - 5)}attack` }).action, 'Allow');
    }
  }
});

test('a stored pattern the matcher cannot run is an error and not a missed match, in every mode', () => {
  for (const limits of [false, true]) for (const mode of ['Prevention', 'Detection']) {
    for (const [name, [pattern]] of Object.entries(refused)) {
      const verdict = evaluator(limits, bodyRule('Regex', pattern), { mode })({ body: 'ab' });
      assert.deepEqual([verdict.action, verdict.statusCode, verdict.errorCode], ['Error', 500, incomplete], name);
    }
    assert.equal(evaluator(limits, bodyRule('Regex', '(?i)union\\s+SELECT'))({ body: 'Union  select' }).action, 'Block');
  }
});

test('a catastrophic pattern gets the verdict of the engine of Node wherever that finishes', t => {
  for (const [name, pattern] of Object.entries(catastrophic)) {
    let matched = 0, compared = 0;
    for (const length of [0, 1, 2, 3, 5, 8, 12, 24, 25, 26]) for (const end of ['', '!', 'b', 'ab', '\n', 'A']) {
      // The shortest text that 25 repeats match takes the engine about a second.
      const text = 'a'.repeat(length) + end, expected = boundedRegexTest(pattern, 'i', text, { timeoutMs: name === 'counted wildcards' && length === 24 && end === 'ab' ? 20_000 : 50 });
      if (expected === null) continue;
      assert.equal(linearRegexTest(pattern, text), expected, `${name} on ${JSON.stringify(text)}`);
      compared += 1;
      matched += expected;
    }
    t.diagnostic(`${name}: ${compared} texts compared, ${matched} match`);
    assert.ok(matched > 0 && matched < compared && compared > 30, `${name}: ${matched} of ${compared}`);
  }
});

test('the managed rule sets in the tree bring no pattern of their own, and every other firewall pattern in it compiles', () => {
  const capture = JSON.parse(readFileSync(new URL('../../../fixtures/azure-captures/waf-policy.microsoft-network-applicationgatewaywebapplicationfirewallpolicies.createOrUpdate.valid-minimal.json', import.meta.url), 'utf8'));
  const samples = [buildAzureLiveApiCatalog()];
  const sets = [];
  const walk = value => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value.managedRuleSets)) sets.push(...value.managedRuleSets);
    if (/^regex$/i.test(value.operator ?? '')) {
      for (const pattern of [value.matchValues ?? value.matchValue ?? []].flat()) assert.equal(linearRegexProblem(pattern), null, pattern);
    }
    Object.values(value).forEach(walk);
  };
  [capture, ...samples].forEach(walk);
  assert.ok(sets.length >= 3);
  for (const set of sets) for (const name of Object.keys(set)) assert.ok(['ruleSetType', 'ruleSetVersion', 'ruleGroupOverrides', 'computedDisabledRules'].includes(name), `${name}: a managed rule set that brings patterns needs them checked here`);
});

test('the linear matcher agrees with the engine of Node', () => {
  // A fixed sequence, so that a failure can be repeated.
  let seed = 7;
  const next = count => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % count; };
  const pick = list => list[next(list.length)];
  const atoms = ['a', 'b', 'A', '.', '\\w', '\\W', '\\d', '\\s', '[ab]', '[^a]', '[a-c]', '[\\w-z]', '\\b', '\\B', '^', '$', '\\.', 'é', '\\xe9', 'ß', 's', 'k', '\u212a', '{', 'a{,2}', '\\cA', '\\0', 'µ', 'ı'];
  const repeats = ['', '', '', '*', '+', '?', '{2}', '{0,2}', '{1,}', '*?', '{0}'];
  const characters = ['a', 'b', 'A', 'c', 'z', '_', '0', ' ', '\n', '.', 'é', 'É', 'ß', 'ſ', 's', 'K', '\u212a', '{', '}', '\x01', '\0', 'µ', 'μ', 'I', '\u0130'];
  const generate = depth => {
    let text = '';
    for (let left = 1 + next(4); left > 0; left -= 1) text += (depth && next(3) === 0 ? `(${pick(['', '?:'])}${generate(depth - 1)})` : pick(atoms)) + pick(repeats);
    return depth && next(4) === 0 ? `${text}|${generate(depth - 1)}` : text;
  };
  let compared = 0;
  for (let round = 0; round < 4000; round += 1) {
    const pattern = generate(2);
    let native;
    try { native = new RegExp(pattern, 'i'); } catch { continue; }
    for (let sample = 0; sample < 3; sample += 1) {
      const text = Array.from({ length: next(9) }, () => pick(characters)).join('');
      assert.equal(linearRegexTest(pattern, text), native.test(text), `${JSON.stringify(pattern)} on ${JSON.stringify(text)}`);
      compared += 1;
    }
  }
  assert.ok(compared > 5000);
  assert.throws(() => linearRegexTest('(', ''), SyntaxError);
  for (const pattern of ['(a)\\1', '(?<=a)b', '(?!a)b', 'a{5000}', 'a'.repeat(2049)]) assert.throws(() => linearRegexTest(pattern, 'aa'), PatternRefusedError, pattern.slice(0, 20));
  assert.equal(linearRegexTest('a'.repeat(2048), 'a'.repeat(2048)), true);
  assert.equal(linearRegexTest('a{4990}', 'a'.repeat(4990)), true);
});

test('the linear text search agrees with indexOf', () => {
  const texts = ['', 'a', 'aab'.repeat(3000), `${'a'.repeat(9000)}b`, 'xyz'];
  for (const text of texts) for (const pattern of ['', 'a', 'b', `${'a'.repeat(40)}b`, 'aab'.repeat(20), 'zz']) {
    for (const from of [0, 1, 500, 100_000]) assert.equal(linearIndexOf(text, pattern, from), text.indexOf(pattern, from));
    assert.equal(linearLastIndexOf(text, pattern), text.lastIndexOf(pattern));
  }
  const started = performance.now();
  assert.equal(linearIndexOf('a'.repeat(1e6), `b${'a'.repeat(5e5)}`), -1);
  assert.equal(linearIndexOf('a'.repeat(1e6), `${'a'.repeat(5e5)}b`), -1);
  assert.ok(performance.now() - started < 2000);
});

test('a construct the matcher does not have is refused by name, and no escape is guessed', () => {
  for (const [construct, patterns] of Object.entries(unsupported)) for (const pattern of patterns) {
    assert.equal(linearRegexProblem(pattern), `The pattern uses ${construct}, which is not supported.`, pattern);
    assert.throws(() => linearRegexTest(pattern, 'aR'), PatternRefusedError, pattern);
  }
  // Every other escape of an ASCII character is that character, or one of the known ones.
  const known = new Set('dDwWsSbBtnfr0');
  for (let code = 0x20; code < 0x7f; code += 1) {
    const char = String.fromCharCode(code), problem = linearRegexProblem(`\\${char}`);
    if (known.has(char)) assert.equal(problem, null, char);
    else if (/[a-z0-9]/i.test(char)) assert.match(problem, /not supported/, char);
    else { assert.equal(problem, null, char); assert.equal(linearRegexTest(`^\\${char}$`, char), true, char); }
  }
  // Text that only looks like one of them.
  for (const [pattern, text] of [['\\(\\*a', '(*a'], ['[(*]+', '(*'], ['a\\++', 'a++'], ['[+*]+', '+*'], ['a+?', 'a'], ['(abc)', 'abc'], ['(a|b)+', 'ab'], ['(?<n>a)', 'a'], ['[a[:]', ':'], ['\\x41\\u0042', 'AB'], ['\\cA', '\x01']]) {
    assert.equal(linearRegexTest(pattern, text), true, pattern);
  }
  const agrees = (pattern, texts) => {
    assert.equal(linearRegexProblem(pattern), null, pattern);
    for (const text of texts) assert.equal(linearRegexTest(pattern, text), new RegExp(pattern, 'i').test(text), `${pattern} on ${text}`);
  };
  assert.equal(linearRegexTest('[[:][a:]', '[:'), true);
  for (const pattern of ['[[:][a:]', '[[:]', '[[:]a:]', '[[:a[:]', '[[:a\\:]', '[[.][a.]', '[[=][a=]', '[[:a.]', '\\[[:]a:]', '[\\[:][a:]', '\\(?<', '[(?=]', '\\\\K', '\\\\1', '\\[]', '[\\]a++]', 'a\\{2}+', '[{2}+]+?', '(?:\\(?>a)']) {
    agrees(pattern, ['[:', ':', '[', 'a', 'a:]', '[a:]', '(<', '<', '\\K', 'K', '\\1', '[]', '+', 'a{2}}', '(>a', '']);
  }
  // Each construct as text: every sign escaped, and as the members of a class.
  for (const pattern of Object.values(unsupported).flat()) {
    const escaped = pattern.replace(/[^A-Za-z0-9 ]/g, '\\$&');
    agrees(`^${escaped}$`, [pattern, pattern.slice(1), `${pattern}a`]);
    assert.equal(linearRegexTest(`^${escaped}$`, pattern), true, pattern);
    agrees(`^[${pattern.replace(/[\\\]^-]/g, '\\$&')}]$`, [...pattern, '~', '\x07']);
  }
});

test('a class with many ranges costs about as much as a small one', () => {
  const characters = count => Array.from({ length: count }, (_, index) => String.fromCharCode(0x4e00 + 2 * index)).join('');
  const time = count => {
    const text = '\u9000'.repeat(100_000), pattern = `[${characters(count)}]x`;
    const runs = Array.from({ length: 5 }, () => { const started = performance.now(); assert.equal(linearRegexTest(pattern, text), false); return performance.now() - started; });
    return Math.min(...runs);
  };
  time(1);
  const small = time(1), large = time(2000);
  assert.ok(large < 8 * small + 50, `${small} ms and ${large} ms`);
});
