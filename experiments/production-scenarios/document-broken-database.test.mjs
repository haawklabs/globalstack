import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDocumentBrokenDatabase } from './document-broken-database.mjs';
function fixture() {
  let clock = 0, database = 'documents', instance = 1; const applied = [];
  const documentId = '11111111-1111-4111-8111-111111111111';
  const options = { missingDatabase: 'missing_012345abcdef', expectedRole: 'worker', deadline: 10000, restorationDeadline: 20000,
    windowMs: 1000, now: () => clock, sleep: async ms => { clock += ms; },
    healthyControl: async () => ({ uploadStatus: 202, scanStatus: 'CLEAN', matchingSearchResults: 1 }),
    applyDatabase: async options => { database = options.database; instance++; applied.push(database); return { succeeded: true }; },
    readDatabaseSetting: async () => ({ database, databaseDiagnosticEnabled: true }),
    readMissingDatabase: async ({ database }) => ({ database, absent: true }),
    readWorker: async () => ({ status: 200, body: { worker: { instanceId: `22222222-2222-4222-8222-${String(instance).padStart(12, '0')}` } } }),
    readDatabase: async () => database === 'documents' ? { status: 200, body: { database: 'ready', role: 'worker' } }
      : { status: 502, body: { database: 'unavailable' } },
    uploadSource: async () => ({ status: 202, documentId }), readEventReceipt: async () => ({ directlyObserved: true, documentId }),
    readAbsence: async () => ({ durable: { complete: true, matchingInstances: 0 }, sql: { complete: true, documents: 0, revisions: 0, outbox: 0 }, search: { complete: true, count: 0 } }) };
  return { options, applied };
}
test('a received event cannot process through a wrong database and a fresh upload proves repair', async () => {
  const f = fixture(), result = await verifyDocumentBrokenDatabase(f.options);
  assert.equal(result.succeeded, true); assert.equal(result.originalSourceOutcomeClaimed, false);
  assert.deepEqual(f.applied, ['missing_012345abcdef', 'documents']);
});
test('an unobserved event cannot pass merely because SQL and Search are empty', async () => {
  const f = fixture(); f.options.readEventReceipt = async () => ({ directlyObserved: false });
  await assert.rejects(verifyDocumentBrokenDatabase(f.options)); assert.equal(f.applied.at(-1), 'documents');
});
test('unexpected worker database access fails before any configuration change', async () => {
  const f = fixture(); f.options.readDatabase = async () => ({ status: 200, body: { database: 'ready', role: 'administrator' } });
  await assert.rejects(verifyDocumentBrokenDatabase(f.options)); assert.deepEqual(f.applied, []);
});
test('incomplete absence evidence cannot pass and restoration remains mandatory', async () => {
  const f = fixture(); f.options.readAbsence = async () => ({ durable: { complete: false } });
  await assert.rejects(verifyDocumentBrokenDatabase(f.options)); assert.equal(f.applied.at(-1), 'documents');
});
test('unbounded restoration is rejected before workload access', async () => {
  const f = fixture(); f.options.restorationDeadline = Infinity;
  await assert.rejects(verifyDocumentBrokenDatabase(f.options)); assert.deepEqual(f.applied, []);
});
