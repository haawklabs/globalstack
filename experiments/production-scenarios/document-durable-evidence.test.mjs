import assert from 'node:assert/strict';
import test from 'node:test';
import { documentEvent } from './document-app/events.mjs';
import { documentIdentity } from './document-app/repository.mjs';
import { readDurableHostKey, verifyDocumentDurableEvidence } from './document-durable-evidence.mjs';

test('Durable key retrieval respects remaining time and rejects a late response', async () => {
  let time = 2, calls = 0;
  const request = async (_method, _path, _body, options) => {
    calls++; assert.equal(options.timeoutMs, 8); time = 10;
    return { status: 200, body: { systemKeys: { durabletask_extension: 'synthetic' } } };
  };
  await assert.rejects(readDurableHostKey({ request, appId: '/test', deadline: 10, now: () => time }), /deadline exhausted/);
  assert.equal(calls, 1);
  await assert.rejects(readDurableHostKey({ request, appId: '/test', deadline: 10, now: () => time }), /deadline exhausted/);
  assert.equal(calls, 1);
});

function fixture() {
  const resource = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/pilot/providers/Microsoft.Storage/storageAccounts/pilotdocs';
  const endpoint = 'https://pilotdocs.blob.core.windows.net', blobUrl = `${endpoint}/landing/tenant/report.txt`;
  const parsed = documentEvent({ id: 'real-event-id', topic: resource, eventType: 'Microsoft.Storage.BlobCreated',
    subject: '/blobServices/default/containers/landing/blobs/tenant/report.txt',
    data: { url: blobUrl, eTag: '0xabc123', sequencer: '000AbC' } },
  { storageEndpoint: endpoint, storageResourceId: resource, landingContainer: 'landing' });
  const expected = { storageResourceId: resource, storageEndpoint: endpoint, tenantId: 'tenant',
    uploadKey: 'upload-key', documentId: documentIdentity('tenant', blobUrl), blobVersion: '0xabc123' };
  return { expected, instance: { instanceId: parsed.correlationId, name: 'documentWorkflow', runtimeStatus: 'Completed',
    input: { ...parsed, rootCorrelationId: expected.uploadKey } } };
}

async function run({ expected, instance, list, point, maxPages }) {
  let clock = 0;
  const requests = [];
  const result = await verifyDocumentDurableEvidence({ expected, deadline: 10, now: () => clock,
    sleep: async () => { clock = 10; }, maxPages,
    request: async (path, options) => {
      requests.push({ path, options });
      assert.equal(options.method, 'GET');
      return path.includes('/instances?') ? (list ? list(requests.length) : { status: 200, body: [instance] })
        : (point ? point() : { status: 200, body: instance });
    } });
  return { result, requests };
}

test('Durable observation binds exact original sequencer, upload and blob version', async () => {
  const { result, requests } = await run(fixture());
  assert.equal(result.runtimeStatus, 'Completed');
  assert.equal(result.directlyObserved, true);
  assert.equal(result.processingIdentityMatched, true);
  assert.ok(requests.at(-1).path.includes('showHistory=true'));
  assert.equal(result.input, undefined);
});

test('Durable listing follows a later page and preserves continuation header', async () => {
  const f = fixture();
  const { requests } = await run({ ...f, list: call => call === 1
    ? { status: 200, body: [], headers: { 'x-ms-continuation-token': 'opaque-next' } }
    : { status: 200, body: [f.instance] } });
  assert.equal(requests[1].options.headers['x-ms-continuation-token'], 'opaque-next');
});

test('wrong workflow, version, upload, processing identity and failed states cannot pass', async () => {
  for (const change of [
    instance => { instance.name = 'unrelatedWorkflow'; },
    instance => { instance.input.version = 'different'; },
    instance => { instance.input.rootCorrelationId = 'different-upload'; },
    instance => { instance.input.correlationId = '0'.repeat(64); },
    instance => { instance.input.sequence = 'ABC'; },
    instance => { instance.runtimeStatus = 'Failed'; },
    instance => { instance.runtimeStatus = 'Running'; },
  ]) {
    const f = fixture(), changed = structuredClone(f.instance); change(changed);
    await assert.rejects(run({ ...f, point: () => ({ status: 200, body: changed }) }));
  }
});

test('unauthorized, missing, ambiguous and incomplete Durable listings fail closed', async () => {
  const f = fixture();
  for (const response of [
    { status: 401, body: {} }, { status: 200, body: {} }, { status: 200, body: [] },
    { status: 200, body: [f.instance, f.instance] },
    { status: 200, body: [], headers: { 'x-ms-continuation-token': 'unfinished' } },
  ]) await assert.rejects(run({ ...f, maxPages: 1, list: () => response }));
  await assert.rejects(run({ ...f, point: () => ({ status: 403, body: {} }) }));
});
