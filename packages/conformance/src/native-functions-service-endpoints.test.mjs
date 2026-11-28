import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNativeFunctionsPlatform, resolveNativeServiceEndpoints } from '../../azure-data-plane/src/native-functions-platform.mjs';

const endpoints = [
  { setting: 'OPENAI_ENDPOINT', surface: 'openai', hostPattern: /^[a-z0-9-]+\.openai\.azure\.com$/, handler: () => () => {} },
  { setting: 'LANGUAGE_ENDPOINT', surface: 'language', hostPattern: /^[a-z0-9-]+\.cognitiveservices\.azure\.com$/, handler: () => () => {} },
];

test('Functions service endpoints map declared Azure data-plane hosts and keep their paths', () => {
  const resolved = resolveNativeServiceEndpoints({ endpoints, settings: { OPENAI_ENDPOINT: 'https://shared.openai.azure.com/', LANGUAGE_ENDPOINT: 'https://ins-lang.cognitiveservices.azure.com/' } });
  assert.deepEqual(resolved.map(item => [item.setting, item.hostname, item.pathname]),
    [['OPENAI_ENDPOINT', 'shared.openai.azure.com', '/'], ['LANGUAGE_ENDPOINT', 'ins-lang.cognitiveservices.azure.com', '/']]);
  assert.deepEqual(resolveNativeServiceEndpoints({ endpoints, settings: {} }), []);
});

test('Functions service endpoints refuse hosts, ports and credentials outside the declared pattern', () => {
  for (const value of ['https://evil.example.com/', 'http://shared.openai.azure.com/', 'https://shared.openai.azure.com:8443/',
    'https://user:pass@shared.openai.azure.com/', 'https://shared.openai.azure.com/?x=1']) {
    assert.throws(() => resolveNativeServiceEndpoints({ endpoints, settings: { OPENAI_ENDPOINT: value } }), /must name a supported Azure endpoint/, value);
  }
  assert.throws(() => createNativeFunctionsPlatform({ serviceEndpoints: [{ setting: 'bad name', hostPattern: /x/, handler: () => {} }] }));
  assert.throws(() => createNativeFunctionsPlatform({ serviceEndpoints: [{ setting: 'OPENAI_ENDPOINT', hostPattern: 'x', handler: () => {} }] }));
});

test('Functions service endpoints leave a reserved .invalid host unmapped and still refuse malformed ones', () => {
  assert.deepEqual(resolveNativeServiceEndpoints({ endpoints, settings: { OPENAI_ENDPOINT: 'https://orders.invalid' } }), []);
  for (const value of ['http://orders.invalid/', 'https://orders.invalid:8443/', 'https://user:pass@orders.invalid/', 'https://orders.invalid/?x=1', 'https://invalid.example.com/']) {
    assert.throws(() => resolveNativeServiceEndpoints({ endpoints, settings: { OPENAI_ENDPOINT: value } }), /must name a supported Azure endpoint/, value);
  }
});
