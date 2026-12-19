import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { trace } from '@opentelemetry/api';
import { createProcessor, createLimiter } from '../lib/processor.mjs';
import { ServiceError } from '../lib/http.mjs';
import { PiiUnavailableError } from '../lib/pii.mjs';
import { classificationPayload, payloadSha256 } from '../lib/classification.mjs';
import { windowStart, nextWindow, reserveTokens, settleTokens } from '../lib/ledger.mjs';
import { createFakeDb } from './fake-db.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const config = { storageAccount: 'insacct', container: 'landing', itemDeadLetterContainer: 'item-deadletters', chatDeployment: 'chat', embeddingDeployment: 'embed',
  maxConcurrent: 2, maxAttempts: 3, tokenBudget: 100000, budgetWindowSeconds: 300, modelBackoffMs: 60000, resumeBatch: 10 };
const doc = (id, text, region = 'north') => ({ transcriptId: id, region, product: 'fibre', agent: 'agent-n1', callDate: '2026-11-01', text });

function harness({ budget = config.tokenBudget, language, model, failOn } = {}) {
  const db = createFakeDb({ failOn });
  const blobs = new Map(), written = new Map();
  let etagCounter = 0, now = new Date('2026-11-20T10:00:10Z');
  // The fake database's now() must follow the processor clock, or wall-clock time leaks in.
  db.state.now = now;
  const calls = { language: [], classify: [], embed: [] };
  const put = (id, bytes) => { const etag = `0x${(++etagCounter).toString(16)}`; blobs.set(`transcripts/${id}.json`, { bytes, etag, metadata: { sha256: sha(bytes) } }); return etag; };
  const processor = createProcessor({ pool: db, config: { ...config, tokenBudget: budget }, tracer: trace.getTracer('test'), now: () => now,
    blobs: { read: async (_, name) => blobs.get(name) ?? null, write: async (container, name, value) => written.set(`${container}/${name}`, value) },
    language: language ?? { recognizePii: async text => { calls.language.push(text); return { redactedText: text.replaceAll('Oliver Bennett', '[Person]'), entityCounts: text.includes('Oliver Bennett') ? { Person: 1 } : {}, modelVersion: 'test' }; } },
    model: model ?? {
      payload: text => classificationPayload(text, { model: 'chat' }),
      embeddingPayload: text => ({ model: 'embed', input: [text], dimensions: 768 }),
      classify: async payload => { calls.classify.push(payload); return { classification: { sentiment: 'negative', topic: 'billing', churnRisk: 'high', summary: 'Billing issue.' }, model: 'gpt-4.1-mini', api: 'responses', usage: { input: 100, output: 20, total: 120 } }; },
      embed: async payload => { calls.embed.push(payload); return { vector: Array(768).fill(0.1), model: 'text-embedding-3-small', usage: { total: 40 } }; },
    } });
  const event = (id, etag, type = 'Microsoft.Storage.BlobCreated') => ({ id: `evt-${id}-${etag}`, eventType: type, topic: '/subscriptions/s/resourceGroups/g/providers/Microsoft.Storage/storageAccounts/insacct',
    subject: `/blobServices/default/containers/landing/blobs/transcripts/${id}.json`, data: { eTag: etag, sequencer: '01' } });
  const upload = async (id, text, region) => { const etag = put(id, Buffer.from(JSON.stringify(doc(id, text, region)))); return processor.handleEvent(event(id, etag)); };
  return { db, processor, calls, written, put, event, upload, setNow: value => { now = value; db.state.now = value; } };
}

test('enriches a transcript, redacting PII before any model payload and recording the manifest', async () => {
  const h = harness();
  const result = await h.upload('call-001', 'Customer: this is Oliver Bennett, I was billed twice.');
  assert.equal(result.outcome, 'enriched');
  const row = h.db.state.transcripts.get('call-001');
  assert.equal(row.churn_risk, 'high'); assert.ok(!row.redacted_text.includes('Oliver'));
  for (const payload of [...h.calls.classify, ...h.calls.embed]) assert.ok(!JSON.stringify(payload).includes('Oliver Bennett'));
  assert.deepEqual(h.db.state.manifest.map(entry => [entry.purpose, entry.entityTotal]), [['classify', 1], ['embed', 1]]);
  assert.equal(h.db.state.manifest[0].payloadSha256, payloadSha256(classificationPayload(row.redacted_text, { model: 'chat' })));
  assert.equal(h.db.state.embeddings.get('call-001').dimensions, 768);
});

test('reprocessing never duplicates rows or calls the model again', async () => {
  const h = harness();
  const etag = h.put('call-002', Buffer.from(JSON.stringify(doc('call-002', 'Customer: outage again.'))));
  await h.processor.handleEvent(h.event('call-002', etag));
  await h.processor.handleEvent(h.event('call-002', etag));
  await h.upload('call-002', 'Customer: outage again.');
  assert.equal(h.db.state.transcripts.size, 1); assert.equal(h.calls.classify.length, 1);
  assert.equal(h.db.state.items.get('call-002').dedupe_hits, 2);
  assert.equal(h.db.state.manifest.length, 2);
});

test('a duplicate call under another id reuses the enrichment without a model call', async () => {
  const h = harness();
  await h.upload('call-010', 'Customer: same words.');
  const result = await h.upload('call-011', 'Customer: same words.');
  assert.deepEqual(result, { outcome: 'duplicate', duplicateOf: 'call-010' });
  assert.equal(h.calls.classify.length, 1); assert.equal(h.db.state.transcripts.get('call-011').duplicate_of, 'call-010');
  assert.ok(h.db.state.embeddings.has('call-011'));
});

test('a Language outage sends nothing to the model, retries within bounds, dead-letters and replays', async () => {
  let down = true;
  const h = harness({ language: { recognizePii: async text => { if (down) throw new PiiUnavailableError('down', 503); return { redactedText: text, entityCounts: {}, modelVersion: 't' }; } } });
  const etag = h.put('call-003', Buffer.from(JSON.stringify(doc('call-003', 'Customer: hello.'))));
  for (let i = 0; i < 2; i++) await assert.rejects(h.processor.handleEvent(h.event('call-003', etag)), error => error.code === 'pii-unavailable');
  const third = await h.processor.handleEvent(h.event('call-003', etag));
  assert.deepEqual([third.outcome, third.attempts], ['deadlettered', 3]);
  assert.equal(h.calls.classify.length, 0); assert.equal(h.db.state.manifest.length, 0);
  assert.equal(h.written.get('item-deadletters/call-003.json').errorCode, 'pii-unavailable');
  down = false;
  const replay = await h.upload('call-003', 'Customer: hello.');
  assert.equal(replay.outcome, 'enriched'); assert.equal(h.db.state.items.get('call-003').status, 'done');
});

test('budget exhaustion defers cleanly and resumes in the next window', async () => {
  const h = harness({ budget: 700 });
  const outcomes = [];
  for (let i = 1; i <= 4; i++) outcomes.push((await h.upload(`call-10${i}`, `Customer: billing question number ${i}.`)).outcome);
  assert.ok(outcomes.includes('enriched') && outcomes.includes('deferred'), outcomes.join());
  const ledger = [...h.db.state.ledger.values()][0];
  assert.ok(ledger.used <= 700 && ledger.refusals >= 1);
  const deferred = [...h.db.state.items.values()].filter(item => item.status === 'deferred');
  assert.ok(deferred.every(item => item.error_code === 'budget-exhausted' && item.attempts === 0));
  assert.deepEqual(await h.processor.resumeDeferred(), [], 'nothing resumes inside the exhausted window');
  h.setNow(new Date('2026-11-20T10:05:30Z'));
  let rounds = 0;
  while ([...h.db.state.items.values()].some(item => item.status === 'deferred') && rounds++ < 5) {
    await h.processor.resumeDeferred();
    h.setNow(new Date(h.db.state.now.getTime() + 300000));
  }
  assert.ok([...h.db.state.items.values()].every(item => item.status === 'done'));
  assert.equal(h.db.state.transcripts.size, 4);
});

test('a model outage defers without losing the transcript, then resumes', async () => {
  let down = true;
  const model = { payload: text => classificationPayload(text, { model: 'chat' }), embeddingPayload: text => ({ model: 'embed', input: [text], dimensions: 768 }),
    classify: async () => { if (down) throw new ServiceError('openai', 0, 'Timeout', 'timed out'); return { classification: { sentiment: 'neutral', topic: 'outage', churnRisk: 'low', summary: 's' }, model: 'm', api: 'responses', usage: { total: 10 } }; },
    embed: async () => ({ vector: Array(768).fill(0), model: 'e', usage: { total: 5 } }) };
  const g = harness({ model });
  const result = await g.upload('call-200', 'Customer: lines are down.');
  assert.deepEqual([result.outcome, result.code], ['deferred', 'model-unavailable']);
  down = false;
  g.setNow(new Date('2026-11-20T10:02:00Z'));
  await g.processor.resumeDeferred();
  assert.equal(g.db.state.items.get('call-200').status, 'done');
});

test('schema drift parks the item with the registered error; malformed input retries then dead-letters', async () => {
  const h = harness({ failOn: sql => sql.includes('INSERT INTO transcripts') ? Object.assign(new Error('column "churn_risk" does not exist'), { code: '42703' }) : null });
  const parked = await h.upload('call-300', 'Customer: fine.');
  assert.deepEqual([parked.outcome, parked.code, parked.attempts], ['parked', 'schema-drift', 1]);
  const m = harness();
  const etag = m.put('call-301', Buffer.from('{"transcriptId": "call-301", "region": '));
  await assert.rejects(m.processor.handleEvent(m.event('call-301', etag)));
  await assert.rejects(m.processor.handleEvent(m.event('call-301', etag)));
  const last = await m.processor.handleEvent(m.event('call-301', etag));
  assert.deepEqual([last.outcome, last.code], ['deadlettered', 'transcript-malformed']);
});

test('deleting a transcript removes its row, embedding and manifest', async () => {
  const h = harness();
  await h.upload('call-400', 'Customer: delete me later.');
  const result = await h.processor.handleEvent(h.event('call-400', null, 'Microsoft.Storage.BlobDeleted'));
  assert.equal(result.removed, 1);
  assert.ok(!h.db.state.transcripts.has('call-400') && !h.db.state.embeddings.has('call-400'));
  assert.equal(h.db.state.manifest.length, 0);
});

test('events for other containers or accounts are ignored', async () => {
  const h = harness();
  assert.equal((await h.processor.handleEvent({ ...h.event('call-500', 'x'), subject: '/blobServices/default/containers/other/blobs/transcripts/call-500.json' })).outcome, 'ignored');
  assert.equal((await h.processor.handleEvent({ ...h.event('call-500', 'x'), topic: '/x/storageAccounts/elsewhere' })).outcome, 'ignored');
});

test('the limiter bounds concurrency and ledger windows align', async () => {
  const limit = createLimiter(2); let active = 0, peak = 0;
  await Promise.all(Array.from({ length: 6 }, () => limit(async () => { active++; peak = Math.max(peak, active); await new Promise(done => setTimeout(done, 5)); active--; })));
  assert.equal(peak, 2);
  assert.equal(windowStart(new Date('2026-11-20T10:04:59Z'), 300).toISOString(), '2026-11-20T10:00:00.000Z');
  assert.equal(nextWindow(new Date('2026-11-20T10:04:59Z'), 300).toISOString(), '2026-11-20T10:05:00.000Z');
  assert.throws(() => windowStart(new Date(), 10));
});

test('overlapping budget windows keep their own charges across a configuration change', async () => {
  const db = createFakeDb();
  const now = new Date('2026-12-17T04:10:00Z');
  const old = await reserveTokens(db, { now, windowSeconds: 600, budget: 200000, estimate: 4500 });
  const current = { now, windowSeconds: 300, budget: 2400, estimate: 2000 };
  const first = await reserveTokens(db, current);
  assert.ok(old.granted && first.granted);
  assert.equal((await reserveTokens(db, current)).granted, false);
  await settleTokens(db, { ...old, actual: 4451 });
  await settleTokens(db, { ...first, actual: 1900 });
  assert.deepEqual([...db.state.ledger.values()].map(r => [r.budget, r.used, r.refusals]), [[200000, 4451, 0], [2400, 1900, 1]]);
});
