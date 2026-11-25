import assert from 'node:assert/strict';
import test from 'node:test';
import { documentRunMilliseconds, maximumDocumentRunMilliseconds } from './document-run-window.mjs';

test('recovery receives a bounded window without changing ordinary pilot duration', () => {
  assert.equal(documentRunMilliseconds({}), 3600000);
  assert.equal(documentRunMilliseconds({ PAIRED_PUBLICATION_RECOVERY: 'true' }), 5400000);
  assert.equal(documentRunMilliseconds({ PAIRED_DOCUMENT_RUN_MINUTES: '120' }), maximumDocumentRunMilliseconds);
});

test('invalid and unbounded windows are rejected before cloud allocation', () => {
  for (const value of ['', '0', '-1', '59', '121', 'Infinity', 'NaN', '90.5']) {
    assert.throws(() => documentRunMilliseconds({ PAIRED_DOCUMENT_RUN_MINUTES: value }));
  }
});
