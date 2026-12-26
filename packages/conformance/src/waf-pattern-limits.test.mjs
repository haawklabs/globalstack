import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildAzureLiveApiCatalog } from '../../core/src/azure-live-api-catalog.mjs';
import { boundedRegexTest } from '../../core/src/bounded-regex.mjs';
import { createWafEvaluator, urlDecode } from '../../azure-data-plane/src/waf-evaluator.mjs';
import { emulator, provider } from './support/limited-emulator.mjs';

// Loaded this way so that the stalls can be run against a tree without the limits.
const { linearRegexProblem, linearRegexTest, PatternRefusedError, linearIncludes, stepBudget, StepLimitError, trigramsOf } = await import('../../core/src/linear-regex.mjs').catch(() => ({}));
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
    assert.ok(answer.ms < 3000, `${name}: ${answer.ms} ms`);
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
  const large = await write(Array.from({ length: 100 }, (_, index) => rule('RegEx', Array.from({ length: 10 }, () => '(?:a{70}){70}'), index)));
  assert.ok([200, 201, 400].includes(large.status), large.text);
  await env.healthy('a large policy');

  await rules(Array.from({ length: 100 }, (_, index) => rule('RegEx', [`a.{0,2000}c${index}`], index)));
  const alone = await ask(long);
  assert.equal(alone.status, 500);
  assert.equal(alone.json.error.code, incomplete);
  assert.match(alone.json.error.message, /not forwarded\. The rules need more than the 5 million steps/);
  assert.equal(alone.json.originHost, undefined);
  assert.ok(alone.ms < 3000, `100 patterns: ${alone.ms} ms`);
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
  // On a busy host the grader may wait for a few of them.
  assert.ok(slowest < Math.max(1500, 5 * alone.ms), `the grader took ${slowest} ms, and one request ${alone.ms} ms`);
  t.diagnostic(`100 patterns: ${Math.round(alone.ms)} ms, 20 requests at once: slowest grader answer ${Math.round(slowest)} ms`);

  // Bytes that are no text count as one each.
  await rules([{ ...rule('Contains', ['<script>']), matchConditions: [{ matchVariable: 'RequestBody', operator: 'Contains', negateCondition: false, matchValue: ['<script>'] }] }]);
  const post = body => env.call('edge', 'POST', '/', 'edge.azurefd.net', body, { 'x-forwarded-host': 'edge.azurefd.net' });
  for (const byte of [0xff, 0xc3, 0x00]) for (const length of [44_000, 128 * 1024 - 8]) {
    assert.equal((await post(Buffer.concat([Buffer.alloc(length, byte), Buffer.from('<script>')]))).status, 403, `${length} bytes ${byte}`);
  }
  assert.equal((await post(Buffer.concat([Buffer.alloc(128 * 1024 - 7, 0xff), Buffer.from('<script>')]))).status, 200);

  // A rule that only logs lets the request through to the origin, or to the next rule.
  await rules([{ ...rule('Contains', ['log']), action: 'Log' }, rule('Contains', ['bad'], 1)]);
  assert.deepEqual([(await ask('/?q=log')).status, (await ask('/?q=log')).json.originHost], [200, 'origin.example.org']);
  assert.equal((await ask('/?q=log+bad')).status, 403);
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

test('a policy larger than Azure takes is refused, for both kinds of policy', async t => {
  const env = await emulator(t);
  const kinds = {
    FrontDoorWebApplicationFirewallPolicies: [10, 'matchValue', { matchVariable: 'QueryString' }, rules => ({ policySettings: { mode: 'Prevention' }, customRules: { rules } })],
    ApplicationGatewayWebApplicationFirewallPolicies: [100, 'matchValues', { matchVariables: [{ variableName: 'QueryString' }] }, rules => ({ policySettings: { state: 'Enabled', mode: 'Prevention' },
      managedRules: { managedRuleSets: [{ ruleSetType: 'OWASP', ruleSetVersion: '3.2' }] }, customRules: rules })],
  };
  for (const [type, [conditions, values, variable, properties]] of Object.entries(kinds)) {
    const condition = (operator, count, more = {}) => ({ ...variable, operator, [values]: Array.from({ length: count }, (_, index) => `10.0.0.${index}`), ...more });
    const write = (count, matchConditions) => env.arm('PUT', provider(`Microsoft.Network/${type}/size`), type.startsWith('Front') ? '2025-03-01' : '2023-05-01', { location: type.startsWith('Front') ? 'global' : 'eastus',
      ...(type.startsWith('Front') ? { sku: { name: 'Premium_AzureFrontDoor' } } : {}),
      properties: properties(Array.from({ length: count }, (_, index) => ({ name: `r${index}`, priority: index + 1, ruleType: 'MatchRule', action: 'Block', matchConditions }))) });
    const few = [condition('Contains', 1)];
    for (const [count, list] of [[100, few], [1, Array(conditions).fill(few[0])], [1, [condition('Contains', 10)]], [1, [condition('IPMatch', 600)]], [1, [condition('Contains', 1, { transforms: Array(20).fill('Trim') })]]]) {
      const answer = await write(count, list);
      assert.ok(answer.status < 300, `${type}: ${answer.text}`);
    }
    for (const [count, list, message] of [[101, few, /at most 100 custom rules/], [1, Array(conditions + 1).fill(few[0]), /match conditions/], [1, [condition('Contains', 11)], /at most 10 match values/],
      [1, [condition('IPMatch', 601)], /at most 600 addresses/], [1, [condition('Contains', 1, { transforms: Array(21).fill('Trim') })], /at most 20 transforms/],
      [1, [condition('Contains', 1, { matchVariables: Array(101).fill({ variableName: 'QueryString' }) })], /at most 100 match variables/]]) {
      const answer = await write(count, list);
      assert.deepEqual([answer.status, answer.json.error.code], [400, 'InvalidRequestFormat'], `${type} ${message}`);
      assert.match(answer.json.error.message, message);
    }
  }
});

test('reading the parts of a request is counted, and each part is read once', t => {
  const policy = (rules, settings) => evaluator(true, rules, settings);
  const match = (index, variables, transforms = []) => ({ name: `r${index}`, priority: index + 1, ruleType: 'MatchRule', action: 'Block', matchConditions: [{ matchVariables: variables, operator: 'Contains', matchValues: ['zz'], transforms }] });
  const transforms = index => Array.from({ length: 8 }, (_, place) => ['Lowercase', 'Uppercase', 'Trim', 'RemoveNulls'][(index >> (2 * place)) & 3]);
  const cookie = 'a=1;'.repeat(3750), selectors = (variableName, count) => [match(0, Array.from({ length: count }, (_, index) => ({ variableName, selector: `s${index}` })))];
  const cases = {
    cookies: [selectors('RequestCookies', 18_000), { headers: { cookie } }], headers: [selectors('RequestHeaders', 18_000), { headers: { cookie } }],
    transforms: [Array.from({ length: 16_000 }, (_, index) => match(index, [{ variableName: 'RequestBody' }], transforms(index))), { body: Buffer.alloc(9e6, 'é') }, { requestBodyInspectLimitInKB: 0 }],
    body: [Array.from({ length: 16_000 }, (_, index) => match(index, [{ variableName: 'RequestBody' }], transforms(index))), { body: Buffer.alloc(9e6, 'é') }],
    address: [Array.from({ length: 16_000 }, (_, index) => ({ ...match(index, [{ variableName: 'RemoteAddr' }]), ruleType: 'RateLimitRule' })), { headers: { cookie, 'x-forwarded-for': '1,'.repeat(4000) } }],
  };
  for (const [name, [rules, request, settings]] of Object.entries(cases)) {
    const evaluate = policy(rules, settings), started = performance.now(), { action } = evaluate(request), elapsed = performance.now() - started;
    t.diagnostic(`${name}: ${action} in ${Math.round(elapsed)} ms`);
    assert.ok(elapsed < 2000, `${name}: ${elapsed} ms`);
  }
  // As many as a policy may hold are read, and the last one still decides.
  const last = policy([match(0, [...Array.from({ length: 99 }, (_, index) => ({ variableName: 'RequestCookies', selector: `s${index}` })), { variableName: 'RequestCookies', selector: 'last' }])]);
  assert.equal(last({ headers: { cookie: `${cookie}last=zz` } }).action, 'Block');
  // No body is inspected with a limit of zero.
  assert.equal(policy(bodyRule('Contains', 'attack'), { requestBodyInspectLimitInKB: 0 })({ body: 'attack' }).action, 'Allow');
  // A character that takes more room once it is transformed does not push out what follows.
  for (const [transform, grows] of [['Lowercase', 'İ'], ['Uppercase', 'ΐ'], ['Uppercase', 'ß']]) {
    const [custom] = bodyRule('Contains', transform === 'Lowercase' ? 'attack' : 'ATTACK'), body = Buffer.from(`${grows.repeat((128 * 1024 - 6) / 2)}attack`);
    custom.matchConditions[0].transforms = [transform];
    assert.equal(evaluator(true, [custom])({ body }).action, 'Block', grows);
    custom.matchConditions[0].matchVariables = ['RequestHeaders', 'RequestCookies', 'QueryString', 'RequestUri'].map(variableName => ({ variableName, selector: 'x' }));
    const long = `${grows.repeat(70_000)}attack`;
    for (const request of [{ headers: { x: long } }, { headers: { cookie: `x=${long}` } }, { queryString: `?${long}` }, { uri: long }]) assert.equal(evaluator(true, [custom])(request).action, 'Block', Object.keys(request)[0]);
  }
});

test('a text search and URL decoding cost what they are charged', t => {
  const settings = { requestBodyInspectLimitInKB: 2000 }, spent = work => {
    const before = process.cpuUsage(), result = work(), { user, system } = process.cpuUsage(before);
    return [result, (user + system) / 1000];
  };
  // The body has every three characters of the values, and none of the values.
  const body = `${'a'.repeat(1.99e6)}aab0aab1aab2`;
  for (const length of [6, 300, 60_000]) {
    const rules = Array.from({ length: 10 }, (_, index) => ({ ...bodyRule('Contains', '')[0], name: `r${index}`, priority: index + 1 }));
    for (const custom of rules) custom.matchConditions[0].matchValues = Array.from({ length: 10 }, (_, index) => `aab${index % 3}${'a'.repeat(length + index)}b0`);
    const [verdict, ms] = spent(() => evaluator(true, rules, settings)({ body }));
    t.diagnostic(`values of ${length} characters: ${verdict.action} in ${Math.round(ms)} ms of processor time`);
    assert.equal(verdict.errorCode, incomplete, `${length}`);
    assert.ok(ms < 1500, `${length}: ${ms} ms`);
  }
  for (const [value, action] of [['b0aab1', 'Block'], ['B0aab1', 'Allow'], ['aab3', 'Allow'], ['b2', 'Block'], ['', 'Block'], [`${'a'.repeat(5000)}b0`, 'Block'], [`${'a'.repeat(5000)}b1`, 'Allow']]) {
    assert.equal(evaluator(true, bodyRule('Contains', value), settings)({ body }).action, action, value.slice(-10));
  }
  assert.equal(evaluator(true, bodyRule('Contains', 'ÉCLAIR'))({ body: `${'x'.repeat(5000)}ÉCLAIR` }).action, 'Block');
  for (const [part, decoded] of [['%41%', 'A%'], ['%41', 'A'], ['%C3%', '%C3%'], ['%F0%9F%98', '%F0%9F%98'], ['%F0%9F%98%80', '😀'], ['%', '%']]) {
    const count = 2e6 / part.length | 0, [custom] = bodyRule('Equals', decoded.repeat(count));
    custom.matchConditions[0].transforms = ['UrlDecode'];
    const [verdict, ms] = spent(() => evaluator(false, [custom], settings)({ body: part.repeat(count) }));
    t.diagnostic(`${part}: ${Math.round(ms)} ms of processor time`);
    assert.equal(verdict.action, 'Block', part);
    assert.ok(ms < 1000, `${part}: ${ms} ms`);
  }
  for (const [text, decoded] of [['\ud800%41', '\ud800A'], ['%41\udc00%C3%A9\ud83d', 'A\udc00é\ud83d'], ['😀%41\ud83d%', '😀A\ud83d%']]) assert.equal(urlDecode(text), decoded);
});

test('the largest policy of ordinary literal values passes on an ordinary body', t => {
  const words = 'select union insert update delete script passwd shadow admin config token secret login order price description product ordinary perfectly number'.split(' ');
  const rows = JSON.stringify(Array.from({ length: 2000 }, (_, id) => ({ id, name: `Item ${id}`, description: `A perfectly ordinary product description for item number ${id}`, price: id * 1.25 }))).slice(0, 128 * 1024);
  const prose = Array.from({ length: 30_000 }, (_, index) => words[(Math.imul(index, index + 7919) >>> 5) % words.length]).join(' ').slice(0, 128 * 1024);
  const kinds = {
    'other words': index => `${words[index % 20]} ${words[Math.floor(index / 20) % 20]}-${index}`,
    'the same text in capitals': index => `A PERFECTLY ORDINARY PRODUCT DESCRIPTION FOR ITEM NUMBER ${index}`,
    'the same text with another end': index => `perfectly ordinary product description for item number ${index}x`,
    'names of the body': index => `"description":"${words[index % 20]}${index}`,
    'short values': index => `${words[index % 20].slice(0, 5)}${index}`,
  };
  for (const [name, value] of Object.entries(kinds)) for (const [kind, body] of Object.entries({ rows, prose })) {
    const rules = Array.from({ length: 100 }, (_, index) => ({ ...bodyRule('Contains', '')[0], name: `r${index}`, priority: index + 1 }));
    rules.forEach((custom, rule) => { custom.matchConditions[0].matchValues = Array.from({ length: 10 }, (_, index) => value(10 * rule + index)); });
    const held = rules.some(custom => custom.matchConditions[0].matchValues.some(text => body.includes(text)));
    const { reason } = evaluator(true, rules)({ body });
    assert.equal(reason, held ? 'CustomRuleMatch' : 'NoRuleMatch', `${name}, ${kind}`);
    let used = 0;
    const trigrams = trigramsOf(body);
    for (const custom of rules) for (const text of custom.matchConditions[0].matchValues) linearIncludes(body, text, steps => { used += steps; }, trigrams);
    t.diagnostic(`${name}, ${kind}: ${(used / 1e6).toFixed(1)} of 5 million steps${held ? ', held' : ''}`);
    assert.ok(used < 4.5e6, `${name}, ${kind}: ${used}`);
  }
});

test('the metered text search agrees with includes', () => {
  let seed = 5;
  const next = count => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % count; };
  const text = (length, letters) => Array.from({ length }, () => letters[next(letters.length)]).join('');
  let held = 0;
  for (let round = 0; round < 20_000; round += 1) {
    const letters = [['a', 'b'], ['a', 'A', 'b', 'é'], ['a', 'a', 'a', 'a', 'a', 'a', 'b']][next(3)], body = text(next(200), letters), at = next(body.length + 1);
    const literal = next(2) ? body.slice(at, at + next(40)) : text(next(20), letters), expected = body.includes(literal);
    for (const trigrams of [null, trigramsOf(body)]) assert.equal(linearIncludes(body, literal, () => {}, trigrams), expected, JSON.stringify([body, literal]));
    held += expected;
  }
  assert.ok(held > 5000 && held < 19_000, held);
  // Every candidate agrees for long, so the search changes its way.
  const blocks = `${'a'.repeat(1000)}b`.repeat(100);
  for (const [literal, expected] of [['a'.repeat(1001), false], [`${'a'.repeat(1000)}ba`, true], [`b${'a'.repeat(1000)}b${'a'.repeat(999)}c`, false]]) {
    let used = 0;
    assert.equal(linearIncludes(blocks, literal, steps => { used += steps; }, trigramsOf(blocks)), expected);
    assert.ok(used < 2 * blocks.length, used);
  }
});

test('a character that the limit splits is left out, and bytes that are none decode as they arrived', () => {
  const limit = 8 * 1024;
  const equals = (body, expected, what) => assert.equal(evaluator(true, bodyRule('Equals', expected), { requestBodyInspectLimitInKB: 8 })({ body }).action, 'Block', what);
  for (const character of ['é', '€', '😀']) {
    const size = Buffer.byteLength(character);
    for (let inside = 0; inside <= size; inside += 1) for (const rest of ['', 'end']) {
      const start = 'a'.repeat(limit - inside), whole = `${start}${character}${rest}`, expected = inside === size ? start + character : start;
      equals(Buffer.from(whole), expected, `${character} with ${inside} bytes inside`);
      equals(whole, expected, `${character} with ${inside} bytes inside, as text`);
    }
    // A body that ends in the middle of a character, at the limit or before it, was not cut there.
    for (let inside = 1; inside < size; inside += 1) for (const length of [limit, limit - 10]) {
      const bytes = Buffer.concat([Buffer.alloc(length - inside, 'a'), Buffer.from(character).subarray(0, inside)]);
      equals(bytes, bytes.toString(), `${inside} bytes of ${character} at the end`);
    }
  }
  for (const [inside, after] of [[[0xff], 'x'], [[0xc3], 'x'], [[0xc0], '\x80'], [[0xe2, 0x82], 'x'], [[0xf0, 0x9f, 0x98], 'x'], [[0xed, 0xa0], '\x80'], [[0x80], '\x80'], [[0x80, 0x80, 0x80], '\x80'], [[0xf5, 0x80], '\x80\x80']]) {
    const kept = Buffer.concat([Buffer.alloc(limit - inside.length, 'a'), Buffer.from(inside)]);
    equals(Buffer.concat([kept, Buffer.from(after, 'latin1')]), kept.toString(), inside.join());
  }
  assert.equal(evaluator(true, bodyRule('Any', ''), { requestBodyInspectLimitInKB: 0 })({ body: 'é' }).action, 'Block');
  equals('', '', 'an empty body');
});

test('every transform reads what it can of a body that is cut, and never falls back to the raw text', () => {
  const limit = 128 * 1024, attack = '%3Cscript%3E';
  const verdict = (body, transforms, value = '<script>', limits = true) => {
    const [custom] = bodyRule('Contains', value);
    custom.matchConditions[0].transforms = transforms;
    return evaluator(limits, [custom])({ body }).action;
  };
  // Each tail crosses the end of the inspected part, at each of its characters.
  for (const [transforms, start, tail, value] of [
    [['UrlDecode'], attack, '%20', '<script>'], [['UrlDecode'], attack, '%C3%A9', '<script>'], [['UrlDecode'], attack, '%F0%9F%98%80', '<script>'], [['UrlDecode'], attack, '😀', '<script>'],
    [['UrlDecode', 'Lowercase'], '%3CSCRIPT%3E', '%20', '<script>'], [['Lowercase'], 'ATTACK', 'É', 'attack'], [['Uppercase'], 'attack', 'ß', 'ATTACK'], [['Trim'], ' attack', ' \u3000', 'attack'],
    [['RemoveNulls'], 'at\0tack', '\0\0', 'attack'], [['HtmlEntityDecode'], '&lt;script&gt;', '&quot;', '<script>'], [['UrlEncode'], 'attack', '%20', 'attack']]) {
    for (let cut = 0; cut <= Buffer.byteLength(tail); cut += 1) for (const limits of [false, true]) {
      const body = `${start}${'a'.repeat(limit - Buffer.byteLength(start) - cut)}${tail}end`;
      assert.equal(verdict(body, transforms, value, limits), 'Block', `${transforms} with ${cut} bytes of ${JSON.stringify(tail)}`);
    }
  }
  // What is no escape of a character stays, and the rest is still decoded.
  for (const [body, decoded] of [['%zz%3C', '%zz<'], ['%3C%', '<%'], ['%3C%4', '<%4'], ['%C3%3C', '%C3<'], ['%C0%BC%3C', '%C0%BC<'], ['%ED%A0%80%3C', '%ED%A0%80<'],
    ['%E2%82%3C', '%E2%82<'], ['%F5%80%80%80%3C', '%F5%80%80%80<'], ['%253C', '%3C'], ['%c3%a9+', 'é+'], ['%E2%82%AC%F0%9F%98%80', '€😀']]) {
    const [custom] = bodyRule('Equals', decoded);
    custom.matchConditions[0].transforms = ['UrlDecode'];
    assert.equal(evaluator(true, [custom])({ body }).action, 'Block', body);
  }
  const characters = [];
  for (let code = 0; code < 0x110000; code += code < 0x3000 ? 1 : 251) if (code < 0xd800 || code >= 0xe000) characters.push(String.fromCodePoint(code));
  for (let from = 0; from < characters.length; from += 1000) {
    const text = characters.slice(from, from + 1000).join(''), [custom] = bodyRule('Equals', text);
    custom.matchConditions[0].transforms = ['UrlDecode'];
    assert.equal(evaluator(true, [custom])({ body: [...Buffer.from(text)].map(byte => `%${byte.toString(16).padStart(2, '0')}`).join('') }).action, 'Block', from);
  }
});

// No end of new sets of states for a pattern with a long counted repeat.
const irregular = Array.from({ length: 100_000 }, (_, index) => 'ab '[(Math.imul(index, index + 7919) >>> 5) % 3]).join('');
const ordinary = ['(?:union\\s+select|select\\s+.*\\s+from|insert\\s+into|drop\\s+table)', '<script[^>]*>', '\\b(select|union|insert|update|delete|drop)\\b.+\\b(from|into|table|where)\\b',
  '(?:\\bor\\b|\\band\\b)\\s+[\\w\'"]+\\s*=\\s*[\\w\'"]+', '^.*(sqlmap|nikto|nmap).*$'];

test('ordinary patterns on a full body use a small part of the steps, and the steps are the same each time', t => {
  const body = JSON.stringify(Array.from({ length: 2000 }, (_, id) => ({ id, name: `Item ${id}`, description: `A perfectly ordinary product description for item number ${id}`, price: id * 1.25 }))).slice(0, 128 * 1024);
  const steps = (pattern, text) => { let used = 0; linearRegexTest(pattern, text, taken => { used += taken; }); return used; };
  for (const pattern of ordinary) {
    const used = steps(pattern, body);
    assert.ok(used < 60_000, `${pattern}: ${used}`);
    assert.equal(steps(pattern, body), used);
  }
  // 100 rules with five patterns each, where five patterns once were too many.
  const rules = Array.from({ length: 100 }, (_, index) => ({ name: `r${index}`, priority: index + 1, ruleType: 'MatchRule', action: 'Block',
    matchConditions: [{ matchVariables: [{ variableName: 'RequestBody' }], operator: 'Regex', matchValues: ordinary, transforms: ['UrlDecode', 'Lowercase'] }] }));
  const evaluate = evaluator(true, rules.slice(0, 1)), times = Array.from({ length: 12 }, () => {
    const started = performance.now();
    assert.equal(evaluate({ body }).reason, 'NoRuleMatch');
    return performance.now() - started;
  });
  t.diagnostic(`five patterns on 128 KB: median ${times.sort((left, right) => left - right)[6].toFixed(1)} ms`);
  assert.equal(evaluator(true, rules)({ body }).reason, 'NoRuleMatch');
  assert.equal(evaluator(true, rules)({ body: `${body.slice(0, -40)} UNION%20SELECT ` }).action, 'Block');

  const worst = 'a.{0,2000}c', text = irregular;
  for (let round = 0; round < 3; round += 1) assert.equal(evaluator(true, bodyRule('Regex', worst))({ body: text }).errorCode, incomplete);
  let used = 0;
  linearRegexTest(worst, text.slice(0, 3000), taken => { used += taken; });
  assert.equal(linearRegexTest(worst, text.slice(0, 3000), stepBudget(used)), false);
  assert.throws(() => linearRegexTest(worst, text.slice(0, 3000), stepBudget(used - 1)), StepLimitError);
});

test('the names Front Door gives headers and cookies match like those of Application Gateway', () => {
  const headers = { 'User-Agent': 'sqlmap/1', cookie: 'a=1; Session=evil' };
  for (const [variables, selector, value] of [[['RequestHeader', 'RequestHeaders'], 'user-agent', 'sqlmap'], [['Cookies', 'RequestCookies'], 'session', 'evil']]) for (const matchVariable of variables) {
    const waf = createWafEvaluator();
    waf.registerPolicy({ policyName: 'p', policyType: 'frontdoor', properties: { policySettings: { mode: 'Prevention' }, customRules: { rules: [{ name: 'r', priority: 1, ruleType: 'MatchRule', action: 'Block',
      matchConditions: [{ matchVariable, selector, operator: 'Contains', matchValue: [value] }] }] } } });
    assert.equal(waf.evaluate({ policyName: 'p', request: { headers } }).action, 'Block', matchVariable);
    assert.equal(waf.evaluate({ policyName: 'p', request: { headers: {} } }).action, 'Allow', matchVariable);
  }
});

test('a request that only a Log rule matches is let through, for both kinds of policy and in both modes', () => {
  for (const policyType of ['frontdoor', 'application-gateway']) for (const mode of ['Prevention', 'Detection']) {
    const rules = [{ name: 'log', priority: 1, ruleType: 'MatchRule', action: 'Log', matchConditions: policyType === 'frontdoor'
      ? [{ matchVariable: 'QueryString', operator: 'Contains', matchValue: ['x'] }]
      : [{ matchVariables: [{ variableName: 'QueryString' }], operator: 'Contains', matchValues: ['x'] }] }];
    const waf = createWafEvaluator();
    waf.registerPolicy({ policyName: 'p', policyType, properties: { policySettings: { mode }, customRules: policyType === 'frontdoor' ? { rules } : rules } });
    const verdict = waf.evaluate({ policyName: 'p', request: { queryString: '?x' } });
    assert.deepEqual([verdict.action, verdict.statusCode, verdict.matchedRules.map(rule => rule.name)], ['Allow', undefined, ['log']], `${policyType} ${mode}`);
    assert.equal(waf.evaluate({ policyName: 'p', request: { queryString: '?y' } }).reason, 'NoRuleMatch');
  }
});

test('the first rule that decides ends the evaluation, and a rule that only logs does not', () => {
  const custom = (name, priority, action, operator, value) => ({ ...bodyRule(operator, value)[0], name, priority, action });
  const slow = custom('slow', 20, 'Block', 'Regex', 'a.{0,2000}c'), body = irregular;
  for (const limits of [false, true]) {
    const allowed = evaluator(limits, [slow, custom('first', 10, 'Allow', 'Contains', 'ab')])({ body });
    assert.deepEqual([allowed.action, allowed.reason, allowed.matchedRules.map(rule => rule.name)], ['Allow', 'CustomRuleAllow', ['first']]);
    assert.equal(evaluator(limits, [slow, custom('first', 10, 'Block', 'Contains', 'ab')])({ body }).action, 'Block');
    const logged = evaluator(limits, [custom('log', 1, 'Log', 'Contains', 'ab'), custom('block', 2, 'Block', 'Contains', 'ab'), custom('allow', 3, 'Allow', 'Contains', 'ab')]);
    assert.deepEqual([logged({ body }).action, logged({ body }).matchedRules.map(rule => rule.name)], ['Block', ['log', 'block']]);
    assert.equal(evaluator(limits, [custom('log', 1, 'Log', 'Contains', 'ab')])({ body }).reason, 'CustomRuleLog');
  }
  assert.equal(evaluator(true, [slow, custom('last', 30, 'Allow', 'Contains', 'ab')])({ body }).errorCode, incomplete);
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
      assert.equal(linearRegexTest(pattern, text, undefined, trigramsOf(text)), native.test(text), `${JSON.stringify(pattern)} on ${JSON.stringify(text)}, with trigrams`);
      compared += 1;
    }
  }
  assert.ok(compared > 5000);
  assert.throws(() => linearRegexTest('(', ''), SyntaxError);
  for (const pattern of ['(a)\\1', '(?<=a)b', '(?!a)b', 'a{5000}', 'a'.repeat(2049)]) assert.throws(() => linearRegexTest(pattern, 'aa'), PatternRefusedError, pattern.slice(0, 20));
  assert.equal(linearRegexTest('a'.repeat(2048), 'a'.repeat(2048)), true);
  // Patterns with literal texts, which the trigrams of a text may rule out.
  const words = ['union', 'UNI', 'sel', 'select', 'on', 'ın', 'ſel', '\u212aey', 'key', ' ', '\\s', '\\b', '(?:uni|sel)on', '(sel)?', '(key)+', '(?:key){2}', '(union|k)', '[u]ni', '.', '|'];
  const pieces = ['union', 'UNION', 'sel', 'SELect', 'key', '\u212aey', 'ſel', 'on', ' ', 'uni', 'x'];
  let ruled = 0;
  for (let round = 0; round < 6000; round += 1) {
    const pattern = Array.from({ length: 1 + next(4) }, () => pick(words)).join(''), text = Array.from({ length: next(6) }, () => pick(pieces)).join('');
    const expected = new RegExp(pattern, 'i').test(text);
    let used = 0, whole = 0;
    assert.equal(linearRegexTest(pattern, text, steps => { used += steps; }, trigramsOf(text)), expected, `${JSON.stringify(pattern)} on ${JSON.stringify(text)}`);
    linearRegexTest(pattern, text, steps => { whole += steps; });
    if (used < whole) ruled += 1;
  }
  assert.ok(ruled > 500, `${ruled} decided by trigrams`);
  // Enough different sets of states that the kept ones are dropped on the way.
  const random = Array.from({ length: 12_000 }, () => pick(['a', 'b', ' '])).join('');
  for (const pattern of ['a[ab ]{200}c', 'a[ab ]{200}\\bb$', 'b[ab ]{150}a a$']) {
    for (const end of ['', 'c', ' b', 'a a']) assert.equal(linearRegexTest(pattern, random + end), new RegExp(pattern, 'i').test(random + end), pattern + end);
  }
  assert.equal(linearRegexTest('a{4990}', 'a'.repeat(4990)), true);
});

test('the matcher refuses as a syntax error exactly what the engine of Node does', () => {
  const engine = pattern => { try { return new RegExp(pattern, 'i'); } catch { return null; } };
  const verdict = pattern => {
    try { linearRegexTest(pattern, ''); return 'runs'; } catch (error) {
      if (error instanceof PatternRefusedError) return 'refused';
      assert.ok(error instanceof SyntaxError, `${JSON.stringify(pattern)}: ${error.stack}`);
      return 'syntax';
    }
  };
  const texts = ['', 'a', 'b', 'ab', 'aab', '-', '{', '}', ']', 'a{', 'a{2', 'a{,2}', '{,2}', 'a]', '\\', '(', 'a-b', 'z', '2', ',', '<', '\n'];
  const compare = pattern => {
    const native = engine(pattern), result = verdict(pattern), shown = JSON.stringify(pattern);
    if (!native) assert.notEqual(result, 'runs', shown);
    else assert.notEqual(result, 'syntax', shown);
    if (result === 'runs') for (const text of texts) assert.equal(linearRegexTest(pattern, text), native.test(text), `${shown} on ${JSON.stringify(text)}`);
    return result;
  };
  for (const pattern of ['(', ')', '(a', 'a)', '(a))', '(a|', '(?:a', '[', '[a', '[^', '[a-', '[a-z', '[z-a]', '[\\n-\\t]', '[a\\', '[a\\]', '*a', '+', '?', 'a**', 'a*{2}', 'a{2}{3}', 'a{2}*', 'a??*', 'a+?*', '{2}',
    '{2,1}', 'a{2,1}', '{2,}', 'a|*', '(*', '(a|+)', '^*', '$+', '\\b?', '\\B{2}', '^{0}', 'a\\', '\\', '(?<>a)', '(?<1>a)', '(?<n', '(?<n a>b)', '(?<n-a>b)']) {
    assert.equal(engine(pattern), null, pattern);
    assert.notEqual(compare(pattern), 'runs', pattern);
    assert.match(linearRegexProblem(pattern), /^(?:Invalid regular expression: |The pattern uses )/, pattern);
  }
  for (const pattern of ['', '|', '()', '(|)', '()*', '(?:)+', '{', '}', ']', 'a{', 'a{}', '{a}', 'a{,2}', '{,2}', 'a{2', 'a{2,', 'a{2,b}', 'a{2}{', 'a{ 2}', 'x{2}}', '[-a]', '[a-]', '[a-a]', '[\\w-a]', '[a-\\d]', '[--a]', '[a-b-z]',
    '[{]', '(^)*', '(\\b)?', '(?<n>a)', '(?<$_é1>a)', '(?<\u{20bb7}>a)', '(){99999999999,88888888888}', 'a{0}', '(?:a|){3}b']) {
    assert.ok(engine(pattern), pattern);
    assert.equal(compare(pattern), 'runs', pattern);
  }
  for (const pattern of ['(?<n>a)|(?<n>b)', '(?<n>a)(?<n>b)', '(?<\\u0061>a)']) assert.equal(verdict(pattern), 'refused', pattern);
  let seed = 11;
  const next = count => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % count; };
  const parts = ['a', 'b', 'z', '-', '^', '$', '.', '|', ',', '1', '2', '{', '}', '[', ']', '[^', '(', ')', '(?:', '(?<n>', '(?<', '>', '*', '+', '?', '\\', '\\b', '\\B', '\\w', '\\n', '\\]', '{2}', '{2,1}', '{1,2}', '{1,}', '{,2}', '[z-a]', '[a-z]', ':'];
  const seen = { runs: 0, refused: 0, syntax: 0 };
  for (let round = 0; round < 15_000; round += 1) seen[compare(Array.from({ length: 1 + next(8) }, () => parts[next(parts.length)]).join(''))] += 1;
  assert.ok(seen.runs > 1500 && seen.syntax > 1500, JSON.stringify(seen));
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
