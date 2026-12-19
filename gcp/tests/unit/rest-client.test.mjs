import assert from 'node:assert/strict';
import test from 'node:test';
import { GoogleRestClient } from '../../src/google/rest-client.mjs';

test('cloud credentials stay on supported HTTPS origins and out of recorded headers', async t => {
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent.push([url, options.redirect]);
    return new Response('{}');
  });
  const anonymous = new GoogleRestClient({ tokenProvider: null });
  const local = 'http://127.0.0.1:4770/';
  await assert.rejects(new GoogleRestClient().requestJson({ url: local }), /Untrusted ADC/);
  await assert.rejects(anonymous.requestJson({ url: local, headers: { Authorization: 'sample' } }), /Untrusted/);
  const client = new GoogleRestClient({ tokenProvider: async () => 'sample' });
  for (const url of ['http://storage.googleapis.com', 'https://storage.googleapis.com.example.org',
    'https://storage.googleapis.com:444', local]) {
    await assert.rejects(client.requestJson({ url }), /Untrusted/);
  }
  assert.equal(sent.length, 0);
  const url = new URL('https://storage.googleapis.com/');
  const pending = client.requestJson({ url, headers: { 'X-Goog-Api-Key': 'sample' } });
  url.host = 'example.org';
  const { request } = await pending;
  assert.equal(request.headers.authorization, '<redacted>');
  assert.equal(request.headers['X-Goog-Api-Key'], '<redacted>');
  await anonymous.requestJson({ url: local });
  assert.deepEqual(sent, [['https://storage.googleapis.com/', 'error'], [local, 'error']]);
});
