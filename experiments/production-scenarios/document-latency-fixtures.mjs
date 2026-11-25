import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

// Loading verifies input integrity only. Performance requires actual paired runs.
export async function loadDocumentLatencyFixtures() {
  const raw = await readFile(new URL('./fixtures/document-formats/latency-fixtures.json', import.meta.url));
  const manifest = JSON.parse(raw);
  assert.match(manifest.generatorImageConfigId, /^sha256:[a-f0-9]{64}$/);
  assert.equal(manifest.fixtures.length, 24);
  const formats = new Map([
    ['txt', ['text/plain', 'utf8', 1]], ['pdf', ['application/pdf', 'pdf_text', 1]],
    ['docx', ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx_xml', null]],
    ['scan', ['application/pdf', 'tesseract_eng', 1]],
  ]);
  const hashes = new Set(), words = new Set(), names = new Set(), counts = new Map();
  const fixtures = manifest.fixtures.map((fixture, index) => {
    assert.equal(fixture.index, index);
    assert.match(fixture.word, /^[a-z]{4,16}$/); assert.ok(!words.has(fixture.word)); words.add(fixture.word);
    assert.match(fixture.name, /^[a-z]{4,16}\.(txt|pdf|docx)$/); assert.ok(!names.has(fixture.name)); names.add(fixture.name);
    assert.ok(formats.has(fixture.format));
    assert.deepEqual([fixture.mediaType, fixture.expectedMethod, fixture.expectedPage], formats.get(fixture.format));
    counts.set(fixture.format, (counts.get(fixture.format) ?? 0) + 1);
    assert.deepEqual(fixture.revisions.map(item => item.revision), ['original', 'updated']);
    return { ...fixture, revisions: fixture.revisions.map(revision => {
      const bytes = Buffer.from(revision.base64, 'base64');
      assert.ok(bytes.length > 0 && bytes.length <= 10 * 1024 ** 2);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), revision.sha256);
      assert.ok(!hashes.has(revision.sha256)); hashes.add(revision.sha256);
      assert.ok(typeof revision.expectedText === 'string' && revision.expectedText.includes(fixture.word));
      return { ...revision, bytes };
    }) };
  });
  assert.deepEqual(Object.fromEntries(counts), { txt: 6, pdf: 6, docx: 6, scan: 6 });
  return { fixtures, manifestSha256: createHash('sha256').update(raw).digest('hex'),
    generatorImageConfigId: manifest.generatorImageConfigId };
}
