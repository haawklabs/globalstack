import assert from 'node:assert/strict';
import { expectOk, jsonExchange, ServiceError, withRetries } from './http.mjs';
import { embeddingDimensions } from './chunking.mjs';

// Each endpoint is { url, host?, headers: async () => ({...}) }. `headers` returns either an
// Entra bearer token (managed identity) or a key header; it is never logged.
const call = async (service, endpoint, path, options, retry) => withRetries(service, async () =>
  jsonExchange({ service, url: new URL(path, endpoint.url).href, host: endpoint.host, timeoutMs: endpoint.timeoutMs ?? 30000, ...options,
    headers: { ...(options.headers ?? {}), ...(await endpoint.headers()) } }), retry);

export function createOpenAIClient({ endpoint, embeddingDeployment, chatDeployment, apiVersion = '2024-10-21', retry = {}, caps = {} }) {
  const limits = { maxTokens: 200, maxInputChars: 6000, maxConcurrent: 4, ...caps };
  let active = 0;
  const gate = async work => {
    if (active >= limits.maxConcurrent) throw new ServiceError('openai', 429, 'LocalConcurrencyCap', `more than ${limits.maxConcurrent} concurrent model calls`);
    active++; try { return await work(); } finally { active--; }
  };
  return {
    limits,
    async embed(inputs, { onAttempt } = {}) {
      assert.ok(inputs.length > 0 && inputs.length <= 16 && inputs.every(text => typeof text === 'string' && text.length <= limits.maxInputChars), 'Embedding input exceeds the step cap');
      const body = expectOk('openai', await gate(() => call('openai', endpoint, `openai/deployments/${embeddingDeployment}/embeddings?api-version=${apiVersion}`,
        { body: { input: inputs, dimensions: embeddingDimensions } }, { ...retry, onAttempt })));
      const vectors = body.data.sort((a, b) => a.index - b.index).map(item => item.embedding);
      assert.ok(vectors.length === inputs.length && vectors.every(vector => vector.length === embeddingDimensions), 'Embedding output does not match the declared dimensions');
      return { vectors, model: body.model, usage: body.usage };
    },
    async chat(messages, { maxTokens = limits.maxTokens, onAttempt } = {}) {
      assert.ok(maxTokens <= limits.maxTokens, 'Requested tokens exceed the step cap');
      assert.ok(messages.reduce((sum, message) => sum + message.content.length, 0) <= limits.maxInputChars, 'Prompt exceeds the step cap');
      const body = expectOk('openai', await gate(() => call('openai', endpoint, `openai/deployments/${chatDeployment}/chat/completions?api-version=${apiVersion}`,
        { body: { messages, max_tokens: maxTokens, temperature: 0 } }, { ...retry, onAttempt })));
      return { content: body.choices?.[0]?.message?.content ?? '', model: body.model, usage: body.usage,
        filtered: body.choices?.[0]?.finish_reason === 'content_filter' };
    },
  };
}

export function createSafetyClient({ endpoint, apiVersion = '2024-09-01', retry = {}, blocklist = null }) {
  const post = async (path, body, onAttempt) => expectOk('contentsafety',
    await call('contentsafety', endpoint, `contentsafety/${path}?api-version=${apiVersion}`, { body }, { attempts: 2, ...retry, onAttempt }));
  return {
    // Returns category severities plus blocklist hits; a hit halts category analysis, as Azure allows.
    async analyze(text, { onAttempt } = {}) {
      const body = await post('text:analyze', { text: text.slice(0, 10000), outputType: 'FourSeverityLevels',
        ...(blocklist ? { blocklistNames: [blocklist.name], haltOnBlocklistHit: true } : {}) }, onAttempt);
      return { severities: Object.fromEntries(body.categoriesAnalysis.map(item => [item.category, item.severity])),
        blocklistHits: (body.blocklistsMatch ?? []).map(item => item.blocklistItemText) };
    },
    async ensureBlocklist() {
      if (!blocklist) return null;
      const path = suffix => `contentsafety/text/blocklists/${blocklist.name}${suffix}?api-version=${apiVersion}`;
      expectOk('contentsafety', await call('contentsafety', endpoint, path(''), { method: 'PATCH', body: { description: 'Financial scenario policy' },
        headers: { 'content-type': 'application/merge-patch+json' } }, { attempts: 2 }), [200, 201]);
      return expectOk('contentsafety', await call('contentsafety', endpoint, path(':addOrUpdateBlocklistItems'), { body: { blocklistItems: blocklist.items.map(text => ({ text })) } }, { attempts: 2 }));
    },
    // Documents are checked in batches of five: Azure rejects a request with too many documents.
    async shield(userPrompt, documents, { onAttempt } = {}) {
      if (!documents.length) {
        const body = await post('text:shieldPrompt', { userPrompt, documents: [] }, onAttempt);
        return { user: body.userPromptAnalysis.attackDetected, documents: [] };
      }
      let user = false; const flags = [];
      for (let i = 0; i < documents.length; i += 5) {
        const body = await post('text:shieldPrompt', { userPrompt, documents: documents.slice(i, i + 5) }, onAttempt);
        user ||= body.userPromptAnalysis?.attackDetected === true;
        flags.push(...body.documentsAnalysis.map(item => item.attackDetected));
      }
      return { user, documents: flags };
    },
  };
}

export function createSearchClient({ endpoint, indexName, apiVersion = '2024-07-01' }) {
  const path = suffix => `indexes('${indexName}')${suffix}?api-version=${apiVersion}`;
  return {
    async ensureIndex(definition) {
      const response = await call('search', endpoint, `indexes('${indexName}')?api-version=${apiVersion}`, { method: 'PUT', body: definition }, { attempts: 2 });
      return expectOk('search', response, [200, 201, 204]);
    },
    async upload(actions) {
      const body = expectOk('search', await call('search', endpoint, path('/docs/search.index'), { body: { value: actions } }, { attempts: 2 }), [200, 207]);
      const failed = body.value.filter(item => !item.status);
      if (failed.length) throw new ServiceError('search', 207, 'IndexingFailed', failed.map(item => `${item.key}: ${item.errorMessage}`).join('; '));
      return body.value;
    },
    async query(request) {
      return expectOk('search', await call('search', endpoint, path('/docs/search.post.search'), { body: request }, { attempts: 2 }));
    },
    async count(filter) {
      const body = await this.query({ search: '*', filter, count: true, top: 0 });
      return body['@odata.count'];
    },
  };
}
