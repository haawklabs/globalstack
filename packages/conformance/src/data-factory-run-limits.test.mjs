import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { evaluateString, evaluateValue, ExpressionError } from '../../azure-data-plane/src/data-factory-expressions.mjs';
import { parseDelimitedText, serializeDelimitedText } from '../../azure-data-plane/src/data-factory-formats.mjs';
import { nextScheduleOccurrence } from '../../azure-data-plane/src/data-factory-schedule.mjs';
import { dataFactoryFixture, ref } from './support/data-factory-fixture.mjs';
import { emulator, provider } from './support/limited-emulator.mjs';
import { storageExchange } from './support/storage-http.mjs';

// Loaded this way so that the kills can be run against a tree without the limits.
const { readResponse, RunLimitError, RunMeter, runLimits, unmetered } = await import('../../azure-data-plane/src/data-factory-meter.mjs').catch(() => ({}));
const mib = 1024 ** 2;
const limitCode = 'GlobalStackRunLimitExceeded';
const window = { lastUpdatedAfter: '2000-01-01T00:00:00Z', lastUpdatedBefore: '2100-01-01T00:00:00Z' };
const setVariable = (name, variableName, value, previous) => ({ name, type: 'SetVariable',
  dependsOn: previous ? [{ activity: previous, dependencyConditions: ['Succeeded'] }] : [], typeProperties: { variableName, value } });
const variables = { list: { type: 'Array' }, text: { type: 'String' }, count: { type: 'Integer' } };
const doubling = (variableName, expression, first) => ({ variables, activities: [setVariable('S0', variableName, first),
  ...Array.from({ length: 29 }, (_, index) => setVariable(`S${index + 1}`, variableName, expression, `S${index}`))] });
const copy = (source, sink) => ({ activities: [{ name: 'Copy', type: 'Copy', inputs: [ref(source)], outputs: [ref(sink)], typeProperties: { source: {}, sink: {} } }] });
const objects = count => `[${'{},'.repeat(count - 1)}{}]`;

async function backend(t) {
  const answers = new Map();
  const server = createServer((req, res) => { const { body, headers = {} } = answers.get(req.url); res.writeHead(200, { 'content-type': 'application/json', ...headers }).end(body); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { answer(path, body, headers) { answers.set(path, { body, headers }); return `http://127.0.0.1:${server.address().port}${path}`; } };
}

/** A factory in an emulator process with a 256 MiB heap and the grader on. */
async function gradedFactory(t) {
  const env = await emulator(t, { GLOBALSTACK_OUTBOUND: 'local' });
  const storage = provider('Microsoft.Storage/storageAccounts/dflimits'), factory = provider('Microsoft.DataFactory/factories/adf-limits');
  await env.ok('PUT', storage, '2023-05-01', { location: 'eastus', sku: { name: 'Standard_LRS' }, kind: 'StorageV2', properties: {} });
  let key;
  for (let attempt = 0; !key && attempt < 50; attempt += 1) {
    const listed = await env.arm('POST', `${storage}/listKeys`, '2023-05-01', {});
    key = listed.json?.keys?.[0].value;
    if (!key) await delay(100);
  }
  await env.ok('PUT', `${storage}/blobServices/default/containers/data`, '2023-05-01', { properties: {} });
  const put = (path, properties) => env.ok('PUT', `${factory}/${path}`, '2018-06-01', { properties });
  await env.ok('PUT', factory, '2018-06-01', { location: 'eastus', identity: { type: 'SystemAssigned' } });
  await put('linkedservices/store', { type: 'AzureBlobStorage', typeProperties: { connectionString: `DefaultEndpointsProtocol=https;AccountName=dflimits;AccountKey=${key}` } });
  const dataset = (name, type, typeProperties = {}) => put(`datasets/${name}`, { type, linkedServiceName: ref('store', 'LinkedServiceReference'),
    typeProperties: { location: { type: 'AzureBlobStorageLocation', container: 'data', fileName: name }, ...typeProperties } });
  async function file(name, type, body, typeProperties) {
    const stored = await storageExchange({ account: 'dflimits', key, surface: 'blob', origin: `http://127.0.0.1:${env.ports.blob}/`, method: 'PUT',
      path: `/data/${name}`, headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'text/plain' }, body });
    assert.equal(stored.status, 201, stored.body);
    await dataset(name, type, typeProperties);
  }
  /** Runs a pipeline while the grader is asked for its summary without a pause. Returns the run, its activities and the slowest answer. */
  async function run(name, properties) {
    await put(`pipelines/${name}`, properties);
    let done = false, slowest = 0;
    const grader = (async () => {
      while (!done) {
        const started = performance.now();
        const { status } = await env.grader('/summary');
        slowest = Math.max(slowest, performance.now() - started);
        if (status !== 200) return;
        await delay(5);
      }
    })();
    const started = performance.now();
    const created = await env.arm('POST', `${factory}/pipelines/${name}/createRun`, '2018-06-01', {});
    assert.equal(created.status, 200, `${name}: ${created.text}`);
    let state;
    do { await delay(20); state = await env.arm('GET', `${factory}/pipelineruns/${created.json.runId}`, '2018-06-01'); }
    while (state.status === 200 && state.json.status === 'InProgress' && performance.now() - started < 120_000);
    const seconds = (performance.now() - started) / 1000;
    done = true;
    await grader;
    await env.healthy(name);
    const activities = await env.arm('POST', `${factory}/pipelineruns/${created.json.runId}/queryActivityruns`, '2018-06-01', window);
    assert.equal(activities.status, 200, activities.text.slice(0, 500));
    t.diagnostic(`${name}: ${state.json.status} in ${seconds.toFixed(1)} s, slowest grader answer ${Math.round(slowest)} ms`);
    return { ...state.json, seconds, slowest, activities: activities.json.value, answered: activities.text.length };
  }
  return { env, run, file, dataset, factory };
}

test('runs that killed or stalled the emulator end with a named limit while the grader answers', async t => {
  const { env, run, file, dataset } = await gradedFactory(t);
  const web = await backend(t);
  const header = { firstRowAsHeader: true };
  await file('wide', 'DelimitedText', `${Array.from({ length: 2000 }, (_, index) => `c${index}`).join(',')}\n${'x\n'.repeat(2000)}`, header);
  await file('short', 'DelimitedText', 'x,y\n'.repeat(130_000));
  await file('commas', 'DelimitedText', ','.repeat(6e6));
  await file('field', 'DelimitedText', 'a'.repeat(7e6));
  await file('objects', 'Json', objects(2e6));
  await dataset('out', 'DelimitedText');
  const webActivity = url => ({ activities: [{ name: 'Web', type: 'WebActivity', typeProperties: { url, method: 'GET' } }] });
  const failing = {
    wide: [copy('wide', 'out'), /files, tables and output of the activity are larger than the 96 MiB/],
    commas: [copy('commas', 'out'), /files, tables and output/],
    objects: [copy('objects', 'out'), /files, tables and output|250000 objects, arrays and strings/],
    web: [webActivity(web.answer('/plain', objects(2e6))), /^Operation on target Web failed: The length of execution output is over limit/, '2001'],
    inflated: [webActivity(web.answer('/gzip', gzipSync(objects(5e6)), { 'content-encoding': 'gzip' })), /The length of execution output is over limit/, '2001'],
    manyvalues: [webActivity(web.answer('/values', objects(1e6))), /250000 objects, arrays and strings/],
    strings: [doubling('text', "@concat(variables('text'),variables('text'))", 'x'), /32 MiB GlobalStack keeps for one run|GlobalStack evaluates at once/],
    lists: [doubling('list', "@createArray(variables('list'),variables('list'))", '@createArray(1)'), /32 MiB GlobalStack keeps for one run/],
    format: [{ parameters: { p: { type: 'String', defaultValue: 'dM'.repeat(512_000) } }, variables,
      activities: [setVariable('Set', 'count', `@length(formatDateTime('2026-11-12T00:00:00Z', concat(${Array(8).fill('pipeline().parameters.p').join()})))`)] }, /date format is longer than the 1024 characters/],
    loop: [{ activities: [{ name: 'Until', type: 'Until', typeProperties: { expression: { type: 'Expression', value: '@false' }, activities: [] } }] }, /units of work GlobalStack allows one activity/],
  };
  for (const [name, [properties, message, code = limitCode]] of Object.entries(failing)) {
    const result = await run(name, properties);
    assert.equal(result.status, 'Failed', name);
    assert.match(result.message, message, name);
    assert.ok(result.runEnd, name);
    assert.ok(result.seconds < 60, `${name}: ${result.seconds} s`);
    assert.ok(result.slowest < 1000, `${name}: the grader took ${result.slowest} ms`);
    const failed = result.activities.find(activity => activity.status === 'Failed');
    assert.equal(failed.error.errorCode, code, name);
    assert.equal(failed.error.failureType, 'UserError', name);
    assert.equal(failed.error.target, failed.activityName, name);
  }

  const union = await run('union', { variables, activities: [setVariable('Set', 'list', '@union(range(0, 60000), range(60000, 60000))')] });
  assert.equal(union.status, 'Succeeded', union.message);
  assert.deepEqual(union.activities[0].output.value, Array.from({ length: 120_000 }, (_, index) => index));
  assert.ok(union.seconds < 20 && union.slowest < 1000, `union: ${union.seconds} s, ${union.slowest} ms`);
  for (const [name, rows] of [['short', 130_000], ['field', 1]]) {
    const result = await run(name, copy(name, 'out'));
    assert.equal(result.status, 'Succeeded', result.message);
    assert.equal(result.activities[0].output.rowsCopied, rows);
    assert.ok(result.seconds < 20, `${name}: ${result.seconds} s`);
  }

  // Large but ordinary data stays within the limits.
  const rows = count => Array.from({ length: count + 1 }, (_, row) => Array.from({ length: 20 }, (_, column) => (row ? `value${row}${column}` : `column${column}`)).join(',')).join('\n');
  await file('large', 'DelimitedText', rows(17_000), header);
  await file('page', 'DelimitedText', rows(5000), header);
  const large = await run('large', copy('large', 'out'));
  assert.equal(large.activities[0].output.rowsCopied, 17_000, large.message);
  const page = await run('page', { activities: [{ name: 'Rows', type: 'Lookup', typeProperties: { dataset: ref('page'), source: {}, firstRowOnly: false } }] });
  assert.equal(page.activities[0].output.count, 5000, page.message);

  // The runs are not requests: the grader sees the requests that started them, all answered as usual.
  const log = JSON.stringify((await env.grader('/activity?limit=1000')).json);
  assert.match(log, /pipelines\/wide\/createRun/i);
  const { activity } = (await env.grader('/summary')).json;
  assert.equal(activity.handlerFailed, 0);
  assert.deepEqual(Object.keys(activity.byStatusClass), ['2xx']);
});

test('forty large runs at once share one budget and the grader keeps answering', async t => {
  const { env, run, factory } = await gradedFactory(t);
  await env.ok('PUT', `${factory}/pipelines/big`, '2018-06-01', { properties: { variables, activities: [
    setVariable('A', 'list', '@range(0, 100000)'), setVariable('B', 'list', '@skip(range(0, 100000), 1)', 'A'), setVariable('C', 'list', '@take(range(0, 100000), 99999)', 'B')] } });
  const started = await Promise.all(Array.from({ length: 40 }, () => env.arm('POST', `${factory}/pipelines/big/createRun`, '2018-06-01', {})));
  assert.deepEqual(new Set(started.map(item => item.status)), new Set([200]));
  for (const { json } of started) {
    while ((await env.arm('GET', `${factory}/pipelineruns/${json.runId}`, '2018-06-01')).json.status === 'InProgress') {
      const asked = performance.now();
      assert.equal((await env.grader('/summary')).status, 200);
      assert.ok(performance.now() - asked < 1000);
      await delay(50);
    }
  }
  const last = await run('after', { variables, activities: [setVariable('Set', 'count', '@add(1, 1)')] });
  assert.equal(last.status, 'Succeeded', last.message);
  assert.ok(last.slowest < 2000, `the grader took ${last.slowest} ms`);
});

const limitedRun = (options = {}) => new RunMeter({ limits: { ...runLimits, ...options } });
const isLimit = pattern => error => error instanceof RunLimitError && error.code === limitCode && pattern.test(error.message);
const evaluate = (text, meter, parameters = {}) => evaluateString(text, { pipeline: { parameters }, meter });

test('every operation that can grow a value stops just past the limit and not before', () => {
  const text = length => 'x'.repeat(length);
  // A text is charged 32 bytes and one for each character; a list 64 bytes and 18 for each number or 34 and the text for each string.
  const limit = 100_000, most = limit - 32;
  const grown = {
    concat: [size => evaluateArgs('@concat(p.a, p.b)', { a: text(60_000), b: text(size - 60_000) }), most],
    join: [size => evaluateArgs('@join(p.a, p.b)', { a: ['', ''], b: text(size) }), most],
    replace: [size => evaluateArgs("@replace(p.a, 'a', p.b)", { a: 'aaaa', b: text(size / 4) }), most - most % 4, 4],
    interpolation: [size => evaluateArgs('@{p.a}@{p.b}', { a: text(60_000), b: text(size - 60_000) }), limit],
    toUpper: [size => evaluateArgs('@toUpper(p.a)', { a: 'ß'.repeat(size / 2) }), most - most % 2, 2],
    base64: [size => evaluateArgs('@base64(p.a)', { a: text(size / 4 * 3) }), most - most % 4, 4],
    uriComponent: [size => evaluateArgs('@uriComponent(p.a)', { a: ' '.repeat(size / 3) }), most - most % 3, 3],
    range: [size => evaluateArgs('@range(0, p.a)', { a: size }), Math.floor(limit / 32)],
    split: [size => evaluateArgs("@split(p.a, ',')", { a: ','.repeat(size - 1) }), Math.floor((limit - 64) / 34)],
    createArray: [size => evaluateArgs('@createArray(p.a, p.a)', { a: Array(size).fill(1) }), Math.floor((limit - 64) / 2 / 20) - 5],
    union: [size => evaluateArgs('@union(p.a, p.b)', { a: Array.from({ length: 1000 }, (_, index) => index), b: Array.from({ length: size - 1000 }, (_, index) => -1 - index) }), Math.floor(limit / 32)],
  };
  function evaluateArgs(expression, parameters) {
    return evaluate(expression.replaceAll('p.', 'pipeline().parameters.'), limitedRun({ valueBytes: limit }), parameters);
  }
  for (const [name, [make, size, step = 1]] of Object.entries(grown)) {
    assert.ok(make(size) !== undefined, name);
    assert.throws(() => make(size + step * (name === 'createArray' ? 10 : 1)), isLimit(/larger than the .* MiB GlobalStack allows one value/), name);
  }
});

test('growth is refused before it is built', () => {
  const million = 'a'.repeat(1e6), half = 'b'.repeat(5e5);
  const started = performance.now();
  // Each would be between 500 GB and 1 TB.
  for (const expression of ["@replace(p.a, 'a', p.b)", '@join(split(p.b, \'\'), p.a)', '@join(p.l, p.b)']) {
    assert.throws(() => evaluate(expression.replaceAll('p.', 'pipeline().parameters.'), limitedRun(), { a: million, b: half, l: Array(2e5).fill('') }), isLimit(/16 MiB|units of work/), expression);
  }
  assert.throws(() => evaluateValue(Array(2000).fill('@pipeline().parameters.a'), { pipeline: { parameters: { a: million } }, meter: limitedRun() }), isLimit(/16 MiB|units of work/));
  assert.ok(performance.now() - started < 5000);
});

test('a date format has a longest length in every function that takes one', () => {
  const at = "'2026-11-12T00:00:00Z'";
  for (const call of [`formatDateTime(${at}, p.f)`, 'utcNow(p.f)', `startOfDay(${at}, p.f)`, ...['Days', 'Hours', 'Minutes', 'Seconds'].map(unit => `add${unit}(${at}, 1, p.f)`)]) {
    const expression = `@${call.replaceAll('p.', 'pipeline().parameters.')}`;
    for (const meter of [limitedRun(), unmetered]) assert.ok(evaluate(expression, meter, { f: 'dM'.repeat(512) }).length >= 1024, call);
    assert.throws(() => evaluate(expression, limitedRun(), { f: 'd'.repeat(1025) }), isLimit(/date format is longer than the 1024/), call);
    assert.equal(evaluate(expression, unmetered, { f: 'x'.repeat(1025) }).length, 1025, call);
    // A list of texts would be repeated item by item.
    for (const meter of [limitedRun(), unmetered]) assert.throws(() => evaluate(expression, meter, { f: ['x'.repeat(1000)] }), /expects its format to be a string/, call);
  }
});

test('an argument is charged for all of it that a function reads', () => {
  const large = 'a'.repeat(4e6), digits = '1'.repeat(4e6), names = Object.fromEntries(Array.from({ length: 50_000 }, (_, index) => [`n${index}`, 0]));
  const repeated = call => `@createArray(${Array(100).fill(call).join()})`.replaceAll('p.', 'pipeline().parameters.');
  const started = performance.now();
  for (const [call, parameters] of [['p.l?[p.k]', { l: [], k: digits }], ['p.l?[p.k]', { l: [], k: [large] }], ['p.o?[p.k]', { o: names, k: 'missing' }], ['p.o?[p.k]', { o: { [large]: 1 }, k: 'missing' }],
    ['length(p.o)', { o: names }], ['empty(p.o)', { o: names }], ['contains(p.o, p.k)', { o: {}, k: [large] }]]) {
    assert.throws(() => evaluateValue(repeated(call), { pipeline: { parameters }, meter: limitedRun() }), isLimit(/evaluates at once/), call);
  }
  assert.ok(performance.now() - started < 10_000);
  // A list or an object is no number, date or truth value.
  for (const call of ['add(p.a, 1)', 'int(p.a)', 'float(p.a)', 'bool(p.b)', 'max(p.l)', "formatDateTime(p.d, 'd')", 'dayOfYear(p.d)']) {
    assert.throws(() => evaluate(`@${call.replaceAll('p.', 'pipeline().parameters.')}`, unmetered, { a: ['5'], b: ['true'], l: [['5']], d: ['2026-01-01'] }), ExpressionError, call);
  }
});

test('a comparison without regard to case converts only what it compares, and conversion is charged', t => {
  const p = ' İ'.repeat(1e6), run = (call, parameters = { p }) => {
    const meter = limitedRun(), started = performance.now();
    let failure = null;
    try { evaluateValue(`@createArray(${Array(9).fill(call).join()})`.replaceAll('p.', 'pipeline().parameters.'), { pipeline: { parameters }, meter }); } catch (error) { failure = error; }
    return { failure, work: meter.spent, elapsed: performance.now() - started };
  };
  for (const call of ["startsWith(p.p, '1')", "endsWith(p.p, '1')"]) {
    const { failure, elapsed } = run(call);
    t.diagnostic(`nine of ${call}: ${Math.round(elapsed)} ms`);
    assert.equal(failure, null);
    assert.ok(elapsed < 1000, `${call}: ${elapsed} ms`);
  }
  for (const call of ["indexOf(p.p, '1')", "lastIndexOf(p.p, '1')", 'length(toLower(p.p))', 'length(toUpper(p.p))', 'startsWith(p.p, p.p)']) {
    const { failure, elapsed } = run(call);
    t.diagnostic(`nine of ${call}: ${Math.round(elapsed)} ms`);
    assert.ok(isLimit(/evaluates at once/)(failure), call);
  }
  // The same answers as converting both texts.
  const parts = ['a', 'A', 'İ', 'i̇', 'i', 'Σ', 'σ', 'ς', "'", ' ', 'ß', '𐐀', '𐐨', '\ud801', '\udc00', 'é', 'É', 'K'];
  let seed = 3;
  const next = count => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % count; };
  const text = length => Array.from({ length }, () => parts[next(parts.length)]).join('');
  let held = 0;
  for (let round = 0; round < 20_000; round += 1) {
    const a = text(next(9)), at = next(a.length + 1), b = next(3) ? (next(2) ? a.slice(0, at) : a.slice(at)) : text(next(3)), lowerA = a.toLowerCase(), lowerB = b.toLowerCase();
    const got = ['startsWith', 'endsWith'].map(name => evaluate(`@${name}(pipeline().parameters.a, pipeline().parameters.b)`, unmetered, { a, b }));
    assert.deepEqual(got, [lowerA.startsWith(lowerB), lowerA.endsWith(lowerB)], JSON.stringify([a, b]));
    held += got[0] + got[1];
  }
  assert.ok(held > 5000);
});

test('work, nesting, depth of a run and tables have limits of their own', () => {
  const work = limitedRun({ activityWork: 10_000 });
  assert.equal(evaluate('@add(1, 1)', work), 2);
  assert.throws(() => { for (;;) evaluate('@add(1, 1)', work); }, isLimit(/units of work GlobalStack allows one activity/));
  const turns = limitedRun({ expressionWork: 10_000 });
  assert.throws(() => { for (;;) evaluateValue('@add(1, 1)', { meter: turns }); }, isLimit(/evaluates at once/));
  turns.turned();
  assert.equal(evaluateValue('@add(1, 1)', { meter: turns }), 2);
  const run = limitedRun({ runWork: 10_000 });
  assert.throws(() => { for (;;) evaluate('@add(1, 1)', run.activity()); }, isLimit(/The pipeline run and the runs it started/));
  assert.throws(() => new RunMeter({ parent: run }).check(), isLimit(/The pipeline run/), 'a run started by another shares its work');
  let nested = 1;
  for (let level = 0; level < 160; level += 1) nested = [nested];
  assert.ok(limitedRun().value(nested));
  assert.throws(() => limitedRun().value([nested]), isLimit(/nested deeper than the 160 levels/));

  const rows = count => Buffer.from(`a,b\n${'1,2\n'.repeat(count)}`);
  // 65 bytes for each cell of the file and 64 + 2 * 56 for each row of the table.
  const settings = { firstRowAsHeader: true }, cost = count => 130 * (count + 1) + 176 * count;
  assert.equal(parseDelimitedText(rows(100), settings, { meter: limitedRun({ dataBytes: cost(100) }) }).rows.length, 100);
  assert.throws(() => parseDelimitedText(rows(100), settings, { meter: limitedRun({ dataBytes: cost(100) - 1 }) }), isLimit(/files, tables and output/));
  // An integer column name makes every row set aside an array of 12 KB.
  assert.throws(() => parseDelimitedText(Buffer.from(`1020\n${'1\n'.repeat(20_000)}`), settings, { meter: limitedRun() }), isLimit(/files, tables and output/));
  assert.throws(() => parseDelimitedText(rows(1), { columnDelimiter: ','.repeat(17) }, { meter: limitedRun() }), isLimit(/columnDelimiter .* 16 characters/));
  const table = { columns: [{ name: 'a' }], rows: Array.from({ length: 1000 }, () => ({ a: null })) };
  assert.throws(() => serializeDelimitedText(table, { nullValue: 'n'.repeat(1e6) }, {}, limitedRun()), isLimit(/files, tables and output/));
});

test('a piece of a long text does not keep the text in memory', () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc');
  const kept = [], meter = limitedRun({ activityWork: Infinity, runWork: Infinity });
  gc();
  const before = process.memoryUsage().heapUsed;
  for (let index = 0; index < 30; index += 1) kept.push(evaluate('@substring(concat(pipeline().parameters.a, string(1)), 0, 20)', meter, { a: `${index}`.padEnd(5 * mib, 'x') }));
  gc();
  assert.ok(process.memoryUsage().heapUsed - before < 20 * mib);
  assert.equal(kept.length, 30);
});

test('union and intersection keep the first of equal items, with and without limits', () => {
  const parameters = { a: [1, '1', { x: 1, y: [2] }, null, true, 'true', 1, 0], b: [{ y: [2], x: 1 }, 'null', 1.0, [1], [1], -0, { x: 1 }, '[1]'],
    long: [{ name: 'n'.repeat(100), id: 1 }, { id: 1, name: 'n'.repeat(100) }, { id: 2, name: 'n'.repeat(100) }] };
  for (const meter of [undefined, limitedRun()]) {
    const run = text => evaluate(text.replaceAll('p.', 'pipeline().parameters.'), meter, parameters);
    assert.deepEqual(run('@union(p.a, p.b)'), [1, '1', { x: 1, y: [2] }, null, true, 'true', 0, 'null', [1], { x: 1 }, '[1]']);
    assert.deepEqual(run('@union(p.long)'), [parameters.long[0], parameters.long[2]]);
    assert.deepEqual(run('@intersection(p.a, p.b)'), [1, { x: 1, y: [2] }, 1, 0]);
    assert.deepEqual(run('@union(json(\'{"a":1,"b":{"c":1}}\'), json(\'{"b":2}\'))'), { a: 1, b: 2 }, 'the last object with a name wins');
    assert.equal(run('@min(p.long2)'.replace('p.long2', 'createArray(3, 1, 2)')), 1);
    assert.equal(run('@max(3, 1, 2)'), 3);
  }
  const wide = { list: Array.from({ length: 200_000 }, (_, index) => index) };
  assert.equal(evaluate('@max(pipeline().parameters.list)', undefined, wide), 199_999);
});

test('delimited text is read as before', () => {
  const read = (text, settings = {}) => parseDelimitedText(Buffer.from(text), settings).rows.map(row => Object.values(row));
  assert.deepEqual(read('a,"b ""q"" ,x",c\r\n"1\n2",\\,3\n\n"",x"y",\n'), [['a', 'b "q" ,x', 'c'], ['1\n2', '\\', '3'], ['', 'x"y"', null]]);
  assert.deepEqual(read('"a\\"b"tail,2', {}), [['a"btail', '2']]);
  assert.deepEqual(read('a||b;;c||d;;', { columnDelimiter: '||', rowDelimiter: ';;' }), [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(read("'it''s'\t'x'", { columnDelimiter: '\t', quoteChar: "'", escapeChar: "'" }), [["it's", 'x']]);
  assert.deepEqual(read('a'), [['a']]);
});

test('without the evaluation limits only the figures of Azure apply', async t => {
  const web = await backend(t);
  const { ok, factory, child, runPipeline, activityRuns, storageAccount, putBlob } = await dataFactoryFixture(t);
  await factory();
  const url = { exact: web.answer('/exact', JSON.stringify({ a: 'x'.repeat(4 * mib - 8) })), over: web.answer('/over', JSON.stringify({ a: 'x'.repeat(4 * mib - 7) })),
    values: web.answer('/values', objects(400_000)) };
  await ok('PUT', child('adf1', 'pipelines', 'web'), { properties: { parameters: { url: { type: 'String' } },
    activities: [{ name: 'Web', type: 'WebActivity', typeProperties: { url: '@pipeline().parameters.url', method: 'GET' } }] } });
  assert.equal((await runPipeline('adf1', 'web', { url: url.exact })).status, 'Succeeded');
  assert.equal((await runPipeline('adf1', 'web', { url: url.values })).status, 'Succeeded', 'more values than evaluation mode accepts');
  const over = await runPipeline('adf1', 'web', { url: url.over });
  assert.match(over.message, /over limit \(4194304 bytes/);
  assert.equal((await activityRuns('adf1', over.runId))[0].error.errorCode, '2001');

  await ok('PUT', child('adf1', 'pipelines', 'text'), doublingBody(25));
  assert.equal((await runPipeline('adf1', 'text')).status, 'Succeeded', 'a text of 32 MiB');

  const account = await storageAccount('adflookup', ['data']);
  await ok('PUT', child('adf1', 'linkedservices', 'store'), { properties: { type: 'AzureBlobStorage', typeProperties: {
    connectionString: `DefaultEndpointsProtocol=https;AccountName=${account.name};AccountKey=${account.key}` } } });
  await ok('PUT', child('adf1', 'datasets', 'rows'), { properties: { type: 'DelimitedText', linkedServiceName: ref('store', 'LinkedServiceReference'),
    typeProperties: { location: { type: 'AzureBlobStorageLocation', container: 'data', fileName: 'rows.csv' } } } });
  await ok('PUT', child('adf1', 'pipelines', 'lookup'), { properties: { activities: [{ name: 'Rows', type: 'Lookup',
    typeProperties: { dataset: ref('rows'), source: {}, firstRowOnly: false } }] } });
  // [{"Prop_0":"..."}] is 15 characters around the text.
  await putBlob(account, 'data', 'rows.csv', 'x'.repeat(4 * mib - 15));
  assert.equal((await runPipeline('adf1', 'lookup')).status, 'Succeeded');
  await putBlob(account, 'data', 'rows.csv', 'x'.repeat(4 * mib - 14));
  assert.match((await runPipeline('adf1', 'lookup')).message, /The size 4194305 of lookup activity result exceeds the limitation 4194304/);

  assert.equal(evaluateString(`@concat('${'x'.repeat(8192 - 10)}')`, {}).length, 8182);
  assert.throws(() => evaluateString(`@concat('${'x'.repeat(8192 - 9)}')`, {}), error => error instanceof ExpressionError && /limit of 8192/.test(error.message));
});

function doublingBody(steps) {
  const { activities } = doubling('text', "@concat(variables('text'),variables('text'))", 'x');
  return { properties: { variables, activities: activities.slice(0, steps + 1) } };
}

test('a trigger with a very long monthly interval does not hold the process', () => {
  const recurrence = { frequency: 'Month', interval: 1e9, startTime: '2026-01-15T00:00:00Z', schedule: { monthDays: [15] } };
  const started = performance.now();
  assert.equal(nextScheduleOccurrence(recurrence, new Date('2026-02-01T00:00:00Z')), null);
  assert.ok(performance.now() - started < 2000);
  assert.equal(nextScheduleOccurrence({ ...recurrence, interval: 24 }, new Date('2026-02-01T00:00:00Z')).toISOString(), '2028-01-15T00:00:00.000Z');
});

test('a value repeated in a schedule counts once, however often, and one out of range is refused', async t => {
  const recurrence = schedule => ({ frequency: 'Day', interval: 1, startTime: '2026-01-15T00:00:00Z', schedule });
  const upTo = (count, from = 0) => Array.from({ length: count }, (_, index) => from + index);
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], after = new Date('2026-02-01T23:58:30Z');
  assert.equal(nextScheduleOccurrence(recurrence({ hours: upTo(24), minutes: upTo(60) }), after).toISOString(), '2026-02-01T23:59:00.000Z');
  assert.equal(nextScheduleOccurrence(recurrence({ hours: [5, 5], minutes: [7, 7, 7] }), after).toISOString(), '2026-02-02T05:07:00.000Z');
  const { ok, management, child, factory } = await dataFactoryFixture(t);
  await factory('adf1');
  await ok('PUT', child('adf1', 'triggers', 'full'), { properties: { type: 'ScheduleTrigger', typeProperties: { recurrence: recurrence({ hours: upTo(24), minutes: upTo(60), weekDays: days, monthDays: [...upTo(31, 1), ...upTo(31, -31)] }) } } });
  for (const [schedule, next] of [[{ hours: [...upTo(24), 0], minutes: [...upTo(60), 0] }, '2026-02-01T23:59:00.000Z'], [{ hours: Array(40_000).fill(0), minutes: Array(40_000).fill(0) }, '2026-02-02T00:00:00.000Z'],
    [{ hours: [0], minutes: [0], weekDays: Array(40_000).fill('Monday') }, '2026-02-02T00:00:00.000Z'], [{ hours: [0], minutes: [0], monthDays: Array(40_000).fill(5) }, '2026-02-05T00:00:00.000Z']]) {
    const repeated = { ...recurrence(schedule), frequency: schedule.weekDays ? 'Week' : schedule.monthDays ? 'Month' : 'Day' }, started = performance.now();
    assert.equal(nextScheduleOccurrence(repeated, after).toISOString(), next);
    const elapsed = performance.now() - started;
    t.diagnostic(`${Object.values(schedule).map(list => list.length)} entries: ${elapsed.toFixed(1)} ms`);
    assert.ok(elapsed < 1000, `${elapsed} ms`);
    await ok('PUT', child('adf1', 'triggers', 'repeated'), { properties: { type: 'ScheduleTrigger', typeProperties: { recurrence: repeated } } });
  }
  for (const schedule of [{ hours: [...Array(40_000).fill(0), 24] }, { hours: [24] }, { minutes: [-1] }, { monthDays: [0] }, { weekDays: ['Someday'] }]) {
    const started = performance.now();
    assert.equal(nextScheduleOccurrence(recurrence(schedule), after), null);
    const answer = await management('PUT', child('adf1', 'triggers', 'long'), { properties: { type: 'ScheduleTrigger', typeProperties: { recurrence: recurrence(schedule) } } });
    assert.deepEqual([answer.status, answer.body.error.code], [400, 'BadRequest']);
    assert.match(answer.body.error.message, /The recurrence schedule .* not valid/);
    assert.ok(performance.now() - started < 2000);
  }
});

test('a run that starts itself without end stops at the work it shares with the runs it started', async t => {
  const { ok, factory, child, runPipeline, activityRuns, management } = await dataFactoryFixture(t, { evaluationLimits: true, limits: { ...runLimits, runWork: 4 * mib } });
  await factory();
  await ok('PUT', child('adf1', 'pipelines', 'itself'), { properties: { activities: [{ name: 'Again', type: 'ExecutePipeline', typeProperties: { pipeline: ref('itself', 'PipelineReference') } }] } });
  const run = await runPipeline('adf1', 'itself');
  assert.equal(run.status, 'Failed');
  assert.match(run.message, /runs it started need more than the 4 million units of work/);
  assert.equal((await activityRuns('adf1', run.runId))[0].error.errorCode, limitCode);
  const all = await management('POST', child('adf1', 'queryPipelineRuns', '').slice(0, -1), window);
  assert.ok(all.body.value.length > 5 && all.body.value.every(item => item.status === 'Failed'));
});

test('a full history drops inputs and outputs first, then activity lists, and never a run', async t => {
  const { ok, factory, child, runPipeline, activityRuns, management } = await dataFactoryFixture(t, { evaluationLimits: true, limits: { ...runLimits, historyBytes: 100_000 } });
  await factory();
  await ok('PUT', child('adf1', 'pipelines', 'keep'), { properties: { parameters: { text: { type: 'String' } }, activities: [
    { name: 'Fail', type: 'Fail', typeProperties: { message: '@pipeline().parameters.text', errorCode: '7' } }] } });
  const text = 'x'.repeat(5000), ids = [], states = [];
  for (let index = 0; index < 16; index += 1) ids.push((await runPipeline('adf1', 'keep', { text })).runId);
  for (const id of ids) {
    const run = await management('GET', child('adf1', 'pipelineruns', id));
    assert.equal(run.status, 200);
    assert.deepEqual([run.body.status, run.body.pipelineName, Boolean(run.body.runEnd)], ['Failed', 'keep', true]);
    assert.match(run.body.message, /^Operation on target Fail failed: x{900}/);
    const [activity] = await activityRuns('adf1', id);
    states.push(!activity ? 'run' : activity.input.message ? 'all' : 'activities');
    if (activity) assert.deepEqual([activity.status, activity.error.errorCode], ['Failed', '7']);
    if (states.at(-1) === 'activities') { assert.deepEqual(run.body.parameters, {}); assert.equal(activity.error.message.length, 1024); }
  }
  assert.equal(states.at(-1), 'all');
  assert.equal(states[0] === 'all', false);
  assert.deepEqual(states, [...states].sort((left, right) => ['run', 'activities', 'all'].indexOf(left) - ['run', 'activities', 'all'].indexOf(right)));
  t.diagnostic(states.join());
});

test('the meter of runs without limits has every method of the other, and returns the same', () => {
  const methods = Object.getOwnPropertyNames(RunMeter.prototype).filter(name => name !== 'constructor');
  assert.deepEqual(Object.keys(unmetered).filter(name => typeof unmetered[name] === 'function').sort(), methods.sort());
  const limited = limitedRun();
  for (const [name, argument] of Object.entries({ value: [1], keep: [1], piece: 'a piece of text', json: { a: 1 }, parseJson: '[1]', evaluate: () => 7 })) {
    assert.deepEqual(unmetered[name](argument), limited[name](argument), name);
  }
  for (const name of methods.filter(method => !['value', 'keep', 'piece', 'json', 'parseJson', 'evaluate', 'activity', 'size'].includes(method))) {
    assert.equal(unmetered[name](name === 'checkJson' ? '1' : ['call', 'compare', 'convert', 'format', 'lookups', 'names'].includes(name) ? [] : 0), undefined, name);
    assert.equal(limited[name](name === 'checkJson' ? '1' : ['call', 'compare', 'convert', 'format', 'lookups', 'names'].includes(name) ? [] : 0), undefined, name);
  }
});

test('without limits a full history makes room and a factory with runs can be deleted', async t => {
  for (const evaluationLimits of [false, true]) {
    const { ok, factory, child, runPipeline, management, runner, route } = await dataFactoryFixture(t, { evaluationLimits, maxRunsPerFactory: 5 });
    await factory();
    await ok('PUT', child('adf1', 'pipelines', 'none'), { properties: { activities: [] } });
    const ids = [];
    for (let index = 0; index < 8; index += 1) ids.push((await runPipeline('adf1', 'none')).runId);
    const states = await Promise.all(ids.map(id => management('GET', child('adf1', 'pipelineruns', id))));
    assert.deepEqual(states.map(state => state.status), [404, 404, 404, 200, 200, 200, 200, 200]);
    runner.forgetFactory(route('adf1'));
    assert.equal((await management('GET', child('adf1', 'pipelineruns', ids[7]))).status, 404);
  }
});

test('a parent gets the result of its child however full the history is', async t => {
  const { ok, factory, child, runPipeline, activityRuns, runner } = await dataFactoryFixture(t, { evaluationLimits: true });
  await factory();
  const after = activity => [{ activity, dependencyConditions: ['Succeeded'] }];
  await ok('PUT', child('adf1', 'pipelines', 'good'), { properties: { activities: [{ name: 'Return', type: 'SetVariable', typeProperties: {
    variableName: 'pipelineReturnValue', setSystemVariable: true, value: [{ key: 'word', value: { type: 'String', content: 'kept' } }] } }] } });
  await ok('PUT', child('adf1', 'pipelines', 'bad'), { properties: { activities: [{ name: 'Stop', type: 'Fail', typeProperties: { message: 'm'.repeat(3000), errorCode: 'C77' } }] } });
  const call = name => ({ name: 'Run', type: 'ExecutePipeline', typeProperties: { pipeline: ref(name, 'PipelineReference'), waitOnCompletion: true } });
  await ok('PUT', child('adf1', 'pipelines', 'uses'), { properties: { variables, activities: [call('good'),
    { ...setVariable('Use', 'text', "@activity('Run').output.pipelineReturnValue.word"), dependsOn: after('Run') }] } });
  await ok('PUT', child('adf1', 'pipelines', 'fails'), { properties: { activities: [call('bad')] } });
  // As if every turn of the event loop had to make room for another run.
  const turn = runner.turn.bind(runner);
  runner.turn = meter => { runner.dropOldData(Infinity); const turned = turn(meter); return turned.then(() => runner.dropOldData(Infinity)); };
  const uses = await runPipeline('adf1', 'uses');
  assert.equal(uses.status, 'Succeeded', uses.message);
  const fails = await runPipeline('adf1', 'fails');
  const [failed] = await activityRuns('adf1', fails.runId);
  assert.equal(failed.error.errorCode, 'C77');
  assert.equal(failed.error.message.length, 'Operation on target Stop failed: '.length + 3000);
  runner.dropOldData(Infinity);
  assert.deepEqual([...runner.runsFor(runner.finished.values().next().value.internal.route).values()].map(run => run.internal.returnValue), [undefined, undefined, undefined, undefined], 'nothing holds the data once it was read');
});

test('set operations on the largest ranges Data Factory makes stay under half of what expressions may use', t => {
  const expressions = {
    '@union(range(0,100000),range(0,100000))': 100_000,
    '@union(range(0,100000),range(100000,100000))': 200_000,
    '@intersection(range(0,100000),range(50000,100000))': 50_000,
    '@createArray(contains(range(0,100000),99999),length(union(range(0,100000),range(1,100000))))': 2,
  };
  for (const [expression, length] of Object.entries(expressions)) {
    const meter = limitedRun();
    assert.equal(evaluateValue(expression, { meter }).length, length, expression);
    t.diagnostic(`${expression}: ${(meter.evaluated / mib).toFixed(1)} Mi units`);
    assert.ok(meter.evaluated < runLimits.expressionWork / 2, `${expression}: ${meter.evaluated}`);
  }
  assert.throws(() => evaluateValue(`@union(${Array(100).fill('pipeline().parameters.a').join()})`, { pipeline: { parameters: { a: Array.from({ length: 100_000 }, (_, index) => index) } }, meter: limitedRun() }), isLimit(/evaluates at once/));
});

test('response bytes are reserved before they are allocated', async () => {
  const limits = { ...runLimits, fetchedBytes: 8 * mib }, shared = { kept: 0, fetched: 0, makeRoom() {} };
  const allocate = Buffer.allocUnsafeSlow;
  let live = 0, peak = 0;
  Buffer.allocUnsafeSlow = size => {
    live += size;
    peak = Math.max(peak, live);
    assert.ok(shared.fetched >= size, `${size} bytes with ${shared.fetched} reserved`);
    return allocate(size);
  };
  async function* chunks() { for (let sent = 0; sent < 6 * mib; sent += 65536) { yield Buffer.alloc(65536); await null; } }
  try {
    const meters = [1, 2].map(() => new RunMeter({ limits, shared }));
    const read = meter => readResponse({ body: chunks() }, { limit: 16 * mib, meter, tooLarge: () => new Error('too large') });
    const reads = await Promise.allSettled(meters.map(meter => read(meter).finally(() => { assert.ok(shared.fetched <= limits.fetchedBytes); meter.end(); })));
    assert.ok(reads.some(result => result.status === 'rejected' && isLimit(/read at the same time/)(result.reason)));
    assert.equal(shared.fetched, 0);
  } finally { Buffer.allocUnsafeSlow = allocate; }
});
