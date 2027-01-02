import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { listActionResultForResourceId, listKeysResultForResourceId, ResourceStore } from '../../core/src/resource-store.mjs';
import { createApiManagementRouter, createApiManagementRouterServer } from '../../azure-data-plane/src/api-management-router.mjs';
import { compileQuery, runQuery } from '../../azure-data-plane/src/cosmos-query.mjs';
import { runKql } from '../../azure-data-plane/src/kql.mjs';
import { EdgeRouter } from '../../azure-data-plane/src/edge-router.mjs';
import { createCosmosItemHandler } from '../../azure-data-plane/src/cosmos-item-router.mjs';
import { cloudInitScript } from '../../azure-data-plane/src/compute-runtime.mjs';
import { createDigitalTwinsRouter, createDigitalTwinsRouterServer } from '../../azure-data-plane/src/digital-twins-router.mjs';
import { createEventHubsRouter, createEventHubsRouterServer } from '../../azure-data-plane/src/event-hubs-router.mjs';
import { createFunctionsRouter, createFunctionsRouterServer } from '../../azure-data-plane/src/functions-router.mjs';
import { createIotHubRouter, createIotHubRouterServer } from '../../azure-data-plane/src/iot-hub-router.mjs';
import { createRegistryDistribution } from '../../azure-data-plane/src/registry-distribution.mjs';
import { parseTableBatch } from '../../azure-data-plane/src/storage-table-batch.mjs';
import { entraFixture } from './entra-fixture.mjs';
import { emulator, group, provider, send, subscriptionId } from './support/limited-emulator.mjs';
import { deploy, startEnvironment } from './static-web-apps-support.mjs';
import { workspaceFixture } from './support/databricks-fixture.mjs';
import { answered } from './support/activity.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const limits = await import('../../core/src/json-limits.mjs').catch(() => ({}));
const maxDepth = 128, maxValues = 250_000, maxNumbers = 250_000, maxVectorNumbers = 2_000_000;

const nested = levels => '['.repeat(levels) + ']'.repeat(levels);
/** Nesting, values, names and scalars of parsed JSON, counted apart from the scan under test. */
function measure(value, depth = 0) {
  if (value === null || typeof value !== 'object') return { depth, values: Number(typeof value === 'string'), names: 0, scalars: Number(typeof value !== 'string') };
  const children = Object.values(value), total = { depth: depth + 1, values: 1, names: Array.isArray(value) ? 0 : children.length, scalars: 0 };
  for (const child of children) {
    const inner = measure(child, depth + 1);
    for (const kind of ['values', 'names', 'scalars']) total[kind] += inner[kind];
    total.depth = Math.max(total.depth, inner.depth);
  }
  return total;
}
const listOf = (item, count) => `[${`${item},`.repeat(count - 1)}${item}]`;
/** The same request body at a limit and one past it, by nesting, by values and by numbers. `frame` places the filler. */
function edges(frame, numbers = maxNumbers) {
  const { values, scalars } = measure(JSON.parse(frame('[]')));
  const outside = measure(JSON.parse(frame(nested(50)))).depth - 50;
  return { atDepth: frame(nested(maxDepth - outside)), overDepth: frame(nested(maxDepth - outside + 1)),
    atValues: frame(listOf('""', maxValues - values)), overValues: frame(listOf('""', maxValues - values + 1)),
    atNumbers: frame(listOf('0', numbers - scalars)), overNumbers: frame(listOf('0', numbers - scalars + 1)) };
}

function tableKeyHeaders(account, key, method, path, contentType) {
  const date = new Date().toUTCString();
  const signature = createHmac('sha256', Buffer.from(key, 'base64')).update([method, '', contentType, date, `/${account}${path}`].join('\n')).digest('base64');
  return { 'x-ms-date': date, 'x-ms-version': '2023-11-03', 'content-type': contentType, accept: 'application/json;odata=nometadata', authorization: `SharedKey ${account}:${signature}` };
}

test('the scan counts what JSON.parse would build, by kind', () => {
  const { checkJsonShape, parseBoundedJson, JsonShapeError } = limits;
  assert.deepEqual([limits.maxJsonDepth, limits.maxJsonValues, limits.maxJsonNames, limits.maxJsonScalars, limits.maxVectorScalars], [maxDepth, maxValues, maxValues, maxNumbers, maxVectorNumbers]);
  const shape = text => { const { depth, ...counts } = measure(JSON.parse(text)); return counts; };
  for (const text of ['{}', '[]', '0', '""', 'null', ' [ 1 , -2.5e+3 , true , false , null ] ', '{"a":{"b":[1,"c",{}]},"d":""}',
    '["[[[{{{", "\\"[", "\\\\", "a\\\\\\"]", ":,:"]', '{"a:b,c":"\\u005b"}', '{"é[":"\ud83d\ude00{"}', '[[],[[]],{"":[]}]', '\n\t{"a"\r:\n1}\n']) {
    const { slots, ...counted } = checkJsonShape(text);
    assert.deepEqual(counted, shape(text), text);
    assert.deepEqual(parseBoundedJson(text), JSON.parse(text));
  }
  // Text JSON.parse refuses is refused the same way: the scan is not a second grammar.
  for (const text of ['', '{', '[', '"abc', '"abc\\', '[1,]', '{"a"}', '{"a":}', '}}}}', ':::', '[1}', 'nul', '\u0000\u0001', '\ufffd\ufffd[', '\ufeff{}', '{"a":1}{"b":2}', undefined]) {
    assert.throws(() => JSON.parse(text), SyntaxError, text);
    assert.throws(() => parseBoundedJson(text), SyntaxError, text);
  }

  const brackets = JSON.stringify(['['.repeat(1000), '\\"{'.repeat(1000)]);
  assert.equal(checkJsonShape(brackets).values, 3);
  assert.equal(checkJsonShape(`"${'x'.repeat(20 * 1024 ** 2)}"`).values, 1);
  assert.equal(checkJsonShape(`"${'[,'.repeat(1024 ** 2)}`).values, 1);

  assert.equal(checkJsonShape(nested(maxDepth)).values, maxDepth);
  assert.throws(() => checkJsonShape(nested(maxDepth + 1)), JsonShapeError);
  assert.throws(() => checkJsonShape('{"a":'.repeat(maxDepth + 1)), JsonShapeError);
  const refused = error => error instanceof JsonShapeError && error.status === 400 && error.code === 'RequestContentTooComplex';
  for (const item of ['{}', '[]', '""', '"ab"']) {
    assert.equal(checkJsonShape(listOf(item, maxValues - 1)).values, maxValues, item);
    assert.throws(() => checkJsonShape(listOf(item, maxValues)), refused, item);
  }
  for (const item of ['0', '-1.5e3', 'null', 'true']) {
    for (const [limit, options] of [[maxNumbers], [maxVectorNumbers, { maxScalars: maxVectorNumbers }]]) {
      assert.deepEqual(checkJsonShape(listOf(item, limit), options), { values: 1, names: 0, scalars: limit, slots: 0 }, item);
      assert.throws(() => checkJsonShape(listOf(item, limit + 1), options), refused, item);
    }
  }
  const keys = count => `{${Array.from({ length: count }, (_, index) => `"k${index}":0`).join(',')}}`;
  const vectors = { maxScalars: maxVectorNumbers };
  assert.deepEqual(checkJsonShape(keys(maxValues), vectors), { values: 1, names: maxValues, scalars: maxValues, slots: 0 });
  assert.throws(() => checkJsonShape(keys(maxValues + 1), vectors), refused);
  // A name is not charged as a value, also when every value is taken.
  const full = extra => `{"a":${listOf('""', maxValues - 2)},${extra}}`;
  assert.deepEqual(checkJsonShape(full('"b":1')), { values: maxValues, names: 2, scalars: 1, slots: 0 });
  assert.throws(() => checkJsonShape(full('"b":""')), refused);
  assert.throws(() => checkJsonShape(`["a",${listOf('""', maxValues - 1).slice(1)}`), refused);
});

test('a request body is read whole up to its limit, and not kept past it', async () => {
  const pieces = [Buffer.from('"caf'), Buffer.from([0xc3]), Buffer.from([0xa9]), Buffer.from('"')];
  assert.equal((await limits.readRequestBody(pieces, 7)).toString('utf8'), '"café"');
  let read = 0;
  const long = (function* () { for (; read < 20; read += 1) yield Buffer.alloc(1024); })();
  await assert.rejects(limits.readRequestBody(long, 4096), { status: 413, code: 'RequestBodyTooLarge' });
  assert.equal(read, 20);
});

test('a query nested too deeply is refused with a clear error', () => {
  const deep = `${'('.repeat(100_000)}1${')'.repeat(100_000)}`;
  assert.throws(() => runKql(`T | where ${deep} == 1`, { T: [] }), { name: 'Error', message: 'The query is nested too deeply.' });
  assert.throws(() => compileQuery({ query: `SELECT * FROM c WHERE ${deep} = 1` }), { status: 400, message: 'The query is nested too deeply.' });
  // The parser loops over a long chain, so that only running it goes deep.
  const literal = { kind: 'literal', value: true }, chain = Array.from({ length: 200_000 }).reduce(left => ({ kind: 'and', left, right: literal }), literal);
  assert.throws(() => runQuery({ where: chain }, [{ id: '1' }]), { status: 400, message: 'The query is nested too deeply.' });
  assert.throws(() => runKql("T | project d = datetime('bad')", { T: [{ a: 1 }] }), { message: 'The argument of datetime() is not a valid date.' });
});

test('arithmetic with a missing value gives no value in a log query', () => {
  const rows = query => runKql(query, { T: [{ d: null, n: null }, { d: '2024-01-01', n: 2 }] }).tables[0].rows;
  assert.deepEqual(rows("T | where datetime(d) + 1d < datetime('2025-01-01') | project n"), [[2]]);
  assert.deepEqual(rows('T | project next = datetime(d) + 1d, sum = n + 1, less = -n'), [[null, null, null], ['2024-01-02T00:00:00.000Z', 3, -2]]);
});

test('integer property names are charged the array slots that a copy of their object takes', () => {
  const { checkJsonShape, maxJsonIndexSlots, JsonShapeError } = limits, slots = text => checkJsonShape(text).slots;
  assert.equal(slots('{"1020":0}'), 1546);
  assert.equal(slots('{"\\u0031020":0}'), 1546);
  assert.equal(slots('{"1020" : {"1020":0}, "a":"1020"}'), 2 * 1546);
  // Past a gap of 1,024 names V8 keeps a dictionary instead, unless smaller names have extended the array.
  assert.equal(slots('{"1024":0}'), 18);
  assert.equal(slots('{"2400":0,"500":0,"1200":0}'), 3616);
  for (const name of ['01020', '1020.0', '-5', '1e2', ' 10', '10a', '99999999999', 'a1020', '\\u00']) assert.equal(slots(`{"${name}":0}`), 0, name);
  assert.equal(slots('["1020",1020]'), 0);
  const most = Math.floor(maxJsonIndexSlots / 1546);
  assert.equal(slots(listOf('{"1020":0}', most)), most * 1546);
  assert.throws(() => checkJsonShape(listOf('{"1020":0}', most + 1)), JsonShapeError);

  const responses = { 200: { description: 'ok' }, 400: { description: 'bad' }, 404: { description: 'none' }, 500: { description: 'error' }, default: {} };
  const paths = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [`/p${index}`, { get: { responses } }]));
  assert.ok(slots(JSON.stringify({ openapi: '3.0.1', paths })) < maxJsonIndexSlots);
  assert.ok(slots(listOf('{"id":"a","7":1,"42":2,"2024":3}', 10_000)) < maxJsonIndexSlots);
});

function honestTemplate() {
  const securityRules = Array.from({ length: 12 }, (_, index) => ({ name: `r${index}`, properties: { protocol: 'Tcp', sourcePortRange: '*', destinationPortRange: String(1000 + index),
    sourceAddressPrefix: '*', destinationAddressPrefix: '*', access: 'Allow', priority: 100 + index, direction: 'Inbound' } }));
  return { $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#', contentVersion: '1.0.0.0',
    resources: Array.from({ length: 800 }, (_, index) => ({ type: 'Microsoft.Network/networkSecurityGroups', apiVersion: '2023-09-01', name: `nsg${index}`, location: 'eastus',
      tags: { env: 'prod', note: 'y'.repeat(200) }, properties: { securityRules } })) };
}

test('every JSON file in the repository and an 800-resource template stay under half of each limit', async () => {
  const { checkJsonShape } = limits;
  const files = [];
  for (const directory of ['fixtures', 'examples', 'templates', 'experiments', 'integrations', 'docs', 'packages', 'extensions']) {
    for (const entry of await readdir(join(root, directory), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json') && !join(entry.parentPath, '/').includes('/node_modules/')) files.push(join(entry.parentPath, entry.name));
    }
  }
  let largest = 0, checked = 0;
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    let shape; try { shape = measure(JSON.parse(text)); } catch { continue; }
    largest = Math.max(largest, (await stat(file)).size);
    checked += 1;
    assert.ok(shape.depth <= maxDepth / 2 && Math.max(shape.values, shape.names) <= maxValues / 2 && shape.scalars <= maxNumbers / 2, `${file}: ${JSON.stringify(shape)}`);
    const { depth, ...counts } = shape, { slots, ...counted } = checkJsonShape(text);
    assert.deepEqual(counted, counts, file);
    assert.ok(slots <= limits.maxJsonIndexSlots / 2, `${file}: ${slots} slots`);
  }
  assert.ok(checked > 100 && largest > 1_600_000, `${checked} files, the largest of ${largest} bytes`);
  const template = JSON.stringify({ properties: { mode: 'Incremental', template: honestTemplate() } });
  const counts = checkJsonShape(template);
  assert.ok(counts.values > 50_000 && Math.max(...Object.values(counts)) < maxValues / 2, JSON.stringify(counts));
});

test('each listener accepts a body at the limits, refuses one past them and stores nothing', async t => {
  const env = await emulator(t, { GLOBALSTACK_STORED_RECORD_BYTES: String(256 * 1024 ** 2) });
  const accountId = provider('Microsoft.Storage/storageAccounts/shapelimits01'), topicId = provider('Microsoft.EventGrid/topics/shapetopic');
  await env.ok('PUT', accountId, '2023-05-01', { location: 'eastus', kind: 'StorageV2', sku: { name: 'Standard_LRS' }, properties: {} });
  const accountKey = (await env.ok('POST', `${accountId}/listKeys`, '2023-05-01')).json.keys[0].value;
  await env.ok('PUT', provider('Microsoft.KeyVault/vaults/kvshape01'), '2023-07-01', { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
  await env.ok('PUT', provider('Microsoft.AppConfiguration/configurationStores/cfgshape'), '2023-03-01', { location: 'eastus', sku: { name: 'standard' }, properties: {} });
  await env.ok('PUT', topicId, '2022-06-15', { location: 'eastus', properties: {} });
  const topicKey = (await env.ok('POST', `${topicId}/listKeys`, '2022-06-15', {})).json.key1;
  await env.ok('PUT', provider('Microsoft.Search/searchServices/shapesearch'), '2023-11-01', { location: 'eastus', sku: { name: 'basic' }, properties: {} });
  await env.ok('PUT', provider('Microsoft.CognitiveServices/accounts/shapesafety'), '2024-10-01', { location: 'eastus', kind: 'ContentSafety', sku: { name: 'F0' }, properties: { customSubDomainName: 'shapesafety' } });
  const safetyKey = (await env.ok('POST', `${provider('Microsoft.CognitiveServices/accounts/shapesafety')}/listKeys`, '2024-10-01')).json.key1;
  await env.ok('PUT', provider('Microsoft.Insights/components/shapeinsights'), '2020-02-02', { location: 'eastus', kind: 'web', properties: { Application_Type: 'web' } });
  const instrumentationKey = (await env.ok('GET', provider('Microsoft.Insights/components/shapeinsights'), '2020-02-02')).json.properties.InstrumentationKey;

  const vault = 'kvshape01.vault.azure.net', store = 'cfgshape.azconfig.io', search = 'shapesearch.search.windows.net', table = 'shapelimits01.table.core.windows.net';
  const tableCall = (method, path, body, contentType = 'application/json') => env.call('table', method, path, table, body, tableKeyHeaders('shapelimits01', accountKey, method, path, contentType));
  assert.equal((await tableCall('POST', '/Tables', '{"TableName":"shapes"}')).status, 201);
  const batch = body => ['--b', 'Content-Type: multipart/mixed; boundary=c', '', '--c', 'Content-Type: application/http', 'Content-Transfer-Encoding: binary', '',
    'POST https://shapelimits01.table.core.windows.net/shapes HTTP/1.1', 'Content-Type: application/json', '', body, '--c--', '--b--', ''].join('\r\n');
  const invalidArm = 'InvalidRequestContent', tooComplex = 'RequestContentTooComplex';

  // `stored` answers 404, or an empty result, unless a body was kept.
  // The body size limit of Content Safety is below its limit on numbers.
  const cases = {
    'management API': { frame: fill => `{"location":"eastus","tags":{"a":${fill}}}`, accepted: 201, code: invalidArm,
      send: (body, name) => env.arm('PUT', `${group}-${name}`, '2022-09-01', body), stored: async name => (await env.arm('GET', `${group}-${name}`, '2022-09-01')).status === 200 },
    'Key Vault secret': { frame: fill => `{"value":"v","tags":{"a":${fill}}}`, accepted: 200, code: 'BadParameter',
      send: (body, name) => env.call('keyVault', 'PUT', `/secrets/${name}?api-version=7.4`, vault, body), stored: async name => (await env.call('keyVault', 'GET', `/secrets/${name}?api-version=7.4`, vault)).status === 200 },
    'Key Vault key': { bytes: 8 * 1024 ** 2, frame: fill => `{"kty":"RSA","tags":{"a":${fill}}}`, accepted: 200, code: 'BadParameter',
      send: (body, name) => env.call('keyVault', 'POST', `/keys/${name}/create?api-version=7.4`, vault, body), stored: async name => (await env.call('keyVault', 'GET', `/keys/${name}?api-version=7.4`, vault)).status === 200 },
    'App Configuration': { bytes: 8 * 1024 ** 2, frame: fill => `{"value":"v","tags":{"a":${fill}}}`, accepted: 201, code: tooComplex,
      send: (body, name) => env.call('appConfiguration', 'PUT', `/kv/${name}?api-version=1.0`, store, body), stored: async name => (await env.call('appConfiguration', 'GET', `/kv/${name}?api-version=1.0`, store)).status === 200 },
    'Event Grid': { bytes: 8 * 1024 ** 2, frame: fill => `[{"id":"1","eventType":"a","subject":"s","eventTime":"2026-01-01T00:00:00Z","dataVersion":"1","data":{"a":${fill}}}]`, accepted: 200, code: tooComplex,
      send: body => env.call('eventGrid', 'POST', '/api/events?api-version=2018-01-01', 'shapetopic.eastus-1.eventgrid.azure.net', body, { 'aeg-sas-key': topicKey }) },
    'AI Search': { bytes: 64 * 1024 ** 2, numbers: maxVectorNumbers, frame: (fill, name) => `{"name":"${name}","fields":[{"name":"id","key":true,"type":"Edm.String"}],"corsOptions":{"a":${fill}}}`, accepted: 201, code: tooComplex,
      send: (body, name) => env.call('search', 'PUT', `/indexes('${name}')?api-version=2024-07-01`, search, body, { 'api-key': 'local-synthetic-key' }),
      stored: async name => (await env.call('search', 'GET', `/indexes('${name}')?api-version=2024-07-01`, search, undefined, { 'api-key': 'local-synthetic-key' })).status === 200 },
    'Table entity': { bytes: 4 * 1024 ** 2, frame: (fill, name) => `{"PartitionKey":"p","RowKey":"${name}","x":${fill}}`, accepted: 201, code: null,
      send: body => tableCall('POST', '/shapes', body), stored: async name => (await tableCall('GET', '/shapes')).json.value.some(entity => entity.RowKey === name) },
    'Table batch': { frame: (fill, name) => `{"PartitionKey":"p","RowKey":"${name}","x":${fill}}`, accepted: 202, code: 'InvalidInput',
      send: body => tableCall('POST', '/$batch', batch(body), 'multipart/mixed; boundary=b'), stored: async name => (await tableCall('GET', '/shapes')).json.value.some(entity => entity.RowKey === name) },
    'Application Insights': { frame: fill => `[{"name":"e","time":"${new Date().toISOString()}","iKey":"${instrumentationKey}","data":{"baseType":"EventData","baseData":{"name":"e","properties":{"a":${fill}}}}}]`, accepted: 200, code: null,
      send: body => env.call('appInsights', 'POST', '/v2/track', undefined, body) },
    'Content Safety': { numbers: null, frame: fill => `{"blocklistItems":${fill}}`, code: 'InvalidRequestBody', acceptedCode: true,
      send: body => env.call('cognitive', 'PATCH', '/contentsafety/text/blocklists/shape?api-version=2024-09-01', 'shapesafety.cognitiveservices.azure.com', body, { 'ocp-apim-subscription-key': safetyKey }) },
  };
  const registryId = provider('Microsoft.ContainerRegistry/registries/shapereg');
  await env.ok('PUT', registryId, '2023-07-01', { location: 'eastus', sku: { name: 'Basic' }, properties: { adminUserEnabled: true } });
  const admin = (await env.ok('POST', `${registryId}/listCredentials`, '2023-07-01')).json;
  const registryCall = (method, name, body) => env.call('arm', method, `/v2/app/manifests/${name}`, 'shapereg.azurecr.io', body, { 'content-type': 'application/vnd.oci.image.index.v1+json',
    authorization: `Basic ${Buffer.from(`${admin.username}:${admin.passwords[0].value}`).toString('base64')}` });
  cases['Container Registry manifest'] = { frame: fill => `{"schemaVersion":2,"manifests":[],"annotations":{"a":${fill}}}`, accepted: 201, code: 'MANIFEST_INVALID',
    send: (body, name) => registryCall('PUT', name, body), stored: async name => (await registryCall('GET', name)).status === 200 };
  await env.ok('PUT', provider('Microsoft.CognitiveServices/accounts/shapelang'), '2024-10-01', { location: 'eastus', kind: 'TextAnalytics', sku: { name: 'S' }, properties: { customSubDomainName: 'shapelang' } });
  const languageKey = (await env.ok('POST', `${provider('Microsoft.CognitiveServices/accounts/shapelang')}/listKeys`, '2024-10-01')).json.key1;
  cases.Language = { frame: fill => `{"kind":"PiiEntityRecognition","analysisInput":{"documents":${fill}}}`, code: 'InvalidRequestBodyFormat', acceptedCode: true,
    send: body => env.call('cognitive', 'POST', '/language/:analyze-text?api-version=2023-04-01', 'shapelang.cognitiveservices.azure.com', body, { 'ocp-apim-subscription-key': languageKey }) };
  await env.ok('PUT', `${accountId}/queueServices/default/queues/shapes`, '2023-05-01', { properties: {} });
  const queue = 'shapelimits01.queue.core.windows.net', queueDate = new Date().toUTCString(), message = `<QueueMessage><MessageText>${'x'.repeat(512 * 1024)}</MessageText></QueueMessage>`;
  const queueSignature = createHmac('sha256', Buffer.from(accountKey, 'base64')).update(['POST', '', '', message.length, '', 'application/xml', '', '', '', '', '', '', `x-ms-date:${queueDate}`, 'x-ms-version:2023-11-03', '/shapelimits01/shapes/messages'].join('\n')).digest('base64');
  const longMessage = await env.call('queue', 'POST', '/shapes/messages', queue, message, { 'x-ms-date': queueDate, 'x-ms-version': '2023-11-03', 'content-type': 'application/xml', authorization: `SharedKey shapelimits01:${queueSignature}` });
  assert.deepEqual([longMessage.status, longMessage.text.includes('RequestBodyTooLarge')], [413, true], longMessage.text.slice(0, 300));
  let refusals = 0;
  for (const [name, item] of Object.entries(cases)) {
    await t.test(name, async () => {
      for (const kind of ['Depth', 'Values', ...(item.numbers === null ? [] : ['Numbers'])]) {
        const label = `${name}-${kind}`.toLowerCase().replaceAll(' ', '-');
        const over = await item.send(edges(fill => item.frame(fill, `${label}-over`), item.numbers ?? maxNumbers)[`over${kind}`], `${label}-over`);
        refusals += 1;
        assert.equal(over.status, 400, `${kind}: ${over.text.slice(0, 300)}`);
        if (item.code) assert.ok(over.text.includes(item.code), over.text.slice(0, 300));
        await env.healthy(`${name} ${kind}`);
        if (item.stored) assert.equal(await item.stored(`${label}-over`), false, `${kind}: a refused body was stored`);
        const at = await item.send(edges(fill => item.frame(fill, `${label}-at`), item.numbers ?? maxNumbers)[`at${kind}`], `${label}-at`);
        if (item.acceptedCode) assert.ok(!at.text.includes(item.code), at.text.slice(0, 300));
        else assert.equal(at.status, item.accepted, `${kind}: ${at.text.slice(0, 300)}`);
        if (item.stored) assert.equal(await item.stored(`${label}-at`), true, `${kind}: an accepted body was not stored`);
      }
      if (item.bytes) {
        const label = `${name}-bytes`.toLowerCase().replaceAll(' ', '-'), long = await item.send(item.frame(`"${'x'.repeat(item.bytes)}"`, label), label);
        assert.equal(long.status, 413, long.text.slice(0, 300));
        await env.healthy(`${name} bytes`);
        if (item.stored) assert.equal(await item.stored(label), false, 'a body over the size limit was stored');
      }
    });
  }

  await t.test('a template sent as a string, and one built by json()', async () => {
    const deployment = (name, template) => env.arm('PUT', provider(`Microsoft.Resources/deployments/${name}`), '2022-09-01', { properties: { mode: 'Incremental', template } });
    const frame = fill => `{"$schema":"https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#","contentVersion":"1.0.0.0","metadata":{"a":${fill}},"resources":[]}`;
    const { atDepth, overDepth, overValues } = edges(frame);
    for (const [name, template] of [['depth', overDepth], ['values', overValues]]) {
      const refused = await deployment(`inline-${name}`, template);
      assert.deepEqual([refused.status, refused.json?.error?.code], [400, invalidArm], refused.text.slice(0, 300));
      assert.equal((await env.arm('GET', provider(`Microsoft.Resources/deployments/inline-${name}`), '2022-09-01')).status, 404);
    }
    assert.ok((await deployment('inline-at', atDepth)).status < 300);
    const built = await deployment('built', { ...JSON.parse(frame('0')), outputs: { o: { type: 'array', value: `[json('${nested(maxDepth + 1)}')]` } } });
    assert.equal(built.status, 400, built.text.slice(0, 300));
  });

  await t.test('the refusals are completed requests in the activity log', async () => {
    const requests = [];
    for (let after = 0; after !== null;) {
      const page = (await env.grader(`/activity?limit=1000&after=${after}`)).json;
      requests.push(...page.entries);
      after = page.nextAfter;
    }
    assert.ok(answered(requests).filter(request => request.status === 400).length >= refusals);
    assert.equal((await env.grader('/summary')).json.activity.inFlight, 0);
  });
});

test('routers that the emulator opens inside another listener, or behind a sign-in, hold the same limits', async t => {
  const serve = async server => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return server.address().port;
  };
  const headers = { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/json' };
  const check = async (name, frame, post, accepted, code, numbers) => t.test(name, async () => {
    const bodies = edges(frame, numbers);
    for (const kind of ['Depth', 'Values', 'Numbers']) {
      const over = await post(bodies[`over${kind}`]);
      assert.equal(over.status, 400, `${kind}: ${JSON.stringify(over).slice(0, 300)}`);
      if (code) assert.ok(JSON.stringify(over).includes(code), JSON.stringify(over).slice(0, 300));
      const at = await post(bodies[`at${kind}`]);
      assert.equal(at.status, accepted, `${kind}: ${JSON.stringify(at).slice(0, 300)}`);
    }
    if (code === 'RequestContentTooComplex') assert.equal((await post(frame(`"${'x'.repeat(8 * 1024 ** 2)}"`))).status, 413);
  });

  const twins = createDigitalTwinsRouter();
  twins.registerInstance({ instanceName: 'twins' });
  const twinsPort = await serve(createDigitalTwinsRouterServer(twins));
  const putTwin = (route, body) => send(twinsPort, 'PUT', `/digitaltwins/${route}?api-version=2023-10-31`, { host: 'twins.api.eastus.digitaltwins.azure.net', headers, body });
  await t.test('Digital Twins twin depth', async () => {
    const over = await putTwin('t1', `{"a":${nested(maxDepth)}}`);
    assert.equal(over.status, 400);
    assert.equal(over.json.error.code, 'RequestContentTooComplex');
    assert.equal((await putTwin('t1', `{"a":${nested(maxDepth - 1)}}`)).status, 200);
  });
  await check('Digital Twins relationships', fill => `{"$targetId":"t1","a":${fill}}`, body => putTwin('t1/relationships/r1', body), 200, 'RequestContentTooComplex');

  const hubs = createEventHubsRouter();
  hubs.registerNamespace({ namespaceName: 'ns' });
  hubs.registerEventHub({ namespaceName: 'ns', eventHubName: 'hub' });
  const hubsPort = await serve(createEventHubsRouterServer(hubs));
  await check('Event Hubs', fill => `{"body":{"a":${fill}}}`, body => send(hubsPort, 'POST', '/_globalstack/event-hubs/namespaces/ns/eventhubs/hub/events', { headers, body }), 201, 'RequestContentTooComplex');

  const functions = createFunctionsRouter();
  functions.registerApp({ appName: 'shapeapp' });
  functions.registerFunctionResource({ appName: 'shapeapp', functionName: 'echo', config: { bindings: [{ type: 'httpTrigger', route: 'echo', authLevel: 'anonymous', methods: ['post'] }] } });
  const functionsPort = await serve(createFunctionsRouterServer(functions));
  process.env.GLOBALSTACK_FUNCTIONS_ECHO = 'on';
  t.after(() => { delete process.env.GLOBALSTACK_FUNCTIONS_ECHO; });
  await check('Functions', fill => `{"a":${fill}}`, body => send(functionsPort, 'POST', '/api/echo', { host: 'shapeapp.azurewebsites.net', headers, body }), 200, 'RequestContentTooComplex');

  await t.test('Front Door', async () => {
    const edge = new EdgeRouter();
    let received = 0;
    const origin = await serve(http.createServer((req, res) => { received = 0; req.on('data', chunk => { received += chunk.length; }); req.on('end', () => res.writeHead(201).end()); }));
    edge.registerEndpoint({ endpointName: 'shape', hostName: 'shape.azurefd.net', kind: 'frontdoor', proxyMode: 'http-forward', origins: [{ name: 'origin', hostName: '127.0.0.1', httpPort: origin }] });
    const port = await serve(http.createServer(edge.handler()));
    // A block of a blob upload may have 32 MiB and a whole blob 256 MiB.
    assert.equal((await send(port, 'PUT', '/', { host: 'shape.azurefd.net', body: Buffer.alloc(33 * 1024 ** 2) })).status, 201);
    assert.equal(received, 33 * 1024 ** 2);
    assert.equal((await send(port, 'PUT', '/', { host: 'shape.azurefd.net', body: Buffer.alloc(256 * 1024 ** 2 + 1) })).status, 413);
  });

  const iot = createIotHubRouter();
  iot.registerHub({ hubName: 'shapehub', hostName: 'shapehub.azure-devices.net' });
  const iotPort = await serve(createIotHubRouterServer(iot));
  const iotCall = (method, path, body) => send(iotPort, method, `${path}?api-version=2021-04-12`, { host: 'shapehub.azure-devices.net', headers, body });
  await check('IoT Hub', fill => `{"deviceId":"d1","x":${fill}}`, body => iotCall('PUT', '/devices/d1', body), 200, 'RequestContentTooComplex');

  const itemPath = 'dbs/db/colls/items', documentHeaders = (account, verb, type, link) => {
    const date = new Date().toUTCString();
    const signature = createHmac('sha256', Buffer.from(listKeysResultForResourceId(account).primaryMasterKey, 'base64')).update([verb, type, link, date.toLowerCase(), '', ''].join('\n')).digest('base64');
    return { 'x-ms-version': '2018-12-31', 'x-ms-date': date, 'x-ms-documentdb-partitionkey': '["x"]', 'content-type': 'application/json', authorization: encodeURIComponent(`type=master&ver=1.0&sig=${signature}`) };
  };

  await t.test('Cosmos DB items', async () => {
    const id = provider('Microsoft.DocumentDB/databaseAccounts/memory'), store = new ResourceStore(), created = [];
    store.resources.set(id.toLowerCase(), { id, name: 'memory', type: 'Microsoft.DocumentDB/databaseAccounts', properties: {} });
    store.resources.set(`${id}/sqlDatabases/db`.toLowerCase(), {});
    store.resources.set(`${id}/sqlDatabases/db/containers/items`.toLowerCase(), { properties: { resource: { partitionKey: { paths: ['/pk'] } } } });
    const port = await serve(http.createServer(createCosmosItemHandler({ resourceStore: store, itemStore: { read: async () => null, create: async key => { created.push(key.id); return true; } } })));
    const { overDepth } = edges(fill => `{"id":"d1","pk":"x","a":${fill}}`);
    const refused = await send(port, 'POST', `/${itemPath}/docs`, { host: 'memory.documents.azure.com', headers: documentHeaders(id, 'post', 'docs', itemPath), body: overDepth });
    assert.deepEqual([refused.status, created], [400, []], refused.text);
  });

  const registryId = provider('Microsoft.ContainerRegistry/registries/shapereg'), registryStore = new ResourceStore();
  const registryResource = { id: registryId, name: 'shapereg', type: 'Microsoft.ContainerRegistry/registries', properties: { adminUserEnabled: true } };
  registryStore.resources.set(registryId.toLowerCase(), registryResource);
  const registry = createRegistryDistribution(registryStore);
  const admin = listActionResultForResourceId(registryId, 'listCredentials');
  const registryPort = await serve(http.createServer((req, res) => registry.handler(req)(req, res)));
  await check('Container Registry', fill => `{"schemaVersion":2,"manifests":[],"a":${fill}}`, body => send(registryPort, 'PUT', '/v2/app/manifests/v1', { host: 'shapereg.azurecr.io',
    headers: { 'content-type': 'application/vnd.oci.image.index.v1+json', authorization: `Basic ${Buffer.from(`${admin.username}:${admin.passwords[0].value}`).toString('base64')}` }, body }), 201, 'MANIFEST_INVALID');

  await t.test('API Management refuses such a body before the policies and the backend', async () => {
    let hits = 0;
    const backend = await serve(http.createServer((req, res) => { hits += 1; req.resume(); req.on('end', () => res.end('{}')); }));
    const router = createApiManagementRouter();
    router.registerService({ serviceName: 'shapegw', gatewayUrl: 'https://shapegw.azure-api.net' });
    router.registerApi({ serviceName: 'shapegw', apiId: 'api', properties: { path: 'api', serviceUrl: `http://127.0.0.1:${backend}`, subscriptionRequired: false } });
    router.registerOperation({ serviceName: 'shapegw', apiId: 'api', operationId: 'op', properties: { method: 'POST', urlTemplate: '/items' } });
    router.registerPolicy({ serviceName: 'shapegw', apiId: 'api', xml: '<policies><outbound><set-header name="x-seen" exists-action="override"><value>yes</value></set-header></outbound></policies>' });
    router.registerApi({ serviceName: 'shapegw', apiId: 'tools', properties: { path: 'tools', type: 'mcp', subscriptionRequired: false, mcpTools: [] } });
    const port = await serve(createApiManagementRouterServer(router));
    const post = (path, body) => send(port, 'POST', path, { host: 'shapegw.azure-api.net', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body });
    const bodies = edges(fill => `{"a":${fill}}`, maxVectorNumbers);
    for (const kind of ['Depth', 'Values', 'Numbers']) {
      const refused = await post('/api/items', bodies[`over${kind}`]);
      assert.deepEqual([refused.status, refused.json?.error?.code], [400, 'RequestContentTooComplex'], refused.text.slice(0, 300));
    }
    assert.equal(hits, 0);
    for (const kind of ['Depth', 'Values', 'Numbers']) assert.equal((await post('/api/items', bodies[`at${kind}`])).status, 200);
    assert.equal(hits, 3);
    const rpc = edges(fill => `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"a":${fill}}}`);
    for (const kind of ['Depth', 'Values']) {
      assert.equal((await post('/tools/mcp', rpc[`over${kind}`])).json?.error?.code, -32700);
      assert.notEqual((await post('/tools/mcp', rpc[`at${kind}`])).json?.error?.code, -32700);
    }
  });

  await t.test('a table batch counts all its entities together', () => {
    const entity = (row, count) => ['Content-Type: application/http', 'Content-Transfer-Encoding: binary', '', 'POST https://acct.table.core.windows.net/shapes HTTP/1.1',
      'Content-Type: application/json', '', `{"PartitionKey":"p","RowKey":"${row}","x":[${'0,'.repeat(count)}0]}`].join('\r\n');
    const batch = count => `--b\r\nContent-Type: multipart/mixed; boundary=c\r\n\r\n--c\r\n${entity('1', count)}\r\n--c\r\n${entity('2', count)}\r\n--c--\r\n--b--\r\n`;
    assert.equal(parseTableBatch(batch(100_000), 'multipart/mixed; boundary=b', 'acct').length, 2);
    assert.throws(() => parseTableBatch(batch(130_000), 'multipart/mixed; boundary=b', 'acct'), { code: 'InvalidInput' });
  });

  const databricks = await workspaceFixture(t);
  await check('Databricks', fill => `{"scope":"s","a":${fill}}`, async body => {
    const answer = await databricks.api('POST', '/api/2.0/secrets/scopes/create', JSON.parse(body));
    return { ...answer, status: answer.body?.error_code === 'RESOURCE_ALREADY_EXISTS' ? 200 : answer.status };
  }, 200, 'MALFORMED_REQUEST');

  const entra = await entraFixture(t), graphToken = await entra.adminToken();
  await check('Microsoft Graph', fill => `{"displayName":"app","a":${fill}}`, async body => {
    const answer = await entra.call(graphToken, 'POST', '/applications', JSON.parse(body));
    return { ...answer, status: answer.status === 400 && JSON.stringify(answer.body).includes('Unable to read JSON') ? 400 : 201 };
  }, 201, 'Unable to read JSON');

  await t.test('Static Web Apps configuration', async () => {
    const env = await startEnvironment(t), site = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/swa/providers/Microsoft.Web/staticSites/shape';
    await env.armCall('PUT', site, { location: 'westus2', sku: { name: 'Standard', tier: 'Standard' }, properties: {} });
    const { overDepth } = edges(fill => `{"a":${fill}}`);
    const refused = await deploy(env, site, { 'index.html': 'hello', 'staticwebapp.config.json': overDepth });
    assert.equal(refused.status, 400, refused.body);
    assert.match(refused.body, /InvalidConfiguration/);
    const tooLarge = await deploy(env, site, { 'index.html': 'hello', 'staticwebapp.config.json': ' '.repeat(1024 ** 2) + '{}' });
    assert.equal(tooLarge.status, 400, tooLarge.body);
    assert.match(tooLarge.body, /larger than 1048576 bytes/);
  });
});

test('the bodies that stopped or stalled the emulator are refused at once', async t => {
  const vaultId = provider('Microsoft.KeyVault/vaults/kvshape02'), vault = 'kvshape02.vault.azure.net';
  const makeVault = env => env.ok('PUT', vaultId, '2023-07-01', { location: 'eastus', properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });

  await t.test('14 KB of nested arrays in a Key Vault tag', async t => {
    const env = await emulator(t);
    await makeVault(env);
    const body = `{"value":"a","tags":{"a":${nested(7000)}}}`;
    assert.equal((await env.call('keyVault', 'PUT', '/secrets/deep?api-version=7.4', vault, body)).status, 400);
    await env.healthy('Key Vault nesting');
    assert.equal((await env.call('keyVault', 'GET', '/secrets/deep?api-version=7.4', vault)).status, 404);
  });

  await t.test('7.9 MiB of empty objects in a management API body', async t => {
    const env = await emulator(t);
    const body = `{"location":"eastus","tags":{"a":[${'{},'.repeat(Math.floor(7.9 * 1024 ** 2 / 3))}{}]}}`;
    const refused = await env.arm('PUT', `${group}-objects`, '2022-09-01', body);
    assert.deepEqual([refused.status, refused.json?.error?.code], [400, 'InvalidRequestContent'], refused.text.slice(0, 300));
    await env.healthy('ARM objects');
    assert.equal((await env.arm('GET', `${group}-objects`, '2022-09-01')).status, 404);
  });

  await t.test('two million of any kind of value in a management API and a Key Vault body', async t => {
    const env = await emulator(t);
    await makeVault(env);
    for (const item of ['[]', '0', 'null', '""', '"a"']) {
      const list = listOf(item, Math.min(2_000_000, Math.floor(7.9 * 1024 ** 2 / (item.length + 1))));
      assert.equal((await env.arm('PUT', `${group}-many`, '2022-09-01', `{"location":"eastus","tags":{"a":${list}}}`)).status, 400, item);
      await env.healthy(`management API ${item}`);
      assert.equal((await env.call('keyVault', 'PUT', '/secrets/many?api-version=7.4', vault, `{"value":"a","tags":{"a":${list}}}`)).status, 400, item);
      await env.healthy(`Key Vault ${item}`);
    }
  });

  await t.test('objects with an integer name, which take 12 KB each when copied', async t => {
    const env = await emulator(t), search = 'shapeindex.search.windows.net', key = { 'api-key': 'local-synthetic-key' };
    await makeVault(env);
    await env.ok('PUT', provider('Microsoft.Search/searchServices/shapeindex'), '2023-11-01', { location: 'eastus', sku: { name: 'basic' }, properties: {} });
    const sends = {
      'management API': list => env.arm('PUT', `${group}-index`, '2022-09-01', `{"location":"eastus","tags":{"a":${list}}}`),
      'AI Search': list => env.call('search', 'PUT', "/indexes('i')?api-version=2024-07-01", search, `{"name":"i","fields":[{"name":"id","key":true,"type":"Edm.String"}],"corsOptions":${list}}`, key),
      'Key Vault': list => env.call('keyVault', 'PUT', '/secrets/index?api-version=7.4', vault, `{"value":"a","tags":{"a":${list}}}`),
    };
    for (const [name, put] of Object.entries(sends)) {
      for (const item of ['{"1020":0}', '{"\\u0031020":0}']) assert.equal((await put(listOf(item, 10_000))).status, 400, name);
      await env.healthy(name);
    }
    const dictionaries = Array.from({ length: 248_000 }, (_, index) => `{"${2 ** 31 + index}":0.5}`).join(',');
    assert.equal((await sends['management API'](`[${dictionaries}]`)).status, 400);
    await env.healthy('dictionaries');
    const most = listOf('{"1020":0}', Math.floor(limits.maxJsonIndexSlots / 1546));
    for (const [name, put] of Object.entries(sends)) {
      const stored = await put(most);
      assert.ok(stored.status < 300, `${name}: ${stored.text.slice(0, 300)}`);
      await env.healthy(`${name}, accepted`);
    }
    assert.equal((await env.grader('/resources')).status, 200);
    await env.healthy('resource list');
    assert.equal((await env.grader('/snapshots/index', 'PUT')).status, 201);
    await env.healthy('snapshot');
    assert.ok((await env.grader('/seal', 'POST')).status < 300);
    assert.equal((await env.grader('/seal/resources')).status, 200);
    await env.healthy('seal');
  });

  await t.test('a repeated unquoted template key, and a form of many fields', async t => {
    const env = await emulator(t);
    await env.arm('PUT', `${group}-repeated`, '2022-09-01', `{"a":1${',template:1'.repeat(200_000)}`);
    await env.healthy('repeated template key');
    const form = await send(env.ports.arm, 'PUT', `${group}-form?api-version=2022-09-01`, { headers: { authorization: 'Bearer globalstack-local-token', 'content-type': 'application/x-www-form-urlencoded' },
      body: Array.from({ length: 500_000 }, (_, index) => index).join('&') });
    assert.equal(form.status, 400, form.text.slice(0, 300));
    await env.healthy('form fields');
  });

  await t.test('15 KB of gzip that expands to millions of values, line breaks or bytes', async t => {
    const env = await emulator(t);
    const track = text => env.call('appInsights', 'POST', '/v2/track', undefined, gzipSync(text), { 'content-encoding': 'gzip' });
    const objects = `[${'{},'.repeat(5_000_000)}{}]`;
    assert.ok(gzipSync(objects).length < 16_000);
    assert.equal((await track(objects)).status, 400);
    await env.healthy('gzip of objects');
    assert.ok((await track(`{}${'\n'.repeat(15 * 1024 ** 2)}{}`)).status < 500);
    await env.healthy('gzip of line breaks');
    const tooLarge = await track(' '.repeat(64 * 1024 ** 2));
    assert.deepEqual([tooLarge.status, tooLarge.json?.error?.code], [413, 'PayloadTooLarge'], tooLarge.text);
    const query = text => env.call('appInsights', 'POST', '/v1/apps/any/query', undefined, gzipSync(text), { 'content-encoding': 'gzip', 'x-api-key': 'local' });
    const largeQuery = await query(' '.repeat(64 * 1024 ** 2)), badQuery = await query('{');
    assert.deepEqual([largeQuery.status, largeQuery.json?.error?.code], [413, 'PayloadTooLarge'], largeQuery.text);
    assert.deepEqual([badQuery.status, badQuery.json?.error?.code], [400, 'BadArgumentError'], badQuery.text);
    await env.healthy('gzip past the size limit');
  });
});

test('compressed cloud-init data is expanded to 16 MiB at most', () => {
  assert.match(cloudInitScript(gzipSync('#!/bin/sh\necho ok\n').toString('base64')).script, /part-001/);
  assert.throws(() => cloudInitScript(gzipSync(Buffer.alloc(17 * 1024 ** 2, 97)).toString('base64')), { code: 'ERR_BUFFER_TOO_LARGE' });
});

test('an 800-resource template deploys', async t => {
  const env = await emulator(t);
  const id = provider('Microsoft.Resources/deployments/honest');
  const deployed = await env.arm('PUT', id, '2022-09-01', { properties: { mode: 'Incremental', template: honestTemplate() } });
  assert.ok(deployed.status < 300, deployed.text.slice(0, 300));
  let state;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    state = (await env.arm('GET', id, '2022-09-01')).json?.properties?.provisioningState;
    if (['Succeeded', 'Failed'].includes(state)) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(state, 'Succeeded');
  assert.equal((await env.grader('/summary')).json.resources.count >= 800, true);
});

test('1,000 documents with vectors of 1,536 dimensions are one AI Search upload', async t => {
  const env = await emulator(t), host = 'shapevectors.search.windows.net', headers = { 'api-key': 'local-synthetic-key' }, version = '?api-version=2024-07-01';
  await env.ok('PUT', provider('Microsoft.Search/searchServices/shapevectors'), '2023-11-01', { location: 'eastus', sku: { name: 'basic' }, properties: {} });
  const call = (method, path, body) => env.call('search', method, `/indexes('vectors')${path}${version}`, host, JSON.stringify(body), headers);
  const made = await call('PUT', '', { name: 'vectors', fields: [{ name: 'id', type: 'Edm.String', key: true },
    { name: 'embedding', type: 'Collection(Edm.Single)', searchable: true, dimensions: 1536, vectorSearchProfile: 'p' }],
  vectorSearch: { algorithms: [{ name: 'a', kind: 'exhaustiveKnn' }], profiles: [{ name: 'p', algorithm: 'a' }] } });
  assert.equal(made.status, 201, made.text);
  const vector = row => Array.from({ length: 1536 }, (_, index) => Number(((((row + 1) * 7919 + index * 104729) % 9_999_991 + 1) / 1e7).toFixed(7)));
  const uploaded = await call('POST', '/docs/search.index', { value: Array.from({ length: 1000 }, (_, row) => ({ '@search.action': 'upload', id: `d${row}`, embedding: vector(row) })) });
  assert.equal(uploaded.status, 200, uploaded.text.slice(0, 300));
  assert.ok(uploaded.json.value.length === 1000 && uploaded.json.value.every(item => item.status));
  await env.healthy('vector upload');
  const found = await call('POST', '/docs/search.post.search', { select: 'id', vectorQueries: [{ kind: 'vector', fields: 'embedding', k: 1, vector: vector(617) }] });
  assert.deepEqual([found.status, found.json?.value?.map(item => item.id)], [200, ['d617']], found.text.slice(0, 300));
});
