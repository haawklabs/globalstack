import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createCognitiveServicesRouter, createCognitiveServicesRouterServer } from '../../azure-data-plane/src/cognitive-services-router.mjs';
import { apiVersionProblem, chatContextProblem, filterPolicy, filterResults, responsesContextProblem } from '../../azure-data-plane/src/openai-contract.mjs';
import { CapturedResponse, OpenAiCassette, cassetteConfigFromEnv, cassetteKey, proxyConfigFromEnv, scriptFromEnv } from '../../azure-data-plane/src/openai-backends.mjs';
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

async function temporaryDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gs-openai-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// Local models whose chat answers are numbered, so that every answer differs.
function countingModels() {
  let count = 0;
  return async (url, options) => {
    const { model } = JSON.parse(options.body);
    const content = model === 'llama-guard3:1b' ? 'safe' : `answer ${count += 1}`;
    return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
  };
}
const ask = content => ({ messages: [{ role: 'user', content }] });
const said = response => response.body.choices[0].message.content;

test('repeated requests are recorded as a list and replayed in order, starting over after the last', async t => {
  const dir = await temporaryDir(t);
  const cassette = { dir, mode: 'record' };
  const old = await environment(t, { routerOptions: { cassette }, fetchImpl: countingModels() });
  for (let index = 0; index < 5; index += 1) await old.chat(ask('Hi'));
  const recorder = await environment(t, { routerOptions: { cassette }, fetchImpl: countingModels() });
  for (const expected of ['answer 1', 'answer 2', 'answer 3']) assert.equal(said(await recorder.chat(ask('Hi'))), expected);
  const parallel = await Promise.all(Array.from({ length: 8 }, () => recorder.chat(ask('Together'))));
  assert.equal((await readdir(dir)).length, 11, 'one file for each answer, none of the old session and no temporary file');

  const player = await environment(t, { routerOptions: { cassette: { dir, mode: 'replay' } }, fetchImpl: noLocalModels });
  const replayed = [];
  for (let index = 0; index < 4; index += 1) replayed.push(said(await player.chat(ask('Hi'))));
  assert.deepEqual(replayed, ['answer 1', 'answer 2', 'answer 3', 'answer 1'], 'a new session replaces the answers of the old one');
  const together = await Promise.all(Array.from({ length: 8 }, () => player.chat(ask('Together'))));
  assert.deepEqual(together.map(said).sort(), parallel.map(said).sort(), 'parallel requests each take the next answer');
});

test('leftover answers of an earlier session are never read', async t => {
  const dir = await temporaryDir(t), key = 'k', request = { operation: 'chat/completions', deployment: 'chat' };
  const record = async (name, texts) => {
    const cassette = new OpenAiCassette({ dir, mode: 'record' });
    for (const text of texts) { const res = new CapturedResponse(); res.writeHead(200, {}).end(text); await cassette.save(name, request, res); }
    return cassette;
  };
  await record('k2', ['other', 'other']);
  const old = await record(key, ['old1', 'old2', 'old3', 'old4', 'old5']);
  await rm(old.path(key, 3));
  await writeFile(old.path(key, 4), 'SECRET1234');
  const current = await record(key, ['new1', 'new2']);
  const names = await readdir(dir);
  assert.ok(!names.includes(`k.${old.session}.2.json`), 'repeats of the replaced session are removed up to the first gap');
  assert.equal(names.length, 6);
  const player = new OpenAiCassette({ dir, mode: 'replay' }), played = [];
  for (let index = 0; index < 3; index += 1) played.push((await player.next(key)).response.body);
  assert.deepEqual(played, ['new1', 'new2', 'new1']);
  await writeFile(current.path(key, 2), 'SECRET1234');
  await assert.rejects(player.next(key), error => /answer 2 of cassette key k is not a valid recording/.test(error.message) && !inspect(error).includes('SECRET'));
  const recording = (more, response) => JSON.stringify({ key, session: current.session, response: { status: 200, headers: {}, body: 'x', ...response }, ...more });
  for (const broken of ['null', '{}', '', recording({}, { status: '200' }), recording({}, { status: 99 }), recording({}, { status: 600 }), recording({}, { body: undefined }), recording({}, { headers: { a: 1 } }), recording({}, { headers: { 'SECRET name': 'v' } }), recording({}, { headers: { 'content-type': 'SECRET\n' } }), recording({}, { headers: { 'content-type': 1 } }), recording({}, { headers: { trailer: 'digest' } }), recording({}, { headers: { 'content-length': '1' } }),
    recording({ session: undefined }), recording({ session: old.session }), recording({ session: 'x'.repeat(5000) }), recording({ session: { toString: null } }),
    recording({ key: 'k2' }), recording({ key: undefined }), Buffer.concat([Buffer.from(recording({}).slice(0, -3)), Buffer.from([0xff]), Buffer.from('"}}')])]) {
    await writeFile(current.path(key, 2), broken);
    await assert.rejects(player.next(key), error => /answer 2 of cassette key k is not a valid recording/.test(error.message) && !inspect(error).includes('SECRET'), String(broken));
  }
  const repaired = new CapturedResponse(); repaired.writeHead(200, {}).end('repaired');
  await rm(current.path(key, 2));
  await mkdir(current.path(key, 2));
  await assert.rejects(player.next(key), error => error.message === 'Recorded answer 2 of cassette key k cannot be read (EISDIR)');
  await rm(current.path(key, 2), { recursive: true });
  await current.write(current.path(key, 2), key, request, repaired);
  assert.equal((await player.next(key)).response.body, 'repaired', 'a failure does not move the position');
  assert.equal((await player.next(key)).response.body, 'new1');
});

test('failed recordings leave nothing in memory and can be retried', async t => {
  const dir = await temporaryDir(t), captured = new CapturedResponse(); captured.writeHead(200, {}).end('x');
  const cassette = new OpenAiCassette({ dir: join(dir, 'file', 'below'), mode: 'record' });
  await writeFile(join(dir, 'file'), '');
  const results = await Promise.allSettled(Array.from({ length: 40 }, (_, index) => cassette.save(`k${index % 20}`, { operation: 'x' }, captured)));
  assert.ok(results.every(result => result.status === 'rejected'));
  await new Promise(done => setImmediate(done));
  assert.equal(cassette.recorded.size, 0);
  await rm(join(dir, 'file'));
  assert.equal(await cassette.save('k0', { operation: 'x' }, captured), 1);
  assert.equal(await cassette.save('k0', { operation: 'x' }, captured), 2);
});

test('a failed repeat leaves no gap', async t => {
  const dir = await temporaryDir(t), cassette = new OpenAiCassette({ dir, mode: 'record' });
  const save = text => { const res = new CapturedResponse(); res.writeHead(200, {}).end(text); return cassette.save('k', { operation: 'x' }, res); };
  await save('one');
  await mkdir(join(cassette.path('k', 2), 'in the way'), { recursive: true });
  await assert.rejects(save('lost'));
  await rm(cassette.path('k', 2), { recursive: true });
  assert.deepEqual(await Promise.all([save('two'), save('three')]), [2, 3]);
  assert.equal((await readdir(dir)).length, 3, 'no temporary file is left');
  const player = new OpenAiCassette({ dir, mode: 'replay' }), played = [];
  for (let index = 0; index < 4; index += 1) played.push((await player.next('k')).response.body);
  assert.deepEqual(played, ['one', 'two', 'three', 'one']);
});

test('an odd earlier recording does not make a new one fail', async t => {
  const dir = await temporaryDir(t), captured = new CapturedResponse(); captured.writeHead(200, {}).end('new');
  for (const old of ['null', '{', '{"session":{"toString":null},"response":{"status":200}}', '{"session":"../x","response":{"status":200}}']) {
    await writeFile(join(dir, 'k.json'), old);
    const cassette = new OpenAiCassette({ dir, mode: 'record' });
    assert.equal(await cassette.save('k', { operation: 'x' }, captured), 1);
    assert.equal((await cassette.load('k', 1)).response.body, 'new');
  }
});

test('an upstream error with an unusual code is recorded as it is', () => {
  for (const [code, own] of [[{ toString: null }, false], [null, false], [429, false], ['GlobalStackLocalModelLimit', true]]) {
    const captured = new CapturedResponse(); captured.writeHead(400, {}).end(JSON.stringify({ error: { code } }));
    assert.equal(captured.ownRefusal, own);
  }
});

test('a recording that cannot be written leaves the older one whole', async t => {
  const dir = await temporaryDir(t), request = { operation: 'chat/completions', deployment: 'chat' };
  const answer = text => { const res = new CapturedResponse(); res.writeHead(200, {}).end(text); return res; };
  const older = new OpenAiCassette({ dir, mode: 'record' });
  for (const text of ['old1', 'old2', 'old3']) await older.save('k', request, answer(text));
  const files = (await readdir(dir)).sort(), newer = new OpenAiCassette({ dir, mode: 'record' }), path = newer.path.bind(newer);
  await mkdir(join(dir, 'taken'));
  const played = async () => { const player = new OpenAiCassette({ dir, mode: 'replay' }), texts = []; for (let index = 0; index < 4; index += 1) texts.push((await player.next('k')).response.body); return texts; };
  // A file cannot be renamed over a directory.
  newer.path = () => join(dir, 'taken');
  await assert.rejects(newer.save('k', request, answer('new1')));
  assert.deepEqual((await readdir(dir)).sort(), [...files, 'taken'], 'the temporary file is gone');
  assert.deepEqual(await played(), ['old1', 'old2', 'old3', 'old1']);
  newer.path = path;
  await newer.save('k', request, answer('new1'));
  assert.deepEqual(await played(), ['new1', 'new1', 'new1', 'new1']);
});

test('requests without a recording leave no state behind', async t => {
  const dir = await temporaryDir(t), request = { operation: 'chat/completions', deployment: 'chat' };
  const recorder = new OpenAiCassette({ dir, mode: 'record' }), captured = new CapturedResponse();
  captured.writeHead(200, {}).end('ok');
  await recorder.save('hit', request, captured);
  for (const options of [{ mode: 'replay' }, { dir, mode: 'replay' }]) {
    const player = new OpenAiCassette(options);
    const missed = await Promise.all(Array.from({ length: 50 }, (_, index) => player.next(`miss${index % 25}`)));
    assert.ok(missed.every(entry => entry === null));
    assert.equal(player.replayed.size, 0);
  }
  const player = new OpenAiCassette({ dir, mode: 'replay' });
  for (let index = 0; index < 2; index += 1) assert.equal((await player.next('hit')).response.body, 'ok');
  assert.equal(player.replayed.size, 1);
});

test('a cassette with one answer repeats it', async t => {
  const dir = await temporaryDir(t), body = ask('Hi');
  const key = cassetteKey({ method: 'POST', operation: 'chat/completions', deployment: 'chat', body });
  await writeFile(join(dir, `${key}.json`), JSON.stringify({ version: 1, key, operation: 'chat/completions', deployment: 'chat',
    response: { status: 200, headers: { 'content-type': 'application/json' }, body: '{"old":true}' } }));
  const { chat } = await environment(t, { routerOptions: { cassette: { dir, mode: 'replay' } }, fetchImpl: noLocalModels });
  for (let index = 0; index < 2; index += 1) assert.deepEqual((await chat(body)).body, { old: true });
});

test('refusals of GlobalStack itself are not recorded', async t => {
  const dir = await temporaryDir(t);
  const { call } = await environment(t, { routerOptions: { cassette: { dir, mode: 'record' } } });
  const refused = await call('POST', `/openai/deployments/embed/embeddings?${version}`, { input: 'Hi', dimensions: 1536 });
  assert.equal(refused.body.error.code, 'GlobalStackLocalModelLimit');
  assert.deepEqual(await readdir(dir), []);
});

test('replay does not apply the rate limits of the deployment', async t => {
  const dir = await temporaryDir(t);
  await (await environment(t, { routerOptions: { cassette: { dir, mode: 'record' } } })).chat(ask('Hi'));
  const { chat } = await environment(t, { routerOptions: { cassette: { dir, mode: 'replay' } }, chatCapacity: 1, fetchImpl: noLocalModels });
  for (let index = 0; index < 8; index += 1) {
    const { status, headers } = await chat(ask('Hi'));
    assert.equal(status, 200); assert.equal(headers['x-ratelimit-remaining-requests'], undefined);
  }
});

async function scriptEnvironment(t, rules, options = {}, env = {}) {
  const file = join(await temporaryDir(t), 'script.json');
  await writeFile(file, JSON.stringify({ rules }));
  return environment(t, { routerOptions: { env: { GLOBALSTACK_OPENAI_SCRIPT: file, ...env } }, fetchImpl: noLocalModels, ...options });
}

test('a rule for another deployment is skipped, and different requests share the answers of one rule', async t => {
  const { chat } = await scriptEnvironment(t, [{ when: { deployment: 'embed' }, answers: [{ text: 'wrong' }] }, { when: { deployment: 'chat', contains: 'colour' }, answers: [{ text: 'one' }, { text: 'two' }] }]);
  const answers = [];
  for (const name of ['red', 'green', 'blue']) answers.push(said(await chat(ask(`colour ${name}`))));
  assert.deepEqual(answers, ['one', 'two', 'one']);
});

test('a scripted embeddings error takes one answer', async t => {
  const { call } = await scriptEnvironment(t, [{ when: { operation: 'embeddings' }, answers: [{ status: 500, retryAfter: 3 }, { text: '' }] }]);
  const vectors = [];
  for (const expected of [500, 200, 500, 200]) {
    const answer = await call('POST', '/openai/v1/embeddings', { model: 'embed', input: 'x' });
    assert.equal(answer.status, expected);
    assert.equal(answer.headers['x-globalstack-backend'], 'script');
    assert.equal(answer.headers['retry-after'], expected === 500 ? '3' : undefined);
    if (expected === 200) vectors.push(answer.body.data[0].embedding);
  }
  assert.deepEqual(vectors[0], vectors[1]);
});

test('a rule finds the arguments of earlier tool calls', async t => {
  const { chat, call } = await scriptEnvironment(t, [{ when: { contains: 'Oslo' }, answers: [{ text: 'found' }] }, { when: {}, answers: [{ text: 'other' }] }]);
  const args = city => JSON.stringify({ city });
  const history = city => ({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'weather', arguments: args(city) } }] }, { role: 'tool', tool_call_id: 'c1', content: 'sunny' }] });
  assert.deepEqual([said(await chat(history('Oslo'))), said(await chat(history('Rome')))], ['found', 'other']);
  const custom = city => ({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'custom', custom: { name: 'lookup', input: city } }] }, { role: 'tool', tool_call_id: 'c1', content: 'sunny' }] });
  assert.deepEqual([said(await chat(custom('Oslo'))), said(await chat(custom('Rome')))], ['found', 'other']);
  const { call: callOutputs } = await scriptEnvironment(t, [{ when: { contains: 'Oslo{' }, answers: [{ text: 'wrong' }] }, ...['42', 'false', 'null', '{"text":"Oslo"}'].map(text => ({ when: { contains: text }, answers: [{ text }] })), { when: {}, answers: [{ text: 'other' }] }]);
  for (const output of [42, false, null, { text: 'Oslo' }]) {
    const answer = await callOutputs('POST', '/openai/v1/responses', { model: 'chat', input: [{ type: 'function_call', call_id: 'c1', name: 'where', arguments: '{}' }, { type: 'function_call_output', call_id: 'c1', output }] });
    assert.equal(answer.body.output?.[0]?.content[0].text, JSON.stringify(output));
  }
  const legacy = city => ({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: null, function_call: { name: 'weather', arguments: args(city) } }, { role: 'function', name: 'weather', content: 'sunny' }] });
  assert.deepEqual([said(await chat(legacy('Oslo'))), said(await chat(legacy('Rome')))], ['found', 'other']);
  for (const form of [city => ({ city }), args, city => [{ type: 'input_text', text: `in ${city}` }]]) {
    const output = city => call('POST', '/openai/v1/responses', { model: 'chat', input: [{ type: 'function_call', call_id: 'c1', name: 'where', arguments: '{}' }, { type: 'function_call_output', call_id: 'c1', output: form(city) }] });
    for (const [city, text] of [['Oslo', 'found'], ['Rome', 'other']]) assert.equal((await output(city)).body.output?.[0]?.content[0].text, text, String(form));
  }
  const input = city => [{ role: 'user', content: 'x' }, { type: 'function_call', call_id: 'c1', name: 'weather', arguments: args(city) }, { type: 'function_call_output', call_id: 'c1', output: 'sunny' }];
  for (const [city, text] of [['Oslo', 'found'], ['Rome', 'other']]) {
    const answer = await call('POST', '/openai/v1/responses', { model: 'chat', input: input(city) });
    assert.equal(answer.body.output?.[0]?.content[0].text, text, JSON.stringify(answer.body));
  }
});

test('scripted chat answers come from the first matching rule, in order, without a model', async t => {
  const { chat } = await scriptEnvironment(t, [
    { when: { contains: ['red', 'blue'] }, answers: [{ text: ' both ' }] },
    { when: { deployment: 'CHAT', operation: 'chat/completions', contains: 'red' }, answers: [{ text: 'one' }, { json: { score: 5 }, delayMs: 30 }, { status: 429, retryAfter: 7 }] },
    { when: { contains: 'tool' }, answers: [{ toolCalls: [{ name: 'find', arguments: { id: 1 } }, { name: 'find', arguments: '{broken' }] }] },
    { when: { operation: 'responses' }, answers: [{ text: 'not for chat' }] },
  ], { chatCapacity: 1 });
  assert.equal(said(await chat({ messages: [{ role: 'system', content: 'red' }, { role: 'user', content: [{ type: 'text', text: 'blue' }] }] })), ' both ');
  const first = await chat(ask('red'));
  assert.equal(said(first), 'one'); assert.equal(first.headers['x-globalstack-backend'], 'script');
  assert.equal(first.headers['x-globalstack-local-model'], undefined); assert.equal(first.headers['x-globalstack-content-filter-model'], undefined);
  assert.match(first.body.id, /^chatcmpl-/); assert.equal(first.body.usage.completion_tokens, 1); assert.equal(first.body.choices[0].finish_reason, 'stop');
  assert.equal((await chat({ messages: [] })).body.error.code, 'empty_array', 'an invalid request takes no answer');
  const several = await chat({ ...ask('red'), n: 2 });
  assert.equal(several.body.error.code, 'GlobalStackLocalModelLimit'); assert.equal(several.headers['x-globalstack-backend'], undefined);
  const started = Date.now(), second = await chat(ask('red'));
  assert.equal(said(second), '{"score":5}'); assert.ok(Date.now() - started >= 25);
  const limited = await chat(ask('red'));
  assert.equal(limited.status, 429); assert.equal(limited.headers['retry-after'], '7'); assert.equal(limited.headers['x-globalstack-backend'], 'script');
  assert.equal(said(await chat(ask('red'))), 'one');
  const { message, finish_reason: finish } = (await chat(ask('tool'))).body.choices[0];
  assert.equal(finish, 'tool_calls'); assert.equal(message.content, null);
  assert.deepEqual(message.tool_calls.map(call => call.function), [{ name: 'find', arguments: '{"id":1}' }, { name: 'find', arguments: '{broken' }]);
  const miss = await chat(ask('Red'));
  assert.equal(miss.status, 404); assert.equal(miss.body.error.code, 'GlobalStackCassetteMiss');
  const streamed = await chat({ ...ask('red blue'), stream: true });
  assert.equal(streamed.headers['x-globalstack-backend'], 'script');
  const frames = sseFrames(streamed.body);
  assert.equal(frames.pop(), '[DONE]');
  const chunks = frames.map(frame => JSON.parse(frame));
  assert.equal(chunks.map(chunk => chunk.choices[0]?.delta.content ?? '').join(''), ' both ');
  const { body: plain } = await chat(ask('red blue'));
  for (const [prompt, answer] of [[plain.prompt_filter_results, plain.choices[0]], [chunks[0].prompt_filter_results, chunks.find(chunk => chunk.choices[0]?.delta.content)?.choices[0]]]) {
    for (const results of [prompt[0].content_filter_results, answer.content_filter_results]) {
      for (const category of ['hate', 'self_harm', 'sexual', 'violence']) assert.deepEqual(results[category], { filtered: false, severity: 'safe' });
    }
  }
});

test('requests sent together each take one scripted answer', async t => {
  const texts = ['slow', 'b', 'c', 'd', 'e'];
  const { chat } = await scriptEnvironment(t, [{ when: {}, answers: texts.map((text, index) => ({ text, delayMs: index ? 0 : 60 })) }]);
  const round = async () => (await Promise.all(texts.map(() => chat(ask('x'))))).map(said);
  assert.deepEqual((await round()).sort(), [...texts].sort());
  assert.deepEqual((await round()).sort(), [...texts].sort(), 'the list starts over only after every answer was taken');
});

test('scripted Responses answers are stored, streamed and continued', async t => {
  const { call } = await scriptEnvironment(t, [
    { when: { contains: 'weather' }, answers: [{ toolCalls: [{ name: 'weather', arguments: { city: 'Oslo' } }] }] },
    { when: { contains: 'rain' }, answers: [{ text: 'Take a coat. ' }] },
    { when: { contains: 'fail' }, answers: [{ status: 503 }] },
  ]);
  const create = body => call('POST', '/openai/v1/responses', { model: 'chat', ...body });
  const first = await create({ input: 'weather?' });
  assert.equal(first.headers['x-globalstack-backend'], 'script'); assert.equal(first.headers['x-globalstack-local-model'], undefined);
  const [toolCall] = first.body.output;
  assert.equal(toolCall.type, 'function_call'); assert.equal(toolCall.arguments, '{"city":"Oslo"}');
  const second = await create({ previous_response_id: first.body.id, input: [{ type: 'function_call_output', call_id: toolCall.call_id, output: 'rain' }] });
  assert.equal(second.body.output[0].content[0].text, 'Take a coat. ');
  const fetched = await call('GET', `/openai/v1/responses/${second.body.id}`);
  assert.deepEqual(fetched.body, second.body); assert.equal(fetched.headers['x-globalstack-backend'], 'script');
  assert.match((await create({ input: 'rain', stream: true })).body, /event: response\.completed/);
  const failed = await create({ input: 'fail' });
  assert.equal(failed.status, 503); assert.equal(failed.body.error.code, '503');
});

test('scripted embeddings are unit vectors that depend only on the text', async t => {
  const { call } = await scriptEnvironment(t, [{ when: { operation: 'embeddings' }, answers: [{ text: '' }] }]);
  const embed = async body => (await call('POST', `/openai/deployments/embed/embeddings?${version}`, body)).body.data.map(item => item.embedding);
  const [red, blue, again] = await embed({ input: ['red', 'blue', 'red'] });
  assert.equal(red.length, 1536); assert.deepEqual(red, again); assert.notDeepEqual(red, blue);
  assert.deepEqual((await embed({ input: 'red' }))[0], red);
  const [short] = await embed({ input: 'red', dimensions: 5 });
  assert.equal(short.length, 5);
  for (const vector of [red, blue, short]) assert.ok(Math.abs(Math.hypot(...vector) - 1) < 1e-9);
});

test('a request without a scripted answer is looked up in the recordings', async t => {
  const dir = await temporaryDir(t);
  const recorder = await environment(t, { routerOptions: { cassette: { dir, mode: 'record' } } });
  assert.notEqual(said(await recorder.chat(ask('scripted'))), 'from the script');
  const recorded = await recorder.chat(ask('recorded'));
  const { chat } = await scriptEnvironment(t, [{ when: { contains: 'scripted' }, answers: [{ text: 'from the script' }] }], {}, { GLOBALSTACK_OPENAI_CASSETTE_DIR: dir });
  assert.equal(said(await chat(ask('scripted'))), 'from the script', 'the script wins over a recording of the same request');
  const replayed = await chat(ask('recorded'));
  assert.deepEqual(replayed.body, recorded.body); assert.equal(replayed.headers['x-globalstack-cassette'], 'replay');
});

test('a scripted text matches within one message or input, and an embeddings request has a bounded size', async t => {
  const { call } = await scriptEnvironment(t, [{ when: { contains: 'red\nblue' }, answers: [{ text: '' }] }]);
  const embed = input => call('POST', `/openai/deployments/embed/embeddings?${version}`, { input });
  assert.equal((await embed(['red', 'blue'])).body.error.code, 'GlobalStackCassetteMiss');
  assert.equal((await embed(['red\nblue'])).status, 200);
  assert.equal((await embed(Array(2049).fill('red\nblue'))).body.error.code, 'array_above_max_length');

  const { call: create, chat } = await scriptEnvironment(t, [{ when: { contains: 'redblue' }, answers: [{ text: 'joined' }] }]);
  const parts = type => ['red', 'blue'].map(text => ({ type, text }));
  const respond = input => create('POST', '/openai/v1/responses', { model: 'chat', input });
  assert.equal((await respond([{ role: 'user', content: parts('input_text') }])).body.output[0].content[0].text, 'joined');
  assert.equal(said(await chat({ messages: [{ role: 'user', content: parts('text') }] })), 'joined');
  assert.equal(said(await chat({ messages: [{ role: 'assistant', content: [{ type: 'refusal', refusal: 'not redblue' }] }, { role: 'user', content: 'x' }] })), 'joined');
  assert.equal(said(await chat({ messages: [{ role: 'assistant', content: '', refusal: 'not redblue' }, { role: 'user', content: 'x' }] })), 'joined');
  assert.equal((await respond([{ role: 'user', content: 'red' }, { role: 'user', content: 'blue' }])).body.error.code, 'GlobalStackCassetteMiss');
});

test('a scripted answer does not continue a recorded response', async t => {
  const dir = await temporaryDir(t), create = body => ['POST', '/openai/v1/responses', { model: 'chat', ...body }];
  const recorded = await (await environment(t, { routerOptions: { cassette: { dir, mode: 'record' } } })).call(...create({ input: 'recorded' }));
  const { call } = await scriptEnvironment(t, [{ when: { contains: 'scripted' }, answers: [{ text: 'x' }] }], {}, { GLOBALSTACK_OPENAI_CASSETTE_DIR: dir });
  const replayed = await call(...create({ input: 'recorded' }));
  assert.equal(replayed.body.id, recorded.body.id);
  const refused = await call(...create({ input: 'scripted', previous_response_id: replayed.body.id }));
  assert.deepEqual([refused.status, refused.body.error.code], [400, 'previous_response_not_found']);
  assert.equal(refused.headers['x-globalstack-backend'], undefined, 'no answer was taken');
});

test('a mistake in the script stops the start and names the rule', async t => {
  const file = join(await temporaryDir(t), 'script.json'), env = { GLOBALSTACK_OPENAI_SCRIPT: file };
  const good = { when: {}, answers: [{ text: 'ok' }] };
  assert.equal(scriptFromEnv({}), null);
  assert.throws(() => scriptFromEnv(env), /GLOBALSTACK_OPENAI_SCRIPT .*ENOENT/);
  await writeFile(file, '{\n "rules": [{ "when": {}, "answers": [{ "text": SECRET1234 }] }] }');
  assert.throws(() => scriptFromEnv(env), error => /not valid JSON/.test(error.message) && !inspect(error).includes('SECRET'));
  await writeFile(file, Buffer.from('{"rules":[{"when":{},"answers":[{"text":"caf\u00e9"}]}]}', 'latin1'));
  assert.throws(() => scriptFromEnv(env), /not valid JSON in UTF-8/);
  const answer = value => [{ when: {}, answers: [value] }];
  for (const [rules, problem] of [
    [[], /rules must be/],
    [[{ answers: [{ text: 'a' }] }], /rules\[1\]\.when must be an object/],
    [[{ when: { matches: 'a' }, answers: [{ text: 'a' }] }], /rules\[1\]\.when has an unknown property\. Known: deployment, operation, contains\.$/],
    [[{ when: { operation: 'completions' }, answers: [{ text: 'a' }] }], /rules\[1\]\.when\.operation/],
    [[{ when: { contains: [] }, answers: [{ text: 'a' }] }], /rules\[1\]\.when\.contains/],
    [[{ when: { contains: Array(17).fill('a') }, answers: [{ text: 'a' }] }], /rules\[1\]\.when\.contains/],
    [[{ when: { contains: ['a', ''] }, answers: [{ text: 'a' }] }], /rules\[1\]\.when\.contains/],
    [[{ when: {}, answers: [] }], /rules\[1\]\.answers/],
    [answer({ text: 'a', status: 429 }), /rules\[1\]\.answers\[0\] needs exactly one/],
    [answer({ status: 404 }), /rules\[1\]\.answers\[0\]\.status/],
    [answer({ text: 'a', retryAfter: 1 }), /rules\[1\]\.answers\[0\]\.retryAfter/],
    [answer({ text: 'a', delayMs: 60001 }), /rules\[1\]\.answers\[0\]\.delayMs/],
    [answer({ text: 'a'.repeat(131072) }), /rules\[1\]\.answers\[0\] is longer than/],
    [answer({ toolCalls: [{ name: 'a' }] }), /rules\[1\]\.answers\[0\]\.toolCalls\[0\]\.arguments/],
  ]) {
    await writeFile(file, JSON.stringify({ rules: rules.length ? [good, ...rules] : [] }));
    assert.throws(() => createCognitiveServicesRouter({ env }), problem);
  }
  const withNumber = (number, part) => writeFile(file, `{"rules":[{"when":{},"answers":[${part.replace('N', number)}]}]}`);
  const parts = { '{"json":N}': 'json', '{"json":{"a":[N]}}': 'json', '{"toolCalls":[{"name":"a","arguments":{"id":N}}]}': 'toolCalls',
    '{"toolCalls":[{"name":"a","arguments":N}]}': 'toolCalls' };
  for (const number of ['1e400', '-1e400', '1e-400', '9007199254740993', '1.0000000000000001']) {
    for (const [part, path] of Object.entries(parts)) {
      await withNumber(number, part);
      assert.throws(() => scriptFromEnv(env), error => error.message.includes(`rules[0].answers[0].${path} has a number that would lose digits`) && !error.message.includes(number), part);
    }
  }
  for (const text of ['{"rules":[{"when":{},"answers":[{"json":{"SECRET1":1e400}}]}]}', '{"SECRET1":1,"rules":[]}', '{"rules":[{"when":{},"answers":[{"text":"a","SECRET1":1}]}]}']) {
    await writeFile(file, text);
    assert.throws(() => scriptFromEnv(env), error => !inspect(error).includes('SECRET1'));
  }
  for (const [text, problem] of [[JSON.stringify({ rules: [{ when: { contains: 'a'.repeat(1001) }, answers: [{ text: 'x' }] }] }), /rules\[0\]\.when\.contains must be a text of 1 to 1,000 characters/], [`{"rules":[{"when":{},"answers":[{"json":${'['.repeat(3000)}${']'.repeat(3000)}}]}]}`, /nested deeper than the 128 levels/], ['1e400', /The script must be an object/], ['{"rules":[1e400]}', /rules\[0\] must be an object/], ['{"rules":[{"when":1e400,"answers":[{"text":"a"}]}]}', /rules\[0\]\.when must be an object/],
    ['{"rules":[{"when":{},"answers":[1e400]}]}', /rules\[0\]\.answers\[0\] must be an object/]]) {
    await writeFile(file, text);
    assert.throws(() => scriptFromEnv(env), problem);
  }
  for (const number of ['0', '-0.0', '0.10', '1.50e+1', '9007199254740992', '-3E-7', '100', '1e21', '5e-324', '1.7976931348623157e308']) {
    await withNumber(number, '{"json":N}');
    assert.equal(scriptFromEnv(env).rules[0].answers[0].json, Number(number));
  }
  await writeFile(file, JSON.stringify({ rules: [good] }));
  assert.ok(createCognitiveServicesRouter({ env }).script);
  for (const other of [{ GLOBALSTACK_OPENAI_CASSETTE_MODE: 'record' }, { GLOBALSTACK_OPENAI_PROXY_ENDPOINT: 'http://127.0.0.1:1' }, { GLOBALSTACK_OPENAI_CASSETTE_DIR: '/x', GLOBALSTACK_OPENAI_CASSETTE_MODE: 'record' }]) {
    assert.throws(() => createCognitiveServicesRouter({ env: { ...env, ...other } }), /GLOBALSTACK_OPENAI_SCRIPT is part of replay/);
  }
});
