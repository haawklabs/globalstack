import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activityRequests, verifyActivityPage } from '../../../apps/emulator/grader.mjs';
import { evaluationLimits, rememberingLookup, templateLimits, templateValueSize, textBytes, withTemplateMeter } from '../../azure-control-plane/src/arm-expression-meter.mjs';
import { textIndexOf, textReplace, textSplit } from '../../azure-control-plane/src/arm-text-search.mjs';
import { evaluateArmExpression, evaluateArmValue, expandDeploymentTemplate, formatArmDateTime } from '../../azure-control-plane/src/server-support.mjs';
import { answerWithin, group, nested, networkGroup, start, template, times } from './arm-limits-fixture.mjs';
import { createReplayTransport } from './arm-replay-transport.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';

const previewDepth = depth => depth ? [nested(`n${depth}`, { resources: previewDepth(depth - 1) })] : [networkGroup('inner')];
for (const [name, resources, bound, message] of [
  ['resource count', count => Array.from({ length: count }, (_, i) => networkGroup(`nsg${i}`)), 800,
    "The number of template resources limit exceeded. Limit: '800'."],
  ['nesting depth', previewDepth, 5, "The nested deployment depth limit exceeded. Limit: '5'."],
]) {
  test(`what-if enforces the ${name} limit before polling`, async () => {
    const store = new ResourceStore();
    store.putResourceGroup(group.split('/')[2], 'limits', { location: 'eastus' });
    const arm = createReplayTransport({ store });
    const path = group + '/providers/Microsoft.Resources/deployments/check';
    const sentinel = 'confidential-limit-input';
    const preview = count => arm('POST', path + '/whatIf?api-version=2022-09-01', { properties: {
      mode: 'Incremental', whatIfSettings: { resultFormat: 'ResourceIdOnly' },
      template: template({ resources: resources(count), parameters: { confidential: { type: 'secureString' } } }),
      parameters: { confidential: { value: sentinel } },
    } });
    const accepted = await preview(bound);
    assert.equal(accepted.status, 202);
    const operation = new URL(accepted.headers.location);
    const result = await arm('GET', operation.pathname + operation.search);
    assert.equal(result.body.status, 'Succeeded');
    assert.equal(result.body.properties.changes.length, name === 'resource count' ? bound : 1);

    const refused = await preview(bound + 1);
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.body.error, { code: 'InvalidTemplate', message });
    assert.equal(refused.headers.location, undefined);
    assert.equal(refused.headers['azure-asyncoperation'], undefined);
    assert.ok(!JSON.stringify(refused).includes(sentinel));
    assert.equal(store.resources.size, 0);
    assert.equal(store.deployments.size, 0);
  });
}

test('cluster references reuse the filtered properties for one lookup', () => {
  const cluster = { type: 'Microsoft.ContainerService/managedClusters', properties: { servicePrincipalProfile: { secret: 'private' } } };
  const context = { __resourceLookup: rememberingLookup(() => cluster) };
  const read = () => evaluateArmExpression("reference('orders', '2024-02-01')", context);
  const properties = read();
  assert.deepEqual(properties.servicePrincipalProfile, {});
  assert.strictEqual(read(), properties);
  assert.equal(cluster.properties.servicePrincipalProfile.secret, 'private');
});

/** Variables v0 to v`count`, each made from the one before it. */
const chain = (first, count, next) => ({ v0: first, ...times(count, i => [`v${i + 1}`, `[${next(`variables('v${i}')`)}]`]) });
const textOutput = expression => ({ value: { type: 'string', value: `[${expression}]` } });

// Before the limits each of these ended the process or, where marked, kept it busy for more than 40 seconds.
const hostile = {
  'string doubling with concat': { variables: chain('xxxxxxxxxxxxxxxx', 24, v => `concat(${v}, ${v})`), outputs: textOutput("variables('v24')") },
  'array doubling with concat': { variables: chain('[range(0,10000)]', 12, v => `concat(${v}, ${v})`) },
  'string doubling with format': { variables: chain('xxxxxxxxxxxxxxxx', 24, v => `format('{0}{0}', ${v})`), outputs: textOutput("variables('v24')") },
  'string growth with replace': { variables: chain('xxxxxxxxxxxxxxxx', 12, v => `replace(${v}, 'x', 'xxxx')`), outputs: textOutput("variables('v12')") },
  'one padLeft': { variables: { a: "[toUpper(padLeft('a',250000000))]" }, outputs: textOutput("string(variables('a'))") },
  'shared arrays': { variables: chain('x', 25, v => `createArray(${v},${v})`) },
  'loops of loops, busy': { variables: { copy: [{ name: 'a', count: 800, input: { copy: [{ name: 'b', count: 800, input: { copy: [{ name: 'c', count: 800, input: "[length('a')]" }] } }] } }] } },
  'objects with an integer name': { variables: times(4, i => [`v${i}`, "[map(range(0,10000),lambda('x',createObject('1020',0)))]"]) },
  'long names of resources that are not deployed': { variables: { big: "[concat(padLeft('',1000000,'a'),'中')]" },
    resources: [{ type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01', name: "[concat(variables('big'),copyIndex())]", condition: false, copy: { name: 'c', count: 29 } }] },
  'replacing every character, busy': { variables: { a: "[padLeft('',4000000,'a')]", b: "[length(map(range(0,170),lambda('x',length(replace(variables('a'),'a','')))))]" } },
  'listing the names of a large object, busy': { variables: { o: times(80000, i => [`k${i}`, 0]), b: "[length(map(range(0,10000),lambda('x',empty(variables('o')))))]" } },
  'a long resource name, busy': { variables: { a: "[resourceId(padLeft('',4000000,'.'),'a')]" } },
};
const limitMessage = /Limit: '\d+'|Unsupported ARM resource ID arguments/;

test('templates that ended the process are refused, store nothing and leave the grader answering', async t => {
  const { arm, grader, deploymentPath, deploy } = await start(t);
  const before = (await grader('resources')).value.length;
  let refused = 0;
  for (const [name, sections] of Object.entries(hostile)) {
    for (const action of [undefined, 'validate']) {
      const answer = await deploy(`hostile${refused}`, { ...sections, resources: [networkGroup('never'), ...sections.resources ?? []] }, action);
      const what = `${name} ${action ?? 'deployment'}`;
      // The validator reports this one, which is no limit, in its own way.
      if (!(action && name.startsWith('a long resource name'))) {
        assert.equal(answer.status, 400, what);
        assert.equal(answer.body.error.code, 'InvalidTemplate', what);
        assert.match(answer.body.error.message, limitMessage, what);
      }
      assert.ok(answer.ms < answerWithin, `${what} took ${answer.ms} ms`);
      assert.equal((await arm('GET', deploymentPath(`hostile${refused}`))).status, 404, what);
      refused += 1;
    }
  }
  assert.equal((await grader('resources')).value.length, before);
  const page = await grader('activity');
  assert.ok(verifyActivityPage(page));
  const completions = activityRequests(page.entries).requests.filter(request => request.method !== 'GET' && /\/hostile\d+/.test(request.path));
  assert.equal(completions.length, refused);
  assert.ok(completions.every(request => request.status >= 400 && request.status < 502 && !request.handlerFailed));
});

test('a union of large arrays is linear and keeps the first of equal items', async t => {
  const { deploy } = await start(t);
  const answer = await deploy('union', { variables: { a: '[range(0,3000)]' }, outputs: {
    count: { type: 'int', value: "[length(union(variables('a'), variables('a'), createArray(createObject('k',1), createObject('k',1))))]" } } });
  assert.equal(answer.status, 201);
  assert.equal(answer.body.properties.outputs.count.value, 3001);
  assert.deepEqual(evaluateArmExpression("union(createArray(2,1,'1',2), createArray(3,1))", {}), [2, 1, '1', 3]);
  assert.deepEqual(evaluateArmExpression("intersection(createArray(2,1,2,'1'), createArray(1,2), createArray(2))", {}), [2, 2]);
});

test('what-if, a subscription deployment and a template sent as text have the same limits', async t => {
  const { arm, deploy, deploymentPath } = await start(t);
  const sections = hostile['one padLeft'];
  const preview = await deploy('preview', { ...sections, resources: [networkGroup('never')] }, 'whatIf');
  assert.equal(preview.status, 400);
  assert.equal(preview.body.error.code, 'InvalidTemplate');
  assert.match(preview.body.error.message, /Limit: '4194304' bytes/);
  assert.equal(preview.headers.location, undefined);
  const subscription = `${group.split('/resourceGroups/')[0]}/providers/Microsoft.Resources/deployments/wide`;
  const text = JSON.stringify(template(sections));
  for (const [method, path, body] of [['PUT', subscription, { location: 'eastus', properties: { mode: 'Incremental', template: template(sections) } }],
    ['POST', `${subscription}/validate`, { location: 'eastus', properties: { mode: 'Incremental', template: template(sections) } }],
    ['PUT', deploymentPath('text'), { properties: { mode: 'Incremental', template: text } }]]) {
    const answer = await arm(method, path, body);
    assert.equal(answer.status, 400, path);
    assert.match(answer.body.error.message, limitMessage, path);
  }
});

const bytes = templateLimits.outputBytes, content = bytes - 2;
const text = (length, char = 'a') => char.repeat(length);
const metered = run => withTemplateMeter(run, true);
const evaluate = (expression, parameters = {}) => metered(() => evaluateArmExpression(expression, parameters));
const tooLarge = error => error.code === 'InvalidTemplate' && error.status === 400 && /exceeds the size limit\. Limit: '(?:4194304' bytes|250000' values)/.test(error.message);
const ranges = count => Array(count).fill("parameters('r')").join(',');
const range = Array.from({ length: 10000 }, (_, i) => i);
const invalidUtf8 = count => Buffer.alloc(count, 0xff).toString('base64');
// For each function that can make more than it is given: an expression, parameters just under the limit, and just over.
const allocating = {
  concat: ["concat(parameters('a'),parameters('a'),parameters('b'))", { a: text(content / 2 - 1), b: 'xx' }, { a: text(content / 2 - 1), b: 'xxx' }],
  'concat of arrays': [n => `concat(${ranges(n)})`, 24, 25],
  padLeft: ["padLeft('a',parameters('n'))", { n: content }, { n: content + 1 }],
  'padLeft of a wide character': ["padLeft('',parameters('n'),'€')", { n: Math.floor(content / 3) }, { n: Math.floor(content / 3) + 1 }],
  format: ["format('{0}{0}',parameters('a'))", { a: text(content / 2) }, { a: text(content / 2 + 1) }],
  'format with a width': [n => `format('{0,${n}}','a')`, content, content + 1],
  replace: ["replace(parameters('a'),'a','aaaa')", { a: text(Math.floor(content / 4)) }, { a: text(Math.floor(content / 4) + 1) }],
  'replace of nothing': ["replace(parameters('a'),'','bbb')", { a: text(Math.floor(content / 4)) }, { a: text(Math.floor(content / 4) + 2) }],
  join: ["join(createArray(parameters('a'),parameters('a')),',')", { a: text(content / 2 - 3) }, { a: text(content / 2) }],
  createArray: [n => `createArray(${ranges(n)})`, 24, 25],
  createObject: [n => `createObject(${Array.from({ length: n }, (_, i) => `'k${i}',parameters('r')`).join(',')})`, 24, 25],
  array: ["array(parameters('a'))", { a: text(content - 2) }, { a: text(content - 1) }],
  union: [n => `union(${Array.from({ length: n }, (_, i) => `range(${i * 10000},10000)`).join(',')})`, 24, 25],
  'union of objects': ["union(createObject('a',parameters('a')),createObject('b',parameters('a')))", { a: text(content / 2 - 20) }, { a: text(content / 2) }],
  string: ["string(createArray(parameters('a')))", { a: text(content - 6) }, { a: text(content - 5) }],
  'string of quotes': ["string(createArray(parameters('a')))", { a: text(Math.floor(content / 4) - 2, '"') }, { a: text(Math.floor(content / 4), '"') }],
  json: ["json(parameters('a'))", { a: `[${text(249998, '0,')}0]` }, { a: `[${text(249999, '0,')}0]` }],
  split: ["split(parameters('a'),',')", { a: text(249998, ',') }, { a: text(249999, ',') }],
  base64: ["base64(parameters('a'))", { a: text(Math.floor(content / 4) * 3) }, { a: text(Math.floor(content / 4) * 3 + 1) }],
  base64ToString: ["base64ToString(parameters('a'))", { a: invalidUtf8(Math.floor(content / 3)) }, { a: invalidUtf8(Math.floor(content / 3) + 1) }],
  'uri with encoded characters': ["uri('http://h/',concat('b',parameters('a'),'b'))", { a: text(Math.floor((content - 11) / 3), ' ') }, { a: text(Math.floor((content - 11) / 3) + 1, ' ') }],
  uri: ["uri('http://h/',parameters('a'))", { a: text(content - 9) }, { a: text(content - 8) }],
  toLower: ["toLower(parameters('a'))", { a: text(Math.floor(content / 3), 'İ') }, { a: text(Math.floor(content / 3) + 1, 'İ') }],
  toUpper: ["toUpper(parameters('a'))", { a: text(Math.floor(content / 6), 'ΐ') }, { a: text(Math.floor(content / 6) + 1, 'ΐ') }],
  map: ["map(range(0,parameters('n')),lambda('x',parameters('row')))", { n: 2499, row: range.slice(0, 99) }, { n: 2500, row: range.slice(0, 99) }],
  toObject: ["toObject(range(0,parameters('n')),lambda('x',string(lambdaVariables('x'))),lambda('x',parameters('row')))", { n: 2499, row: range.slice(0, 99) }, { n: 2500, row: range.slice(0, 99) }],
  items: ["items(parameters('o'))", { o: times(83333, i => [`k${i}`, 0]) }, { o: times(83334, i => [`k${i}`, 0]) }],
  resourceId: ["resourceId('s','g','a.b/c',parameters('a'))", { a: text(content - 50) }, { a: text(content) }],
  extensionResourceId: ["extensionResourceId(parameters('a'),'a.b/c','d')", { a: text(content - 20) }, { a: text(content) }],
};

test('every allocating function works just under the output limit and is refused just over it', () => {
  for (const [name, [expression, under, over]] of Object.entries(allocating)) {
    const run = value => typeof expression === 'function' ? evaluate(expression(value), { r: range }) : evaluate(expression, value);
    assert.doesNotThrow(() => run(under), name);
    assert.throws(() => run(over), tooLarge, name);
  }
  const loop = count => metered(() => evaluateArmValue({ copy: [{ name: 'a', count: 800, input: "[parameters('row')]" }] }, { row: range.slice(0, count) }));
  assert.equal(loop(311).a.length, 800);
  assert.throws(() => loop(312), tooLarge, 'copy');
});

test('only the size of the result decides, not that of the arguments or an estimate', () => {
  const large = text(3000000), list = ["variables('a')", "variables('a')", "variables('a')"].join(',');
  const expand = (variables, value) => metered(() => expandDeploymentTemplate({ template: template({ variables, outputs: { o: { type: 'string', value } } }), subscriptionId: 's', resourceGroupName: 'g' }).outputs.o.value);
  assert.equal(expand({ a: ["[padLeft('x', 1500000)]"] }, `[string(length(union(${list})))]`), '1');
  assert.equal(expand({}, "[string(contains(padLeft('x', 200000, 'a'), padLeft('b', 100000, 'b')))]"), 'false');
  assert.equal(expand({}, "[uri('https://example.org/', padLeft('x', 1500000, 'a'))]").length, 1500020);
  const a = "parameters('a')", o = "parameters('o')", l = "parameters('l')";
  const cases = {
    [`length(string(union(${o},${o},${o})))`]: 3000008, [`length(string(createObject('k',${a},'k',${a})))`]: 3000008,
    [`length(guid(${a},${a}))`]: 36, [`length(uniqueString(${a},${a}))`]: 13,
    [`length(intersection(${l},${l}))`]: 1, [`length(string(toObject(range(0,5),lambda('i','k'),lambda('i',${a}))))`]: 3000008,
    [`length(join(${l},''))`]: 3000000, [`length(format(concat(${Array(9).fill("parameters('f')").join(',')}),'x'))`]: 900000,
    [`length(replace(${a},'a',''))`]: 0,
  };
  for (const [expression, expected] of Object.entries(cases)) {
    assert.equal(evaluate(expression, { a: large, o: { k: large }, l: [large], f: text(100000, '{0}') }), expected, expression);
  }
  assert.equal(formatArmDateTime(new Date(0), text(1000000, 'x')).length, 1000000);
  // A list of 128 levels can still be joined to another one.
  let deep = 1;
  for (let i = 0; i < templateLimits.valueDepth; i += 1) deep = [deep];
  assert.equal(evaluate("length(concat(parameters('d'),parameters('d')))", { d: deep }), 2);
});

test('a search finds what the engine finds, in linear time', () => {
  let seed = 7;
  const random = limit => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % limit; };
  const word = length => Array.from({ length }, () => 'ab'[random(8) ? 0 : 1]).join('');
  metered(() => {
    for (let i = 0; i < 60; i += 1) {
      const needle = word(17 + random(6)), body = (word(random(30)) + (random(3) ? needle : '')).repeat(8000).concat(word(20)).slice(0, 260000).padEnd(260000, word(9));
      assert.equal(textIndexOf(body, needle), body.indexOf(needle));
      assert.equal(textIndexOf(body, needle, true), body.lastIndexOf(needle));
    }
  });
  for (let i = 0; i < 20; i += 1) metered(() => {
    const needle = word(17 + random(6)), body = (word(random(30)) + needle).repeat(8000).slice(0, 260000);
    assert.deepEqual(textSplit(body, needle), body.split(needle));
    assert.equal(textReplace(body, needle, 'xyz'), body.replaceAll(needle, 'xyz'));
  });
  // These took the engine 9 to 44 seconds.
  const started = performance.now(), body = text(400000), needle = `aab${text(99997)}`;
  for (const search of [`contains(${"parameters('a'),parameters('b')"})`, "indexOf(parameters('a'),parameters('b'))", "lastIndexOf(parameters('a'),parameters('b'))",
    "length(split(parameters('a'),parameters('b')))", "length(replace(parameters('a'),parameters('b'),'c'))"]) evaluate(search, { a: body, b: needle });
  assert.ok(performance.now() - started < 5000);
});

test('a split or replacement past a limit is refused and never cut off', async t => {
  const tooMuch = /too much intermediate data/;
  // 250,002 parts on the way are more than a result may hold, but they fit the work budget, so the one part left is the answer.
  const { deploy } = await start(t);
  const answer = await deploy('split', { outputs: { o: { type: 'array', value: "[split(padLeft('x', 250002, ','), createArray(',', ''))]" } } });
  assert.equal(answer.status, 201);
  assert.deepEqual(answer.body.properties.outputs.o.value, ['x']);
  assert.throws(() => evaluate("split(parameters('a'), createArray(',', ''))", { a: `${text(3000000, ',')}x` }), tooMuch);
  // The same for a long delimiter and a long search text, with little of the budget left.
  const delimiter = text(17, ';'), body = `${delimiter.repeat(200000)}x`;
  for (const run of [() => textSplit(body, delimiter), () => textReplace(body, delimiter, '')]) {
    assert.doesNotThrow(() => metered(run));
    assert.throws(() => metered(() => {
      for (const length of [4000000, 4000000, 4000000, 4000000, 4000000, 4000000, 4000000, 3000000]) evaluateArmExpression(`length(padLeft('', ${length}))`, {});
      return run();
    }), tooMuch);
  }
  assert.equal(evaluate("length(replace(parameters('a'), '', 'b'))", { a: text(content / 2) }), content - 1);
});

test('the size of a value is that of its JSON, with shared parts counted each time', () => {
  const samples = ['', 'plain', 'quote " back \\ slash', '\u0000\n\t\u001f\u007f', 'é€', '😀 astral 😀', '\ud800 lone', 'lone \udc00\ud800', 0, -1.5, 1e21, Number.NaN, true, false, null, [], {}, [[]], [[1, [2, [3]]], []],
    { a: undefined, b: { c: ['€', { '"': 1 }] } }];
  for (const sample of samples) assert.equal(templateValueSize(sample).bytes, Buffer.byteLength(JSON.stringify(sample)), JSON.stringify(sample));
  assert.equal(textBytes('😀'), 4);
  const { bytes: size, values } = templateValueSize([[1, 2], [3]]);
  assert.deepEqual([size, values], [11, 6]);
  const row = Array.from({ length: 100 }, (_, i) => `item ${i}`);
  const shared = [row, row, { row }];
  assert.equal(templateValueSize(shared).bytes, Buffer.byteLength(JSON.stringify(shared)));
  assert.equal(templateValueSize(shared).values, 1 + 3 * 101 + 1);
  let doubled = 'x';
  for (let i = 0; i < 17; i += 1) doubled = [doubled, doubled];
  assert.throws(() => metered(() => templateValueSize(doubled)), tooLarge);
  let deep = 1;
  for (let i = 0; i < templateLimits.valueDepth; i += 1) deep = [deep];
  assert.equal(templateValueSize(deep).values, templateLimits.valueDepth + 1);
  assert.throws(() => templateValueSize([deep]), /nests too deeply/);
  // The depth counts through a part whose size is already known.
  const wide = Array(40).fill(0);
  let above = wide;
  for (let i = 1; i < templateLimits.valueDepth; i += 1) above = [above];
  assert.doesNotThrow(() => templateValueSize([wide, above[0]]));
  assert.throws(() => templateValueSize([wide, above]), /nests too deeply/);
});

test('intermediate values may add up to more than the result may hold', async t => {
  const { deploy, grader } = await start(t);
  // 21 MiB on the way to three numbers.
  const variables = times(7, i => [`v${i}`, `[padLeft('', 3145728, '${i}')]`]);
  const sum = "[add(length(variables('v0')), length(variables('v6')))]";
  const answer = await deploy('through', { variables, resources: [networkGroup('kept')], outputs: { sum: { type: 'int', value: sum } } });
  assert.equal(answer.status, 201);
  assert.equal(answer.body.properties.provisioningState, 'Succeeded');
  assert.equal(answer.body.properties.outputs.sum.value, 2 * 3145728);
  // The same values as a result do not fit.
  const refused = await deploy('result', { variables, outputs: times(2, i => [`o${i}`, { type: 'string', value: `[variables('v${i}')]` }]) });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error.message, /The expanded deployment template exceeds the size limit\. Limit: '4194304' bytes/);
  // Neither does more work than that.
  const work = await deploy('work', { variables: times(11, i => [`v${i}`, `[padLeft('', 3145728, '${i}')]`]) });
  assert.equal(work.status, 400);
  assert.match(work.body.error.message, /too much intermediate data\. Limit: '33554432' bytes/);
  assert.equal((await grader('resources')).value.filter(resource => /networkSecurityGroups/i.test(resource.type)).length, 1);
});

test('a long loop of cheap steps is stopped', async t => {
  const { deploy } = await start(t);
  const loop = outer => ({ variables: { copy: [{ name: 'a', count: outer, input: { copy: [{ name: 'b', count: 800, input: "[length('a')]" }] } }] } });
  assert.equal((await deploy('short', loop(20))).status, 201);
  // Each list is measured and dropped, so only the steps add up.
  const heavy = await deploy('long', { variables: times(400, i => [`v${i}`, "[length(map(range(0,10000), lambda('x', lambdaVariables('x'))))]"]) });
  assert.equal(heavy.status, 400);
  assert.match(heavy.body.error.message, /exceeds the evaluation limit\. Limit: '2000000' steps/);
  assert.ok(heavy.ms < answerWithin, `${heavy.ms} ms`);
});

test('in evaluation mode nested deployments and their copies share the limits', async t => {
  const { deploy, grader } = await start(t);
  const work = { variables: { a: "[padLeft('', 3145728, 'a')]" } };
  assert.equal((await deploy('one', { resources: [nested('w', work)] })).status, 201);
  const copied = await deploy('copied', { resources: [nested("[concat('w', copyIndex())]", work, { copy: { name: 'loop', count: 12 } })] });
  assert.equal(copied.status, 400);
  assert.match(copied.body.error.message, /too much intermediate data/);
  const result = { outputs: { o: { type: 'string', value: "[padLeft('', 2621440, 'a')]" } } };
  assert.equal((await deploy('single', { resources: [nested('r', result)] })).status, 201);
  const results = await deploy('results', { resources: [nested('r1', result), nested('r2', { resources: [nested('r3', result)] })] });
  assert.equal(results.status, 400);
  assert.match(results.body.error.message, /The expanded deployment template exceeds the size limit\. Limit: '4194304'/);
  const groups = prefix => ({ resources: [networkGroup(`[concat('${prefix}', copyIndex())]`, { copy: { name: 'loop', count: 401 } })] });
  const many = await deploy('many', { resources: [nested('m1', groups('a')), nested('m2', groups('b'))] });
  assert.equal(many.status, 400);
  assert.match(many.body.error.message, /The number of template resources limit of evaluation mode exceeded, nested templates included\. Limit: '800'/);
  assert.equal((await grader('resources')).value.filter(resource => /networkSecurityGroups/i.test(resource.type)).length, 0);
});

for (const evaluationMode of [true, false]) test(`the counts Azure documents hold for each template ${evaluationMode ? 'in evaluation mode' : 'by default'}`, async t => {
  const { deploy } = await start(t, { evaluationMode });
  const parameters = count => ({ parameters: times(count, i => [`p${i}`, { type: 'int', defaultValue: i }]) });
  const variables = count => ({ variables: times(count, i => [`v${i}`, i]) });
  const outputs = count => ({ outputs: times(count, i => [`o${i}`, { type: 'int', value: i }]) });
  const loops = count => ({ variables: { a: 1, copy: Array.from({ length: count - 1 }, (_, i) => ({ name: `v${i}`, count: 1, input: i })) } });
  for (const [name, make, limit] of [['parameters', parameters, 256], ['variables', variables, 512], ['variables', loops, 512], ['outputs', outputs, 64]]) {
    assert.equal((await deploy('counts', make(limit))).status < 300, true, name);
    const over = await deploy('counts', make(limit + 1));
    assert.equal(over.status, 400);
    assert.equal(over.body.error.message, `The number of template ${name} limit exceeded. Limit: '${limit}' and actual: '${limit + 1}'.`);
  }
  const many = await deploy('resources', { resources: [networkGroup("[concat('a', copyIndex())]", { copy: { name: 'a', count: 800 } }), networkGroup('b')] });
  assert.equal(many.status, 400);
  assert.match(many.body.error.message, /The number of template resources limit exceeded/);
  const expression = length => ({ outputs: { o: { type: 'int', value: `[length('${text(length - 10)}')]` } } });
  assert.equal((await deploy('expression', expression(24576))).status, 201);
  const long = await deploy('longer', expression(24577));
  assert.equal(long.status, 400);
  assert.equal(long.body.error.message, "The language expression length limit exceeded. Limit: '24576' and actual: '24577'.");
});

test('by default each nested template has the counts and the size of its own, as on Azure', async t => {
  const { arm, deploy } = await start(t, { evaluationMode: false });
  const groups = (prefix, count) => ({ resources: [networkGroup(`[concat('${prefix}', copyIndex())]`, { copy: { name: 'loop', count } })] });
  const two = { resources: [nested('m1', groups('a', 401)), nested('m2', groups('b', 401))] };
  assert.equal((await deploy('many', two, 'validate')).status, 200);
  assert.equal((await deploy('many', two)).status, 201);
  const stored = await arm('GET', `${group}/providers/Microsoft.Network/networkSecurityGroups`);
  assert.equal(stored.body.value.length, 802);
  const over = await deploy('over', { resources: [nested('m1', { resources: [...groups('c', 800).resources, networkGroup('d')] })] });
  assert.equal(over.status, 400);
  assert.equal(over.body.error.message, "The number of template resources limit exceeded. Limit: '800'.");
  const output = { type: 'string', value: "[padLeft('', 2621440, 'a')]" };
  const result = { outputs: { o: output } };
  assert.equal((await deploy('results', { resources: [nested('r1', result), nested('r2', { resources: [nested('r3', result)] })] })).status, 201);
  const large = await deploy('large', { resources: [nested('r1', { outputs: { o: output, p: output } })] });
  assert.equal(large.status, 400);
  assert.match(large.body.error.message, /The expanded deployment template exceeds the size limit\. Limit: '4194304' bytes/);
  const tagged = i => ({ resources: [networkGroup(`t${i}`, { tags: { a: text(2621440) } })] });
  assert.equal((await deploy('bodies', { resources: [nested('b1', tagged(1)), nested('b2', tagged(2))] })).status, 201);
  // The request as a whole still has an end.
  const repeated = await deploy('repeated', { resources: [nested("[concat('r', copyIndex())]", { outputs: { o: { type: 'string', value: text(2621440) } } }, { copy: { name: 'loop', count: 20 } })] });
  assert.equal(repeated.status, 400);
  assert.match(repeated.body.error.message, /too much intermediate data\. Limit: '33554432' bytes/);
});

test('only evaluation mode limits the number of values in a template of 4 MiB', async t => {
  const numbers = { outputs: { o: { type: 'array', value: Array(evaluationLimits.outputValues).fill(0) } } };
  assert.equal((await (await start(t, { evaluationMode: false })).deploy('values', numbers)).status, 201);
  const refused = await (await start(t)).deploy('values', numbers);
  assert.equal(refused.status, 400);
  assert.match(refused.body.error.message, /Limit: '250000' values/);
});

test('templates that ended the process are refused by default too', async t => {
  const { arm, deploy } = await start(t, { evaluationMode: false });
  for (const [name, sections] of Object.entries(hostile)) {
    const answer = await deploy('hostile', sections);
    assert.equal(answer.status, 400, name);
    assert.match(answer.body.error.message, limitMessage, name);
    assert.ok(answer.ms < answerWithin, `${name} took ${answer.ms} ms`);
  }
  assert.equal((await arm('GET', group)).status, 200);
});

test('recursion ends at a limit and not at the end of the stack', async t => {
  const { deploy } = await start(t);
  const member = value => ({ parameters: [], output: { type: 'object', value } });
  const nest = (depth, value) => depth ? [nest(depth - 1, value)] : value;
  const modules = depth => depth ? [nested(`n${depth}`, { resources: modules(depth - 1) })] : [networkGroup('inner')];
  const deepJson = "json(concat(padLeft('',128,'['),padLeft('',128,']')))";
  const cases = {
    'a function that calls itself': [{ functions: [{ namespace: 'n', members: { f: member({ a: '[n.f()]', b: '[n.f()]' }) } }], variables: { a: '[n.f()]' } }, /levels/],
    'functions that double': [{ functions: [{ namespace: 'n', members: times(41, i => [`f${i}`, member(i < 40 ? { a: `[n.f${i + 1}()]`, b: `[n.f${i + 1}()]` } : {})]) }], variables: { a: '[n.f0()]' } }, /Limit: '\d+'/],
    'a cycle of variables': [{ variables: { a: "[variables('b')]", b: "[variables('a')]" } }, /circular/],
    'a chain of variables': [{ variables: times(400, i => [`v${i}`, i < 399 ? `[createArray(variables('v${i + 1}'))]` : 1]) }, /levels deep/],
    'deep values that need each other': [{ variables: times(6, i => [`v${i}`, nest(120, i < 5 ? `[variables('v${i + 1}')]` : 1)]) }, /nests values and expressions too deeply\. Limit: '512' levels/],
    'a deep expression': [{ outputs: { o: { type: 'array', value: `[${'array('.repeat(300)}1${')'.repeat(300)}]` } } }, /levels deep/],
    'deep JSON made by the template': [{ variables: { a: "[json(concat(padLeft('',100000,'['),padLeft('',100000,']')))]" } }, /deeper than the 128 levels/],
    'a value around deep JSON': [{ variables: { a: `[createArray(${deepJson})]` } }, /A template value nests too deeply\. Limit: '128' levels/],
    'deep literal values': [{ variables: { a: nest(2000, 1) } }, /deeper than the 128 levels/, 'InvalidRequestContent'],
    'nested deployments': [{ resources: modules(6) }, /nested deployment depth limit exceeded\. Limit: '5'/],
  };
  for (const [name, [sections, message, code = 'InvalidTemplate']] of Object.entries(cases)) {
    const answer = await deploy('recursion', sections);
    assert.equal(answer.status, 400, name);
    assert.equal(answer.body.error.code, code, name);
    assert.match(answer.body.error.message, message, name);
    assert.ok(answer.ms < answerWithin, `${name} took ${answer.ms} ms`);
  }
  assert.equal((await deploy('built', { variables: { a: `[${deepJson}]` } })).status, 201);
  const beyond = await deploy('beyond', { resources: modules(6) }, 'validate');
  assert.equal(beyond.status, 400);
  assert.match(beyond.body.error.message, /nested deployment depth limit exceeded/);
  assert.equal((await deploy('deepest', { resources: modules(5) }, 'validate')).status, 200);
  assert.equal((await deploy('deepest', { resources: modules(5) })).status, 201);
});

test('a limit passed while resources are written fails the deployment and keeps what was written', async t => {
  const { arm, deploy, deploymentPath } = await start(t);
  const answer = await deploy('late', { resources: [networkGroup('source', { tags: { a: 'x' } })], outputs: textOutput(
    "padLeft(reference(resourceId('Microsoft.Network/networkSecurityGroups','source'),'2023-09-01','full').tags.a, 250000000)") });
  assert.equal(answer.status, 400);
  assert.match(answer.body.error.message, /size limit/);
  assert.equal((await arm('GET', deploymentPath('late'))).body.properties.provisioningState, 'Failed');
});

test('a large literal resource body counts like an evaluated one', async t => {
  const { deploy, grader } = await start(t, { settings: { GLOBALSTACK_STORED_RECORD_BYTES: String(64 * 1024 ** 2) } });
  const account = properties => ({ resources: [{ type: 'Microsoft.Storage/storageAccounts', apiVersion: '2023-05-01', name: 'limitsliteral', location: 'eastus',
    kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties }] });
  const distinct = count => Array.from({ length: count }, (_, i) => ({ [`k${i.toString(36)}`]: 0 }));
  // 3.5 MB without an expression, which ended the process: each object is copied several times on its way to the store.
  const refused = await deploy('literal', account({ same: Array.from({ length: 115000 }, () => ({ 1024: 0.5 })), distinct: distinct(134000) }));
  assert.equal(refused.status, 400);
  assert.match(refused.body.error.message, /too much intermediate data/);
  assert.ok((await grader('resources')).value.every(resource => !/storageAccounts/i.test(resource.type)));
  // The most of the same kind that fits.
  assert.equal((await deploy('fits', account({ distinct: distinct(124900) }))).status, 201);
  assert.ok((await grader('summary')).resources.count > 0);
});

test('a function that returns a long literal and a long format are charged for what they read', async t => {
  const { deploy } = await start(t);
  const member = { parameters: [], output: { type: 'object', value: { a: `${text(3900000, ' ')}x`, b: 1 } } };
  const calls = await deploy('calls', { functions: [{ namespace: 'n', members: { f: member } }],
    variables: { copy: [{ name: 'l', count: 50, input: { copy: [{ name: 'm', count: 800, input: '[n.f().b]' }] } }] } });
  assert.equal(calls.status, 400);
  assert.match(calls.body.error.message, /Limit: '2000000' steps/);
  assert.ok(calls.ms < answerWithin, `${calls.ms} ms`);
  // This took 57 seconds, a new number format for each item.
  const format = await deploy('format', { variables: { f: "[replace(padLeft('',300000,'a'),'a','{0:N2}')]" }, outputs: { o: { type: 'int', value: "[length(format(variables('f'),1))]" } } });
  assert.equal(format.status, 201);
  assert.equal(format.body.properties.outputs.o.value, 1200000);
  assert.ok(format.ms < answerWithin, `${format.ms} ms`);
  assert.throws(() => evaluate("uri(concat('http://',parameters('h')),'')", { h: Array.from({ length: 30000 }, (_, i) => String.fromCharCode(20000 + i)).join('') }), /steps/);
});

test('a resource that is read many times counts once for each resource that reads it', async t => {
  const { deploy } = await start(t);
  const answer = await deploy('readers', { resources: [networkGroup('source', { tags: times(50, i => [`t${i}`, text(256)]) }),
    networkGroup("[concat('a',copyIndex())]", { copy: { name: 'c', count: 700 }, tags: times(10, i => [`t${i}`, "[string(length(string(reference('source','2023-09-01','full').tags)))]"]) })] });
  assert.equal(answer.status, 201);
  assert.equal(answer.body.properties.provisioningState, 'Succeeded');
});

test('objects cost what V8 takes for their names', () => {
  assert.equal(templateValueSize({ 1020: 0 }).slots, 1546);
  assert.equal(templateValueSize({ a: 0, 1024: 0 }).slots, 18);
  assert.equal(templateValueSize({ a: 0 }).slots, 0);
});

test('a template of 800 resources deploys within the limits', async t => {
  const { deploy, grader } = await start(t);
  const rule = { name: "[format('rule{0}', copyIndex('rules'))]", properties: { protocol: 'Tcp', sourcePortRange: '*', sourceAddressPrefix: '*', destinationAddressPrefix: '*',
    destinationPortRange: "[string(add(1000, copyIndex('rules')))]", access: 'Allow', direction: 'Inbound', priority: "[add(100, copyIndex('rules'))]" } };
  const sections = { parameters: { prefix: { type: 'string', defaultValue: 'nsg' } }, variables: { copy: [{ name: 'rules', count: 12, input: rule }] },
    resources: [networkGroup("[toLower(format('{0}-{1}', parameters('prefix'), copyIndex()))]", { copy: { name: 'groups', count: 800 },
      tags: { env: 'prod', note: 'y'.repeat(200) }, properties: { securityRules: "[variables('rules')]" } })] };
  assert.equal((await deploy('honest', sections, 'validate')).status, 200);
  const answer = await deploy('honest', sections);
  assert.equal(answer.status, 201);
  assert.equal(answer.body.properties.provisioningState, 'Succeeded');
  assert.equal(answer.body.properties.outputResources.length, 800);
  const summary = await grader('summary');
  assert.ok(summary.resources.count >= 800);
});
