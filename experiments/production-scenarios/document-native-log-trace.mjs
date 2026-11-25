import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { verifyDocumentLogTrace } from './document-log-trace.mjs';

export async function verifyNativeDocumentLogTrace({ directory, captures, flow }) {
  assert.equal(flow.uploadStatus, 202); assert.equal(flow.matchingSearchResults, 1);
  assert.equal(flow.fuzzySearchMatched, true);
  assert.ok(flow.trace && flow.durableEvidence, 'Trace requires the observed source and Durable evidence');
  assert.ok(Array.isArray(captures) && captures.length >= 3 && captures.length <= 64);
  const sources = [], bindings = [];
  for (const capture of captures) {
    assert.equal(capture.complete, true, 'Runtime stream capture failed');
    assert.match(capture.file, /^gs-(?:native|container-app)-[a-f0-9-]{36}\.json$/);
    const component = /-(ingress|worker|scanner)$/.exec(capture.resourceId)?.[1];
    assert.ok(component, 'Unknown document runtime resource');
    const content = await readFile(resolve(directory, capture.file));
    assert.equal(content.length, capture.bytes);
    assert.equal(createHash('sha256').update(content).digest('hex'), capture.sha256);
    const streams = JSON.parse(content);
    assert.deepEqual(Object.keys(streams).sort(), ['stderr', 'stdout']);
    for (const [stream, text] of Object.entries(streams)) {
      assert.equal(typeof text, 'string');
      const sha256 = createHash('sha256').update(text).digest('hex');
      sources.push({ component, text, sha256 });
      bindings.push({ captureFile: capture.file, captureSha256: capture.sha256, stream, streamSha256: sha256, component });
    }
  }
  const result = verifyDocumentLogTrace({ trace: flow.trace, durableEvidence: flow.durableEvidence, sources });
  return { ...result, bindings, queryDocumentBinding: 'The public-flow verifier separately checked that the correlated query response contained this exact document. The query log records the correlation and positive result count.' };
}
