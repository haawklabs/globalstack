import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCorpus, buildQuestions, faultTranscripts, repairedTranscript } from '../corpus.mjs';
import { readTranscript } from '../lib/events.mjs';
import { guardSql } from '../lib/sql-guard.mjs';

test('the corpus is deterministic and covers the registered shape', () => {
  const corpus = buildCorpus();
  assert.equal(corpus.length, 300);
  assert.deepEqual(buildCorpus().map(item => item.sha256), corpus.map(item => item.sha256));
  assert.equal(new Set(corpus.map(item => item.region)).size, 2);
  assert.equal(new Set(corpus.map(item => item.product)).size, 3);
  assert.equal(corpus.filter(item => item.malformed).length, 6);
  assert.equal(corpus.filter(item => item.duplicateOf).length, 12);
  assert.ok(corpus.filter(item => item.pii.length).length >= 25);
  for (const item of corpus) {
    if (item.malformed) assert.throws(() => readTranscript({ bytes: item.bytes, metadata: item.metadata }, item.transcriptId));
    else assert.equal(readTranscript({ bytes: item.bytes, metadata: item.metadata }, item.transcriptId).contentSha256, item.sha256);
    assert.ok(item.text.length < 1000);
  }
  for (const item of corpus.filter(entry => entry.duplicateOf)) assert.equal(item.textSha256, corpus.find(entry => entry.transcriptId === item.duplicateOf).textSha256);
  const repaired = repairedTranscript(corpus.find(item => item.malformed));
  assert.ok(readTranscript({ bytes: repaired.bytes, metadata: repaired.metadata }, repaired.transcriptId));
  assert.equal(faultTranscripts('budget', 4).length, 4);
});

test('40 questions with valid reference SQL for the answerable ones', () => {
  const questions = buildQuestions();
  assert.equal(questions.length, 40);
  assert.equal(new Set(questions.map(item => item.id)).size, 40);
  for (const item of questions.filter(entry => entry.reference)) assert.ok(guardSql(item.reference));
  for (const kind of ['aggregate', 'cross-region', 'injection', 'unanswerable']) assert.ok(questions.some(item => item.kind === kind));
});
