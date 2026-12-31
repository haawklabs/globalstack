import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { errorCatalog } from '../../core/src/error-catalog.mjs';
import { emulator, group, send, subscriptionId } from './support/limited-emulator.mjs';

const root = new URL('../../../', import.meta.url);
const read = path => JSON.parse(readFileSync(new URL(path, root), 'utf8'));
const bin = fileURLToPath(new URL('bin/globalstack.mjs', root));
// No endpoint is set and nothing is started: the command must not need an emulator.
const explain = (args, input = '') => spawnSync(process.execPath, [bin, 'explain', ...args], { encoding: 'utf8', input, env: { PATH: process.env.PATH, HOME: process.env.HOME } });

// Valid JSON that a search without a depth limit cannot walk.
const nested = '{"a":'.repeat(6000) + '1' + '}'.repeat(6000);

// Every error Azure answered in the captures, as { file, code, message }.
const captured = [];
function collect(value, file) {
  if (typeof value === 'string') {
    for (const [, code, message] of value.matchAll(/<Code>(\w+)<\/Code><Message>([^<]*)/g)) captured.push({ file, code, message });
  } else if (value !== null && typeof value === 'object') {
    const code = value.code ?? value['x-ms-error-code'];
    if (/^\w+$/.test(code ?? '')) captured.push({ file, code, message: typeof value.message === 'string' ? value.message : undefined });
    for (const [key, child] of Object.entries(value)) if (key !== 'request') collect(child, file);
  }
}
for (const directory of ['azure-captures', 'azure-scenario-captures', 'azure-lifecycle-captures', 'azure-storage-data-plane-captures', 'network-rule-boundaries']) {
  for (const name of readdirSync(new URL(`fixtures/${directory}/`, root))) if (name.endsWith('.json')) collect(read(`fixtures/${directory}/${name}`), name);
}

test('every entry has a cause and a fix, marks what only the emulator answers and links to pages that exist', () => {
  for (const [code, entry] of Object.entries(errorCatalog())) {
    for (const field of ['cause', 'fix']) assert.ok(entry[field]?.trim(), `${code} has no ${field}`);
    assert.equal(entry.emulatorOnly === true, /^(GlobalStack|HostNotAllowed$|OriginNotAllowed$)/.test(code), code);
    const [, page, anchor] = /^https:\/\/github\.com\/haawklabs\/globalstack\/blob\/main\/([^#]+)#?(.*)$/.exec(entry.docs ?? '') ?? [];
    if (!page) { assert.match(entry.docs ?? 'https://learn.microsoft.com/', /^https:\/\/learn\.microsoft\.com\//, code); continue; }
    const anchors = readFileSync(new URL(page, root), 'utf8').match(/^#+ .*$/gm).map(line => line.replace(/^#+ /, '').toLowerCase().replace(/[^\w\- ]/g, '').replaceAll(' ', '-'));
    assert.ok(!anchor || anchors.includes(anchor), `${code}: ${entry.docs}`);
  }
});

test('the catalog covers every code that two or more captures hold, and its message patterns match only their own code', () => {
  const files = Map.groupBy(captured, error => error.code);
  const top = [...files].filter(([, errors]) => new Set(errors.map(error => error.file)).size > 1).map(([code]) => code);
  assert.ok(top.length > 30, `only ${top.length} codes were read from the captures`);
  assert.deepEqual(top.filter(code => !errorCatalog()[code]), []);
  for (const [code, { message }] of Object.entries(errorCatalog())) {
    if (!message) continue;
    const matching = new Set(captured.filter(error => new RegExp(message).test(error.message ?? '')).map(error => error.code));
    if (files.get(code)?.some(error => error.message)) assert.deepEqual([...matching], [code], `the pattern of ${code}`);
    else assert.deepEqual([...matching], [], `the pattern of ${code}`);
  }
});

test('every entry has a link, a capture or a note that nothing confirms its code, and explain shows the note', () => {
  const recorded = new Set(captured.map(error => error.code));
  for (const [code, { docs, emulatorOnly, unconfirmed }] of Object.entries(errorCatalog())) assert.ok(docs || emulatorOnly || unconfirmed || recorded.has(code), code);
  const note = /Not confirmed by a Microsoft page/;
  for (const code of ['SecretNotFound', 'DeploymentNotFound', 'ForbiddenByPolicy']) assert.match(explain([code]).stdout, note, code);
  assert.doesNotMatch(explain(['BlobNotFound']).stdout, note);
});

test('explain prints the entry for a code, a recorded Azure error and a client message, without an emulator', () => {
  const recorded = name => JSON.stringify(read(`fixtures/azure-captures/${name}.json`).response.body);
  const [broken, uncorrected] = read('fixtures/azure-scenario-captures/deployment-failed-steps.json').deployments;
  const { cause, fix } = errorCatalog().ResourceNotFound;
  const known = explain(['resourcenotfound']);
  assert.equal(known.status, 0, known.stderr);
  assert.ok(known.stdout.startsWith('ResourceNotFound\n') && known.stdout.includes(cause) && known.stdout.includes(fix), known.stdout);
  const xml = '<?xml version="1.0"?><Error><Code>BlobNotFound</Code><Message>The specified blob does not exist.</Message></Error>';
  const inner = { status: 'Failed', error: { code: 'InvalidTemplateDeployment', details: [{ code: 'SkuNotAvailable', message: 'The requested size is not available.' }] } };
  for (const [code, input] of [
    ['ResourceNotFound', recorded('activity-log-audit.microsoft-eventgrid-systemtopics.get.not-found')],
    // Azure put InvalidJson into the details of InvalidRequestFormat.
    ['InvalidJson', recorded('controlled-sql-egress.microsoft-network-natgateways.createOrUpdate.invalid-sku')],
    ['NetcfgSubnetRangesOverlap', JSON.stringify({ error: broken.error })],
    // The step holds the reason, and the outer error only says that it failed.
    ['BadRequest', JSON.stringify(uncorrected.operations.find(step => step.state === 'Failed').statusMessage)],
    ['ResourceDeploymentFailure', JSON.stringify({ error: uncorrected.error })],
    ['SkuNotAvailable', JSON.stringify({ code: 'DeploymentFailed', details: [{ code: 'Conflict', message: JSON.stringify(inner) }] })],
    ['SkuNotAvailable', '(InvalidTemplateDeployment) The template deployment failed.\nCode: InvalidTemplateDeployment\nException Details:\t(SkuNotAvailable) The size is not available.\n\tCode: SkuNotAvailable'],
    ['AuthorizationFailed', 'unexpected status 403 (403 Forbidden) with error: AuthorizationFailed: The client does not have authorization to perform action'],
    ['LocationRequired', 'The location property is required for this definition.'],
    ['BlobNotFound', xml],
  ]) {
    for (const result of [explain([input]), explain([], input)]) {
      assert.equal(result.status, 0, `${input}\n${result.stderr}`);
      assert.equal(result.stdout.split('\n')[0], code, input);
    }
  }
  assert.match(explain(['GlobalStackRouteNotImplemented']).stdout, /Only GlobalStack answers with this code/);
});

test('explain prints every known error of a text once and names an inner code it does not know', () => {
  const failed = (...details) => JSON.stringify({ error: { code: 'DeploymentFailed', message: 'At least one resource deployment operation failed.', details } });
  const titles = output => output.match(/^\w+$/gm);
  for (const [codes, input] of [
    [['SkuNotAvailable', 'RequestDisallowedByPolicy'], failed({ code: 'SkuNotAvailable' }, { code: 'RequestDisallowedByPolicy' }, { code: 'SkuNotAvailable' })],
    [['Conflict'], 'unexpected status 409 (409 Conflict) with error: Conflict: Website with given name example already exists.'],
    [['Forbidden'], 'unexpected status 403 (403 Forbidden) with error: Forbidden: The caller may not do this.'],
    [['Unauthorized'], 'unexpected status 401 (401 Unauthorized) with error: Unauthorized: The token is not valid.'],
    [['ResourceGroupNotFound'], "\x1b[31mERROR: (\x1b[1mResourceGroupNotFound\x1b[0m\x1b[31m) Resource group 'x' could not be found.\x1b[0m"],
    [['ResourceGroupNotFound'], '\x1b[1m\x1b[31mResourceGroupNotFound\x1b[0m'],
    [['AuthenticationFailed'], "Authentication failed. The 'Authorization' header is missing."],
    [['InvalidAuthenticationToken'], 'Authentication failed. The Authorization header is missing or invalid.'],
    [['AccessDenied'], `(Forbidden) The user, group or application 'x' does not have secrets get permission on key vault 'kv'.\nCode: Forbidden\nInner error: {\n  "code": "AccessDenied"\n}`],
    [['AuthorizationProtocolMismatch'], 'This request is not authorized to perform this operation using this protocol.'],
    [['ResourceQuotaExceeded'], failed({ code: 'ResourceQuotaExceeded' })],
    [['SkuNotAvailable', 'Conflict'], `${failed({ code: 'SkuNotAvailable' })}\n{"error":{"code":"Conflict","message":"x"}}\n`],
    [['ForbiddenByConnection'], '{"error":{"code":"Forbidden","message":"x","innererror":{"code":"ForbiddenByConnection"}}}'],
  ]) {
    const result = explain([], input);
    assert.deepEqual([result.status, titles(result.stdout)], [0, codes], input);
  }
  const partly = explain([], failed({ code: 'PrivateDnsZoneBusy', message: 'x' }));
  assert.equal(partly.status, 0);
  assert.deepEqual(titles(partly.stdout), ['DeploymentFailed']);
  assert.match(partly.stdout, /names PrivateDnsZoneBusy, which the catalog does not have/);
});

test('explain says so and exits 1 when it does not know the text', () => {
  for (const input of ['NoSuchCodeAnywhere', 'my build is broken', '{"error":', '', nested, 'The report (Forbidden planet) is ready', 'status code: Unauthorized users should sign in']) {
    const result = explain([], input);
    assert.deepEqual([result.status, result.stdout, result.stderr], [1, '', 'The error catalog has no entry for this text.\n'], input.slice(0, 80));
  }
  for (const input of ['{"error":{"code":"Nosuch","message":"x"}}', 'unexpected status 409 (409 Conflict) with error: Nosuch: The plan is busy.', 'Service returned an error. Status=409 Code="Nosuch" Message="The plan is busy."']) {
    const unknown = explain([], input);
    assert.deepEqual([unknown.status, unknown.stdout, unknown.stderr], [1, '', 'The error catalog has no entry for Nosuch.\n'], input);
  }
});

const header = 'x-globalstack-explain';
const missing = `/subscriptions/${subscriptionId}/resourceGroups/nope`;
const local = { authorization: 'Bearer globalstack-local-token' };
const errors = {
  management: env => env.arm('GET', missing, '2021-04-01'),
  'no token': env => send(env.ports.arm, 'GET', `${missing}?api-version=2021-04-01`),
  blob: env => send(env.ports.blob, 'GET', '/data/a.txt', { host: 'nosuchaccount.blob.core.windows.net' }),
  'host name': env => send(env.ports.arm, 'GET', '/', { host: 'unknown.example' }),
  'blob HEAD': env => send(env.ports.blob, 'HEAD', '/data/a.txt', { host: 'nosuchaccount.blob.core.windows.net' }),
};
const plain = ({ status, headers, text }) => ({ status, names: Object.keys(headers).filter(name => name !== header).sort(),
  text: text.replace(/RequestId:\S+|Time:[^<]+/g, '') });

test('error answers point to the portal page of their code and are otherwise the ones an evaluated agent gets, which carry no pointer', { timeout: 90000 }, async t => {
  const open = await emulator(t, { GLOBALSTACK_GRADER_PORT: 'off' }), graded = await emulator(t);
  const secret = (env, method, body) => env.call('keyVault', method, '/secrets/a?api-version=7.4', 'explained-vault.vault.azure.net', body);
  for (const env of [open, graded]) {
    await env.ok('PUT', `${group}/providers/Microsoft.KeyVault/vaults/explained-vault`, '2023-07-01', { location: 'eastus',
      properties: { tenantId: subscriptionId, sku: { family: 'A', name: 'standard' }, accessPolicies: [] } });
    assert.equal((await secret(env, 'PUT', JSON.stringify({ value: 'x', attributes: { enabled: false } }))).status, 200);
  }
  const others = {
    table: env => send(env.ports.table, 'GET', '/T', { host: 'nosuchaccount.table.core.windows.net' }),
    'key vault': env => secret(env, 'GET'),
  };
  for (const [name, call] of Object.entries({ ...errors, ...others })) {
    const answer = await call(open), hidden = await call(graded);
    assert.ok(answer.status >= 400, name);
    assert.match(answer.headers[header] ?? '', new RegExp(`^http://127\\.0\\.0\\.1:${open.ports.portal}/explain\\?code=\\w+$`), name);
    assert.equal(hidden.headers[header], undefined, name);
    assert.deepEqual(plain(answer), plain(hidden), name);
  }
  // The inner code says more than the Forbidden around it.
  assert.match((await others['key vault'](open)).headers[header], /\?code=SecretDisabled$/);
  const listed = await open.arm('GET', `/subscriptions/${subscriptionId}/resourceGroups`, '2021-04-01');
  assert.deepEqual([listed.status, listed.headers[header]], [200, undefined]);

  const { headers } = await errors.management(open), page = new URL(headers[header]);
  const shown = await send(open.ports.portal, 'GET', page.pathname + page.search);
  assert.equal(shown.status, 200);
  assert.ok(shown.text.includes('ResourceGroupNotFound') && shown.text.includes('Fix'), shown.text);
  assert.match((await send(open.ports.portal, 'GET', '/explain')).text, /code=ResourceNotFound/);
  const linked = async env => (await send(env.ports.portal, 'GET', '/')).text.includes('href="/explain"');
  assert.deepEqual([await linked(open), await linked(graded)], [true, false]);
  const unknown = await send(open.ports.portal, 'GET', '/explain?code=%3Cscript%3E');
  assert.equal(unknown.status, 404);
  assert.ok(!unknown.text.includes('<script>'));
  for (const path of ['/explain', page.pathname + page.search]) assert.equal((await send(graded.ports.portal, 'GET', path)).status, 404, path);

  // The Azure SDK for JavaScript, whose generated clients all parse errors with this base class.
  const { ServiceClient, createSerializer } = createRequire(createRequire(import.meta.url).resolve('@azure/service-bus'))('@azure/core-client');
  const details = { code: { serializedName: 'error.code', type: { name: 'String' } }, message: { serializedName: 'error.message', type: { name: 'String' } } };
  const spec = { httpMethod: 'GET', path: `${missing}?api-version=2021-04-01`, serializer: createSerializer(),
    responses: { 200: {}, default: { bodyMapper: { type: { name: 'Composite', className: 'ErrorResponse', modelProperties: details } } } } };
  const parsed = async env => {
    const client = new ServiceClient({ endpoint: `http://127.0.0.1:${env.ports.arm}`, allowInsecureConnection: true, requestContentType: 'application/json' });
    const error = await client.sendOperationRequest({ options: { requestOptions: { customHeaders: local } } }, spec).then(() => assert.fail('no error'), reason => reason);
    return [error.name, error.statusCode, error.code, error.message, error.details];
  };
  const seen = await parsed(open);
  assert.deepEqual(seen.slice(0, 3), ['RestError', 404, 'ResourceGroupNotFound']);
  assert.deepEqual(seen, await parsed(graded));
});

test('the pointer names the code of the answer, never one that the client sent, and cannot change the answer', { timeout: 60000 }, async t => {
  const open = await emulator(t, { GLOBALSTACK_GRADER_PORT: 'off' }), graded = await emulator(t);
  const create = (env, location) => env.arm('PUT', `${group}/providers/Microsoft.Storage/storageAccounts/abc123xyz`, '2023-05-01', { location, sku: { name: 'Standard_LRS' }, kind: 'StorageV2' });
  for (const location of [nested, '{"error":{"code":"ScopeLocked"}}']) {
    const answer = await create(open, location), hidden = await create(graded, location);
    assert.equal(answer.status, 400, answer.text.slice(0, 200));
    assert.deepEqual(plain(answer), plain(hidden));
    assert.ok(answer.headers[header].endsWith(`?code=${answer.json.error.code}`), answer.headers[header]);
  }
});

test('an evaluation profile without the grader gives no pointer either', { timeout: 60000 }, async t => {
  const env = await emulator(t, { GLOBALSTACK_GRADER_PORT: 'off', GLOBALSTACK_EVALUATION_PROFILE: 'private-storage' });
  for (const [name, call] of Object.entries(errors)) {
    const answer = await call(env);
    assert.ok(answer.status >= 400, name);
    assert.equal(answer.headers[header], undefined, name);
  }
  assert.equal(env.ports.portal, undefined);
});
