import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { evaluateValue, evaluateString, ExpressionError, formatDateTime } from '../../azure-data-plane/src/data-factory-expressions.mjs';
import { convertValue, CopyError } from '../../azure-data-plane/src/data-factory-formats.mjs';

const now = new Date('2026-03-04T05:06:07.890Z');
const context = {
  now: () => now,
  pipeline: { parameters: { name: 'orders', count: 3, tags: ['a', 'b'], config: { region: 'eu', nested: { depth: 2 } } }, RunId: 'run-1', Pipeline: 'p1' },
  variables: { list: ['x', 'y'], flag: true, text: 'hello' },
  activity: name => {
    if (name === 'Lookup1') return { output: { firstRow: { Id: 7, Name: 'seven' }, count: 1 }, status: 'Succeeded' };
    throw new ExpressionError(`The output of activity '${name}' can't be referenced since it is either not an ancestor to the current activity or does not exist`);
  },
  hasItem: true,
  item: { file: 'a.csv', size: 10 },
};
const run = text => evaluateString(text, context);

test('system functions read parameters, variables, activity outputs and the ForEach item', () => {
  assert.equal(run('@pipeline().parameters.name'), 'orders');
  assert.equal(run('@pipeline().parameters.count'), 3);
  assert.equal(run('@pipeline().parameters.config.nested.depth'), 2);
  assert.equal(run("@pipeline().parameters.config['region']"), 'eu');
  assert.equal(run('@pipeline().parameters.tags[1]'), 'b');
  assert.equal(run('@pipeline().RunId'), 'run-1');
  assert.deepEqual(run("@variables('list')"), ['x', 'y']);
  assert.equal(run("@activity('Lookup1').output.firstRow.Id"), 7);
  assert.equal(run("@activity('Lookup1').output.firstRow.name"), 'seven', 'property access falls back to a case-insensitive match');
  assert.equal(run('@item().file'), 'a.csv');
  assert.equal(run("@activity('Lookup1').output?.missing"), null);
});

test('string interpolation and escaping', () => {
  assert.equal(run('out/@{pipeline().parameters.name}/@{item().file}'), 'out/orders/a.csv');
  assert.equal(run('count=@{pipeline().parameters.count} flag=@{variables(\'flag\')}'), 'count=3 flag=True');
  assert.equal(run('@@literal'), '@literal');
  assert.equal(run('mail@@{x}'), 'mail@{x}');
  assert.equal(run('no expression'), 'no expression');
  assert.equal(run('@{pipeline().parameters.config}'), '{"region":"eu","nested":{"depth":2}}');
});

test('functions in the supported subset', () => {
  assert.equal(run("@concat('a', 'b', string(1))"), 'ab1');
  assert.equal(run("@equals(pipeline().parameters.name, 'orders')"), true);
  assert.equal(run("@if(equals(1, 2), 'yes', 'no')"), 'no');
  assert.equal(run('@if(true, 1, div(1, 0))'), 1, 'if evaluates only the selected branch');
  assert.equal(run("@string(variables('flag'))"), 'True');
  assert.equal(run("@int('42')"), 42);
  assert.deepEqual(run('@json(\'{"a":[1,2]}\')'), { a: [1, 2] });
  assert.equal(run("@length(variables('list'))"), 2);
  assert.equal(run("@length('abcd')"), 4);
  assert.equal(run("@contains(variables('list'), 'y')"), true);
  assert.equal(run("@contains('hello world', 'world')"), true);
  assert.equal(run("@contains(pipeline().parameters.config, 'region')"), true);
  assert.equal(run("@and(greater(3, 2), not(less(3, 2)), lessOrEquals(2, 2))"), true);
  assert.equal(run("@or(false, greaterOrEquals('b', 'a'))"), true);
  assert.equal(run("@add(1, mul(2, 3))"), 7);
  assert.equal(run('@sub(10, div(7, 2))'), 7);
  assert.equal(run("@toUpper(substring('abcdef', 1, 3))"), 'BCD');
  assert.equal(run("@replace('a-b-c', '-', '_')"), 'a_b_c');
  assert.deepEqual(run("@split('a,b', ',')"), ['a', 'b']);
  assert.equal(run("@join(createArray('a', 'b'), '|')"), 'a|b');
  assert.deepEqual(run('@range(2, 3)'), [2, 3, 4]);
  assert.equal(run("@coalesce(null, 'x')"), 'x');
  assert.equal(run("@empty('')"), true);
  assert.equal(run("@first(variables('list'))"), 'x');
  assert.equal(run("@last(variables('list'))"), 'y');
  assert.equal(run("@startsWith('Report.csv', 'report')"), true);
  assert.equal(run("@endsWith('Report.csv', '.CSV')"), true);
  assert.equal(run("@concat('it''s', ' ok')"), "it's ok");
});

test('date functions use the injected clock and .NET format strings', () => {
  assert.equal(run('@utcNow()'), '2026-03-04T05:06:07.8900000Z');
  assert.equal(run("@utcNow('yyyy-MM-dd')"), '2026-03-04');
  assert.equal(run("@formatDateTime('2026-12-31T23:59:58Z', 'yyyyMMdd HH:mm:ss')"), '20261231 23:59:58');
  assert.equal(run("@formatDateTime(utcNow(), 'yyyy/MM/dd/HH')"), '2026/03/04/05');
  assert.equal(run("@formatDateTime('2026-01-05T08:00:00Z', 'dddd MMM d, h tt')"), 'Monday Jan 5, 8 AM');
  assert.equal(run("@addDays('2026-01-31T00:00:00Z', 1, 'yyyy-MM-dd')"), '2026-02-01');
  assert.equal(run("@addHours('2026-01-31T23:00:00Z', 2)"), '2026-02-01T01:00:00.0000000Z');
  assert.equal(run("@startOfDay('2026-01-31T23:00:00Z')"), '2026-01-31T00:00:00.0000000Z');
  assert.equal(formatDateTime(now, 's'), '2026-03-04T05:06:07');
});

// CI runs in UTC, so the expressions are evaluated in a child process with another time zone.
test('timestamps without an offset are read as UTC whatever the host time zone', () => {
  const cases = [
    ["@formatDateTime('2018-03-15T12:00:00', 'yyyy-MM-ddTHH:mm:ss')", '2018-03-15T12:00:00'],
    ["@addHours('2018-03-15T12:00:00', 1)", '2018-03-15T13:00:00.0000000Z'],
    ["@startOfDay('2018-03-15T23:30:00')", '2018-03-15T00:00:00.0000000Z'],
    ["@dayOfMonth('2018-03-15T23:30:00.1234567')", 15],
    ["@formatDateTime('2018-03-15 12:00:00', 'HH')", '12'],
    ["@formatDateTime('2018-03-15', 'yyyy-MM-dd HH')", '2018-03-15 00'],
    ["@formatDateTime('2018-03-15T12:00:00+02:00', 'HH')", '10'],
    ["@formatDateTime('2018-03-15T12:00:00-05:00', 'HH')", '17'],
  ];
  const moduleUrl = new URL('../../azure-data-plane/src/data-factory-expressions.mjs', import.meta.url).href;
  const script = `import { evaluateString } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify({ offset: new Date(2018, 2, 15).getTimezoneOffset(), values: ${JSON.stringify(cases.map(([text]) => text))}.map(text => evaluateString(text, {})) }));`;
  const output = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' }));
  assert.equal(output.offset, 240, 'the child process must not run in UTC');
  assert.deepEqual(output.values, cases.map(([, expected]) => expected));
});

test('dynamic content objects and nested values are evaluated', () => {
  const value = evaluateValue({
    folderPath: { value: "@concat('in/', pipeline().parameters.name)", type: 'Expression' },
    list: ['@item().file', 'plain'],
    secret: { type: 'SecureString', value: '@notAnExpression' },
  }, context);
  assert.deepEqual(value, { folderPath: 'in/orders', list: ['a.csv', 'plain'], secret: { type: 'SecureString', value: '@notAnExpression' } });
});

test('invalid expressions fail with ADF-style template errors', () => {
  assert.throws(() => run('@pipeline().parameters.missing'), error => error.code === 'InvalidTemplate'
    && /property 'missing' doesn't exist, available properties are 'name, count, tags, config'/.test(error.message));
  assert.throws(() => run("@activity('Nope').output"), /can't be referenced since it is either not an ancestor/);
  assert.throws(() => run("@variables('none')"), /variable 'none' is not defined/);
  assert.throws(() => run('@unknownFunction()'), /is not defined or not valid/);
  assert.throws(() => run("@int('abc')"), /cannot be converted/);
  assert.throws(() => run("@concat('a'"), ExpressionError);
  assert.throws(() => evaluateString('@item()', { ...context, hasItem: false }), /outside a ForEach/);
});

test('number text is read the same as before and a long run of digits is refused quickly', () => {
  for (const [text, expected] of [['1', 1], ['1.', 1], ['1.5', 1.5], ['.5', 0.5], ['-1.5e3', -1500], ['+2E-2', 0.02], [' 7 ', 7]]) {
    assert.equal(run(`@float('${text}')`), expected, text);
    assert.equal(convertValue(text, 'Double', 'c'), expected, text);
  }
  for (const text of ['', '.', '1..2', '1.2.3', 'e3', '1e', '1x', '0x10']) {
    assert.throws(() => run(`@float('${text}')`), ExpressionError, text);
    assert.throws(() => convertValue(text, 'Double', 'c'), CopyError, text);
  }
  const digits = `${'1'.repeat(200000)}x`;
  const started = performance.now();
  assert.throws(() => run(`@float('${digits}')`), ExpressionError);
  assert.throws(() => convertValue(digits, 'Decimal', 'c'), CopyError);
  // The pattern this replaces took 4.5 s on 30,000 digits.
  assert.ok(performance.now() - started < 3000, `${Math.round(performance.now() - started)} ms`);
});
