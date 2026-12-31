import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createCognitiveServicesRouter, createCognitiveServicesRouterServer, writeChatStream } from '../../azure-data-plane/src/cognitive-services-router.mjs';
import { DeploymentRateLimiter, apiVersionProblem, chatContextProblem, filterPolicy, filterResults, responsesContextProblem } from '../../azure-data-plane/src/openai-contract.mjs';
import { CapturedResponse, OpenAiCassette, cassetteConfigFromEnv, cassetteKey, proxyConfigFromEnv, scriptFromEnv } from '../../azure-data-plane/src/openai-backends.mjs';
import { AnswerTokens } from '../../azure-data-plane/src/openai-usage.mjs';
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

// "Hello! How can I assist you today?" is 9 tokens and the prompt "hi" is 8.
const limitsOf = ({ headers }) => ['remaining-requests', 'remaining-tokens', 'reset-requests', 'reset-tokens'].map(name => Number(headers[`x-ratelimit-${name}`]));
const longAnswer = tokens => new Response(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: `a${' a'.repeat(tokens - 1)}` }, finish_reason: 'stop' }] }));
const withGuard = model => async (url, options) => JSON.parse(options.body).model === 'llama-guard3:1b' ? new Response(JSON.stringify({ choices: [{ message: { content: 'safe' } }] })) : model(url, options);

test('deployment capacity sets RPM and TPM limits with Azure 429 headers', async t => {
  let now = 1e12;
  const { chat } = await environment(t, { chatCapacity: 1, routerOptions: { now: () => now } });
  const messages = [{ role: 'user', content: 'hi' }];
  const first = await chat({ messages, max_tokens: 1024 });
  assert.equal(first.status, 200, 'the completion budget reserves nothing');
  assert.equal(first.headers['x-ratelimit-limit-requests'], '6'); assert.equal(first.headers['x-ratelimit-limit-tokens'], '1000');
  assert.deepEqual(limitsOf(first), [5, 1000 - 8 - 9, 60, 60]); assert.equal(first.headers['retry-after-ms'], undefined);
  now += 10500;
  for (let index = 0; index < 5; index += 1) assert.equal((await chat({ messages })).status, 200);
  const calls = await chat({ messages });
  assert.equal(calls.status, 429); assert.match(calls.body.error.message, /exceeded call rate limit/);
  assert.deepEqual(limitsOf(calls), [0, 1000 - 6 * 17, 60, 60]);
  assert.deepEqual([calls.headers['retry-after'], calls.headers['retry-after-ms']], ['50', '49500']);
  now += 49500;
  assert.equal((await chat({ messages })).status, 200);
});

test('used tokens block the next request until enough of them leave the window', async t => {
  let now = 1e12;
  const { chat } = await environment(t, { chatCapacity: 1, routerOptions: { now: () => now }, fetchImpl: withGuard((url, options) => longAnswer(JSON.parse(options.body).max_tokens)) });
  assert.equal((await chat({ messages: hi, max_tokens: 50 })).status, 200);
  now += 20000;
  const large = await chat({ messages: hi, max_tokens: 1000 });
  assert.equal(large.status, 200); assert.deepEqual(limitsOf(large), [4, 0, 60, 60]);
  now += 1000;
  const refused = await chat({ messages: hi, max_tokens: 1 });
  assert.equal(refused.status, 429); assert.equal(refused.body.error.code, '429');
  assert.match(refused.body.error.message, /^Requests to the ChatCompletions_Create Operation under Azure OpenAI API version 2024-10-21 have exceeded token rate limit of your current OpenAI S0 pricing tier\. Please retry after 59 seconds\./);
  assert.deepEqual([refused.headers['retry-after'], refused.headers['retry-after-ms']], ['59', '59000']);
  assert.deepEqual(limitsOf(refused), [4, 0, 59, 59]);
  now += 58999;
  assert.equal((await chat({ messages: hi, max_tokens: 1 })).status, 429, 'the oldest request has left, the large one has not');
  now += 1;
  assert.equal((await chat({ messages: hi, max_tokens: 1 })).status, 200);
});

test('generated tokens count from the moment of the answer, also for concurrent requests', async t => {
  let now = 1e12, release;
  const answered = new Promise(resolve => { release = resolve; });
  const waiting = [];
  const { chat } = await environment(t, { chatCapacity: 1, routerOptions: { now: () => now }, fetchImpl: withGuard(async url => {
    if (waiting.length < 2) { waiting.push(url); await answered; }
    return longAnswer(600);
  }) });
  const running = [chat({ messages: hi }), chat({ messages: hi })];
  while (waiting.length < 2) await new Promise(resolve => setTimeout(resolve, 5));
  now += 30000; release();
  assert.deepEqual((await Promise.all(running)).map(({ status }) => status), [200, 200]);
  now += 59999;
  const refused = await chat({ messages: hi });
  assert.equal(refused.status, 429); assert.deepEqual([refused.headers['retry-after'], refused.headers['retry-after-ms']], ['1', '1']);
  assert.deepEqual(limitsOf(refused), [6, 0, 0, 1]);
  now += 1;
  assert.equal((await chat({ messages: hi })).status, 200);
});

test('streams, Responses and embeddings count the tokens they used, and a failed call only its prompt', async t => {
  let fail = false;
  const models = fakeModels();
  const { chat, call } = await environment(t, { chatCapacity: 1, fetchImpl: (...args) => fail ? new Response('', { status: 500 }) : models.fetchImpl(...args) });
  assert.equal(limitsOf(await chat({ messages: hi, stream: true, max_tokens: 500 }))[1], 1000 - 17);
  const first = await call('POST', '/openai/v1/responses', { model: 'chat', input: 'hi', max_output_tokens: 500 });
  assert.equal(first.body.usage.total_tokens, 17); assert.equal(limitsOf(first)[1], 1000 - 2 * 17);
  const next = await call('POST', '/openai/v1/responses', { model: 'chat', input: 'hi', previous_response_id: first.body.id });
  assert.ok(next.body.usage.input_tokens > 17); assert.equal(limitsOf(next)[1], 1000 - 2 * 17 - next.body.usage.total_tokens, 'the earlier turns count as input');
  fail = true;
  const failed = await chat({ messages: hi });
  assert.equal(failed.status, 502); assert.equal(limitsOf(failed)[1], 1000 - 2 * 17 - next.body.usage.total_tokens - 8);
  fail = false;
  const embedded = await call('POST', `/openai/deployments/embed/embeddings?${version}`, { input: ['hello', 'Hello world'], dimensions: 8 });
  assert.equal(embedded.body.usage.total_tokens, 3); assert.equal(limitsOf(embedded)[1], 100000 - 3);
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

// A chat model that answers with two tokens and their log probabilities, or with what `reply` returns.
function settingsModel(reply = () => ({})) {
  const calls = [], load = { now: 0, peak: 0 };
  const token = (text, logprob) => ({ token: text, logprob, bytes: [...Buffer.from(text)], top_logprobs: [{ token: text, logprob, bytes: [...Buffer.from(text)] }] });
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    load.now += 1; load.peak = Math.max(load.peak, load.now);
    await new Promise(done => setTimeout(done, 5));
    load.now -= 1;
    if (body.model === 'llama-guard3:1b') return Response.json({ choices: [{ message: { content: /kill/.test(body.messages[0].content) ? 'unsafe\nS1' : 'safe' } }] });
    calls.push(body);
    return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: 'Hello there' }, finish_reason: 'stop',
      logprobs: body.logprobs ? { content: [token('Hello', -0.1), token(' there', -0.2)] } : null, ...reply(body) }] });
  };
  return { calls, load, fetchImpl };
}
const hi = [{ role: 'user', content: 'hi' }];

test('chat settings reach the local model and log probabilities come back, streaming included', async t => {
  const model = settingsModel();
  const { chat } = await environment(t, { fetchImpl: model.fetchImpl });
  const settings = { logprobs: true, top_logprobs: 1, frequency_penalty: 0.5, presence_penalty: -0.5, parallel_tool_calls: true };
  const ok = await chat({ messages: hi, ...settings, logit_bias: {} });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  for (const [name, value] of Object.entries(settings)) assert.equal(model.calls[0][name], value, name);
  assert.equal('logit_bias' in model.calls[0], false);
  const { logprobs } = ok.body.choices[0];
  assert.deepEqual(logprobs.content.map(entry => [entry.token, entry.logprob, entry.top_logprobs.length]), [['Hello', -0.1, 1], [' there', -0.2, 1]]);
  assert.equal(logprobs.refusal, null);

  const streamed = await chat({ messages: hi, ...settings, stream: true });
  const chunks = sseFrames(streamed.body).slice(0, -1).map(frame => JSON.parse(frame).choices[0]).filter(choice => choice?.delta.content);
  assert.deepEqual(chunks.map(choice => [choice.delta.content, choice.logprobs.content.length, choice.logprobs.content[0].token]), [['Hello', 1, 'Hello'], [' there', 1, ' there']]);
  assert.equal((await chat({ messages: hi })).body.choices[0].logprobs, null);
});

test('streamed text that differs from its tokens keeps the text and every log probability', async t => {
  const model = settingsModel(() => ({ message: { role: 'assistant', content: 'Hello there!' } }));
  const { chat } = await environment(t, { fetchImpl: model.fetchImpl });
  const streamed = await chat({ messages: hi, logprobs: true, stream: true });
  const [chunk, ...rest] = sseFrames(streamed.body).slice(0, -1).map(frame => JSON.parse(frame).choices[0]).filter(choice => choice?.delta.content);
  assert.deepEqual([chunk.delta.content, chunk.logprobs.content.length, rest.length], ['Hello there!', 2, 0]);
});

test('missing log probabilities are an error and filtered text does not leak through them', async t => {
  for (const logprobs of [undefined, null, { content: null }, { content: [] }, { content: [{ token: 'Hello there', logprob: -1 }] },
    { content: [{ token: 'Hello there', top_logprobs: [{ token: 'Hello there', logprob: -1 }] }] }, { content: [{ token: 'Hello there', logprob: -1, top_logprobs: [{ token: 'Hello there' }] }] }]) {
    const { chat } = await environment(t, { fetchImpl: settingsModel(() => ({ logprobs })).fetchImpl });
    for (const stream of [false, true]) {
      const refused = await chat({ messages: hi, logprobs: true, top_logprobs: 2, stream });
      assert.deepEqual([refused.status, refused.body.error?.code], [400, 'GlobalStackLocalModelLimit'], JSON.stringify(logprobs));
    }
  }
  const { chat } = await environment(t, { fetchImpl: settingsModel(() => ({ message: { role: 'assistant', content: 'I will kill' } })).fetchImpl });
  const [choice] = (await chat({ messages: hi, logprobs: true })).body.choices;
  assert.deepEqual([choice.finish_reason, choice.logprobs], ['content_filter', null]);
});

test('chat settings a local model cannot apply are refused and harmless ones are accepted', async t => {
  const model = settingsModel();
  const { chat } = await environment(t, { fetchImpl: model.fetchImpl });
  const refused = { logit_bias: { 50256: -100 }, functions: [{ name: 'f' }], function_call: 'auto', reasoning_effort: 'high', modalities: ['text', 'audio'],
    prediction: { type: 'content', content: 'x' }, audio: { voice: 'a', format: 'wav' }, data_sources: [{ type: 'azure_search' }], web_search_options: {}, verbosity: 'low',
    tool_choice: { type: 'allowed_tools', allowed_tools: { mode: 'auto', tools: [] } } };
  for (const [name, value] of Object.entries(refused)) {
    const response = await chat({ messages: hi, [name]: value });
    assert.deepEqual([response.status, response.body.error?.code, response.body.error?.param], [400, 'GlobalStackLocalModelLimit', name]);
  }
  assert.equal((await chat({ messages: hi, logit_bias: { 1: null } })).body.error?.param, 'logit_bias');
  assert.equal((await chat({ messages: hi, '': 1 })).status, 400);
  const unnamed = { type: 'function', function: { name: '' } };
  assert.equal((await chat({ messages: hi, tools: [unnamed], tool_choice: unnamed })).body.error?.param, 'tool_choice');
  assert.equal((await chat({ messages: [{ role: { toString: null }, content: 'x' }] })).body.error?.param, 'messages[0].role');
  for (const name of ['', 'a b', 'a'.repeat(65)]) {
    const named = await chat({ messages: hi, response_format: { type: 'json_schema', json_schema: { name, schema: { type: 'object' } } } });
    assert.deepEqual([named.status, named.body.error?.param], [400, 'response_format.json_schema.name']);
  }
  const deep = await chat({ messages: hi, prediction: JSON.parse(`${'['.repeat(100)}${']'.repeat(100)}`) });
  assert.deepEqual([deep.status, deep.body.error?.code], [400, 'GlobalStackLocalModelLimit']);
  for (const type of [{ toString: 1 }, [], 5]) assert.equal((await chat({ messages: hi, response_format: { type } })).body.error?.param, 'response_format.type');
  assert.equal(model.calls.length, 0);
  const nulls = Object.fromEntries(Object.keys(refused).map(name => [name, null]));
  const accepted = [nulls, { logit_bias: {}, function_call: 'none', modalities: ['text'], verbosity: 'medium' },
    { user: 'u', store: true, metadata: { a: 'b' }, service_tier: 'auto', safety_identifier: 's', prompt_cache_key: 'p', user_security_context: { application_name: 'a' } }];
  for (const body of accepted) assert.equal((await chat({ messages: hi, ...body })).status, 200, JSON.stringify(body));
});

test('n returns separate choices with their own seeds, at most four calls at a time', async t => {
  const model = settingsModel(body => ({ message: { role: 'assistant', content: `Seed ${body.seed}` } }));
  const { chat } = await environment(t, { fetchImpl: model.fetchImpl });
  const request = { messages: hi, n: 6, seed: 7 };
  const ok = await chat(request);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.choices.map(choice => [choice.index, choice.message.content]), [7, 8, 9, 10, 11, 12].map((seed, index) => [index, `Seed ${seed}`]));
  assert.equal(model.load.peak, 4);
  assert.ok(model.calls.every(call => !('n' in call)));
  const single = (await chat({ ...request, n: 1 })).body.usage;
  assert.equal(ok.body.usage.prompt_tokens, single.prompt_tokens);
  assert.equal(ok.body.usage.completion_tokens, 6 * single.completion_tokens);
  assert.equal(ok.body.usage.total_tokens, ok.body.usage.prompt_tokens + ok.body.usage.completion_tokens);
  assert.deepEqual((await chat(request)).body.choices, ok.body.choices);

  const streamed = await chat({ ...request, n: 2, stream: true, stream_options: { include_usage: true } });
  const frames = sseFrames(streamed.body).slice(0, -1).map(frame => JSON.parse(frame));
  const text = index => frames.map(frame => frame.choices[0]).filter(choice => choice?.index === index).map(choice => choice.delta.content ?? '').join('');
  assert.deepEqual([text(0), text(1)], ['Seed 7', 'Seed 8']);
  assert.equal(frames.at(-1).usage.completion_tokens, 2 * single.completion_tokens);
});

test('a stream repeats only a short text fingerprint of the model server', async t => {
  for (const [sent, expected] of [['fp_1', 'fp_1'], ['x'.repeat(129), null], [{ a: 1 }, null], [undefined, null]]) {
    const { fetchImpl } = settingsModel();
    const { chat } = await environment(t, { fetchImpl: async (...args) => Response.json({ ...await (await fetchImpl(...args)).json(), system_fingerprint: sent }) });
    assert.equal((await chat({ messages: hi })).body.system_fingerprint, expected);
    const chunks = sseFrames((await chat({ messages: hi, stream: true })).body).slice(1, -1).map(frame => JSON.parse(frame));
    assert.ok(chunks.length && chunks.every(chunk => chunk.system_fingerprint === expected));
  }
});

test('an answer of the wrong shape is an error', async t => {
  for (const choices of [{ 0: { message: { content: 'hi' } } }, [], [null], [{ message: 'oops' }], [{ message: [] }], [{ message: null }], 'x', null]) {
    const fetchImpl = async () => new Response(JSON.stringify({ choices }), { status: 200, headers: { 'content-type': 'application/json' } });
    const { chat } = await environment(t, { fetchImpl });
    assert.equal((await chat({ messages: hi })).status, 502, JSON.stringify(choices));
  }
});

test('malformed parts of an answer never leave a stream open', async t => {
  const nested = `${'['.repeat(20_000)}${']'.repeat(20_000)}`, content = '"content":"Hi"';
  const entry = more => `"logprobs":{"content":[{"token":"Hi","logprob":-1${more}}]}`;
  const answers = [[`"message":{${content}},${entry(`,"bytes":${nested}`)}`, 400], [`"message":{${content}},${entry(',"bytes":[300]')}`, 400], [`"message":{${content}},${entry(`,"top_logprobs":[{"token":"a","logprob":-1,"bytes":${nested}}]`)}`, 400],
    [`"message":{${content}},${entry(`,"more":${nested}`)}`, 200], [`"message":{${content},"tool_calls":[{"id":"a","function":${nested}}]},${entry('')}`, 502]];
  for (const [choice, status] of answers) {
    const fetchImpl = async (url, options) => new Response(JSON.parse(options.body).model === 'llama-guard3:1b' ? '{"choices":[{"message":{"content":"safe"}}]}' : `{"choices":[{${choice}}]}`, { status: 200, headers: { 'content-type': 'application/json' } });
    const { chat } = await environment(t, { fetchImpl });
    for (const stream of [false, true]) assert.equal((await chat({ messages: hi, logprobs: true, stream })).status, status, `${choice.slice(0, 90)} ${stream}`);
  }
});

test('an answer that is not text is an error, plain and streamed', async t => {
  const call = name => ({ id: 'c', type: 'function', function: { name, arguments: '{}' } });
  for (const message of [{ content: null, refusal: { text: 'No' } }, { content: [{ type: 'text', text: 'Hi' }] }, { content: 5 }, ...[{}, call('')].flatMap(bad => [[bad, call('a')], [call('a'), bad]]).map(tool_calls => ({ content: '', tool_calls }))]) {
    const { chat } = await environment(t, { fetchImpl: settingsModel(() => ({ message: { role: 'assistant', ...message } })).fetchImpl });
    for (const stream of [false, true]) {
      const failed = await chat({ messages: hi, stream, parallel_tool_calls: false });
      assert.deepEqual([failed.status, failed.body.error?.code], [502, 'GlobalStackLocalModelError'], JSON.stringify(message));
    }
  }
});

test('a refusal of the model is returned with its log probabilities', async t => {
  const message = { role: 'assistant', content: null, refusal: 'No way' }, entries = ['No', ' way'].map(token => ({ token, logprob: -1 }));
  const { chat } = await environment(t, { fetchImpl: settingsModel(() => ({ message, logprobs: { content: null, refusal: entries } })).fetchImpl });
  const plain = await chat({ messages: hi, logprobs: true });
  assert.deepEqual([plain.status, plain.body.choices[0].message.refusal, plain.body.choices[0].message.content], [200, 'No way', null]);
  assert.equal(plain.body.choices[0].logprobs.content, null);
  assert.deepEqual(plain.body.choices[0].logprobs.refusal.map(entry => entry.token), ['No', ' way']);
  const chunks = sseFrames((await chat({ messages: hi, logprobs: true, stream: true })).body).slice(0, -1).map(frame => JSON.parse(frame).choices[0]).filter(choice => choice?.logprobs);
  assert.deepEqual(chunks.map(choice => [choice.delta.refusal, choice.logprobs.content, choice.logprobs.refusal[0].token]), [['No', null, 'No'], [' way', null, ' way']]);
  for (const logprobs of [{ content: entries }, { refusal: [{ token: 'No' }] }, null]) {
    const { chat: other } = await environment(t, { fetchImpl: settingsModel(() => ({ message, logprobs })).fetchImpl });
    assert.equal((await other({ messages: hi, logprobs: true })).body.error?.code, 'GlobalStackLocalModelLimit', JSON.stringify(logprobs));
  }
});

test('text that the model server filtered is not returned, nor are its log probabilities', async t => {
  const logprobs = { content: [{ token: 'WITHHELD', logprob: -1 }] };
  for (const content of ['', 'WITHHELD']) {
    const { chat } = await environment(t, { fetchImpl: settingsModel(() => ({ message: { role: 'assistant', content }, finish_reason: 'content_filter', logprobs })).fetchImpl });
    const plain = await chat({ messages: hi, logprobs: true });
    assert.deepEqual([plain.status, plain.body.choices[0].finish_reason, plain.body.choices[0].logprobs], [200, 'content_filter', null]);
    const streamed = await chat({ messages: hi, logprobs: true, stream: true });
    for (const { body } of [plain, streamed]) assert.ok(!JSON.stringify(body).includes('WITHHELD'));
    assert.match(streamed.body, /"finish_reason":"content_filter"/);
  }
});

test('an empty answer without log probabilities and infinite ones are refused', async t => {
  const answers = ['{"message":{"role":"assistant","content":""},"logprobs":{"content":[]}}',
    '{"message":{"role":"assistant","content":"a"},"logprobs":{"content":[{"token":"a","logprob":-1e400}]}}',
    '{"message":{"role":"assistant","content":"a"},"logprobs":{"content":[{"token":"a","logprob":-1,"top_logprobs":[{"token":"b","logprob":-1e400}]}]}}'];
  for (const answer of answers) {
    const { chat } = await environment(t, { fetchImpl: async (url, options) => JSON.parse(options.body).model === 'llama-guard3:1b'
      ? Response.json({ choices: [{ message: { content: 'safe' } }] }) : new Response(`{"choices":[${answer}]}`) });
    for (const stream of [false, true]) {
      const refused = await chat({ messages: hi, logprobs: true, stream });
      assert.deepEqual([refused.status, refused.body.error?.code], [400, 'GlobalStackLocalModelLimit'], answer);
    }
  }
});

test('malformed alternatives are refused with and without top_logprobs', async t => {
  for (const alternatives of [[{}], 'Hello there', {}, [null]]) {
    const logprobs = { content: [{ token: 'Hello there', logprob: -1, top_logprobs: alternatives }] };
    const { chat } = await environment(t, { fetchImpl: settingsModel(() => ({ logprobs })).fetchImpl });
    for (const more of [{}, { top_logprobs: 1 }]) {
      const refused = await chat({ messages: hi, logprobs: true, ...more });
      assert.deepEqual([refused.status, refused.body.error?.code], [400, 'GlobalStackLocalModelLimit'], JSON.stringify([alternatives, more]));
    }
  }
  const { chat } = await environment(t, { fetchImpl: settingsModel(() => ({ logprobs: { content: [{ token: 'Hello there', logprob: -1, top_logprobs: null }] } })).fetchImpl });
  assert.deepEqual((await chat({ messages: hi, logprobs: true })).body.choices[0].logprobs.content[0].top_logprobs, []);
});

test('max_completion_tokens wins over max_tokens', async t => {
  const model = settingsModel(), { chat } = await environment(t, { fetchImpl: model.fetchImpl });
  assert.equal((await chat({ messages: hi, max_tokens: 5, max_completion_tokens: 9 })).status, 200);
  assert.equal(model.calls.at(-1).max_tokens, 9);
});

test('seeds stay distinct at both ends of the exact integers', async t => {
  const { chat } = await environment(t, { fetchImpl: settingsModel(body => ({ message: { role: 'assistant', content: String(body.seed) } })).fetchImpl });
  for (const seed of [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1, Number.MIN_SAFE_INTEGER, 0]) {
    const { choices } = (await chat({ messages: hi, n: 3, seed })).body;
    assert.equal(choices[0].message.content, String(seed));
    assert.equal(new Set(choices.map(choice => choice.message.content)).size, 3, String(seed));
    assert.ok(choices.every(choice => Number.isSafeInteger(Number(choice.message.content))));
  }
  const { choices } = (await chat({ messages: hi, n: 2, seed: Number.MAX_SAFE_INTEGER - 1 })).body;
  assert.equal(choices[1].message.content, String(Number.MAX_SAFE_INTEGER), 'counts up while that is exact');
});

test('a model server that returns no answer is an error, also for one choice of several', async t => {
  let calls = 0;
  const { chat } = await environment(t, { fetchImpl: async (url, options) => {
    if (JSON.parse(options.body).model === 'llama-guard3:1b') return Response.json({ choices: [{ message: { content: 'safe' } }] });
    calls += 1;
    return Response.json({ choices: calls === 2 ? [] : [{ message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }] });
  } });
  const failed = await chat({ messages: hi, n: 3 });
  assert.deepEqual([failed.status, failed.body.error.code], [502, 'GlobalStackLocalModelError']);
  assert.equal((await chat({ messages: hi, n: 3 })).status, 200);
});

test('choices keep their order when a later one finishes first', async t => {
  const finished = [];
  const entry = text => ({ token: text, logprob: -1, top_logprobs: [] });
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.model === 'llama-guard3:1b') return Response.json({ choices: [{ message: { content: 'safe' } }] });
    await new Promise(done => setTimeout(done, (3 - body.seed) * 40));
    finished.push(body.seed);
    const text = 'word '.repeat(body.seed + 1).trim();
    return Response.json({ choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop', logprobs: { content: [entry(text)] } }] });
  };
  const { chat } = await environment(t, { fetchImpl }), texts = ['word', 'word word', 'word word word'];
  const { body } = await chat({ messages: hi, n: 3, seed: 0, logprobs: true });
  assert.deepEqual(finished, [2, 1, 0]);
  assert.deepEqual(body.choices.map(choice => [choice.index, choice.message.content, choice.logprobs.content[0].token]), texts.map((text, index) => [index, text, text]));
  assert.equal(body.usage.completion_tokens, 6);
  const chunks = sseFrames((await chat({ messages: hi, n: 3, seed: 0, logprobs: true, stream: true, stream_options: { include_usage: true } })).body).slice(0, -1).map(frame => JSON.parse(frame));
  assert.deepEqual(finished.slice(3), [2, 1, 0]);
  const said = chunks.flatMap(chunk => chunk.choices).filter(choice => choice.logprobs);
  assert.deepEqual(said.map(choice => [choice.index, choice.delta.content, choice.logprobs.content[0].token]), texts.map((text, index) => [index, text, text]));
  assert.equal(chunks.at(-1).usage.completion_tokens, 6);
});

test('custom tool calls come back, plain and streamed', async t => {
  const custom = { name: 'edit', input: 'some text' }, tools = [{ type: 'custom', custom: { name: 'edit' } }];
  const answer = tool_calls => settingsModel(() => ({ message: { role: 'assistant', content: null, tool_calls }, finish_reason: 'tool_calls' })).fetchImpl;
  const { chat } = await environment(t, { fetchImpl: answer([{ id: 'c1', type: 'custom', custom }]) });
  const { status, body } = await chat({ messages: hi, tools });
  assert.deepEqual([status, body.choices[0].message.tool_calls], [200, [{ id: 'c1', type: 'custom', custom }]]);
  assert.ok(body.usage.completion_tokens > 0);
  const calls = sseFrames((await chat({ messages: hi, tools, stream: true })).body).slice(0, -1).flatMap(frame => JSON.parse(frame).choices).flatMap(choice => choice.delta.tool_calls ?? []);
  assert.deepEqual(calls, [{ index: 0, id: 'c1', type: 'custom', custom }]);
  assert.equal((await chat({ messages: hi, tools, tool_choice: { type: 'custom', custom: { name: 'edit' } } })).status, 200);
  for (const name of ['other', '', undefined]) assert.equal((await chat({ messages: hi, tools, tool_choice: { type: 'custom', custom: { name } } })).body.error?.param, 'tool_choice');
  const unnamed = await environment(t, { fetchImpl: answer([{ id: 'c1', type: 'custom', custom: { input: 'x' } }]) });
  assert.equal((await unnamed.chat({ messages: hi, tools })).status, 502);
});

test('a chat tool call without text arguments is an error, wherever it stands', async t => {
  const good = { id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } };
  const tools = [{ type: 'function', function: { name: 'f' } }, { type: 'custom', custom: { name: 'c' } }];
  for (const bad of [{ id: 'c2', type: 'function', function: { name: 'f' } }, { id: 'c2', type: 'function', function: { name: 'f', arguments: {} } }, { id: 'c2', type: 'custom', custom: { name: 'c' } }]) {
    for (const tool_calls of [[bad, good], [good, bad]]) {
      const { chat } = await environment(t, { fetchImpl: settingsModel(() => ({ message: { role: 'assistant', content: null, tool_calls }, finish_reason: 'tool_calls' })).fetchImpl });
      for (const stream of [false, true]) assert.equal((await chat({ messages: hi, tools, parallel_tool_calls: false, stream })).status, 502);
    }
  }
});

test('a chat stream waits for a slow reader and stops when it leaves', async () => {
  const entries = Array.from({ length: 2000 }, () => ({ token: 'a', logprob: -1, bytes: null, top_logprobs: [] }));
  const completion = { choices: [{ index: 0, finish_reason: 'stop', message: { content: 'a'.repeat(2000), refusal: null }, logprobs: { content: entries, refusal: null } }] };
  const reader = () => Object.assign(new EventEmitter(), { frames: 0, waiting: false, writeHead() {}, end() { this.ended = true; },
    write() { assert.equal(this.waiting, false, 'nothing is written while the reader is behind'); this.frames += 1; this.waiting = this.frames % 100 === 0; return !this.waiting; } });
  const slow = reader(), done = writeChatStream(slow, completion, {}, {});
  while (slow.waiting) { await new Promise(next => setImmediate(next)); slow.waiting = false; slow.emit('drain'); await new Promise(next => setImmediate(next)); }
  await done;
  assert.deepEqual([slow.frames, slow.ended, slow.listenerCount('drain'), slow.listenerCount('close')], [2003, true, 0, 0]);
  const gone = reader(), stopped = writeChatStream(gone, completion, {}, {});
  gone.destroyed = true; gone.emit('close');
  await stopped;
  assert.deepEqual([gone.frames, gone.ended], [100, undefined]);
});

test('usage counts content and refusal apart', async t => {
  const { chat } = await environment(t, { fetchImpl: settingsModel(() => ({ message: { role: 'assistant', content: 'hi', refusal: 'no' } })).fetchImpl });
  assert.equal((await chat({ messages: hi })).body.usage.completion_tokens, 2);
  const chunks = sseFrames((await chat({ messages: hi, stream: true, stream_options: { include_usage: true } })).body).slice(0, -1).map(frame => JSON.parse(frame));
  assert.equal(chunks.at(-1).usage.completion_tokens, 2);
});

test('tokens of a text that is not in the answer are not returned', async t => {
  const entries = text => [{ token: text, logprob: -1 }];
  for (const empty of ['', null]) {
    const alone = await environment(t, { fetchImpl: settingsModel(() => ({ message: { role: 'assistant', content: empty }, logprobs: { content: entries('orphan') } })).fetchImpl });
    for (const stream of [false, true]) assert.equal((await alone.chat({ messages: hi, logprobs: true, stream })).body.error?.code, 'GlobalStackLocalModelLimit');
    for (const [kind, other] of [['content', 'refusal'], ['refusal', 'content']]) {
      const { chat } = await environment(t, { fetchImpl: settingsModel(() => ({ message: { role: 'assistant', [kind]: 'text', [other]: empty }, logprobs: { [kind]: entries('text'), [other]: entries('orphan') } })).fetchImpl });
      for (const stream of [false, true]) {
        const { status, body } = await chat({ messages: hi, logprobs: true, stream });
        assert.equal(status, 200);
        assert.ok(!JSON.stringify(body).includes('orphan'));
      }
    }
  }
});

test('empty alternatives are refused when some were asked for', async t => {
  const logprobs = { content: [{ token: 'Hello there', logprob: -1, top_logprobs: [] }] };
  const { chat } = await environment(t, { fetchImpl: settingsModel(() => ({ logprobs })).fetchImpl });
  for (const stream of [false, true]) {
    const refused = await chat({ messages: hi, logprobs: true, top_logprobs: 2, stream });
    assert.deepEqual([refused.status, refused.body.error?.code], [400, 'GlobalStackLocalModelLimit']);
    assert.equal((await chat({ messages: hi, logprobs: true, stream })).status, 200);
  }
});

test('a failed choice stops the remaining calls', async t => {
  const model = settingsModel(() => ({ logprobs: null }));
  const { chat } = await environment(t, { fetchImpl: model.fetchImpl });
  const refused = await chat({ messages: hi, n: 128, logprobs: true });
  assert.deepEqual([refused.status, refused.body.error.param], [400, 'logprobs']);
  assert.ok(model.calls.length <= 4, `${model.calls.length} calls`);
});

test('generated tokens count when the model answered, before the safety check of the answer', async t => {
  let now = 1e12, fail = true;
  const models = fakeModels();
  const { chat } = await environment(t, { chatCapacity: 1, routerOptions: { now: () => now }, fetchImpl: async (url, options) => {
    const { model, messages } = JSON.parse(options.body);
    if (model === 'llama-guard3:1b' && /assist/.test(messages[0].content)) { now += 30000; if (fail) return new Response('', { status: 500 }); }
    return models.fetchImpl(url, options);
  } });
  const failed = await chat({ messages: hi });
  assert.equal(failed.status, 502); assert.deepEqual(limitsOf(failed), [5, 1000 - 17, 30, 30], 'the headers are as old as the answer');
  now += 30000;
  const next = await chat({ messages: hi });
  assert.equal(limitsOf(next)[1], 1000 - 17, 'the tokens of the first answer have left the window');
  fail = false; now += 60000;
  assert.deepEqual(limitsOf(await chat({ messages: hi })), [5, 1000 - 17, 30, 30]);
});

test('a failed Responses call counts its whole prompt', async t => {
  let fail = false;
  const models = fakeModels();
  const { call } = await environment(t, { chatCapacity: 1, fetchImpl: (...args) => fail ? new Response('', { status: 500 }) : models.fetchImpl(...args) });
  const first = await call('POST', '/openai/v1/responses', { model: 'chat', input: 'hi' });
  const tools = [{ type: 'function', name: 'find', parameters: { type: 'object', properties: {} } }], request = { model: 'chat', input: 'hi', previous_response_id: first.body.id, tools };
  const { input_tokens: input, total_tokens: total } = (await call('POST', '/openai/v1/responses', request)).body.usage;
  fail = true;
  const failed = await call('POST', '/openai/v1/responses', request);
  assert.ok(failed.status >= 500); assert.equal(limitsOf(failed)[1], 1000 - 17 - total - input);
});

test('the rate limit takes time in proportion to the number of requests', () => {
  let now = 0;
  const limiter = new DeploymentRateLimiter({ now: () => now }), started = performance.now();
  for (let index = 0; index < 60_000; index += 1) limiter.take('d', 100_000, 1).count(1);
  now = 60000;
  assert.equal(limiter.take('d', 100_000, 1).count(0)['x-ratelimit-remaining-tokens'], '99999999');
  assert.ok(performance.now() - started < 3000, `${performance.now() - started} ms`);
});

test('the rate limit counts the generated tokens of every choice', async t => {
  const { chat } = await environment(t, { chatCapacity: 1 });
  const ok = await chat({ messages: hi, max_tokens: 500, n: 3 });
  assert.equal(ok.status, 200); assert.equal(ok.headers['x-ratelimit-remaining-tokens'], String(1000 - 8 - 3 * 9));
});

test('parallel_tool_calls false returns one call even when the model server ignores it', async t => {
  const call = name => ({ id: name, type: 'function', function: { name, arguments: '{}' } });
  const model = settingsModel(() => ({ message: { role: 'assistant', content: '', tool_calls: [call('a'), call('b')] }, finish_reason: 'tool_calls' }));
  const { chat, call: send } = await environment(t, { fetchImpl: model.fetchImpl });
  const names = ['a', 'b'], tools = names.map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } }));
  const used = [];
  for (const [parallel, expected] of [[false, ['a']], [true, names], [undefined, names]]) {
    const { body } = await chat({ messages: hi, tools, parallel_tool_calls: parallel });
    assert.deepEqual(body.choices[0].message.tool_calls.map(item => item.function.name), expected);
    used.push(body.usage.completion_tokens);
    const response = await send('POST', '/openai/v1/responses', { model: 'chat', input: 'hi', parallel_tool_calls: parallel, tools: names.map(name => ({ type: 'function', name, parameters: { type: 'object', properties: {} } })) });
    assert.deepEqual(response.body.output.map(item => item.name), expected);
    assert.equal(model.calls.at(-1).parallel_tool_calls, parallel);
  }
  const declared = await send('POST', '/openai/v1/responses', { model: 'chat', input: 'hi', parallel_tool_calls: false, tools: [{ type: 'function', name: 'b', parameters: { type: 'object', properties: {} } }] });
  assert.deepEqual(declared.body.output.map(item => item.name), ['b'], 'a call of a function that was not declared is skipped');
  assert.equal(used[0] * 2, used[1], 'usage counts the calls in the answer');
});

test('chat validates log probability, response format, tool choice and seed settings', async t => {
  const model = settingsModel();
  const { chat } = await environment(t, { fetchImpl: model.fetchImpl });
  const tools = [{ type: 'function', function: { name: 'known', parameters: { type: 'object', properties: {} } } }];
  const schema = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'], additionalProperties: false };
  const format = json_schema => ({ response_format: { type: 'json_schema', json_schema } });
  const cases = [
    [{ logprobs: 'yes' }, 'logprobs', 'invalid_type'], [{ logprobs: 5 }, 'logprobs', 'invalid_type'],
    [{ logprobs: true, top_logprobs: 21 }, 'top_logprobs', 'integer_above_max_value'], [{ logprobs: true, top_logprobs: -1 }, 'top_logprobs', 'integer_below_min_value'],
    [{ logprobs: true, top_logprobs: 1.5 }, 'top_logprobs', 'invalid_type'], [{ top_logprobs: 2 }, 'top_logprobs', null], [{ logprobs: false, top_logprobs: 2 }, 'top_logprobs', null],
    [{ parallel_tool_calls: 'false' }, 'parallel_tool_calls', 'invalid_type'], [{ seed: 'x' }, 'seed', 'invalid_type'], [{ seed: 2 ** 53 }, 'seed', 'integer_above_max_value'], [{ seed: -(2 ** 53) }, 'seed', 'integer_below_min_value'],
    [{ response_format: 'json' }, 'response_format', 'invalid_type'], [{ response_format: {} }, 'response_format.type', 'missing_required_parameter'],
    [{ response_format: { type: 'yaml' } }, 'response_format.type', 'invalid_value'],
    [{ response_format: { type: 'json_schema' } }, 'response_format.json_schema', 'missing_required_parameter'],
    [format({ schema }), 'response_format.json_schema.name', 'missing_required_parameter'], [format({ name: 'x' }), 'response_format.json_schema.schema', 'missing_required_parameter'],
    [format({ name: 'x', strict: true, schema: { ...schema, required: [] } }), 'response_format', 'invalid_json_schema'],
    [{ tools, tool_choice: { type: 'function', function: { name: 'other' } } }, 'tool_choice', null], [{ tool_choice: { type: 'function', function: { name: 'known' } } }, 'tool_choice', null],
    [{ tools: [{ type: 'custom', function: { name: 'known' } }], tool_choice: { type: 'function', function: { name: 'known' } } }, 'tool_choice', null],
  ];
  for (const [body, param, code] of cases) {
    const response = await chat({ messages: hi, ...body });
    assert.deepEqual([response.status, response.body.error?.param, response.body.error?.code], [400, param, code], JSON.stringify(body));
  }
  assert.equal(model.calls.length, 0);
  for (const body of [format({ name: 'x', strict: true, schema }), { response_format: { type: 'text' } }, { response_format: null }, { response_format: { type: 'json_object' } },
    { tools, tool_choice: { type: 'function', function: { name: 'known' } } }]) assert.equal((await chat({ messages: hi, ...body })).status, 200, JSON.stringify(body));
});

test('proxy and replay modes have no local model limits', async t => {
  const upstream = await fakeUpstream(t);
  const { chat, call } = await environment(t, { routerOptions: { proxy: { endpoint: upstream.base, apiKey: 'k' } }, fetchImpl: noLocalModels });
  const settings = { n: 2, logprobs: true, top_logprobs: 3, logit_bias: { 1: 5 }, reasoning_effort: 'high', data_sources: [{ type: 'azure_search' }] };
  assert.equal((await chat({ messages: hi, ...settings })).status, 200);
  assert.deepEqual(upstream.requests.at(-1).body, { messages: hi, ...settings });
  const responses = { input: 'hi', include: ['message.output_text.logprobs'], top_logprobs: 2, truncation: 'auto', reasoning: { effort: 'high' } };
  assert.equal((await call('POST', '/openai/v1/responses', { model: 'chat', ...responses })).status, 200);
  assert.deepEqual(upstream.requests.at(-1).body, { model: 'chat', ...responses });
  const replay = await environment(t, { routerOptions: { cassette: { dir: join(tmpdir(), 'gs-openai-cassette-absent'), mode: 'replay' } }, fetchImpl: noLocalModels });
  assert.equal((await replay.chat({ messages: hi, ...settings })).body.error.code, 'GlobalStackCassetteMiss');
});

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

test('proxy mode counts the tokens of the real answer', async t => {
  const event = data => `data: ${JSON.stringify(data)}\n\n`, delta = (index, part) => event({ choices: [{ index, delta: part }], usage: null });
  const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const stream = (...parts) => new Response(parts.join(''), { headers: { 'content-type': 'text/event-stream' } });
  const answers = [
    [json({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 30, total_tokens: 50 } }), 50],
    [stream(delta(0, { content: 'Hel' }), delta(1, { content: 'Hello' }), delta(0, { content: 'lo world' }), delta(0, { tool_calls: [{ index: 0, function: { name: 'find', arguments: '' } }] }), 'data: [DONE]\n\n'), 8 + 2 + 1 + 1],
    [stream(delta(0, { content: 'Hello' }), event({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 30 } }), 'data: [DONE]\n\n'), 50],
    [json({ error: { code: '429', message: 'busy' }, usage: { prompt_tokens: 0, completion_tokens: 0 } }, 429, { 'retry-after': '3', 'retry-after-ms': '2500' }), 8],
    [json({ choices: [null, { message: null }, { message: { content: 5, tool_calls: [null, { function: null }] } }] }), 8],
    [stream(delta(0, { tool_calls: [null] }), 'data: null\n\n', 'data: {\n\n', delta(0, { content: 'Hello' })), 8 + 1],
    [json({ id: 'r', output: [], usage: { input_tokens: 4, output_tokens: 6 } }), 10],
    [stream(event({ type: 'response.created', response: { usage: null } }), event({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Hello' }), event({ type: 'response.completed', response: { usage: { input_tokens: 4, output_tokens: 6 } } })), 10],
  ];
  const queue = answers.map(([answer]) => answer);
  const { chat, call, router } = await environment(t, { routerOptions: { proxy: { endpoint: 'http://upstream.local', apiKey: 'k' }, proxyFetch: async () => queue.shift() }, fetchImpl: noLocalModels });
  let used = 0;
  for (const [index, [, tokens]] of answers.entries()) {
    const answer = index < 6 ? await chat({ messages: hi, stream: [1, 2, 5].includes(index) }) : await call('POST', '/openai/v1/responses', { model: 'chat', input: 'hi', stream: index === 7 });
    used += tokens;
    // The headers of a stream are sent before its tokens are known.
    if (![1, 2, 5, 7].includes(index)) assert.equal(limitsOf(answer)[1], 100000 - used, `answer ${index}`);
    if (index === 3) assert.deepEqual([answer.status, answer.headers['retry-after'], answer.headers['retry-after-ms']], [429, '3', '2500']);
  }
  assert.equal([...router.limiter.usage.values()][0].tokens.total, used);
});

test('an answer of the Responses API without usage counts its messages and calls', () => {
  const output = [{ type: 'message', content: [{ type: 'output_text', text: 'Hello world' }, { type: 'refusal', refusal: ' Hello' }] }, null,
    { type: 'function_call', name: 'find', arguments: '' }, { type: 'custom_tool_call', name: 'find', input: ' Hello' }, { type: 'reasoning', content: [{ text: 'hidden' }] }];
  const whole = new AnswerTokens('o200k_base');
  whole.readWhole(JSON.stringify({ output }));
  assert.deepEqual(whole.total(), [2 + 1 + 1 + 2, undefined]);
  const events = [{ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', name: 'find' } }, { type: 'response.function_call_arguments.delta', output_index: 0, delta: ' Hello' },
    { type: 'response.function_call_arguments.done', output_index: 0, arguments: ' Hello' }, { type: 'response.refusal.delta', output_index: 1, content_index: 0, delta: 'Hello' }];
  const streamed = new AnswerTokens('o200k_base');
  for (const byte of Buffer.from(events.map(event => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join(''))) streamed.write(Uint8Array.of(byte));
  assert.deepEqual(streamed.total(), [3, undefined]);
});

test('counting a stream holds only a little of it and leaves out an event that is too large', () => {
  for (const end of ['\n', '\r\n']) {
    const meter = new AnswerTokens('o200k_base', { maxEvent: 200, maxText: 40 });
    const write = text => {
      meter.write(Buffer.from(text));
      assert.ok(meter.line.length + meter.data.join('').length <= 200 && [...meter.texts.values()].join('').length <= 40);
    };
    const event = content => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}${end}${end}`;
    for (let index = 0; index < 100; index += 1) write(event(' Hello'));
    write('data: "'); for (let index = 0; index < 100; index += 1) write('too large ');
    write(`"${end}${end}`); write(event(' Hello'));
    assert.deepEqual(meter.total(), [101, undefined]);
    write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 7 } })}${end}${end}`);
    assert.deepEqual(meter.total(), [7, 3]);
  }
});

test('proxy mode passes an answer on at once when no limit applies or when it is too large to hold', async t => {
  for (const [chatCapacity, cassette] of [[0], [100], [100, { dir: await temporaryDir(t), mode: 'record' }]]) {
    let finish;
    const body = new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from('{"choices":[],"usage":')); controller.enqueue(Buffer.from('{"prompt_tokens":20,'));
      finish = () => { controller.enqueue(Buffer.from('"completion_tokens":30}}')); controller.close(); };
    } });
    const { call, router } = await environment(t, { chatCapacity, routerOptions: { proxy: { endpoint: 'http://upstream.local', apiKey: 'k' }, ...(cassette ? { cassette } : {}),
      proxyFetch: async () => new Response(body, { headers: { 'content-type': 'application/json' } }) }, fetchImpl: noLocalModels });
    router.proxy.maxHeldBytes = 30;
    const forward = router.proxy.forward.bind(router.proxy);
    // The answer goes on only after its first part was passed on, so holding it would never end.
    router.proxy.forward = (res, ...rest) => {
      const { write } = res;
      let parts = 0;
      res.write = (...args) => { const result = write.apply(res, args); if ((parts += 1) === 2) finish(); return result; };
      return forward(res, ...rest);
    };
    const answer = await Promise.race([call('POST', `/openai/deployments/chat/chat/completions?${version}`, { messages: hi }), new Promise((_, reject) => { setTimeout(() => reject(new Error('the answer was held')), 5000).unref(); })]);
    assert.equal(answer.status, 200); assert.equal(answer.body.usage.completion_tokens, 30);
    assert.equal(answer.headers['x-ratelimit-remaining-tokens'], chatCapacity ? String(100000 - 8) : undefined);
  }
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
  const recording = (more, response) => JSON.stringify({ version: 1, key, session: current.session, response: { status: 200, headers: {}, body: 'x', ...response }, ...more });
  for (const broken of ['null', '{}', '', recording({}, { status: '200' }), recording({}, { status: 99 }), recording({}, { status: 600 }), recording({}, { body: undefined }), recording({}, { headers: { a: 1 } }), recording({}, { headers: { 'SECRET name': 'v' } }), recording({}, { headers: { 'content-type': 'SECRET\n' } }), recording({}, { headers: { 'content-type': 1 } }), recording({}, { headers: { trailer: 'digest' } }), recording({}, { headers: { 'content-length': '1' } }),
    recording({ session: undefined }), recording({ session: old.session }), recording({ session: 'x'.repeat(5000) }), recording({ session: { toString: null } }),
    recording({ key: 'k2' }), recording({ key: undefined }), recording({ version: 2 }), recording({ version: '1' }), recording({ version: undefined }), Buffer.concat([Buffer.from(recording({}).slice(0, -3)), Buffer.from([0xff]), Buffer.from('"}}')])]) {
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

test('a script gives all its tool calls, whatever the request says about parallel ones', async t => {
  const { chat, call } = await scriptEnvironment(t, [{ when: {}, answers: [{ toolCalls: [{ name: 'a', arguments: {} }, { name: 'b', arguments: {} }] }] }]);
  const tools = ['a', 'b'].map(name => ({ type: 'function', function: { name } }));
  const plain = await chat({ ...ask('x'), tools, parallel_tool_calls: false });
  assert.deepEqual(plain.body.choices[0].message.tool_calls.map(call => call.function.name), ['a', 'b']);
  const streamed = await chat({ ...ask('x'), tools, parallel_tool_calls: false, stream: true });
  assert.deepEqual([...streamed.body.matchAll(/"name":"(\w+)"/g)].map(([, name]) => name), ['a', 'b']);
  const turn = { model: 'chat', input: 'x', tools: tools.map(tool => ({ type: 'function', name: tool.function.name, parameters: { type: 'object', properties: {} } })), parallel_tool_calls: false };
  const names = response => response.output.map(item => item.name);
  assert.deepEqual(names((await call('POST', '/openai/v1/responses', turn)).body), ['a', 'b']);
  const last = sseFrames((await call('POST', '/openai/v1/responses', { ...turn, stream: true })).body).at(-1);
  assert.deepEqual(names(JSON.parse(last.slice(last.indexOf('{'))).response), ['a', 'b']);
});

test('a refused setting uses no quota and replaces no recording', async t => {
  const dir = await temporaryDir(t), responses = body => ['POST', '/openai/v1/responses', { model: 'chat', input: 'x', ...body }];
  const upstream = await environment(t, { chatCapacity: 1, routerOptions: { cassette: { dir, mode: 'record' } }, fetchImpl: noLocalModels });
  for (const call of [() => upstream.chat({ ...ask('x'), reasoning_effort: 'high', max_tokens: 990 }), () => upstream.call(...responses({ future_setting: true, max_output_tokens: 990 }))]) {
    for (let turn = 0; turn < 2; turn += 1) {
      const refused = await call();
      assert.deepEqual([refused.status, refused.headers['x-ratelimit-remaining-tokens']], [400, undefined]);
    }
  }
  assert.deepEqual(await readdir(dir), []);
});

test('an answer without the requested log probabilities replaces no recording', async t => {
  const dir = await temporaryDir(t), stored = async () => Promise.all((await readdir(dir)).sort().map(async name => [name, await readFile(join(dir, name), 'utf8')]));
  const recorder = logprobs => environment(t, { routerOptions: { cassette: { dir, mode: 'record' } }, fetchImpl: settingsModel(() => logprobs).fetchImpl });
  const requests = [false, true].map(stream => ({ messages: hi, logprobs: true, stream }));
  const first = await recorder({});
  for (const request of requests) assert.equal((await first.chat(request)).status, 200);
  const before = await stored(), second = await recorder({ logprobs: null });
  assert.equal(before.length, 2);
  for (const request of requests) assert.equal((await second.chat(request)).status, 400);
  assert.deepEqual(await stored(), before);
});

test('a script refuses what it cannot give and takes no answer for it', async t => {
  const { chat, call } = await scriptEnvironment(t, [{ when: {}, answers: [{ text: 'one' }, { text: 'two' }] }]);
  for (const [name, value] of [['n', 2], ['logprobs', true]]) {
    for (const stream of [false, true]) {
      const refused = await chat({ ...ask('x'), [name]: value, stream });
      assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.param, refused.headers['x-globalstack-backend']], [400, 'GlobalStackLocalModelLimit', name, undefined]);
    }
  }
  const responses = body => call('POST', '/openai/v1/responses', { model: 'chat', input: 'x', ...body });
  for (const [name, value] of [['top_logprobs', 2], ['include', ['message.output_text.logprobs']], ['background', true]]) {
    const refused = await responses({ [name]: value });
    assert.deepEqual([refused.status, refused.body.error?.code, refused.body.error?.param], [400, 'GlobalStackLocalModelLimit', name]);
  }
  assert.equal(said(await chat({ ...ask('x'), n: 1, logprobs: false, reasoning_effort: 'high', logit_bias: { 1: 5 }, verbosity: 'low' })), 'one');
  assert.equal((await responses({ future_setting: true, reasoning: { effort: 'high' }, truncation: 'auto', text: { verbosity: 'low' } })).body.output?.[0]?.content[0].text, 'two');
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

const floats = text => { const bytes = Buffer.from(text, 'base64'); return Array.from({ length: bytes.length / 4 }, (_, index) => bytes.readFloatLE(index * 4)); };

test('a script names the unsupported prompt of a Responses request without an input and ignores one next to an input', async t => {
  const { call } = await scriptEnvironment(t, [{ when: {}, answers: [{ text: 'first' }, { text: 'second' }] }]);
  const create = body => call('POST', '/openai/v1/responses', { model: 'chat', prompt: { id: 'pmpt_1' }, ...body });
  const refused = await create({});
  assert.deepEqual([refused.status, refused.body.error.param], [400, 'prompt']);
  assert.equal((await create({ input: 'x' })).body.output[0].content[0].text, 'first');
});

test('scripted embeddings are unit vectors that depend only on the text', async t => {
  const { call } = await scriptEnvironment(t, [{ when: { operation: 'embeddings' }, answers: [{ text: '' }] }]);
  const embed = async body => (await call('POST', `/openai/deployments/embed/embeddings?${version}`, body)).body.data.map(item => item.embedding);
  const [red, blue, again] = await embed({ input: ['red', 'blue', 'red'] });
  assert.equal(red.length, 1536); assert.deepEqual(red, again); assert.notDeepEqual(red, blue);
  assert.deepEqual((await embed({ input: 'red' }))[0], red);
  const [short] = await embed({ input: 'red', dimensions: 5 });
  assert.equal(short.length, 5);
  const [packed] = await embed({ input: 'red', dimensions: 5, encoding_format: 'base64' });
  assert.deepEqual(floats(packed), short.map(Math.fround));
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

test('an answer that repeats a credential in tokens or stream chunks is not recorded', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gs-openai-pieces-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = (token, more = {}) => ({ token, logprob: -1, bytes: [...Buffer.from(token)], ...more });
  let reply;
  const fetchImpl = async (url, options) => Response.json({ choices: [JSON.parse(options.body).model === 'llama-guard3:1b' ? { message: { content: 'safe' } }
    : { message: { role: 'assistant', content: reply.text }, finish_reason: 'stop', logprobs: { content: reply.tokens } }] });
  const { chat, key } = await environment(t, { routerOptions: { cassette: { dir, mode: 'record' } }, fetchImpl });
  const [start, end] = [key.slice(0, 9), key.slice(9)], other = tokens => ({ text: 'other', tokens });
  const leaks = {
    'one token': { text: key, tokens: [entry(key)] },
    'two tokens': { text: key, tokens: [entry(start), entry(end)] },
    'tokens with an index of their own': other([entry(start, { index: 0 }), entry(end, { index: 1 })]),
    'inside longer tokens': { text: `<${key}>`, tokens: [entry(`<${start}`), entry(`${end}>`)] },
    'many tokens': { text: key, tokens: [...key].map(letter => entry(letter)) },
    'bytes only': other([entry('?', { bytes: [...Buffer.from(key)] })]),
    'alternatives of one token': other([entry('other', { top_logprobs: [entry(start), entry(end)] })]),
    'a token and a later alternative': other([entry(start), entry('other', { top_logprobs: [entry('x'), entry(end)] })]),
  };
  for (const [name, leak] of Object.entries(leaks)) {
    reply = leak;
    for (const stream of [false, true]) {
      const refused = await chat({ messages: hi, logprobs: true, stream });
      assert.equal(refused.status, 502, name); assert.match(refused.body.error.message, /repeats a credential/);
      assert.ok(!JSON.stringify(refused.body).includes(end));
    }
  }
  assert.deepEqual(await readdir(dir), []);
  reply = { text: key, tokens: null };
  assert.equal((await chat({ messages: hi })).status, 200);
  reply = { text: `${start} ${end}`, tokens: [entry(start), entry(' ', { top_logprobs: [entry(' '), entry('x')] }), entry(end)] };
  for (const stream of [false, true]) assert.equal((await chat({ messages: hi, logprobs: true, stream })).status, 200);
  const files = await readdir(dir);
  assert.equal(files.length, 3);
  const alone = text => ({ top_logprobs: [entry(text)] });
  reply = { text: 'aba', tokens: [entry('a', alone(start)), entry('b'), entry('a', alone(end))] };
  assert.equal((await chat({ messages: hi, logprobs: true, seed: 1 })).status, 200, 'the token between them must be read');
  for (const file of files) assert.ok(!(await readFile(join(dir, file), 'utf8')).includes(key));
});

test('looking for a credential in tokens takes time in proportion to their number', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gs-openai-scan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cassette = new OpenAiCassette({ dir, mode: 'record' }), secret = `${'a'.repeat(12_000)}b`;
  const save = tokens => { const res = new CapturedResponse(); res.writeHead(200, {}).end(JSON.stringify({ choices: [{ logprobs: { content: tokens } }] })); return cassette.save('k', { operation: 'x' }, res, [secret]); };
  const tokens = Array.from({ length: 40_000 }, () => ({ token: 'a', top_logprobs: [{ token: 'aa' }] })), started = performance.now();
  await save(tokens);
  assert.ok(performance.now() - started < 5000, `${performance.now() - started} ms`);
  await assert.rejects(save([...tokens, { token: 'x', top_logprobs: [{ token: 'b' }] }]), /repeats a credential/);
});

test('an answer too large for a recording is a clear error', async () => {
  const captured = new CapturedResponse(), part = Buffer.alloc(64 * 1024 ** 2);
  captured.write(part); captured.write(part);
  assert.throws(() => captured.write('x'), /larger than 128 MiB/);
  assert.equal(captured.chunks.length, 0);
});

test('a stream whose frames are too large is refused before it starts', async t => {
  const { chat } = await environment(t, { chatCapacity: 1000, fetchImpl: settingsModel(() => ({ message: { role: 'assistant', content: 'a '.repeat(4096) } })).fetchImpl });
  assert.equal((await chat({ messages: hi, n: 128 })).status, 200);
  const refused = await chat({ messages: hi, n: 128, stream: true });
  assert.equal(refused.status, 502);
  assert.match(refused.body.error.message, /larger than 128 MiB/);
});

test('choices that are too large together are a clear error, plain, streamed and recorded', async t => {
  const token = 'a'.repeat(45 * 1024 ** 2), { fetchImpl } = settingsModel(() => ({ logprobs: { content: [{ token, logprob: -1 }] } })), dir = await temporaryDir(t);
  for (const [routerOptions, stream] of [[{}, false], [{}, true], [{ cassette: { dir, mode: 'record' } }, false]]) {
    const { chat } = await environment(t, { fetchImpl, routerOptions });
    const refused = await chat({ messages: hi, n: 3, logprobs: true, stream });
    assert.equal(refused.status, 502);
    assert.match(refused.body.error.message, /larger than 128 MiB/);
  }
  assert.deepEqual(await readdir(dir), []);
});

test('the size limit counts the whole answer and not only its choices', async t => {
  let token = 'a';
  const { fetchImpl } = settingsModel(() => ({ logprobs: { content: [{ token, logprob: -1 }] } })), dir = await temporaryDir(t), request = { messages: hi, logprobs: true };
  for (const routerOptions of [{}, { cassette: { dir, mode: 'record' } }]) {
    const { chat } = await environment(t, { fetchImpl, routerOptions });
    token = 'a';
    const rest = Buffer.byteLength(JSON.stringify((await chat({ ...request, user: 'small' })).body.choices[0])) - 1;
    token = 'a'.repeat(128 * 1024 ** 2 - rest);
    const refused = await chat(request);
    assert.equal(refused.status, 502);
    assert.match(refused.body.error.message, /larger than 128 MiB/);
  }
  assert.equal((await readdir(dir)).length, 1);
});

test('recording reads every form of stream framing and leaves metadata to the redaction', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gs-openai-framing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secret = ['abcdefgh', '12345678'].join(''), cassette = new OpenAiCassette({ dir, mode: 'record' }), request = { operation: 'responses' };
  const save = (key, body) => { const res = new CapturedResponse(); res.writeHead(200, {}).end(body); return cassette.save(key, request, res, [secret]); };
  const chunk = content => JSON.stringify({ choices: [{ index: 0, delta: { content } }] });
  const parts = [chunk(secret.slice(0, 7)), chunk(secret.slice(7))];
  const severalLines = parts.map(part => `data: ${part.replace(',', ',\ndata: ')}\n\n`).join('');
  for (const body of [severalLines, `\uFEFF${severalLines}`, severalLines.replaceAll('\n', '\r\n'), severalLines.replaceAll('\n', '\r'), `data:${parts[0]}\n\ndata:${parts[1]}\n\n`, `: hello\n\ndata: ${parts[0]}\n\ndata: ${parts[1]}\n\ndata: [DONE]\n\n`,
    `id: 1\r\ndata:   ${parts[0]}\r\n\r\nevent: x\r\ndata: ${parts[1]}\r\n\r\n`, `data: ${parts[0].replace(',', ',\ndata: ')}\n\ndata: ${parts[1]}\n\n`]) {
    await assert.rejects(save('leak', body), /repeats a credential/, JSON.stringify(body));
  }
  assert.deepEqual(await readdir(dir), []);
  await save('schema', JSON.stringify({ text: { format: { schema: { enum: [{ index: { toString: 'abc' } }] } } } }));
  await save('enum', JSON.stringify({ tools: [{ parameters: { enum: [{ token: secret, logprob: 1, bytes: [{ toString: null }] }, { logprobs: [null, 5, { token: 'a', bytes: [{ toString: null }] }] }] } }] }));
  for (const logprobs of [{ content: [{ token: secret.slice(0, 7) }, { token: secret.slice(7) }] }, { content: null, refusal: [{ token: secret }] }, [{ token: secret.slice(0, 7) }, { token: secret.slice(7) }]]) {
    await assert.rejects(save('leak', JSON.stringify({ choices: [{ index: 0, logprobs }] })), /repeats a credential/);
  }
  const listed = { enum: [{ logprobs: [{ token: secret }] }] };
  await save('echo', JSON.stringify({ tools: [{ parameters: listed }], text: { format: { schema: listed } }, output: [{ content: [{ type: 'output_text', text: 'x', logprobs: [] }] }] }));
  await assert.rejects(save('leak', JSON.stringify({ output: [{ content: [{ type: 'output_text', text: 'x', logprobs: [{ token: secret }] }] }] })), /repeats a credential/);
  const halves = [secret.slice(0, 7), secret.slice(7)], events = (...list) => list.map(each => `data: ${JSON.stringify(each)}\n\n`).join('');
  await assert.rejects(save('leak', JSON.stringify({ choices: [{ index: 0, message: { content: halves[0], refusal: halves[1] } }] })), /repeats a credential/);
  await assert.rejects(save('leak', JSON.stringify({ choices: [{ index: 0, message: { refusal: halves[1], content: halves[0] } }] })), /repeats a credential/);
  await assert.rejects(save('leak', events({ choices: [{ index: 0, delta: { content: halves[0] } }] }, { choices: [{ index: 0, delta: { refusal: halves[1] } }] })), /repeats a credential/);
  const said = (type, text) => ({ type: `response.output_text.${type}`, item_id: 'a', output_index: 0, [type === 'delta' ? 'delta' : 'text']: text, logprobs: [{ token: text }] });
  await save('done', events(said('delta', halves[1] + halves[0]), said('done', halves[1] + halves[0]), said('done', halves[1] + halves[0])));
  await assert.rejects(save('leak', events(said('delta', halves[0]), said('delta', halves[1]))), /repeats a credential/);
  const message = (text, id) => ({ id, type: 'message', content: [{ type: 'output_text', text, logprobs: [{ token: text }] }] });
  const messages = [message(secret.slice(0, 7), 'a'), message(secret.slice(7), 'b')];
  await save('items', JSON.stringify({ object: 'list', data: messages }));
  await save('items', JSON.stringify({ output: messages }));
  await save('items', `data: ${JSON.stringify({ type: 'response.completed', response: { output: messages } })}\n\n`);
  await assert.rejects(save('leak', JSON.stringify({ output: [{ ...messages[0], content: [...messages[0].content, ...messages[1].content] }] })), /repeats a credential/);
  for (const make of [text => ({ type: 'function', function: { name: 'f', arguments: text } }), text => ({ type: 'custom', custom: { name: 'c', input: text } })]) {
    const calls = [make(secret.slice(0, 7)), make(secret.slice(7))];
    const stream = indices => calls.map((call, at) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: indices[at], ...call }] } }] })}\n\n`).join('');
    for (const index of [undefined, 0, { toString: null }]) await save('calls', JSON.stringify({ choices: [{ index: 0, message: { tool_calls: calls.map(call => ({ index, ...call })) } }] }));
    await save('calls', stream([0, 1]));
    await assert.rejects(save('leak', stream([0, 0])), /repeats a credential/);
  }
  const splitMessage = [{ type: 'output_text', text: secret.slice(0, 7) }, { type: 'refusal', refusal: secret.slice(7) }];
  const asEvent = data => `data: ${JSON.stringify(data)}\n\n`;
  const asDeltas = second => asEvent({ type: 'response.output_text.delta', output_index: 0, delta: splitMessage[0].text }) + asEvent({ type: 'response.refusal.delta', output_index: second, delta: splitMessage[1].refusal });
  for (const leak of [JSON.stringify({ output: [{ type: 'message', content: splitMessage }] }), JSON.stringify({ data: [{ type: 'message', content: splitMessage }] }), asDeltas(0)]) await assert.rejects(save('leak', leak), /repeats a credential/);
  await save('parts', JSON.stringify({ output: splitMessage.map(part => ({ type: 'message', content: [part] })) }));
  await save('parts', asDeltas(1));
  // A refusal in the middle of a text hides neither.
  const [start, end] = [secret.slice(0, 7), secret.slice(7)], logprobs = (field, token) => ({ logprobs: { [field]: [{ token, logprob: -1 }] } });
  const chatEvents = list => list.map(choice => asEvent({ choices: [{ index: 0, delta: {}, ...choice }] })).join('');
  for (const list of [[{ delta: { content: start } }, { delta: { refusal: 'no' } }, { delta: { content: end } }], [logprobs('content', start), logprobs('refusal', 'no'), logprobs('content', end)]]) {
    await assert.rejects(save('leak', chatEvents(list)), /repeats a credential/);
  }
  await assert.rejects(save('leak', ['output_text', 'refusal', 'output_text'].map((type, at) => asEvent({ type: `response.${type}.delta`, output_index: 0, delta: [start, 'no', end][at] })).join('')), /repeats a credential/);
  await save('metadata', JSON.stringify({ metadata: { token: secret, logprob: 'label' } }));
  assert.deepEqual(JSON.parse((await cassette.load('metadata')).response.body), { metadata: { token: '[redacted]', logprob: 'label' } });
});
