import assert from 'node:assert/strict';
import test from 'node:test';
import { createArmServer } from '../../azure-control-plane/src/server.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { createCognitiveServicesRouter, createCognitiveServicesRouterServer } from '../../azure-data-plane/src/cognitive-services-router.mjs';
import { schemaErrors, strictSchemaProblem } from '../../azure-data-plane/src/openai-responses.mjs';

// Smallest value that satisfies a schema, standing in for constrained decoding.
function sample(schema) {
  if (schema.enum) return schema.enum[0];
  const type = [].concat(schema.type ?? 'string')[0];
  if (type === 'object') return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, child]) => [key, sample(child)]));
  if (type === 'array') return [];
  return { integer: 1, number: 1, boolean: true, null: null }[type] ?? 'x';
}

// Fake local model server. `script` can override replies per call; by default it ignores tools and follows response_format.
function fakeModels() {
  const calls = [], script = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body); calls.push({ path: new URL(url).pathname, body });
    const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
    let reply;
    if (url.endsWith('/v1/embeddings')) reply = { data: body.input.map(() => ({ embedding: Array.from({ length: 768 }, (_, i) => (i % 5) + 1) })), usage: { prompt_tokens: 2, total_tokens: 2 } };
    else if (body.model === 'llama-guard3:1b') reply = { choices: [{ message: { content: 'safe' } }] };
    else {
      const next = script.shift()?.(body);
      const message = next ?? { role: 'assistant', content: body.response_format?.json_schema ? `${JSON.stringify(sample(body.response_format.json_schema.schema))}\n\t\t`
        : body.response_format?.type === 'json_object' ? '{"ok":true}' : `Echo: ${body.messages.at(-1).content}` };
      reply = { id: 'chatcmpl-1', object: 'chat.completion', model: body.model, choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage };
    }
    return new Response(JSON.stringify(reply), { status: 200 });
  };
  return { calls, script, fetchImpl };
}

async function environment(t, { fetchImpl, modelsUrl = 'http://models.local' } = {}) {
  const subscription = '00000000-0000-0000-0000-000000000000', store = new ResourceStore();
  store.putResourceGroup(subscription, 'g', { location: 'swedencentral' });
  const models = fakeModels();
  const router = createCognitiveServicesRouter({ store, modelsUrl, fetchImpl: fetchImpl ?? models.fetchImpl, timeoutMs: 600000 });
  const arm = createArmServer({ store, onResourcePut: ({ resource }) => {
    if (resource?.type === 'Microsoft.CognitiveServices/accounts') router.registerAccount({ resourceId: resource.id, kind: resource.kind, subdomain: resource.properties.customSubDomainName });
  } });
  const data = createCognitiveServicesRouterServer(router);
  for (const server of [arm, data]) await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => { for (const server of [arm, data]) { server.closeAllConnections(); await new Promise(done => server.close(done)); } });
  const armBase = `http://127.0.0.1:${arm.address().port}`, dataBase = `http://127.0.0.1:${data.address().port}`;
  const accounts = `/subscriptions/${subscription}/resourceGroups/g/providers/Microsoft.CognitiveServices/accounts`;
  const armCall = async (method, path, body) => (await fetch(`${armBase}${path}?api-version=2024-10-01`, { method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer globalstack-local-token' }, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
  await armCall('PUT', `${accounts}/aoai`, { location: 'swedencentral', kind: 'OpenAI', sku: { name: 'S0' }, properties: { customSubDomainName: 'aoai' } });
  await armCall('PUT', `${accounts}/aoai/deployments/embed`, { sku: { name: 'GlobalStandard', capacity: 10 }, properties: { model: { format: 'OpenAI', name: 'text-embedding-3-small', version: '1' } } });
  await armCall('PUT', `${accounts}/aoai/deployments/chat`, { sku: { name: 'GlobalStandard', capacity: 100 }, properties: { model: { format: 'OpenAI', name: 'gpt-4.1-mini', version: '2025-04-14' } } });
  const key = (await armCall('POST', `${accounts}/aoai/listKeys`)).key1;
  const call = async (method, path, body, headers = { 'api-key': key }) => {
    const response = await fetch(`${dataBase}${path}`, { method, headers: { 'x-forwarded-host': 'aoai.openai.azure.com', 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    const text = await response.text();
    const json = response.headers.get('content-type')?.startsWith('application/json');
    return { status: response.status, body: json ? JSON.parse(text) : text, local: response.headers.get('x-globalstack-local-model') };
  };
  const responses = body => call('POST', '/openai/v1/responses', { model: 'chat', ...body });
  return { call, responses, key, models };
}

const lookupCustomer = { type: 'function', name: 'lookup_customer', description: 'Find a customer by id', strict: true,
  parameters: { type: 'object', properties: { customer_id: { type: 'string' }, region: { type: 'string', enum: ['eu', 'us'] } }, required: ['customer_id', 'region'], additionalProperties: false } };
const classification = { type: 'json_schema', name: 'classification', strict: true,
  schema: { type: 'object', properties: { sentiment: { type: 'string', enum: ['positive', 'negative', 'mixed'] }, churn_risk: { type: 'number' }, topics: { type: 'array', items: { type: 'string' } } },
    required: ['sentiment', 'churn_risk', 'topics'], additionalProperties: false } };

test('responses return the Azure response object and can be fetched and deleted', async t => {
  const { call, responses, models } = await environment(t);
  const created = await responses({ input: 'Hello', instructions: 'Be brief.', metadata: { ticket: 't-1' }, temperature: 0 });
  assert.equal(created.status, 200); assert.equal(created.local, 'qwen2.5:7b-instruct');
  const response = created.body;
  assert.match(response.id, /^resp_[0-9a-f]{48}$/);
  assert.equal(response.object, 'response'); assert.equal(response.status, 'completed'); assert.equal(response.model, 'gpt-4.1-mini-2025-04-14');
  assert.equal(response.store, true); assert.equal(response.previous_response_id, null); assert.deepEqual(response.text, { format: { type: 'text' } });
  assert.equal(response.tool_choice, 'auto'); assert.deepEqual(response.tools, []); assert.deepEqual(response.metadata, { ticket: 't-1' });
  assert.deepEqual(response.usage, { input_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 18 });
  const [message] = response.output;
  assert.equal(message.type, 'message'); assert.equal(message.role, 'assistant'); assert.match(message.id, /^msg_/);
  assert.deepEqual(message.content, [{ type: 'output_text', annotations: [], logprobs: [], text: 'Echo: Hello' }]);
  assert.deepEqual(models.calls[0].body.messages, [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hello' }]);
  assert.equal(models.calls[0].body.model, 'qwen2.5:7b-instruct'); assert.equal(models.calls[0].body.temperature, 0);
  assert.deepEqual((await call('GET', `/openai/v1/responses/${response.id}`)).body, response);
  const items = await call('GET', `/openai/v1/responses/${response.id}/input_items`);
  assert.equal(items.body.object, 'list'); assert.equal(items.body.data[0].content[0].text, 'Hello');
  assert.deepEqual((await call('DELETE', `/openai/v1/responses/${response.id}`)).body, { id: response.id, object: 'response.deleted', deleted: true });
  const gone = await call('GET', `/openai/v1/responses/${response.id}`);
  assert.equal(gone.status, 404); assert.equal(gone.body.error.message, `Response with id '${response.id}' not found.`);
  const versioned = await call('POST', '/openai/responses?api-version=2025-04-01-preview', { model: 'chat', input: 'Hi' });
  assert.equal(versioned.status, 200);
  assert.equal((await call('GET', `/openai/responses/${versioned.body.id}?api-version=2025-04-01-preview`)).body.id, versioned.body.id);
  assert.equal((await call('POST', '/openai/responses', { model: 'chat', input: 'Hi' })).status, 404);
});

test('a forced tool_choice always yields a schema-valid function_call and the output round trip continues', async t => {
  const { responses, models } = await environment(t);
  const first = await responses({ input: 'Who is customer C-1?', tools: [lookupCustomer], tool_choice: { type: 'function', name: 'lookup_customer' } });
  assert.equal(first.status, 200);
  const [call] = first.body.output;
  assert.equal(call.type, 'function_call'); assert.equal(call.name, 'lookup_customer'); assert.equal(call.status, 'completed');
  assert.match(call.id, /^fc_/); assert.match(call.call_id, /^call_/);
  assert.deepEqual(schemaErrors(lookupCustomer.parameters, JSON.parse(call.arguments)), []);
  assert.deepEqual(first.body.tool_choice, { type: 'function', name: 'lookup_customer' });
  assert.deepEqual(first.body.tools, [{ type: 'function', description: 'Find a customer by id', name: 'lookup_customer', parameters: lookupCustomer.parameters, strict: true }]);
  assert.deepEqual(models.calls[0].body.response_format.json_schema.schema, lookupCustomer.parameters);

  const missingOutput = await responses({ previous_response_id: first.body.id, input: 'continue' });
  assert.equal(missingOutput.status, 400); assert.equal(missingOutput.body.error.message, `No tool output found for function call ${call.call_id}.`);
  const unknownCall = await responses({ previous_response_id: first.body.id, input: [{ type: 'function_call_output', call_id: 'call_nope', output: '{}' }] });
  assert.equal(unknownCall.status, 400); assert.equal(unknownCall.body.error.message, 'No tool call found for function call output with call_id call_nope.');

  const second = await responses({ previous_response_id: first.body.id, tools: [lookupCustomer],
    input: [{ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify({ name: 'Ada', tier: 'gold' }) }] });
  assert.equal(second.status, 200); assert.equal(second.body.previous_response_id, first.body.id); assert.equal(second.body.output[0].type, 'message');
  const sent = models.calls.at(-1).body.messages;
  assert.deepEqual(sent.slice(-2), [
    { role: 'assistant', content: '', tool_calls: [{ id: call.call_id, type: 'function', function: { name: 'lookup_customer', arguments: call.arguments } }] },
    { role: 'tool', tool_call_id: call.call_id, content: '{"name":"Ada","tier":"gold"}' },
  ]);
});

test('auto and required tool choices use model tool calls and repair invalid arguments', async t => {
  const { responses, models } = await environment(t);
  const toolCall = args => () => ({ role: 'assistant', content: '', tool_calls: [{ id: 'x', type: 'function', function: { name: 'lookup_customer', arguments: args } }] });
  models.script.push(toolCall('{"customer_id":"C-7","region":"eu"}'));
  const valid = await responses({ input: 'look up C-7', tools: [lookupCustomer] });
  assert.equal(valid.body.output[0].arguments, '{"customer_id":"C-7","region":"eu"}');
  assert.equal(models.calls.at(-1).body.tools[0].function.name, 'lookup_customer');
  models.script.push(toolCall('{"customer_id":7}'));
  const repaired = await responses({ input: 'look up C-7', tools: [lookupCustomer], tool_choice: 'auto' });
  assert.deepEqual(JSON.parse(repaired.body.output[0].arguments), { customer_id: 'x', region: 'eu' });
  const other = { type: 'function', name: 'get_order', parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false } };
  const required = await responses({ input: 'hmm', tools: [lookupCustomer, other], tool_choice: 'required' });
  assert.equal(required.body.output[0].type, 'function_call'); assert.equal(required.body.output[0].name, 'lookup_customer');
  const none = await responses({ input: 'hi', tools: [lookupCustomer], tool_choice: 'none' });
  assert.equal(none.body.output[0].type, 'message'); assert.equal(models.calls.at(-1).body.tools, undefined);
});

test('strict json_schema output parses against the schema, retrying a non-conforming reply', async t => {
  const { responses, models } = await environment(t);
  models.script.push(() => ({ role: 'assistant', content: '{"sentiment":"angry"}' }));
  const result = await responses({ input: 'Classify: shipping was slow but support was great.', text: { format: classification } });
  assert.equal(result.status, 200);
  const text = result.body.output[0].content[0].text;
  assert.deepEqual(schemaErrors(classification.schema, JSON.parse(text)), []);
  assert.deepEqual(result.body.text.format, { ...classification, description: null });
  assert.equal(models.calls.length, 2); assert.equal(models.calls[1].body.response_format.type, 'json_schema');
  const jsonObject = await responses({ input: 'Return json', text: { format: { type: 'json_object' } } });
  assert.deepEqual(JSON.parse(jsonObject.body.output[0].content[0].text), { ok: true });
  const noJsonWord = await responses({ input: 'Return an object', text: { format: { type: 'json_object' } } });
  assert.equal(noJsonWord.status, 400); assert.match(noJsonWord.body.error.message, /must contain the word 'json'/);
});

test('previous_response_id rebuilds context and store:false responses cannot be fetched or chained', async t => {
  const { call, responses, models } = await environment(t);
  const first = await responses({ input: 'My name is Ada.', instructions: 'first instructions' });
  const second = await responses({ input: 'What is my name?', previous_response_id: first.body.id });
  assert.equal(second.status, 200);
  assert.deepEqual(models.calls.at(-1).body.messages, [
    { role: 'user', content: 'My name is Ada.' }, { role: 'assistant', content: 'Echo: My name is Ada.' }, { role: 'user', content: 'What is my name?' }]);
  const unstored = await responses({ input: 'secret', store: false });
  assert.equal(unstored.body.store, false);
  assert.equal((await call('GET', `/openai/v1/responses/${unstored.body.id}`)).status, 404);
  const chained = await responses({ input: 'again', previous_response_id: unstored.body.id });
  assert.equal(chained.status, 400);
  assert.deepEqual(chained.body.error, { message: `Previous response with id '${unstored.body.id}' not found.`, type: 'invalid_request_error', param: 'previous_response_id', code: 'previous_response_not_found' });
});

test('responses error contracts', async t => {
  const { call, responses } = await environment(t);
  const unknownPrevious = await responses({ input: 'x', previous_response_id: 'resp_missing' });
  assert.deepEqual([unknownPrevious.status, unknownPrevious.body.error.code], [400, 'previous_response_not_found']);
  const loose = { ...lookupCustomer, parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } };
  const invalidTool = await responses({ input: 'x', tools: [loose] });
  assert.equal(invalidTool.status, 400);
  assert.deepEqual(invalidTool.body.error, { message: "Invalid schema for function 'lookup_customer': In context=(), 'additionalProperties' is required to be supplied and to be false.",
    type: 'invalid_request_error', param: 'tools[0].parameters', code: 'invalid_function_parameters' });
  const notObject = await responses({ input: 'x', tools: [{ type: 'function', name: 'f', parameters: { type: 'string' } }] });
  assert.equal(notObject.body.error.code, 'invalid_function_parameters');
  const unknownType = await responses({ input: 'x', tools: [{ type: 'function', name: 'broken_tool', strict: true,
    parameters: { type: 'object', properties: { a: { type: 'nonsense' } }, required: ['a'], additionalProperties: false } }] });
  assert.deepEqual([unknownType.status, unknownType.body.error.code, unknownType.body.error.param], [400, 'invalid_function_parameters', 'tools[0].parameters']);
  const nonStrict = await responses({ input: 'x', tools: [{ ...loose, strict: undefined }] });
  assert.equal(nonStrict.status, 200); assert.equal(nonStrict.body.tools[0].strict, false);
  const missing = await responses({ model: 'nope', input: 'x' });
  assert.deepEqual([missing.status, missing.body.error.code], [404, 'DeploymentNotFound']);
  const malformed = await call('POST', '/openai/v1/responses', '{"model":');
  assert.equal(malformed.status, 400); assert.match(malformed.body.error.message, /^We could not parse the JSON body of your request/);
  const noModel = await call('POST', '/openai/v1/responses', { input: 'x' });
  assert.deepEqual(noModel.body.error, { message: "Missing required parameter: 'model'.", type: 'invalid_request_error', param: 'model', code: 'missing_required_parameter' });
  assert.equal((await responses({})).body.error.param, 'input');
  const badChoice = await responses({ input: 'x', tools: [lookupCustomer], tool_choice: { type: 'function', name: 'other' } });
  assert.deepEqual([badChoice.status, badChoice.body.error.param], [400, 'tool_choice']);
  assert.equal((await responses({ input: 'x', max_output_tokens: 5 })).body.error.code, 'integer_below_min_value');
  const strictFormat = await responses({ input: 'x', text: { format: { ...classification, schema: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false } } } });
  assert.deepEqual([strictFormat.body.error.code, strictFormat.body.error.param], ['invalid_json_schema', 'text.format.schema']);
  assert.equal((await responses({ model: 'embed', input: 'x' })).body.error.code, 'OperationNotSupported');
  assert.equal((await call('POST', '/openai/v1/responses', { model: 'chat', input: 'x' }, { 'api-key': 'wrong' })).status, 401);
});

test('responses settings a local model cannot apply are refused, and unknown parameters too', async t => {
  const { call, responses, models } = await environment(t);
  const refused = { top_logprobs: 3, include: ['message.output_text.logprobs'], background: true, reasoning: { effort: 'high' }, truncation: 'auto', max_tool_calls: 2,
    prompt: { id: 'pmpt_1' }, conversation: 'conv_1', context_management: [{ type: 'compaction' }] };
  for (const [name, value] of Object.entries(refused)) {
    const { status, body } = await responses({ input: 'x', [name]: value });
    assert.deepEqual([status, body.error?.code, body.error?.param], [400, 'GlobalStackLocalModelLimit', name]);
  }
  const promptOnly = await responses({ prompt: { id: 'pmpt_1' } });
  assert.deepEqual([promptOnly.status, promptOnly.body.error.code, promptOnly.body.error.param], [400, 'GlobalStackLocalModelLimit', 'prompt']);
  for (const body of [{}, { prompt: null }]) assert.equal((await responses(body)).body.error.param, 'input');
  assert.equal((await responses({ input: 'x', text: { verbosity: 'high' } })).body.error.code, 'GlobalStackLocalModelLimit');
  assert.equal((await responses({ input: 'x', parallel_tool_calls: 'no' })).body.error.code, 'invalid_type');
  const unknown = await responses({ input: 'x', bogus: 1 });
  assert.equal((await responses({ input: 'x', '': 1 })).status, 400);
  for (const body of ['{"model":"chat","input":"x","max_tool_calls":1e400}', '{"model":"chat","input":"x","max_tool_calls":{"toString":null,"valueOf":null}}']) {
    const refused = await call('POST', '/openai/v1/responses', body);
    assert.deepEqual([refused.status, refused.body.error?.code], [400, 'GlobalStackLocalModelLimit'], body);
  }
  const odd = { toString: null };
  for (const body of [{ input: 'x', max_output_tokens: odd }, { input: 'x', text: { format: { type: odd } } }, { input: 'x', tools: [{ type: odd }] }, { input: [{ role: odd, content: 'x' }] }, { input: [{ type: odd }] }, { input: 'x', previous_response_id: odd },
    { input: 'x', text: { format: { type: 'json_schema', name: 'a', schema: { type: odd } } } }]) assert.equal((await responses(body)).status, 400, JSON.stringify(body));
  assert.deepEqual([unknown.status, unknown.body.error.message], [400, 'Unrecognized request argument supplied: bogus']);
  assert.equal(models.calls.length, 0);
  for (const body of [Object.fromEntries(Object.keys(refused).map(name => [name, null])),
    { top_logprobs: 0, include: [], background: false, reasoning: { effort: null, summary: null }, truncation: 'disabled', text: { verbosity: 'medium' } },
    { user: 'u', metadata: { a: 'b' }, service_tier: 'auto', safety_identifier: 's', prompt_cache_key: 'p', store: false, user_security_context: { application_name: 'a' }, prompt_cache_retention: '24h' },
    { stream: true, stream_options: { include_obfuscation: true } }]) {
    assert.equal((await responses({ input: 'x', ...body })).status, 200, JSON.stringify(body));
  }
});

test('the v1 surface serves chat and embeddings by deployment name and accepts the key as a bearer token', async t => {
  const { call, key } = await environment(t);
  const chat = await call('POST', '/openai/v1/chat/completions', { model: 'chat', messages: [{ role: 'user', content: 'hi' }] }, { authorization: `Bearer ${key}` });
  assert.equal(chat.status, 200); assert.equal(chat.body.model, 'gpt-4.1-mini-2025-04-14');
  assert.equal((await call('POST', '/openai/v1/chat/completions', { model: 'chat', messages: [{ role: 'user', content: 'hi' }] }, { authorization: 'Bearer wrong' })).status, 401);
  const embeddings = await call('POST', '/openai/v1/embeddings', { model: 'embed', input: 'hello', dimensions: 768 });
  assert.equal(embeddings.status, 200); assert.equal(embeddings.body.data[0].embedding.length, 768);
  assert.equal((await call('POST', '/openai/v1/embeddings', { model: 'embed', input: 'hello', dimensions: 256 })).body.data[0].embedding.length, 256);
  assert.equal((await call('POST', '/openai/v1/embeddings', { model: 'embed', input: 'hello', dimensions: 1536 })).body.error.code, 'GlobalStackLocalModelLimit');
  assert.equal((await call('POST', '/openai/v1/embeddings', { model: 'embed', input: 'hello', dimensions: 3072 })).body.error.message,
    "Invalid value for 'dimensions' = 3072. Must be less than or equal to 1536.");
  assert.equal((await call('POST', '/openai/v1/embeddings', { model: 'nope', input: 'hello' })).body.error.code, 'DeploymentNotFound');
});

test('streamed responses emit the Responses event sequence', async t => {
  const { responses } = await environment(t);
  const streamed = await responses({ input: 'Hello', stream: true });
  assert.equal(streamed.status, 200);
  const events = streamed.body.trim().split('\n\n').map(block => JSON.parse(block.split('\n')[1].slice(6)));
  assert.deepEqual(events.map(event => event.type), ['response.created', 'response.in_progress', 'response.output_item.added', 'response.content_part.added',
    'response.output_text.delta', 'response.output_text.done', 'response.content_part.done', 'response.output_item.done', 'response.completed']);
  assert.equal(events[4].delta, 'Echo: Hello'); assert.equal(events.at(-1).response.status, 'completed');
  assert.deepEqual(events.map(event => event.sequence_number), events.map((_, index) => index));
});

test('schema helpers validate values and report strict-mode problems', () => {
  assert.deepEqual(schemaErrors(lookupCustomer.parameters, { customer_id: 'a', region: 'eu' }), []);
  assert.equal(schemaErrors(lookupCustomer.parameters, { customer_id: 'a', region: 'mars', extra: 1 }).length, 2);
  assert.deepEqual(schemaErrors({ $defs: { id: { type: 'integer' } }, type: 'object', properties: { id: { $ref: '#/$defs/id' } } }, { id: 1.5 }), ['$.id must be integer']);
  assert.equal(strictSchemaProblem({ type: 'object', properties: { a: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] } }, required: ['a'], additionalProperties: false }),
    "In context=('properties', 'a'), 'additionalProperties' is required to be supplied and to be false.");
  let deep = { type: 'object', properties: {} };
  for (let depth = 0; depth < 20000; depth += 1) deep = { type: 'array', items: deep };
  assert.match(strictSchemaProblem(deep), /^In context=\('items', 'items', .*'additionalProperties' is required/);
  assert.match(strictSchemaProblem({ type: 'object', properties: { a: {}, b: {} }, required: ['a'], additionalProperties: false }), /Missing 'b'\.$/);
});

// Opt-in: set GLOBALSTACK_LOCAL_MODELS_URL to a running Ollama (for example http://<gs-model-pull IP>:11434).
test('the real local models honour forced tool calls, strict schemas and pinned embedding dimensions', { skip: !process.env.GLOBALSTACK_LOCAL_MODELS_URL, timeout: 900000 }, async t => {
  const { responses, call } = await environment(t, { fetchImpl: fetch, modelsUrl: process.env.GLOBALSTACK_LOCAL_MODELS_URL });
  const tool = await responses({ input: 'Customer C-1001 in the EU asks about a refund.', tools: [lookupCustomer], tool_choice: { type: 'function', name: 'lookup_customer' }, temperature: 0 });
  assert.equal(tool.status, 200, JSON.stringify(tool.body));
  const [fn] = tool.body.output;
  assert.equal(fn.type, 'function_call'); assert.deepEqual(schemaErrors(lookupCustomer.parameters, JSON.parse(fn.arguments)), []);
  const followUp = await responses({ previous_response_id: tool.body.id, input: [{ type: 'function_call_output', call_id: fn.call_id, output: '{"name":"Ada","tier":"gold"}' }], max_output_tokens: 64, temperature: 0 });
  assert.equal(followUp.status, 200, JSON.stringify(followUp.body)); assert.equal(followUp.body.output[0].type, 'message');
  const structured = await responses({ input: 'Classify: the product is great but delivery took three weeks.', text: { format: classification }, temperature: 0 });
  assert.equal(structured.status, 200, JSON.stringify(structured.body));
  assert.deepEqual(schemaErrors(classification.schema, JSON.parse(structured.body.output[0].content[0].text)), []);
  const embeddings = await call('POST', '/openai/v1/embeddings', { model: 'embed', input: ['refund request'], dimensions: 768 });
  assert.equal(embeddings.status, 200); assert.equal(embeddings.body.data[0].embedding.length, 768);
});

test('a model server that returns no answer is an error for Responses', async t => {
  for (const choices of [[], { 0: { message: { content: 'hi' } } }, [{ message: [] }], [{ message: 'oops' }], [{ message: { content: 5 } }], [{ message: { content: 'x', tool_calls: {} } }]]) {
    const { responses } = await environment(t, { fetchImpl: async (url, options) => Response.json({
      choices: JSON.parse(options.body).model === 'llama-guard3:1b' ? [{ message: { content: 'safe' } }] : choices }) });
    const failed = await responses({ input: 'x' });
    assert.deepEqual([failed.status, failed.body.error?.code], [502, 'GlobalStackLocalModelError'], JSON.stringify(choices));
  }
});

test('a refusal of the local model is a refusal part, whatever format or tool the request asks for', async t => {
  const { responses, call, models } = await environment(t);
  const refusal = 'I cannot help with that.', refuse = () => ({ role: 'assistant', content: null, refusal });
  const plainTokens = (models.script.push(() => ({ role: 'assistant', content: refusal })), await responses({ input: 'x' })).body.usage.output_tokens;
  assert.ok(plainTokens > 0);
  const force = { tools: [lookupCustomer], tool_choice: { type: 'function', name: 'lookup_customer' } };
  const second = { ...lookupCustomer, name: 'second' };
  for (const [name, body] of Object.entries({ text: {}, object: { input: 'json', text: { format: { type: 'json_object' } } }, schema: { text: { format: classification } },
    auto: { tools: [lookupCustomer] }, autoSchema: { tools: [lookupCustomer], text: { format: classification } }, forced: force, required: { tools: [lookupCustomer, second], tool_choice: 'required' } })) {
    const before = models.calls.length;
    models.script.push(refuse);
    const answer = await responses({ input: 'x', ...body });
    assert.equal(answer.status, 200, name); assert.equal(answer.body.status, 'completed', name);
    assert.equal(models.calls.length, before + 1, `${name} is not asked again`);
    assert.equal(answer.body.output.length, 1, name);
    assert.deepEqual(answer.body.output[0].content, [{ type: 'refusal', refusal }], name);
    assert.equal(answer.body.usage.output_tokens, plainTokens, name);
  }
  // The model first answers with text and then refuses to choose a function.
  models.script.push(() => ({ role: 'assistant', content: 'Hm.' }), refuse);
  const choosing = await responses({ input: 'x', tools: [lookupCustomer, second], tool_choice: 'required' });
  assert.deepEqual(choosing.body.output[0].content, [{ type: 'refusal', refusal }]);
  models.script.push(() => ({ role: 'assistant', content: 'Partly.', refusal }));
  const both = await responses({ input: 'x' });
  assert.deepEqual(both.body.output[0].content.map(part => part.text ?? part.refusal), ['Partly.', refusal]);
  models.script.push(() => ({ role: 'assistant', content: 'Fine.', refusal: '' }));
  assert.deepEqual((await responses({ input: 'x' })).body.output[0].content.map(part => part.type), ['output_text']);

  assert.deepEqual((await call('GET', `/openai/v1/responses/${choosing.body.id}`)).body, choosing.body);
  await responses({ previous_response_id: choosing.body.id, input: 'Why?' });
  const turns = [{ role: 'user', content: 'x' }, { role: 'assistant', content: refusal }, { role: 'user', content: 'Why?' }];
  assert.deepEqual(models.calls.at(-1).body.messages, turns);
  await responses({ input: [{ role: 'user', content: 'x' }, choosing.body.output[0], { role: 'user', content: 'Why?' }] });
  assert.deepEqual(models.calls.at(-1).body.messages, turns);
});

test('after a refusal valid tool calls are kept, malformed ones are left out and the model is not asked again', async t => {
  const { responses, models } = await environment(t);
  const tools = [lookupCustomer, { ...lookupCustomer, name: 'second' }], good = '{"customer_id":"C-7","region":"eu"}';
  const reply = (refusal, ...args) => () => ({ role: 'assistant', content: null, refusal, tool_calls: args.map(text => ({ id: 'x', type: 'function', function: { name: 'lookup_customer', arguments: text } })) });
  const shape = item => item.type === 'message' ? item.content.map(part => part.refusal).join() : item.arguments;
  for (const tool_choice of ['auto', 'required']) {
    for (const [args, parallel_tool_calls, expected] of [[[good], true, ['No', good]], [['{bad'], true, ['No']], [['{bad', good, '{"region":1}', good], true, ['No', good, good]], [['{bad', good, good], false, ['No', good]]]) {
      const before = models.calls.length;
      models.script.push(reply('No', ...args));
      const { status, body } = await responses({ input: 'x', tools, tool_choice, parallel_tool_calls });
      assert.equal(status, 200); assert.equal(body.status, 'completed');
      assert.deepEqual(body.output.map(shape), expected, `${tool_choice} ${args}`);
      assert.equal(models.calls.length, before + 1);
    }
  }
  // The repair of the first malformed call is refused, so the second one is not repaired.
  for (const parallel_tool_calls of [true, false]) {
    const before = models.calls.length;
    models.script.push(reply(null, '{bad', '{bad', good), () => ({ role: 'assistant', content: null, refusal: 'No' }));
    assert.deepEqual((await responses({ input: 'x', tools, parallel_tool_calls })).body.output.map(shape), ['No', good]);
    assert.equal(models.calls.length, before + 2);
  }

  models.script.push(reply('No', good));
  const refused = (await responses({ input: 'x', tools })).body, call_id = refused.output[1].call_id;
  assert.equal((await responses({ previous_response_id: refused.id, input: [{ type: 'function_call_output', call_id, output: 'ok' }] })).status, 200);
  const sent = models.calls.at(-1).body.messages.slice(1);
  assert.deepEqual(sent.map(message => [message.role, message.content, message.tool_calls?.length]), [['assistant', 'No', undefined], ['assistant', '', 1], ['tool', 'ok', undefined]]);
});

test('a streamed refusal has the refusal events in place of the text events', async t => {
  const { responses, models } = await environment(t);
  models.script.push(() => ({ role: 'assistant', content: null, refusal: 'No.' }));
  const { body } = await responses({ input: 'x', stream: true });
  const events = body.trim().split('\n\n').map(frame => JSON.parse(frame.split('\ndata: ')[1]));
  assert.deepEqual(events.map(event => event.type), ['response.created', 'response.in_progress', 'response.output_item.added', 'response.content_part.added',
    'response.refusal.delta', 'response.refusal.done', 'response.content_part.done', 'response.output_item.done', 'response.completed']);
  const [added, delta, done, partDone] = events.slice(3, 7), item_id = events[2].item.id;
  assert.deepEqual(added.part, { type: 'refusal', refusal: '' });
  assert.deepEqual(delta, { type: 'response.refusal.delta', sequence_number: 4, item_id, output_index: 0, content_index: 0, delta: 'No.' });
  assert.deepEqual(done, { type: 'response.refusal.done', sequence_number: 5, item_id, output_index: 0, content_index: 0, refusal: 'No.' });
  assert.deepEqual(partDone.part, { type: 'refusal', refusal: 'No.' });
  assert.deepEqual(events.at(-1).response.output[0].content, [partDone.part]);
});

test('embeddings come back as numbers or base64, whichever the model server sends', async t => {
  const numbers = [3, -4, 0, 12], bytes = Buffer.alloc(16);
  numbers.forEach((value, index) => bytes.writeFloatLE(value, index * 4));
  let sent;
  const { call } = await environment(t, { fetchImpl: async () => new Response(JSON.stringify({ data: [{ embedding: sent }] })) });
  const embed = body => call('POST', '/openai/v1/embeddings', { model: 'embed', input: 'x', dimensions: 4, ...body });
  const expected = numbers.map(value => value / 13), packed = Buffer.alloc(16);
  expected.forEach((value, index) => packed.writeFloatLE(value, index * 4));
  for (sent of [numbers, bytes.toString('base64')]) {
    for (const body of [{}, { encoding_format: 'float' }]) assert.deepEqual((await embed(body)).body.data[0].embedding, expected);
    assert.equal((await embed({ encoding_format: 'base64' })).body.data[0].embedding, packed.toString('base64'));
  }
  for (const encoding_format of ['hex', 'BASE64', '', 1, null, {}]) {
    const { status, body } = await embed({ encoding_format });
    assert.deepEqual([status, body.error.param, body.error.code], [400, 'encoding_format', 'invalid_value'], String(encoding_format));
  }
  // Not base64, not float32, missing or wrong padding, a URL-safe letter, infinity and NaN, then the same for numbers.
  for (sent of ['', 'AAAAAAA=', 'AACAPw==garbage', 'AACAPw', 'AACAPw=', 'AACA_w==', ' AACAPw==', 'AACAfw==', 'AADAfw==', [], [1, null], [1, 'x'], null, { 0: 1 }]) {
    const { status, body } = await embed({});
    assert.deepEqual([status, body.error?.code], [502, 'GlobalStackLocalModelError'], JSON.stringify(sent));
  }
});
