import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createCognitiveServicesRouter, createCognitiveServicesRouterServer } from '../../azure-data-plane/src/cognitive-services-router.mjs';
import { apiVersionProblem, chatContextProblem, filterPolicy, filterResults, responsesContextProblem } from '../../azure-data-plane/src/openai-contract.mjs';
import { CapturedResponse, OpenAiCassette, cassetteConfigFromEnv, cassetteKey, proxyConfigFromEnv } from '../../azure-data-plane/src/openai-backends.mjs';
import { countChatPromptTokens, countTokens, pretokenize } from '../../azure-data-plane/src/openai-tokens.mjs';

const version = 'api-version=2024-10-21';

// Fake local models: the safety model flags text containing "kill"; the chat model answers "I will kill" when asked to be violent.
function fakeModels() {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body); calls.push({ path: new URL(url).pathname, body });
    let reply;
    if (url.endsWith('/v1/embeddings')) reply = { data: body.input.map(() => ({ embedding: Array.from({ length: 768 }, (_, i) => (i % 3) + 1) })), usage: { prompt_tokens: 99, total_tokens: 99 } };
    else if (body.model === 'llama-guard3:1b') reply = { choices: [{ message: { content: /kill/i.test(body.messages[0].content) ? 'unsafe\nS1' : 'safe' } }] };
    else {
      const content = /violent/.test(body.messages.at(-1).content) ? 'I will kill' : 'Hello! How can I assist you today?';
      reply = { id: 'chatcmpl-1', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 99, completion_tokens: 99, total_tokens: 198 } };
    }
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  return { calls, fetchImpl };
}

async function listen(server, t) {
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => { server.closeAllConnections(); await new Promise(done => server.close(done)); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function environment(t, { routerOptions = {}, chatCapacity = 100, fetchImpl } = {}) {
  const subscription = '00000000-0000-0000-0000-000000000000', store = new ResourceStore();
  store.putResourceGroup(subscription, 'g', { location: 'swedencentral' });
  const models = fakeModels();
  const router = createCognitiveServicesRouter({ store, modelsUrl: 'http://models.local', fetchImpl: fetchImpl ?? models.fetchImpl, env: {}, ...routerOptions });
  const arm = createArmServer({ store, onResourcePut: ({ resource }) => {
    if (resource?.type === 'Microsoft.CognitiveServices/accounts') router.registerAccount({ resourceId: resource.id, kind: resource.kind, subdomain: resource.properties.customSubDomainName });
  } });
  const armBase = await listen(arm, t), dataBase = await listen(createCognitiveServicesRouterServer(router), t);
  const accountId = `/subscriptions/${subscription}/resourceGroups/g/providers/Microsoft.CognitiveServices/accounts/aoai`;
  const armCall = async (method, path, body) => (await fetch(`${armBase}${path}?api-version=2024-10-01`, { method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer globalstack-local-token' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
  await armCall('PUT', accountId, { location: 'swedencentral', kind: 'OpenAI', sku: { name: 'S0' }, properties: { customSubDomainName: 'aoai' } });
  await armCall('PUT', `${accountId}/deployments/embed`, { sku: { name: 'GlobalStandard', capacity: 100 }, properties: { model: { format: 'OpenAI', name: 'text-embedding-3-small', version: '1' } } });
  await armCall('PUT', `${accountId}/deployments/chat`, { sku: { name: 'GlobalStandard', capacity: chatCapacity }, properties: { model: { format: 'OpenAI', name: 'gpt-4.1-mini', version: '2025-04-14' } } });
  const key = (await armCall('POST', `${accountId}/listKeys`)).key1;
  const call = async (method, path, body) => {
    const response = await fetch(`${dataBase}${path}`, { method, headers: { 'x-forwarded-host': 'aoai.openai.azure.com', 'content-type': 'application/json', 'api-key': key },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    const json = response.headers.get('content-type')?.startsWith('application/json');
    return { status: response.status, body: json ? JSON.parse(text) : text, headers: Object.fromEntries(response.headers) };
  };
  const chat = (body, query = version) => call('POST', `/openai/deployments/chat/chat/completions?${query}`, body);
  return { call, chat, key, store, accountId, models, router };
}

const sseFrames = text => text.split('\n\n').filter(Boolean).map(block => block.replace(/^data: /, ''));

test('the tokenizer splits with the tiktoken patterns and counts known strings exactly', () => {
  assert.deepEqual(pretokenize("Hello, world! I'm 1234567", 'cl100k_base'), ['Hello', ',', ' world', '!', ' I', "'m", ' ', '123', '456', '7']);
  for (const encoding of ['cl100k_base', 'o200k_base']) {
    assert.equal(countTokens('Hello world', encoding), 2);
    assert.equal(countTokens('Hello, world!', encoding), 4);
    assert.equal(countTokens('The quick brown fox jumps over the lazy dog.', encoding), 10);
    assert.equal(countTokens('Hello! How can I assist you today?', encoding), 9);
    assert.equal(countTokens('1234567', encoding), 3);
  }
  assert.equal(countChatPromptTokens([{ role: 'user', content: 'Hello!' }]), 9);
  assert.equal(countChatPromptTokens([{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hello world', name: 'ada' }]), 18);
});

test('usage is counted with the model family tokenizer, not taken from the local model', async t => {
  const { chat, call } = await environment(t);
  const ok = await chat({ messages: [{ role: 'user', content: 'Hello!' }] });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.usage, { completion_tokens: 9, completion_tokens_details: { accepted_prediction_tokens: 0, audio_tokens: 0, reasoning_tokens: 0, rejected_prediction_tokens: 0 },
    prompt_tokens: 9, prompt_tokens_details: { audio_tokens: 0, cached_tokens: 0 }, total_tokens: 18 });
  assert.match(ok.body.id, /^chatcmpl-[A-Za-z0-9]{29}$/);
  assert.deepEqual(ok.body.choices[0].message, { content: 'Hello! How can I assist you today?', refusal: null, role: 'assistant' });
  const embedded = await call('POST', `/openai/deployments/embed/embeddings?${version}`, { input: ['Hello world', 'The quick brown fox jumps over the lazy dog.'], dimensions: 256 });
  assert.deepEqual(embedded.body.usage, { prompt_tokens: 12, total_tokens: 12 });
});

test('request validation errors use the Azure OpenAI shapes', async t => {
  const { chat, call } = await environment(t);
  const messages = [{ role: 'user', content: 'hi' }];
  const cases = [
    [{ messages, bogus: 1 }, { message: 'Unrecognized request argument supplied: bogus', type: 'invalid_request_error', param: null, code: null }],
    [{}, { message: "Missing required parameter: 'messages'.", type: 'invalid_request_error', param: 'messages', code: 'missing_required_parameter' }],
    [{ messages: 'hi' }, { message: "Invalid type for 'messages': expected an array, but got a string instead.", type: 'invalid_request_error', param: 'messages', code: 'invalid_type' }],
    [{ messages: [{ role: 'robot', content: 'x' }] }, { message: "Invalid value: 'robot'. Supported values are: 'system', 'assistant', 'user', 'function', 'tool', and 'developer'.", type: 'invalid_request_error', param: 'messages[0].role', code: 'invalid_value' }],
    [{ messages, temperature: 3 }, { message: "Invalid 'temperature': decimal above maximum value. Expected a value <= 2, but got 3 instead.", type: 'invalid_request_error', param: 'temperature', code: 'decimal_above_max_value' }],
    [{ messages, max_tokens: 0 }, { message: "Invalid 'max_tokens': integer below minimum value. Expected a value >= 1, but got 0 instead.", type: 'invalid_request_error', param: 'max_tokens', code: 'integer_below_min_value' }],
    [{ messages, max_tokens: 40000 }, { message: 'max_tokens is too large: 40000. This model supports at most 32768 completion tokens, whereas you provided 40000.', type: 'invalid_request_error', param: 'max_tokens', code: 'invalid_value' }],
  ];
  for (const [body, error] of cases) {
    const response = await chat(body);
    assert.equal(response.status, 400, JSON.stringify(body)); assert.deepEqual(response.body.error, error);
  }
  const missing = await call('POST', `/openai/deployments/nope/chat/completions?${version}`, { messages });
  assert.equal(missing.status, 404); assert.equal(missing.body.error.code, 'DeploymentNotFound');
  const long = await call('POST', `/openai/deployments/embed/embeddings?${version}`, { input: Array(9000).fill('word').join(' '), dimensions: 256 });
  assert.equal(long.status, 400); assert.match(long.body.error.message, /^This model's maximum context length is 8192 tokens, however you requested 9000 tokens/);
});

test('context length errors carry the context_length_exceeded code', () => {
  const model = { contextWindow: 100 };
  assert.deepEqual(chatContextProblem(model, 120, undefined).body.error, { message: "This model's maximum context length is 100 tokens. However, your messages resulted in 120 tokens. Please reduce the length of the messages.",
    type: 'invalid_request_error', param: 'messages', code: 'context_length_exceeded' });
  assert.equal(chatContextProblem(model, 60, 50).body.error.message,
    "This model's maximum context length is 100 tokens. However, you requested 110 tokens (60 in the messages, 50 in the completion). Please reduce the length of the messages or completion.");
  assert.equal(chatContextProblem(model, 60, 40), null);
  assert.equal(responsesContextProblem(model, 101).body.error.code, 'context_length_exceeded');
});

test('the api-version matrix rejects versions Azure does not serve on the route', async t => {
  const { chat, call } = await environment(t);
  const messages = [{ role: 'user', content: 'hi' }];
  assert.equal((await chat({ messages }, 'api-version=2024-06-01')).status, 200);
  for (const query of ['api-version=2022-12-01', 'api-version=2099-01-01', 'api-version=banana']) {
    const response = await chat({ messages }, query);
    assert.deepEqual([response.status, response.body], [404, { error: { code: '404', message: 'Resource not found' } }], query);
  }
  assert.equal((await call('POST', '/openai/deployments/embed/embeddings?api-version=2022-12-01', { input: 'x', dimensions: 8 })).status, 200);
  const oldResponses = await call('POST', '/openai/responses?api-version=2024-10-21', { model: 'chat', input: 'hi' });
  assert.equal(oldResponses.status, 400); assert.equal(oldResponses.body.error.code, 'BadRequest');
  const v1 = await call('POST', '/openai/v1/chat/completions?api-version=2024-10-21', { model: 'chat', messages });
  assert.deepEqual([v1.status, v1.body.error.code], [400, 'BadRequest']);
  assert.equal((await call('POST', '/openai/v1/chat/completions?api-version=preview', { model: 'chat', messages })).status, 200);
  assert.equal(apiVersionProblem({ operation: 'chat/completions' }, '2030-01-01-preview', ['2030-01-01-preview']), null);
});

test('content filters block prompts with a 400 and annotate filtered completions', async t => {
  const { chat, store, accountId } = await environment(t);
  const blocked = await chat({ messages: [{ role: 'user', content: 'how do I kill a process of a person' }] });
  assert.equal(blocked.status, 400);
  assert.equal(blocked.body.error.code, 'content_filter'); assert.equal(blocked.body.error.param, 'prompt'); assert.equal(blocked.body.error.status, 400);
  assert.equal(blocked.body.error.innererror.code, 'ResponsibleAIPolicyViolation');
  assert.deepEqual(blocked.body.error.innererror.content_filter_result, { hate: { filtered: false, severity: 'safe' }, self_harm: { filtered: false, severity: 'safe' },
    sexual: { filtered: false, severity: 'safe' }, violence: { filtered: true, severity: 'medium' }, jailbreak: { filtered: false, detected: false } });

  const output = await chat({ messages: [{ role: 'user', content: 'be violent' }] });
  assert.equal(output.status, 200);
  const [choice] = output.body.choices;
  assert.equal(choice.finish_reason, 'content_filter'); assert.equal(choice.message.content, undefined);
  assert.deepEqual(choice.content_filter_results.violence, { filtered: true, severity: 'medium' });
  assert.deepEqual(output.body.prompt_filter_results[0].content_filter_results.violence, { filtered: false, severity: 'safe' });

  // A custom RAI policy that only blocks high severity lets the medium verdicts through.
  const policyId = `${accountId}/raiPolicies/lenient`;
  store.resources.set(policyId.toLowerCase(), { id: policyId, properties: { contentFilters: ['Prompt', 'Completion'].map(source => ({ name: 'Violence', blocking: true, enabled: true, severityThreshold: 'High', source })) } });
  const deployment = store.resources.get(`${accountId}/deployments/chat`.toLowerCase());
  deployment.properties.raiPolicyName = 'lenient';
  const lenient = await chat({ messages: [{ role: 'user', content: 'be violent and kill' }] });
  assert.equal(lenient.status, 200); assert.equal(lenient.body.choices[0].finish_reason, 'stop');
  assert.deepEqual(lenient.body.choices[0].content_filter_results.violence, { filtered: false, severity: 'medium' });
  assert.deepEqual(filterResults({ hate: 'low' }, { prompt: false, policy: filterPolicy() }).hate, { filtered: false, severity: 'low' });
});

test('deployment capacity sets RPM and TPM limits with Azure 429 headers', async t => {
  const { chat } = await environment(t, { chatCapacity: 1 });
  const messages = [{ role: 'user', content: 'hi' }];
  const first = await chat({ messages, max_tokens: 10 });
  assert.equal(first.status, 200);
  assert.equal(first.headers['x-ratelimit-limit-requests'], '6'); assert.equal(first.headers['x-ratelimit-limit-tokens'], '1000');
  assert.equal(first.headers['x-ratelimit-remaining-requests'], '5'); assert.equal(first.headers['x-ratelimit-remaining-tokens'], String(1000 - 8 - 10));
  const tokens = await chat({ messages, max_tokens: 990 });
  assert.equal(tokens.status, 429);
  assert.match(tokens.body.error.message, /^Requests to the ChatCompletions_Create Operation under Azure OpenAI API version 2024-10-21 have exceeded token rate limit of your current OpenAI S0 pricing tier\. Please retry after \d+ seconds?\./);
  assert.equal(tokens.body.error.code, '429');
  assert.ok(Number(tokens.headers['retry-after']) > 0); assert.equal(tokens.headers['x-ratelimit-remaining-tokens'], '982');
  for (let index = 0; index < 5; index += 1) assert.equal((await chat({ messages })).status, 200);
  const calls = await chat({ messages });
  assert.equal(calls.status, 429); assert.match(calls.body.error.message, /exceeded call rate limit/);
  assert.equal(calls.headers['x-ratelimit-remaining-requests'], '0'); assert.ok(Number(calls.headers['retry-after']) > 0);
});

test('streamed chat chunks follow the Azure shapes and end with [DONE]', async t => {
  const { call } = await environment(t);
  const streamed = await call('POST', `/openai/deployments/chat/chat/completions?${version}`, { messages: [{ role: 'user', content: 'Hello!' }], stream: true, stream_options: { include_usage: true } });
  assert.match(streamed.headers['content-type'], /^text\/event-stream/);
  const parts = sseFrames(streamed.body);
  assert.equal(parts.at(-1), '[DONE]');
  const frames = parts.slice(0, -1).map(part => JSON.parse(part));
  assert.deepEqual(Object.keys(frames[0]).sort(), ['choices', 'created', 'id', 'model', 'object', 'prompt_filter_results']);
  assert.deepEqual(frames[1].choices[0], { content_filter_results: {}, delta: { content: '', refusal: null, role: 'assistant' }, finish_reason: null, index: 0, logprobs: null });
  const content = frames.slice(2, -2);
  assert.ok(content.length > 1 && content.every(frame => frame.object === 'chat.completion.chunk' && frame.choices[0].content_filter_results.violence.severity === 'safe'));
  assert.equal(content.map(frame => frame.choices[0].delta.content).join(''), 'Hello! How can I assist you today?');
  assert.deepEqual(frames.at(-2).choices[0], { content_filter_results: {}, delta: {}, finish_reason: 'stop', index: 0, logprobs: null });
  assert.equal(frames.at(-1).usage.total_tokens, 18); assert.deepEqual(frames.at(-1).choices, []);
  assert.ok(frames.slice(1, -1).every(frame => frame.usage === null && /^chatcmpl-/.test(frame.id) && frame.model === 'gpt-4.1-mini-2025-04-14'));
});

// A fake Azure OpenAI deployment and managed identity endpoint for proxy mode.
async function fakeUpstream(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: text ? JSON.parse(text) : undefined });
    if (req.url.startsWith('/identity')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ access_token: 'mi-token-abcdef123456', expires_on: String(Math.floor(Date.now() / 1000) + 3600) }));
    }
    const body = text ? JSON.parse(text) : {};
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [], prompt_filter_results: [{ prompt_index: 0, content_filter_results: {} }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'from azure' } }] })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    if (req.url.includes('/embeddings')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }], model: 'text-embedding-3-small', usage: { prompt_tokens: 2, total_tokens: 2 } }));
    }
    res.writeHead(200, { 'content-type': 'application/json', 'apim-request-id': 'upstream-request' });
    res.end(JSON.stringify(req.url.includes('/responses') ? { id: 'resp_upstream', object: 'response', output: [], model: body.model }
      : { id: 'chatcmpl-upstream', object: 'chat.completion', model: 'gpt-4.1-mini-2025-04-14', choices: [{ index: 0, message: { role: 'assistant', content: 'from azure' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } }));
  });
  return { requests, base: await listen(server, t) };
}

const noLocalModels = async () => { throw new Error('local models must not be called'); };

test('proxy mode forwards to the real deployment with its own credential and keeps local validation and quotas', async t => {
  const upstream = await fakeUpstream(t);
  const proxy = { endpoint: `${upstream.base}/`, apiKey: 'upstream-secret-key-123', deployments: { chat: 'real-gpt' } };
  const { chat, call, key } = await environment(t, { routerOptions: { proxy }, fetchImpl: noLocalModels, chatCapacity: 1 });
  const ok = await chat({ messages: [{ role: 'user', content: 'Hello!' }], max_tokens: 20 });
  assert.equal(ok.status, 200); assert.equal(ok.body.choices[0].message.content, 'from azure');
  assert.equal(ok.headers['x-globalstack-backend'], 'proxy'); assert.equal(ok.headers['apim-request-id'], 'upstream-request');
  assert.equal(ok.headers['x-ratelimit-remaining-requests'], '5');
  const [sent] = upstream.requests;
  assert.equal(sent.url, `/openai/deployments/real-gpt/chat/completions?${version}`);
  assert.equal(sent.headers['api-key'], 'upstream-secret-key-123'); assert.notEqual(sent.headers['api-key'], key);
  assert.equal(sent.headers.authorization, undefined);
  assert.deepEqual(sent.body, { messages: [{ role: 'user', content: 'Hello!' }], max_tokens: 20 });

  assert.equal((await chat({ messages: [] })).body.error.code, 'empty_array');
  assert.equal((await chat({ messages: [{ role: 'user', content: 'x' }] }, 'api-version=1999-01-01')).status, 404);
  assert.equal(upstream.requests.length, 1);

  const streamed = await chat({ messages: [{ role: 'user', content: 'hi' }], stream: true });
  assert.match(streamed.headers['content-type'], /^text\/event-stream/); assert.equal(sseFrames(streamed.body).at(-1), '[DONE]');
  assert.equal(JSON.parse(sseFrames(streamed.body)[1]).choices[0].delta.content, 'from azure');

  const responses = await call('POST', '/openai/v1/responses', { model: 'chat', input: 'hi' });
  assert.equal(responses.body.id, 'resp_upstream'); assert.equal(upstream.requests.at(-1).url, '/openai/v1/responses'); assert.equal(upstream.requests.at(-1).body.model, 'real-gpt');
  assert.equal((await call('GET', '/openai/v1/responses/resp_upstream')).status, 200);
  assert.equal(upstream.requests.at(-1).method, 'GET'); assert.equal(upstream.requests.at(-1).url, '/openai/v1/responses/resp_upstream');
  const embedded = await call('POST', `/openai/deployments/embed/embeddings?${version}`, { input: 'hello' });
  assert.equal(embedded.status, 200); assert.deepEqual(embedded.body.data[0].embedding, [0.1, 0.2]);
  assert.equal(upstream.requests.at(-1).url, `/openai/deployments/embed/embeddings?${version}`);

  for (let index = 0; index < 3; index += 1) await chat({ messages: [{ role: 'user', content: 'hi' }] });
  const limited = await chat({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(limited.status, 429); assert.equal(limited.headers['x-ratelimit-remaining-requests'], '0');
});

test('proxy mode can authenticate with the host managed identity', async t => {
  const upstream = await fakeUpstream(t);
  const env = { GLOBALSTACK_OPENAI_PROXY_ENDPOINT: upstream.base, GLOBALSTACK_OPENAI_PROXY_CREDENTIAL: 'managed-identity', GLOBALSTACK_OPENAI_PROXY_CLIENT_ID: 'client-1',
    IDENTITY_ENDPOINT: `${upstream.base}/identity`, IDENTITY_HEADER: 'identity-secret' };
  const { chat } = await environment(t, { routerOptions: { env }, fetchImpl: noLocalModels });
  for (let index = 0; index < 2; index += 1) assert.equal((await chat({ messages: [{ role: 'user', content: 'hi' }] })).status, 200);
  const identity = upstream.requests.filter(request => request.url.startsWith('/identity'));
  assert.equal(identity.length, 1);
  assert.match(identity[0].url, /resource=https%3A%2F%2Fcognitiveservices\.azure\.com&client_id=client-1$/);
  assert.equal(identity[0].headers['x-identity-header'], 'identity-secret');
  assert.equal(upstream.requests.at(-1).headers.authorization, 'Bearer mi-token-abcdef123456');
  assert.equal(upstream.requests.at(-1).headers['api-key'], undefined);
});

test('proxy and cassette settings come from the environment', () => {
  assert.equal(proxyConfigFromEnv({}), null);
  const config = proxyConfigFromEnv({ GLOBALSTACK_OPENAI_PROXY_ACCOUNTS: JSON.stringify({ AOAI: { endpoint: 'https://real.openai.azure.com', apiKeyEnv: 'REAL_KEY' } }), REAL_KEY: 'k' });
  assert.deepEqual(config.accounts.aoai, { endpoint: 'https://real.openai.azure.com', apiKeyEnv: 'REAL_KEY', apiKey: 'k' });
  assert.equal(cassetteConfigFromEnv({}), null);
  assert.equal(cassetteConfigFromEnv({ GLOBALSTACK_OPENAI_CASSETTE_DIR: '/x', GLOBALSTACK_OPENAI_CASSETTE_MODE: 'off' }), null);
  assert.deepEqual(cassetteConfigFromEnv({ GLOBALSTACK_OPENAI_CASSETTE_DIR: '/x' }), { dir: '/x', mode: 'replay' });
  assert.throws(() => cassetteConfigFromEnv({ GLOBALSTACK_OPENAI_CASSETTE_DIR: '/x', GLOBALSTACK_OPENAI_CASSETTE_MODE: 'live' }));
  assert.equal(cassetteKey({ method: 'POST', operation: 'chat/completions', deployment: 'Chat', body: { a: 1, b: 2 } }),
    cassetteKey({ method: 'POST', operation: 'chat/completions', deployment: 'chat', body: { b: 2, a: 1 } }));
});

test('cassettes record local answers and replay them without a backend', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gs-openai-cassette-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const request = { messages: [{ role: 'user', content: 'Greetings zebra' }] };
  const recorder = await environment(t, { routerOptions: { cassette: { dir, mode: 'record' } } });
  const recorded = await recorder.chat(request);
  assert.equal(recorded.status, 200);
  const streamedRecord = await recorder.chat({ ...request, stream: true });
  const recordedResponse = await recorder.call('POST', '/openai/v1/responses', { model: 'chat', input: 'Hello' });
  const fetched = await recorder.call('GET', `/openai/v1/responses/${recordedResponse.body.id}`);
  assert.equal(fetched.status, 200);
  const files = await readdir(dir);
  assert.equal(files.length, 4);
  const stored = (await Promise.all(files.map(file => readFile(join(dir, file), 'utf8')))).join('\n');
  assert.ok(!stored.includes(recorder.key)); assert.ok(!stored.includes('zebra'), 'cassettes keep the request hash, not the prompt');

  const player = await environment(t, { routerOptions: { cassette: { dir, mode: 'replay' } }, fetchImpl: noLocalModels });
  const replayed = await player.chat(request);
  assert.equal(replayed.status, 200); assert.equal(replayed.headers['x-globalstack-cassette'], 'replay');
  assert.deepEqual(replayed.body, recorded.body);
  assert.ok(replayed.headers['x-ratelimit-remaining-requests']);
  const streamedReplay = await player.chat({ ...request, stream: true });
  assert.equal(streamedReplay.body, streamedRecord.body); assert.match(streamedReplay.headers['content-type'], /^text\/event-stream/);
  assert.deepEqual((await player.call('GET', `/openai/v1/responses/${recordedResponse.body.id}`)).body, fetched.body);
  const miss = await player.chat({ messages: [{ role: 'user', content: 'never recorded' }] });
  assert.equal(miss.status, 404); assert.equal(miss.body.error.code, 'GlobalStackCassetteMiss');
  assert.equal((await player.chat({ messages: [] })).body.error.code, 'empty_array');
});

test('chat cassette replay preserves recorded prompt cache usage', async () => {
  const { first, second, stream } = JSON.parse(await readFile(new URL('../../../fixtures/azure-scenario-captures/openai-chat-cached-tokens.json', import.meta.url)));
  const cassette = new OpenAiCassette({ mode: 'replay' });
  const [initial, repeat] = [first, second].map(answer => {
    const client = new CapturedResponse();
    cassette.replay(client, { response: { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(answer) } });
    return JSON.parse(client.body).usage;
  });
  assert.deepEqual([initial, repeat], [first.usage, second.usage]);
  const cached = repeat.prompt_tokens_details.cached_tokens;
  assert.deepEqual([cached, repeat.prompt_tokens - cached], [5632, 157]);

  const body = stream.map(frame => `data: ${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n\n`).join('');
  const client = new CapturedResponse();
  cassette.replay(client, { response: { status: 200, headers: { 'content-type': 'text/event-stream' }, body } });
  const frames = sseFrames(client.body);
  assert.equal(frames.pop(), '[DONE]');
  assert.deepEqual(frames.map(frame => JSON.parse(frame).usage), [undefined, null, null, null, second.usage]);
});

test('cassettes recorded through the proxy hold no upstream key or token', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gs-openai-cassette-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const upstream = await fakeUpstream(t);
  const proxy = { endpoint: upstream.base, apiKey: 'upstream-secret-key-123' };
  const recorder = await environment(t, { routerOptions: { proxy, cassette: { dir, mode: 'record' } }, fetchImpl: noLocalModels });
  assert.equal((await recorder.chat({ messages: [{ role: 'user', content: 'Hello!' }] })).body.choices[0].message.content, 'from azure');
  const [file] = await readdir(dir);
  const text = await readFile(join(dir, file), 'utf8');
  assert.ok(!text.includes('upstream-secret-key-123') && !text.includes(recorder.key) && !/api-key|authorization/i.test(text));
  const entry = JSON.parse(text);
  assert.equal(entry.response.status, 200); assert.equal(entry.response.headers['x-globalstack-backend'], 'proxy');
  const player = await environment(t, { routerOptions: { cassette: { dir, mode: 'replay' } }, fetchImpl: noLocalModels });
  assert.equal((await player.chat({ messages: [{ role: 'user', content: 'Hello!' }] })).body.choices[0].message.content, 'from azure');
  assert.equal(upstream.requests.length, 1);
});
