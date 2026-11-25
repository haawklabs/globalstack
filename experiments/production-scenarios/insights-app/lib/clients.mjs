import { expectOk, jsonExchange, ServiceError, withRetries } from './http.mjs';
import { classificationPayload, embeddingPayload, parseClassification } from './classification.mjs';
import { embeddingDimensions } from './repository.mjs';
import { piiRequest, readPiiResult } from './pii.mjs';

// Each endpoint is { url, host?, headers: async () => ({ authorization }) , timeoutMs }. Headers are never logged.
const call = async (service, endpoint, path, options, retry) => withRetries(service, async () =>
  jsonExchange({ service, url: new URL(path, endpoint.url).href, host: endpoint.host, timeoutMs: endpoint.timeoutMs ?? 30000, ...options,
    headers: { ...(options.headers ?? {}), ...(await endpoint.headers()) } }), retry);

// Strict structured output through the Responses API; chat completions with a json_schema response
// format is the recorded fallback when the Responses route is missing.
export function createModelClient({ endpoint, chatDeployment, embeddingDeployment, retry = {}, maxOutputTokens = 200, apiVersion = '2024-10-21' }) {
  let api = 'responses';
  const outputText = body => {
    for (const item of body?.output ?? []) for (const part of item.content ?? []) if (part.type === 'output_text') return part.text;
    if (body?.output?.some(item => item.content?.some(part => part.type === 'refusal'))) throw new ServiceError('openai', 200, 'Refusal', 'the model refused');
    throw new ServiceError('openai', 200, 'NoOutput', 'the response has no output text');
  };
  async function structured(payload, { onAttempt } = {}) {
    if (api === 'responses') {
      const response = await call('openai', endpoint, 'openai/v1/responses', { body: payload }, { ...retry, onAttempt });
      if (response.status === 404) api = 'chat-completions';
      else {
        const body = expectOk('openai', response);
        return { text: outputText(body), model: body.model, api,
          usage: { input: body.usage?.input_tokens ?? 0, output: body.usage?.output_tokens ?? 0, total: body.usage?.total_tokens ?? 0 } };
      }
    }
    const body = expectOk('openai', await call('openai', endpoint, `openai/deployments/${chatDeployment}/chat/completions?api-version=${apiVersion}`, { body: {
      messages: payload.input, max_tokens: payload.max_output_tokens, temperature: 0,
      response_format: { type: 'json_schema', json_schema: { name: payload.text.format.name, strict: true, schema: payload.text.format.schema } } } }, { ...retry, onAttempt }));
    return { text: body.choices?.[0]?.message?.content ?? '', model: body.model, api,
      usage: { input: body.usage?.prompt_tokens ?? 0, output: body.usage?.completion_tokens ?? 0, total: body.usage?.total_tokens ?? 0 } };
  }
  return {
    get api() { return api; },
    structured,
    payload: redactedText => classificationPayload(redactedText, { model: chatDeployment, maxOutputTokens }),
    async classify(payload, options) {
      const result = await structured(payload, options);
      return { classification: parseClassification(result.text), model: result.model, api: result.api, usage: result.usage };
    },
    embeddingPayload: redactedText => embeddingPayload(redactedText, { model: embeddingDeployment, dimensions: embeddingDimensions }),
    async embed(payload, { onAttempt } = {}) {
      const body = expectOk('openai', await call('openai', endpoint, `openai/deployments/${embeddingDeployment}/embeddings?api-version=${apiVersion}`,
        { body: { input: payload.input, dimensions: payload.dimensions } }, { ...retry, onAttempt }));
      const vector = body?.data?.[0]?.embedding;
      if (!Array.isArray(vector) || vector.length !== embeddingDimensions) throw new ServiceError('openai', 200, 'DimensionMismatch', `embedding has ${vector?.length} dimensions`);
      return { vector, model: body.model, usage: { total: body.usage?.total_tokens ?? 0 } };
    },
  };
}

export function createLanguageClient({ endpoint, retry = {}, apiVersion = '2023-04-01' }) {
  return {
    async recognizePii(text) {
      const response = await call('language', endpoint, `language/:analyze-text?api-version=${apiVersion}`, { body: piiRequest(text) }, { attempts: 2, ...retry });
      return readPiiResult(expectOk('language', response));
    },
  };
}

export function createBlobClient({ endpoint }) {
  const blobUrl = (container, name) => new URL(`${container}/${name.split('/').map(encodeURIComponent).join('/')}`, endpoint.url).href;
  const exchange = async (method, url, { body, headers = {} } = {}) => {
    const { request } = await import(url.startsWith('https:') ? 'node:https' : 'node:http');
    const auth = await endpoint.headers();
    return new Promise((resolve, reject) => {
      const req = request(url, { method, agent: false, signal: AbortSignal.timeout(endpoint.timeoutMs ?? 30000),
        headers: { 'x-ms-version': '2023-11-03', ...(endpoint.host ? { host: endpoint.host } : {}), ...headers, ...auth,
          ...(body ? { 'content-length': body.length } : {}) } }, res => {
        const chunks = []; let size = 0;
        res.on('data', chunk => { size += chunk.length; if (size > 1024 * 1024) res.destroy(new Error('blob exceeds 1 MiB')); else chunks.push(chunk); });
        res.on('error', reject);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) }));
      });
      req.on('error', reject); req.end(body);
    });
  };
  return {
    async read(container, name) {
      const response = await exchange('GET', blobUrl(container, name));
      if (response.status === 404) return null;
      if (response.status !== 200) throw new ServiceError('storage', response.status, response.status === 403 ? 'AuthorizationPermissionMismatch' : 'BlobReadFailed', `blob read returned ${response.status}`);
      const metadata = Object.fromEntries(Object.entries(response.headers).filter(([key]) => key.startsWith('x-ms-meta-')).map(([key, value]) => [key.slice(10), value]));
      return { bytes: response.bytes, etag: String(response.headers.etag ?? '').replace(/"/g, ''), metadata };
    },
    async write(container, name, value) {
      const body = Buffer.from(JSON.stringify(value));
      const response = await exchange('PUT', blobUrl(container, name), { body, headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': 'application/json' } });
      if (response.status !== 201) throw new ServiceError('storage', response.status, 'BlobWriteFailed', `blob write returned ${response.status}`);
    },
  };
}
