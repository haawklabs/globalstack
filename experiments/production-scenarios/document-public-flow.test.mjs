import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyDocumentPublicFlow } from './document-public-flow.mjs';

for (const fault of ['pending scan', 'wrong content hash', 'wrong Search document']) {
  test(`public flow does not pass with ${fault}`, async () => {
    let clock = 0, hash, uploads = 0;
    const request = async (path, options) => {
      if (options.method === 'POST') {
        uploads++;
        hash = createHash('sha256').update(options.body).digest('hex');
        return { status: 202, body: { documentId: 'expected-document', sha256: hash } };
      }
      if (path.startsWith('/search')) return { status: 200, body: { results: [{ documentId:
        fault === 'wrong Search document' ? 'unrelated-document' : 'expected-document' }] } };
      return { status: 200, body: { scan_status: fault === 'pending scan' ? 'PENDING' : 'CLEAN',
        content_sha256: fault === 'wrong content hash' ? '0'.repeat(64) : hash } };
    };
    await assert.rejects(verifyDocumentPublicFlow({ request, timeoutMs: 1, now: () => clock,
      sleep: async ms => { clock += ms; } }), /matching clean metadata/);
    assert.equal(uploads, 1, 'An unresolved upload must not advance to lifecycle probes');
  });
}

test('clean engine evidence is read before mutation and its failure blocks lifecycle changes', async () => {
  let hash, evidenceReads = 0;
  const methods = [];
  const request = async (path, options) => {
    methods.push(options.method);
    if (options.method === 'POST') {
      hash = createHash('sha256').update(options.body).digest('hex');
      return { status: 202, body: { documentId: 'expected-document', sha256: hash } };
    }
    if (path.startsWith('/search')) return { status: 200, body: { results: [{ documentId: 'expected-document' }] } };
    return { status: 200, body: { scan_status: 'CLEAN', content_sha256: hash, revision_id: 'e'.repeat(64), blob_version: 'test-version' } };
  };
  await assert.rejects(verifyDocumentPublicFlow({ request, readCleanEvidence: async probe => {
    evidenceReads++;
    assert.deepEqual(probe, { documentId: 'expected-document', sha256: hash, kind: 'clean', revisionId: 'e'.repeat(64), blobVersion: 'test-version' });
    throw new Error('engine evidence unavailable');
  } }), /engine evidence unavailable/);
  assert.equal(evidenceReads, 1);
  assert.deepEqual(methods, ['POST', 'GET', 'GET', 'GET']);
});

test('an unrelated fuzzy hit cannot establish search success or permit later mutation', async () => {
  let hash;
  const methods = [];
  const request = async (path, options) => {
    methods.push(options.method);
    if (options.method === 'POST') {
      hash = createHash('sha256').update(options.body).digest('hex');
      return { status: 202, body: { documentId: 'expected-document', sha256: hash } };
    }
    if (path.startsWith('/search')) return { status: 200, body: { results: [{ documentId:
      path.includes('pipelinprobe') ? 'unrelated-document' : 'expected-document' }] } };
    return { status: 200, body: { scan_status: 'CLEAN', content_sha256: hash } };
  };
  await assert.rejects(verifyDocumentPublicFlow({ request }), /Misspelled query/);
  assert.equal(methods.filter(method => method === 'POST').length, 1);
  assert.ok(!methods.includes('PUT') && !methods.includes('DELETE'));
});

test('an unsuccessful Durable callback cannot permit lifecycle mutation', async () => {
  let hash;
  const methods = [];
  await assert.rejects(verifyDocumentPublicFlow({
    request: async (path, options) => {
      methods.push(options.method);
      if (options.method === 'POST') {
        hash = createHash('sha256').update(options.body).digest('hex');
        return { status: 202, body: { documentId: 'expected-document', sha256: hash } };
      }
      if (path.startsWith('/search')) return { status: 200, body: { results: [{ documentId: 'expected-document' }] } };
      return { status: 200, body: { scan_status: 'CLEAN', content_sha256: hash, blob_version: 'observed-version' } };
    },
    readDurableEvidence: async () => ({ directlyObserved: false, runtimeStatus: 'Failed' }),
  }), /directly observed/);
  assert.ok(!methods.includes('PUT') && !methods.includes('DELETE'));
});

test('inference receives the matching indexed text before a document mutation', async () => {
  let bytes;
  const methods = [];
  await assert.rejects(verifyDocumentPublicFlow({
    request: async (path, options) => {
      methods.push(options.method);
      if (options.method === 'POST') bytes = options.body;
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (options.method === 'POST') return { status: 202, body: { documentId: 'document', sha256 } };
      if (path.startsWith('/search')) return { status: 200, body: { results: [{ documentId: 'document', snippet: bytes.toString() }] } };
      return { status: 200, body: { scan_status: 'CLEAN', content_sha256: sha256 } };
    },
    verifyInference: async snippet => {
      assert.equal(snippet, bytes.toString());
      throw new Error('Inference unavailable');
    },
  }), /Inference unavailable/);
  assert.deepEqual(methods, ['POST', 'GET', 'GET', 'GET']);
});

test('an expired control never starts an upload', async () => {
  let calls = 0;
  await assert.rejects(verifyDocumentPublicFlow({ hardDeadline: 10, now: () => 10,
    request: async () => { calls++; } }), /deadline exhausted/);
  assert.equal(calls, 0);
});

test('a control cannot mutate after a slow evidence read crosses its shared deadline', async () => {
  let clock = 0, hash;
  const methods = [];
  await assert.rejects(verifyDocumentPublicFlow({ hardDeadline: 100, now: () => clock,
    request: async (path, options) => {
      methods.push(options.method);
      assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 100 - clock);
      if (options.method === 'POST') {
        hash = createHash('sha256').update(options.body).digest('hex');
        return { status: 202, body: { documentId: 'expected-document', sha256: hash } };
      }
      if (path.startsWith('/search')) return { status: 200, body: { results: [{ documentId: 'expected-document' }] } };
      return { status: 200, body: { scan_status: 'CLEAN', content_sha256: hash } };
    }, readCleanEvidence: async probe => { assert.equal(probe.deadline, 100); clock = 101; return {}; },
  }), /deadline exhausted/);
  assert.deepEqual(methods, ['POST', 'GET', 'GET', 'GET']);
});


test('leftover controls cannot share search terms and paired keys generate identical bytes', async () => {
  const captures = [];
  for (const uploadKey of ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111']) {
    let hash; const queries = []; let bytes;
    await assert.rejects(verifyDocumentPublicFlow({ uploadKey,
      request: async (path, options) => {
        if (options.method === 'POST') { bytes = options.body.toString(); hash = createHash('sha256').update(options.body).digest('hex');
          return { status: 202, body: { documentId: 'owned', sha256: hash } }; }
        if (path.startsWith('/search')) { queries.push(path); return { status: 200, body: { results: [{ documentId: 'owned' }] } }; }
        return { status: 200, body: { scan_status: 'CLEAN', content_sha256: hash } };
      }, readCleanEvidence: async () => { throw Error('Stop before mutation'); },
    }), /Stop before mutation/);
    captures.push({ bytes, queries });
  }
  assert.notDeepEqual(captures[0], captures[1]); assert.deepEqual(captures[0], captures[2]);
  for (const capture of captures) {
    assert.ok(capture.bytes.includes(capture.queries[0].split('=')[1]));
    assert.notEqual(capture.queries[0], capture.queries[1]);
  }
});


test('duplicate-delivery evidence receives the actual isolated source text', async () => {
  let bytes, hash;
  await assert.rejects(verifyDocumentPublicFlow({ request: async (path, options) => {
    if (options.method === 'POST') { bytes = options.body; hash = createHash('sha256').update(bytes).digest('hex');
      return { status: 202, body: { documentId: 'owned', sha256: hash } }; }
    if (path.startsWith('/search')) return { status: 200, body: { results: [{ documentId: 'owned' }] } };
    return { status: 200, body: { scan_status: 'CLEAN', content_sha256: hash, revision_id: 'revision', blob_version: 'version' } };
  }, readDuplicateEvidence: async probe => {
    assert.equal(probe.expectedText, bytes.toString()); assert.match(probe.expectedText, /^pipelineprobe[a-f0-9]{24} /);
    throw Error('Stop before lifecycle mutation');
  } }), /Stop before lifecycle mutation/);
});


test('traced lifecycle sends the real source correlation on upload and each initial query', async () => {
  const uploadKey = '11111111-1111-4111-8111-111111111111', paths = [];
  let sha256;
  const sentinel = new Error('Stop before mutation');
  await assert.rejects(verifyDocumentPublicFlow({ uploadKey, correlateRequests: true,
    request: async (path, options) => {
      assert.equal(options.headers['x-correlation-id'], uploadKey); paths.push(path);
      if (options.method === 'POST') {
        sha256 = createHash('sha256').update(options.body).digest('hex');
        return { status: 202, body: { documentId: 'expected', correlationId: uploadKey, sha256 } };
      }
      if (path.startsWith('/search')) return { status: 200, body: { results: [{ documentId: 'expected' }] } };
      return { status: 200, body: { scan_status: 'CLEAN', content_sha256: sha256, revision_id: 'r', blob_version: 'v' } };
    }, readCleanEvidence: async () => { throw sentinel; } }), error => error === sentinel);
  assert.equal(paths.filter(path => path.startsWith('/search')).length, 2);
});
