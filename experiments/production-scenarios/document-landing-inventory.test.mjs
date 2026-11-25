import assert from 'node:assert/strict';
import test from 'node:test';
import { readLandingInventory } from './document-landing-inventory.mjs';

const page = (blobs = '', marker = '') => ({ status: 200,
  bodyText: `<EnumerationResults><Blobs>${blobs}</Blobs><NextMarker>${marker}</NextMarker></EnumerationResults>` });
const run = (request, options = {}) => readLandingInventory({ deadline: Date.now() + 10000, request, ...options });

test('landing inventory follows opaque continuation markers and finds later blobs', async () => {
  const paths = [];
  const result = await run(async (path, options) => {
    paths.push(path);
    assert.equal(options.captureBodyText, true);
    assert.equal(options.maxResponseBytes, 1024 * 1024);
    return paths.length === 1 ? page('', 'next&amp;page') : page('<Blob><Name>unexpected/denied.txt</Name></Blob>');
  });
  assert.deepEqual(result, { complete: true, blobCount: 1, pages: 2 });
  assert.equal(new URL(paths[1], 'https://storage.invalid').searchParams.get('marker'), 'next&page');
  assert.ok(paths.every(path => !path.includes('prefix=')));
});

test('empty inventory requires complete well-formed successful XML', async () => {
  assert.deepEqual(await run(async () => page()), { complete: true, blobCount: 0, pages: 1 });
  for (const response of [
    { status: 403, bodyText: '' }, { status: 200, bodyText: '<broken>' },
    { status: 200, bodyText: '<EnumerationResults><Blobs/></EnumerationResults>' },
    { status: 200, bodyText: '<EnumerationResults><NextMarker/></EnumerationResults>' },
    { status: 200, bodyText: '<Error><Code>Denied</Code></Error>' },
    page('<BlobPrefix><Name>hidden/</Name></BlobPrefix>'), page('<Blob/>'),
    { status: 200, bodyText: '<!DOCTYPE x [<!ENTITY hidden "x">]><EnumerationResults><Blobs/><NextMarker/></EnumerationResults>' },
  ]) await assert.rejects(run(async () => response));
  await assert.rejects(run(async () => { throw new Error('transport failed'); }), /transport failed/);
});

test('unfinished, repeated or late inventory pages never establish absence', async () => {
  await assert.rejects(run(async () => page('', 'again')), /marker repeated/);
  let marker = 0;
  await assert.rejects(run(async () => page('', String(++marker)), { maxPages: 2 }), /pagination incomplete/);
  let clock = 0;
  await assert.rejects(run(async () => { clock = 20; return page(); }, { now: () => clock, deadline: 10 }), /deadline exhausted/);
});
