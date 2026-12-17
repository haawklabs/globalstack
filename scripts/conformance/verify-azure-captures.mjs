import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { azureError, classifyAzureCapture } from '../../packages/conformance/src/azure-capture-classification.mjs';
import { contexts, maskIds, replayRequest } from '../../packages/conformance/src/azure-request-replay.mjs';
import { replayWrite } from '../../packages/conformance/src/azure-accepted-writes.mjs';

const fixtures = new URL('../../fixtures/', import.meta.url);
const json = async name => JSON.parse(await readFile(new URL(name, fixtures), 'utf8'));
const { expectations, expectationCount } = await json('local-expectations/azure-derived-local-expectations.json');
const snapshots = await json('local-expectations/azure-provider-snapshots.json');
const { ids } = await json('local-expectations/message-mismatches.json');
const manifest = new Map(expectations.map(e => [e.id, e]));
assert.deepEqual(ids, [], 'Error message exceptions are disabled');
assert.equal(manifest.size, expectationCount);
assert.equal(manifest.size, expectations.length);
assert.ok(!process.env.GLOBALSTACK_AZURE_CREATE_RESPONSES || process.env.GLOBALSTACK_AZURE_CREATE_RESPONSES === 'captured',
  'Run verification with the default create responses.');

function select(item, depth) {
  if (manifest.has(item.id)) return 'manifest';
  if (depth === 'provider-accepted' && item.request.method === 'PUT') return 'create';
  if (depth === 'capture-infrastructure-gap') return 'environment';
  if (depth === 'subscription-or-provider-readiness') return item.response.status === 409 ? 'registration' : 'version';
  if (depth === 'provider-accepted') return 'collection';
  return 'additional-rejection';
}

function collectionFields(item, body) {
  const values = body?.value;
  if (!Array.isArray(values)) return { collection: false };
  if (item.resourceType.endsWith('/roleDefinitions')) {
    // The independent local catalogue includes newer roles and renamed roles.
    const ids = new Set(values.filter(r => r.type === item.resourceType && r.properties?.type === 'BuiltInRole').map(r => r.name));
    return { collection: true, capturedRolesPresent: item.response.body.value.filter(r => ids.has(r.name)).length };
  }
  return { collection: true, entries: values.map(r => ({
    type: r.type, principalType: r.properties?.principalType, role: r.properties?.roleDefinitionId?.split('/').at(-1),
  })) };
}

async function compare(item, suite) {
  if (suite === 'create') {
    const { expected, observed, differences, polled, finalGet } = await replayWrite(item);
    return { expected, observed, differences, polled, finalGet };
  }
  const error = azureError(item);
  const expected = { status: item.response.status, errorCode: error?.code ?? null, message: error?.message ?? null };
  if (suite === 'manifest') {
    // A stale generated expectation must fail even when the emulator agrees with it.
    const saved = manifest.get(item.id);
    const { method, path, body } = item.request;
    assert.deepEqual(saved.request, { method, path, body: body ?? null }, item.id);
    assert.deepEqual(saved.expected, expected, item.id);
    for (const k of ['capabilityId', 'resourceType', 'varianceId', 'operation', 'location']) assert.equal(saved[k], item[k], item.id);
    assert.deepEqual(saved.setup ?? [], item.setup ?? [], item.id);
  }
  const date = item.capturedAt.slice(0, 10);
  // Only version errors depend on time-specific provider diagnostics.
  const response = await replayRequest(item, undefined, suite === 'version' ? snapshots[date] : null);
  const fields = { status: expected.status };
  const observed = { status: response.status };
  if (suite === 'collection' && item.request.method === 'GET') {
    fields.body = collectionFields(item, item.response.body);
    observed.body = collectionFields(item, response.body);
  } else if (expected.status >= 200 && expected.status < 300) {
    fields.body = item.response.body;
    observed.body = response.body;
  }
  if (item.response.body?.Code) {
    fields.errorCode = item.response.body.Code;
    fields.message = maskIds(item.response.body.Message);
    observed.errorCode = response.body?.Code;
    observed.message = maskIds(response.body?.Message);
  } else if (item.response.body?.errors) {
    // RFC 9110 problem details. Ignore trace identifiers in extensions.
    const problem = body => ({ status: body?.status, type: body?.type, title: body?.title, errors: body?.errors });
    fields.problem = problem(item.response.body);
    observed.problem = problem(response.body);
  }
  if (expected.errorCode != null) {
    fields.errorCode = expected.errorCode;
    observed.errorCode = response.errorCode;
  }
  if (expected.message != null) {
    fields.message = maskIds(expected.message);
    observed.message = maskIds(response.message);
  }
  const differences = Object.keys(fields).filter(k => !isDeepStrictEqual(fields[k], observed[k]));
  const result = { expected: fields, observed, differences };
  if (suite === 'version') {
    const current = await replayRequest(item);
    result.catalogDate = date;
    result.defaultCatalog = { status: current.status, errorCode: current.errorCode, message: maskIds(current.message) };
    result.defaultDifferences = Object.keys(fields).filter(k => !isDeepStrictEqual(fields[k], result.defaultCatalog[k]));
    assert.equal(current.status, expected.status);
    assert.equal(current.errorCode, expected.errorCode);
  }
  return result;
}

const rows = [];
const names = (await readdir(new URL('azure-captures/', fixtures))).filter(n => n.endsWith('.json')).sort();
for (const name of names) {
  const raw = await readFile(new URL('azure-captures/' + name, fixtures));
  const item = JSON.parse(raw);
  assert.equal(name, item.id + '.json');
  assert.equal(item.target, 'azure');
  const { depth } = classifyAzureCapture(item);
  assert.equal(item.globalstack.validationDepth, depth, item.id);
  const suite = select(item, depth);
  const row = { id: item.id, context: contexts.get(item.id) ?? 'default', sha256: createHash('sha256').update(raw).digest('hex'),
    capability: item.capabilityId, method: item.request.method, suite };
  rows.push(row);
  Object.assign(row, await compare(item, suite));
  row.result = row.differences.length ? 'failed' : 'matched';
}
const count = fn => rows.filter(fn).length;
assert.equal(count(r => r.suite === 'manifest'), manifest.size);
assert.equal(count(r => contexts.has(r.id)), contexts.size);
const summary = {
  inventory: rows.length,
  manifest: count(r => r.suite === 'manifest'),
  creates: count(r => r.suite === 'create'),
  versions: count(r => r.suite === 'version'),
  matched: count(r => r.result === 'matched'),
  statusMatches: count(r => r.expected.status === r.observed.status),
  currentCatalogMatches: count(r => !(r.defaultDifferences ?? r.differences).length),
  statusOnly: count(r => Object.keys(r.expected).length === 1),
  problemChecks: count(r => Boolean(r.expected.problem)),
  defaultVersionMessages: count(r => r.suite === 'version' && r.defaultCatalog.message === r.expected.message),
  environment: count(r => r.suite === 'environment'),
  codeChecks: count(r => r.expected.errorCode != null),
  messageChecks: count(r => r.expected.message != null),
  failed: count(r => r.result === 'failed'),
  excluded: count(r => r.result === 'excluded'),
};
console.log(JSON.stringify({ summary, rows }, null, 2));
for (const row of rows.filter(r => r.result === 'failed')) console.error(row.id, row.differences);
if (summary.failed) process.exitCode = 1;
// Protect the release coverage even when a generated manifest is regenerated from fewer fixtures.
assert.ok(summary.manifest >= 489 && summary.creates >= 28 && summary.versions >= 48 && summary.inventory >= 932 && !summary.excluded);
