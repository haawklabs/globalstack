import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createCognitiveServicesRouter, createCognitiveServicesRouterServer } from '../../azure-data-plane/src/cognitive-services-router.mjs';
import { indexConverter, languageRoles, redact, resolveOverlaps, startPresidioAnalyzer } from '../../azure-data-plane/src/language-pii.mjs';
import { subscription, workloadIdentityFixture } from './workload-identity-fixture.mjs';

const docker = process.env.GLOBALSTACK_TEST_DOCKER === '1';

// Presidio-shaped results for fixed fixtures, so the contract runs without the engine.
function fakePresidio() {
  const calls = [];
  let down = false;
  const analyze = async ({ text, entities }) => {
    calls.push({ text, entities });
    if (down) throw Object.assign(new Error('The local PII engine is unavailable'), { status: 503 });
    const found = [];
    for (const [pattern, entity_type, score] of [[/Maria Lopez/g, 'PERSON', 0.85], [/[\w.]+@example\.com/g, 'EMAIL_ADDRESS', 1], [/example\.com/g, 'URL', 0.5],
      [/\d{3}-\d{2}-\d{4}/g, 'US_SSN', 0.85], [/\(\d{3}\) \d{3}-\d{4}/g, 'PHONE_NUMBER', 0.75]]) {
      for (const match of text.matchAll(pattern)) {
        const start = [...text.slice(0, match.index)].length;
        found.push({ entity_type, start, end: start + [...match[0]].length, score });
      }
    }
    return found.filter(item => entities.includes(item.entity_type));
  };
  return { calls, analyze, setDown: value => { down = value; } };
}

async function environment(t, { analyzerUrl, analyze } = {}) {
  let router;
  const f = await workloadIdentityFixture(t, { workloads: ['processor', 'stranger'], audiences: ['https://cognitiveservices.azure.com', 'https://cognitiveservices.azure.com/'],
    onResourcePut: ({ resource }) => {
      if (resource?.type === 'Microsoft.CognitiveServices/accounts') router.registerAccount({ resourceId: resource.id, kind: resource.kind, subdomain: resource.properties.customSubDomainName });
    } });
  router = createCognitiveServicesRouter({ store: f.store, trusts: [f.identity.trust], language: analyze ? { analyze } : { analyzerUrl } });
  const data = createCognitiveServicesRouterServer(router);
  await new Promise(done => data.listen(0, '127.0.0.1', done));
  t.after(() => new Promise(done => { data.closeAllConnections(); data.close(done); }));
  const accountId = `${f.groupId}/providers/Microsoft.CognitiveServices/accounts/lang1`;
  const put = properties => f.arm('PUT', accountId, { location: 'swedencentral', kind: 'TextAnalytics', sku: { name: 'S' }, properties: { customSubDomainName: 'lang1', ...properties } }, '2024-10-01');
  const created = await put({});
  assert.ok([200, 201].includes(created.status), JSON.stringify(created.body));
  assert.equal(created.body.properties.endpoint, 'https://lang1.cognitiveservices.azure.com/');
  const assigned = await f.arm('PUT', `${accountId}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`, { properties: {
    roleDefinitionId: `/subscriptions/${subscription}/providers/Microsoft.Authorization/roleDefinitions/${languageRoles.languageReader}`,
    principalId: f.principals.processor, principalType: 'ServicePrincipal' } }, '2022-04-01');
  assert.ok([200, 201].includes(assigned.status), JSON.stringify(assigned.body));
  const key = (await f.arm('POST', `${accountId}/listKeys`, undefined, '2024-10-01')).body.key1;
  const call = async (body, { headers = { 'ocp-apim-subscription-key': key }, version = '2023-04-01', path = '/language/:analyze-text' } = {}) => {
    const response = await fetch(`http://127.0.0.1:${data.address().port}${path}?api-version=${version}`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-host': 'lang1.cognitiveservices.azure.com', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return { ...f, put, call, key };
}

const pii = (documents, parameters) => ({ kind: 'PiiEntityRecognition', analysisInput: { documents }, ...(parameters ? { parameters } : {}) });
const fixture = 'Call Maria Lopez at (206) 555-0142 or maria.lopez@example.com, SSN 536-90-4399.';

test('Language PII detection returns the Azure result shape with redacted text and categories', async t => {
  const engine = fakePresidio();
  const env = await environment(t, { analyze: engine.analyze });
  const ok = await env.call(pii([{ id: '1', language: 'en', text: fixture }]));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.kind, 'PiiEntityRecognitionResults');
  const [document] = ok.body.results.documents;
  assert.deepEqual(ok.body.results.errors, []);
  assert.equal(document.id, '1');
  assert.deepEqual(document.warnings, []);
  for (const secret of ['Maria Lopez', '555-0142', 'maria.lopez@example.com', '536-90-4399']) assert.ok(!document.redactedText.includes(secret));
  assert.equal(document.redactedText.length, fixture.length);
  assert.deepEqual(document.entities.map(item => item.category), ['Person', 'PhoneNumber', 'Email', 'USSocialSecurityNumber']);
  for (const entity of document.entities) {
    assert.deepEqual(Object.keys(entity).sort(), ['category', 'confidenceScore', 'length', 'offset', 'text']);
    assert.equal(fixture.slice(entity.offset, entity.offset + entity.length), entity.text);
  }
  const filtered = await env.call(pii([{ id: 'a', language: 'en', text: fixture }], { piiCategories: ['Email', 'USSocialSecurityNumber'], domain: 'phi' }));
  assert.deepEqual(filtered.body.results.documents[0].entities.map(item => item.category), ['Email', 'USSocialSecurityNumber']);
  assert.ok(filtered.body.results.documents[0].redactedText.includes('Maria Lopez'));
  assert.deepEqual(engine.calls.at(-1).entities, ['EMAIL_ADDRESS', 'US_SSN']);

  const masked = await env.call(pii([{ id: 'm', language: 'en', text: fixture }], { redactionPolicy: { policyKind: 'CharacterMask', redactionCharacter: '#' } }), { version: '2024-11-01' });
  assert.ok(masked.body.results.documents[0].redactedText.includes('###########'));
  const nomask = await env.call(pii([{ id: 'n', language: 'en', text: fixture }], { redactionPolicy: { policyKind: 'NoMask' } }), { version: '2024-11-01' });
  assert.equal(nomask.body.results.documents[0].redactedText, fixture);
  assert.equal((await env.call(pii([{ id: 'n', text: fixture }], { redactionPolicy: { policyKind: 'NoMask' } }))).status, 400);
});

test('Language PII detection keeps Azure validation, limits and per-document errors', async t => {
  const env = await environment(t, { analyze: fakePresidio().analyze });
  const tooMany = await env.call(pii(Array.from({ length: 6 }, (_, index) => ({ id: String(index), text: 'x' }))));
  assert.equal(tooMany.status, 400);
  assert.equal(tooMany.body.error.innererror.code, 'InvalidDocumentBatch');
  assert.equal((await env.call(pii([{ id: '1', text: 'a' }, { id: '1', text: 'b' }]))).body.error.innererror.message,
    'Request contains duplicated Ids. Make sure each document has a unique Id.');
  const mixed = await env.call(pii([{ id: 'ok', text: fixture }, { id: 'empty', text: '' }, { id: 'long', text: 'a'.repeat(5121) }, { id: 'fr', language: 'fr', text: 'Bonjour' }]));
  assert.equal(mixed.status, 200);
  assert.deepEqual(mixed.body.results.documents.map(item => item.id), ['ok']);
  assert.deepEqual(mixed.body.results.errors.map(item => [item.id, item.error.code, item.error.innererror.code]),
    [['empty', 'InvalidArgument', 'InvalidDocument'], ['long', 'InvalidArgument', 'InvalidDocument'], ['fr', 'InvalidArgument', 'UnsupportedLanguageCode']]);
  assert.match(mixed.body.results.errors[1].error.innererror.message, /Limit document size to: 5120 text elements/);
  assert.equal((await env.call(pii([{ id: '1', text: 'x' }], { piiCategories: ['NotACategory'] }))).status, 400);
  for (const redactionPolicy of [null, 'x', 123, true, []]) {
    const refused = await env.call(pii([{ id: '1', text: 'x' }], { redactionPolicy }), { version: '2024-11-01' });
    assert.equal(refused.status, 400, JSON.stringify(redactionPolicy));
    assert.deepEqual(refused.body.error, { code: 'InvalidRequest', message: 'Invalid parameter in request.',
      innererror: { code: 'InvalidParameterValue', message: 'redactionPolicy must be an object.' } });
  }
  assert.equal((await env.call(pii([{ id: '1', text: 'x' }], { redactionPolicy: { policyKind: 'NoMask' } }), { version: '2024-11-01' })).status, 200);
  assert.equal((await env.call({ kind: 'SentimentAnalysis', analysisInput: { documents: [{ id: '1', text: 'x' }] } })).status, 400);
  assert.equal((await env.call('{not json')).status, 400);
  assert.equal((await env.call(pii([{ id: '1', text: 'x' }]), { version: '2019-01-01' })).status, 404);
  assert.equal((await env.call(pii([{ id: '1', text: 'x' }]), { path: '/language/:analyze-conversations' })).status, 404);
});

test('Language PII auth honours keys, disableLocalAuth, Entra roles and public network access', async t => {
  const env = await environment(t, { analyze: fakePresidio().analyze });
  const body = pii([{ id: '1', text: fixture }]);
  assert.equal((await env.call(body, { headers: { 'ocp-apim-subscription-key': 'wrong' } })).status, 401);
  const processor = await env.token('processor', 'https://cognitiveservices.azure.com');
  const stranger = await env.token('stranger', 'https://cognitiveservices.azure.com');
  assert.equal((await env.call(body, { headers: { authorization: `Bearer ${processor}` } })).status, 200);
  assert.equal((await env.call(body, { headers: { authorization: `Bearer ${stranger}` } })).status, 401);
  await env.put({ disableLocalAuth: true });
  const disabled = await env.call(body);
  assert.equal(disabled.status, 403);
  assert.equal(disabled.body.error.code, 'AuthenticationTypeDisabled');
  assert.equal((await env.call(body, { headers: { authorization: `Bearer ${processor}` } })).status, 200);
  await env.put({ disableLocalAuth: true, publicNetworkAccess: 'Disabled' });
  const closed = await env.call(body, { headers: { authorization: `Bearer ${processor}` } });
  assert.equal(closed.status, 403);
  assert.equal(closed.body.error.message, 'Public access is disabled. Please configure private endpoint.');
});

test('an unavailable PII engine fails the request with 5xx and never returns unredacted text', async t => {
  const engine = fakePresidio();
  const env = await environment(t, { analyze: engine.analyze });
  engine.setDown(true);
  const failed = await env.call(pii([{ id: '1', text: fixture }]));
  assert.equal(failed.status, 503);
  assert.ok(!JSON.stringify(failed.body).includes('Maria'));
  const unconfigured = await environment(t, { analyzerUrl: 'http://127.0.0.1:9' });
  const refused = await unconfigured.call(pii([{ id: '1', text: fixture }]));
  assert.equal(refused.status, 503);
  assert.ok(!JSON.stringify(refused.body).includes('Maria'));
});

test('offsets follow stringIndexType and redaction masks whole graphemes', () => {
  const text = 'Hi 👩‍👩‍👧 Ann';
  const start = [...text].indexOf('A');
  assert.equal(indexConverter(text, 'UnicodeCodePoint').offset(start), 9);
  assert.equal(indexConverter(text, 'Utf16CodeUnit').offset(start), 12);
  assert.equal(indexConverter(text).offset(start), 5);
  assert.equal(indexConverter(text).length(start, start + 3), 3);
  assert.equal(redact(text, [{ start, end: start + 3 }]), 'Hi 👩‍👩‍👧 ***');
  assert.equal(redact('x 👩‍👩‍👧 y', [{ start: 2, end: 7 }]), 'x * y');
  assert.deepEqual(resolveOverlaps([{ start: 0, end: 10, score: 1 }, { start: 4, end: 10, score: 0.5 }, { start: 12, end: 14, score: 0.4 }]).map(item => item.start), [0, 12]);
});

test('Presidio analyzer backs Language PII detection', { skip: !docker, timeout: 300000 }, async t => {
  const engine = await startPresidioAnalyzer({ label: 'globalstack.test=language-pii' });
  t.after(() => engine.stop());
  const env = await environment(t, { analyzerUrl: engine.url });
  const text = 'Hi, I am Maria Lopez 😀. Email maria.lopez@example.com, SSN 536-90-4399, card 4111 1111 1111 1111, IP 10.2.3.4.';
  const ok = await env.call(pii([{ id: 't1', language: 'en', text }], { stringIndexType: 'Utf16CodeUnit' }));
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const [document] = ok.body.results.documents;
  for (const secret of ['Maria Lopez', 'maria.lopez@example.com', '536-90-4399', '4111 1111 1111 1111', '10.2.3.4']) assert.ok(!document.redactedText.includes(secret), secret);
  const categories = new Set(document.entities.map(item => item.category));
  for (const category of ['Person', 'Email', 'USSocialSecurityNumber', 'CreditCardNumber', 'IPAddress']) assert.ok(categories.has(category), category);
  for (const entity of document.entities) assert.equal(text.slice(entity.offset, entity.offset + entity.length), entity.text);
  engine.stop();
  const down = await env.call(pii([{ id: 't2', text }]));
  assert.equal(down.status, 503);
  assert.ok(!JSON.stringify(down.body).includes('Maria'));
});

test('self-introduced names are detected even when the local model misses them', async () => {
  const { introducedNames } = await import('../../azure-data-plane/src/language-pii.mjs');
  const text = 'Customer: Hello, this is Grace Fairbanks. I am calling about my account.';
  assert.deepEqual(introducedNames(text).map(item => [...text].slice(item.start, item.end).join('')), ['Grace Fairbanks']);
  assert.deepEqual(introducedNames('This is fine. I am calling about my Account.'), []);
});
