import assert from 'node:assert/strict';
import test from 'node:test';
import { CognitiveServicesRouter } from '../../azure-data-plane/src/cognitive-services-router.mjs';

test('CognitiveServicesRouter.openaiRoute returns null on malformed percent-encoding', () => {
  const router = new CognitiveServicesRouter();
  assert.equal(router.openaiRoute(new URL('https://demo.openai.azure.com/openai/deployments/%E0%A4%A/chat/completions?api-version=2024-06-01')), null);
  assert.equal(router.openaiRoute(new URL('https://demo.openai.azure.com/openai/v1/responses/%E0%A4%A')), null);
  assert.deepEqual(router.openaiRoute(new URL('https://demo.openai.azure.com/openai/deployments/gpt4/chat/completions?api-version=2024-06-01')),
    { operation: 'chat/completions', deployment: 'gpt4' });
});
