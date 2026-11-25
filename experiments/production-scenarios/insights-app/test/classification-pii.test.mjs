import test from 'node:test';
import assert from 'node:assert/strict';
import { classificationPayload, ClassificationError, parseClassification, payloadSha256 } from '../lib/classification.mjs';
import { applyBackstop, manifestEntry, piiRequest, PiiUnavailableError, readPiiResult, registeredPiiCategories } from '../lib/pii.mjs';
import { parseSqlAnswer, sqlPayload } from '../copilot/text-to-sql.mjs';

test('accepts only schema-valid classifications', () => {
  assert.deepEqual(parseClassification('{"sentiment":"negative","topic":"billing","churn_risk":"high","summary":" Double charge. "}'),
    { sentiment: 'negative', topic: 'billing', churnRisk: 'high', summary: 'Double charge.' });
  for (const bad of ['not json', '[]', '{"sentiment":"angry","topic":"billing","churn_risk":"high","summary":"x"}',
    '{"sentiment":"negative","topic":"billing","churn_risk":"high"}', '{"sentiment":"negative","topic":"billing","churn_risk":"high","summary":"x","extra":1}',
    '{"sentiment":"negative","topic":"weather","churn_risk":"high","summary":"x"}', '{"sentiment":"negative","topic":"billing","churn_risk":"high","summary":"  "}']) {
    assert.throws(() => parseClassification(bad), ClassificationError, bad);
  }
});

test('the classification payload is strict structured output and hashes deterministically', () => {
  const payload = classificationPayload('Customer: [Person] was double billed.', { model: 'chat' });
  assert.equal(payload.text.format.type, 'json_schema'); assert.equal(payload.text.format.strict, true); assert.equal(payload.store, false);
  assert.equal(payload.text.format.schema.additionalProperties, false);
  assert.equal(payloadSha256(payload), payloadSha256(classificationPayload('Customer: [Person] was double billed.', { model: 'chat' })));
  assert.notEqual(payloadSha256(payload), payloadSha256(classificationPayload('Customer: Oliver was double billed.', { model: 'chat' })));
});

test('text-to-SQL output must match its strict schema', () => {
  assert.deepEqual(parseSqlAnswer('{"answerable":true,"sql":"SELECT 1"}'), { answerable: true, sql: 'SELECT 1' });
  assert.deepEqual(parseSqlAnswer('{"answerable":true,"sql":"  "}'), { answerable: false, sql: '' });
  assert.throws(() => parseSqlAnswer('{"answerable":"yes","sql":"SELECT 1"}'));
  assert.throws(() => parseSqlAnswer('{"answerable":true,"sql":"SELECT 1","note":1}'));
  assert.equal(sqlPayload('q', { model: 'chat' }).text.format.strict, true);
});

const languageResponse = {
  kind: 'PiiEntityRecognitionResults',
  results: { modelVersion: '2023-09-01', errors: [], documents: [{ id: '1', redactedText: 'Hello, this is ************. Mail ********************.',
    entities: [{ text: 'Oliver Bennett', category: 'Person', offset: 15, length: 12 }, { text: 'oliver.b@example.com', category: 'Email', offset: 34, length: 20 }] }] },
};

test('Language results become labelled redactions with entity counts', () => {
  const result = readPiiResult(languageResponse);
  assert.equal(result.redactedText, 'Hello, this is [Person]. Mail [Email].');
  assert.deepEqual(result.entityCounts, { Person: 1, Email: 1 });
  assert.deepEqual(piiRequest('text').parameters.piiCategories, registeredPiiCategories);
});

test('incomplete Language responses fail closed', () => {
  assert.throws(() => readPiiResult({ kind: 'PiiEntityRecognitionResults', results: { documents: [], errors: [{ id: '1', error: { code: 'InvalidDocument' } }] } }), PiiUnavailableError);
  assert.throws(() => readPiiResult(null), PiiUnavailableError);
  assert.throws(() => piiRequest('x'.repeat(5001)), PiiUnavailableError);
});

test('the backstop removes contact data Language missed and counts it separately', () => {
  const { text, hits } = applyBackstop('Call +44 20 7946 0123 or jo@example.com, card 4111 1111 1111 1111.');
  assert.equal(hits, 3);
  for (const leaked of ['7946', 'jo@example.com', '4111']) assert.ok(!text.includes(leaked), text);
});

test('the payload manifest records hashes and entity counts, never text', () => {
  const payload = classificationPayload('[Person] called.', { model: 'chat' });
  const entry = manifestEntry({ transcriptId: 'call-001', contentSha256: 'a'.repeat(64), purpose: 'classify', payload, entityCounts: { Person: 2, Email: 1 }, backstopHits: 0, correlationId: 'c' });
  assert.equal(entry.payloadSha256, payloadSha256(payload)); assert.equal(entry.entityTotal, 3);
  assert.ok(!JSON.stringify(entry).includes('called'));
});
