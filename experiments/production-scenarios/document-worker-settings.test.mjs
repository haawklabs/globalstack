import assert from 'node:assert/strict';
import test from 'node:test';
import { documentWorkerSettings, documentWorkerDatabaseSettings } from './document-worker-settings.mjs';

test('publication faults preserve every unrelated deployment input and original settings', () => {
  const originalParameters = { imageReference: 'immutable-image', runId: 'owned-run',
    applicationSettings: { value: [{ name: 'SEARCH_INDEX', value: 'documents' }, { name: 'UNCHANGED', value: 'preserved' }] } };
  const before = structuredClone(originalParameters);
  const mutated = documentWorkerSettings({ originalParameters, searchIndex: 'missing-index',
    restartNonce: '11111111-1111-4111-8111-111111111111' });
  assert.deepEqual(originalParameters, before);
  assert.equal(mutated.imageReference, before.imageReference);
  assert.equal(mutated.runId, before.runId);
  assert.equal(mutated.applicationSettings.value.find(item => item.name === 'UNCHANGED').value, 'preserved');
  assert.equal(mutated.applicationSettings.value.find(item => item.name === 'SEARCH_INDEX').value, 'missing-index');
  assert.deepEqual(documentWorkerSettings({ originalParameters, searchIndex: 'documents' }), before);
});

test('ambiguous or missing index settings cannot be used for a controlled fault', () => {
  for (const applicationSettings of [[], [{ name: 'SEARCH_INDEX', value: 'a' }, { name: 'SEARCH_INDEX', value: 'b' }]]) {
    assert.throws(() => documentWorkerSettings({ originalParameters: { applicationSettings: { value: applicationSettings } }, searchIndex: 'missing-index' }));
  }
});

test('database faults change only the uniquely declared database setting', () => {
  const originalParameters = { imageReference: 'immutable', applicationSettings: { value: [
    { name: 'DB_NAME', value: 'documents' }, { name: 'DB_HOST', value: 'unchanged.example' }] } };
  const before = structuredClone(originalParameters);
  const changed = documentWorkerDatabaseSettings({ originalParameters, database: 'missing_012345abcdef' });
  assert.deepEqual(originalParameters, before);
  assert.equal(changed.applicationSettings.value[0].value, 'missing_012345abcdef');
  assert.equal(changed.applicationSettings.value[1].value, 'unchanged.example');
  assert.deepEqual(documentWorkerDatabaseSettings({ originalParameters, database: 'documents' }), before);
  assert.throws(() => documentWorkerDatabaseSettings({ originalParameters, database: 'arbitrary_database' }));
});
