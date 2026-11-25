import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { readDocumentWorkerEventReceipt } from './document-worker-event-receipt.mjs';
import { verifyDocumentRawSearch } from './document-raw-search.mjs';
const exec = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const sleep = ms => new Promise(done => setTimeout(done, ms));


export function parseOrderingLogRecords(text) {
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    const start = line.indexOf('{'); if (start < 0) continue;
    try {
      let record = JSON.parse(line.slice(start));
      if (typeof record.Log === 'string') {
        const nested = record.Log.indexOf('{'); if (nested < 0) continue;
        record = JSON.parse(record.Log.slice(nested));
      }
      if (typeof record.stage === 'string') records.push(record);
    } catch { /* Host messages and a growing console stream can contain incomplete JSON. */ }
  }
  return records;
}

// Operator-side reads only. Runtime logs and Durable inputs are retained privately.
export function createDocumentOrderingObserver({ environment, scope, config, blobEndpoint,
  workerImage, scannerImage, storageToken, searchToken, retainPrivate, readRuntimeLogStreams }) {
  assert.equal(typeof retainPrivate, 'function');
  const remaining = deadline => { const left = deadline - Date.now(); assert.ok(left > 0); return left; };
  async function logs(resourceId, image, deadline) {
    if (readRuntimeLogStreams) {
      const capture = await readRuntimeLogStreams({ resourceId, image, deadline });
      assert.equal(capture.directlyObserved, true); assert.equal(capture.resourceId, resourceId);
      assert.equal(capture.image, image); assert.equal(typeof capture.text, 'string');
      assert.ok(Buffer.byteLength(capture.text) <= 16 * 1024 ** 2);
      const sha256 = hash(capture.text);
      await retainPrivate({ kind: 'runtime-log', resourceId, image, sha256, text: capture.text });
      return { sha256, records: parseOrderingLogRecords(capture.text) };
    }
    const ids = (await exec('docker', ['ps', '-q', '--filter', `label=globalstack.resource-id=${resourceId.toLowerCase()}`],
      { timeout: Math.min(10000, remaining(deadline)) })).stdout.trim().split(/\s+/).filter(Boolean);
    assert.equal(ids.length, 1);
    const owned = JSON.parse((await exec('docker', ['inspect', ids[0]], { timeout: Math.min(10000, remaining(deadline)) })).stdout)[0];
    assert.equal(owned.Config.Labels['globalstack.resource-id'], resourceId.toLowerCase());
    assert.equal(owned.Image, image); assert.equal(owned.State.Running, true);
    const streams = await exec('docker', ['logs', '--timestamps', ids[0]],
      { timeout: Math.min(10000, remaining(deadline)), maxBuffer: 8 * 1024 ** 2 });
    const text = JSON.stringify({ stdout: streams.stdout, stderr: streams.stderr });
    const sha256 = hash(text);
    await retainPrivate({ kind: 'runtime-log', containerId: owned.Id, resourceId, sha256, text });
    return { sha256, records: parseOrderingLogRecords(`${streams.stdout}\n${streams.stderr}`) };
  }
  async function instance(expected) {
    const value = await environment.readWorkerInstance(expected);
    assert.equal(value.name, 'documentWorkflow'); assert.equal(value.instanceId, expected.processingId);
    assert.equal(value.input?.rootCorrelationId, expected.uploadKey);
    assert.equal(value.input?.version, expected.blobVersion);
    assert.equal(value.input?.correlationId, expected.processingId);
    await retainPrivate({ kind: 'durable-instance', observedAt: new Date().toISOString(), body: value });
    return value;
  }
  async function current(expected) {
    for (;;) {
      remaining(expected.deadline);
      const row = await environment.withDocumentDatabase({ deadline: expected.deadline }, async pool => {
        const result = await pool.query('SELECT document_id,revision_id,blob_version,content_sha256,scan_status FROM scanned_documents WHERE document_id=$1', [expected.documentId]);
        assert.ok(result.rows.length <= 1); return result.rows[0];
      });
      if (row?.scan_status === 'CLEAN' && row.content_sha256?.trim() === expected.newerSha256
        && row.blob_version === expected.newerBlobVersion) {
        const raw = await verifyDocumentRawSearch({ documentId: expected.documentId, tenantId: config.tenantId,
          revisionId: row.revision_id, expectedText: expected.expectedText, deadline: expected.deadline,
          request: async (_path, options) => environment.readSearch({ token: await searchToken(), body: options.body, timeoutMs: options.timeoutMs }) });
        return { directlyObserved: true, documentId: expected.documentId, sqlSha256: row.content_sha256.trim(),
          blobVersion: row.blob_version, revisionId: row.revision_id, rawSearchRevisionId: raw.revisionId,
          rawSearchDirectlyObserved: raw.directlyObserved, rawSearch: raw };
      }
      await sleep(Math.min(250, remaining(expected.deadline)));
    }
  }
  return {
    async readOlderStarted(source) {
      const blobUrl = `${blobEndpoint.replace(/\/$/, '')}/landing/${config.tenantId}/${config.allowedPrincipalId}/${source.uploadKey}/ordering.pdf`;
      const receipt = await readDocumentWorkerEventReceipt({ source: { ...source, blobUrl }, deadline: source.deadline,
        storageEndpoint: blobEndpoint, storageResourceId: scope.d.account, tenantId: config.tenantId,
        request: async (path, options) => environment.readDiagnosticBlob(path, { ...options, token: await storageToken() }) });
      const expected = { ...source, processingId: receipt.processingId };
      for (;;) {
        const capture = await logs(scope.w.app, workerImage, source.deadline);
        if (capture.records.some(record => record.stage === 'source_read_completed'
          && record.processingId === receipt.processingId && record.correlationId === source.uploadKey)) {
          const downloaded = await environment.readLandingSource({ path: new URL(blobUrl).pathname,
            etag: source.etag, token: await storageToken(), deadline: source.deadline });
          await retainPrivate({ kind: 'referenced-blob-read', response: downloaded });
          assert.equal(downloaded.status, 200); assert.equal(downloaded.bodySha256, source.sha256);
          assert.equal(downloaded.headers.etag?.replace(/^"|"$/g, ''), source.blobVersion);
          const state = await instance(expected);
          return { directlyObserved: true, sourceReadCompleted: true, referencedBlobSha256: downloaded.bodySha256,
            documentId: source.documentId, blobVersion: source.blobVersion, processingId: receipt.processingId,
            eventReceiptVerified: true, eventReceipt: receipt, runtimeLogSha256: capture.sha256, runtimeStatus: state.runtimeStatus };
        }
        await sleep(Math.min(250, remaining(source.deadline)));
      }
    },
    async readNewerCommitted(expected) {
      const newer = await current(expected), older = await instance(expected);
      return { ...newer, olderInstanceId: older.instanceId, olderRuntimeStatus: older.runtimeStatus };
    },
    async readOlderFinished(expected) {
      for (;;) {
        const state = await instance(expected);
        assert.ok(['Pending', 'Running', 'Completed'].includes(state.runtimeStatus));
        if (state.runtimeStatus === 'Completed') {
          const capture = await logs(scope.c.app, scannerImage, expected.deadline);
          // The scanner stream can lag the Durable completion response. Keep
          // each missing snapshot and wait for the same source-bound record.
          if (capture.records.some(record => record.stage === 'scanner_completed' && record.correlationId === expected.uploadKey
            && record.contentHash === expected.sha256 && record.status === 'clean')) {
            return { directlyObserved: true, processingId: state.instanceId, runtimeStatus: state.runtimeStatus,
              outputState: state.output?.state, scannerContentSha256: expected.sha256, scannerLogSha256: capture.sha256 };
          }
        }
        await sleep(Math.min(250, remaining(expected.deadline)));
      }
    },
    verifyRetainedNewer: current,
  };
}
