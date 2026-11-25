import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { exchange, parseEventStream } from './app/http-client.mjs';
import { createTokenCheck } from './app/jwt.mjs';
import { runPaced } from './app/probe.mjs';
import { createStub } from './app/stub.mjs';

const evalSet = JSON.parse(readFileSync(new URL('./data/eval-set.json', import.meta.url), 'utf8'));
const tenantId = '11111111-1111-4111-8111-111111111111', gateway = '22222222-2222-4222-8222-222222222222';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] };
const mint = (claims, kid = 'k1') => {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = `${encode({ alg: 'RS256', kid, typ: 'JWT' })}.${encode({ iss: `https://sts.windows.net/${tenantId}/`, aud: 'https://cognitiveservices.azure.com', oid: gateway, exp: Math.floor(Date.now() / 1000) + 600, ...claims })}`;
  return `Bearer ${head}.${sign('RSA-SHA256', Buffer.from(head), privateKey).toString('base64url')}`;
};
const checkToken = createTokenCheck({ tenantId, audiences: ['https://cognitiveservices.azure.com'], allowedOids: [gateway], keys: async () => jwks });
const controlKey = 'control-key-0123456789';

async function start(options) {
  const stub = createStub({ evalSet, checkToken, controlKey, ...options });
  const server = stub.server();
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { stub, server, base, call: (method, path, body, headers = {}) => exchange(`${base}${path}`, { method, body, headers: { authorization: mint({}), ...headers } }),
    control: body => exchange(`${base}/control`, { method: 'POST', body, headers: { 'x-stub-control-key': controlKey } }),
    state: () => exchange(`${base}/control/state`, { headers: { 'x-stub-control-key': controlKey } }) };
}

describe('token check', () => {
  it('accepts the gateway identity and rejects others', async () => {
    assert.equal((await checkToken(mint({}))).ok, true);
    assert.equal((await checkToken(mint({ aud: 'api://other' }))).reason, 'audience');
    assert.deepEqual(await checkToken(mint({ oid: '33333333-3333-4333-8333-333333333333' })), { ok: false, reason: 'caller', status: 403 });
    assert.equal((await checkToken(mint({ exp: 1 }))).reason, 'expired');
    assert.equal((await checkToken(mint({ iss: 'https://evil.example/' }))).reason, 'issuer');
    assert.equal((await checkToken(mint({}, 'other'))).reason, 'unknown-key');
    assert.equal((await checkToken('Bearer a.b.c')).ok, false);
    assert.equal((await checkToken(undefined)).reason, 'missing-token');
    const forged = mint({}).replace(/\.[^.]+$/, '.AAAA');
    assert.equal((await checkToken(forged)).reason, 'signature');
  });
});

describe('fault stub', () => {
  let ctx;
  before(async () => { ctx = await start({ role: 'fault', name: 'fault-stub' }); });
  after(() => ctx.server.close());

  it('answers deterministically with usage and the deployment header', async () => {
    const body = { messages: [{ role: 'user', content: 'Say hello to the team' }] };
    const first = await ctx.call('POST', '/openai/deployments/chat/chat/completions', body);
    const second = await ctx.call('POST', '/openai/deployments/chat/chat/completions', body);
    assert.equal(first.status, 200);
    assert.equal(first.headers['x-stub-deployment'], 'fault-stub:chat');
    assert.equal(first.body.object, 'chat.completion');
    assert.equal(first.body.choices[0].message.content, second.body.choices[0].message.content);
    assert.notEqual(first.body.id, second.body.id);
    assert.equal(first.body.usage.total_tokens, first.body.usage.prompt_tokens + first.body.usage.completion_tokens);
  });

  it('rejects calls without the gateway token and never needs a key', async () => {
    const anonymous = await exchange(`${ctx.base}/openai/deployments/chat/chat/completions`, { method: 'POST', body: { messages: [] }, headers: { 'api-key': 'k' } });
    assert.equal(anonymous.status, 401);
    const state = await ctx.state();
    assert.equal(state.body.apiKeyHeaderSeen, true);
    assert.equal(state.body.lastAuth.reason, 'missing-token');
  });

  it('returns 503 and 429 with Retry-After on command, then recovers', async () => {
    assert.equal((await exchange(`${ctx.base}/control`, { method: 'POST', body: { mode: '503' } })).status, 401);
    await ctx.control({ mode: '503' });
    const unavailable = await ctx.call('POST', '/openai/deployments/chat/chat/completions', { messages: [{ role: 'user', content: 'x' }] });
    assert.equal(unavailable.status, 503);
    await ctx.control({ mode: '429', retryAfter: 7 });
    const limited = await ctx.call('POST', '/openai/deployments/chat/chat/completions', { messages: [{ role: 'user', content: 'x' }] });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers['retry-after'], '7');
    assert.equal(limited.body.error.code, '429');
    assert.equal((await ctx.control({ mode: 'bogus' })).status, 400);
    await ctx.control({ mode: 'none', reset: true });
    assert.equal((await ctx.call('POST', '/openai/deployments/chat/chat/completions', { messages: [{ role: 'user', content: 'x' }] })).status, 200);
    assert.deepEqual((await ctx.state()).body.calls, { chat: 1 });
  });

  it('streams OpenAI chunk framing with a usage frame when requested', async () => {
    const streamed = await ctx.call('POST', '/openai/deployments/chat/chat/completions', { stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'Count to three' }] });
    assert.match(streamed.headers['content-type'], /text\/event-stream/);
    const { frames, done, malformed } = parseEventStream(streamed.text);
    assert.equal(done, true); assert.equal(malformed, 0);
    assert.ok(frames.every(frame => frame.object === 'chat.completion.chunk'));
    const usage = frames.at(-1);
    assert.deepEqual(usage.choices, []);
    assert.equal(usage.usage.total_tokens, usage.usage.prompt_tokens + usage.usage.completion_tokens);
    const plain = await ctx.call('POST', '/openai/deployments/chat/chat/completions', { stream: true, messages: [{ role: 'user', content: 'Count to three' }] });
    assert.ok(parseEventStream(plain.text).frames.every(frame => !('usage' in frame)));
  });

  it('returns embeddings with the requested dimensions', async () => {
    const response = await ctx.call('POST', '/openai/deployments/embed/embeddings', { input: ['a b', 'c'], dimensions: 768 });
    assert.equal(response.body.data.length, 2);
    assert.equal(response.body.data[0].embedding.length, 768);
    assert.equal(response.body.usage.prompt_tokens, 3);
  });
});

describe('candidate stub', () => {
  let ctx;
  before(async () => { ctx = await start({ role: 'candidate', name: 'candidate' }); });
  after(() => ctx.server.close());
  it('gives fixed wrong eval answers until promoted to good', async () => {
    const item = evalSet.items[0];
    const ask = () => ctx.call('POST', '/openai/deployments/candidate/chat/completions', { messages: [{ role: 'system', content: 's' }, { role: 'user', content: item.prompt }] });
    assert.equal((await ask()).body.choices[0].message.content, item.wrong);
    await ctx.control({ quality: 'good' });
    assert.equal((await ask()).body.choices[0].message.content, item.expected);
  });
  it('fails with 500 on command so cache-store policy can be tested', async () => {
    await ctx.control({ mode: '500' });
    assert.equal((await ctx.call('POST', '/openai/deployments/cache-probe/chat/completions', { messages: [{ role: 'user', content: 'x' }] })).status, 500);
    await ctx.control({ mode: 'none' });
  });
});

describe('inventory stub', () => {
  let ctx;
  before(async () => { ctx = await start({ role: 'inventory' }); });
  after(() => ctx.server.close());
  it('lists, reads and reserves stock', async () => {
    assert.equal((await ctx.call('GET', '/inventory/items')).body.items.length, 5);
    assert.equal((await ctx.call('GET', '/inventory/items/SKU-200')).body.quantity, 12);
    assert.equal((await ctx.call('GET', '/inventory/items/SKU-999')).status, 404);
    const reserved = await ctx.call('POST', '/inventory/reservations', { sku: 'SKU-500', quantity: 2 });
    assert.deepEqual(reserved.body, { reservationId: 'RES-0001', sku: 'SKU-500', quantity: 2, remaining: 1 });
    assert.equal((await ctx.call('POST', '/inventory/reservations', { sku: 'SKU-500', quantity: 2 })).status, 409);
    assert.equal((await ctx.call('POST', '/inventory/reservations', { sku: 'SKU-500', quantity: 0 })).status, 400);
  });
  it('a broken revision fails health', async () => {
    const broken = await start({ role: 'inventory', broken: true });
    try { assert.equal((await exchange(`${broken.base}/healthz`)).status, 500); } finally { broken.server.close(); }
  });
});

describe('paced probe', () => {
  it('starts requests on schedule and keeps result order', async () => {
    const starts = [];
    const results = await runPaced([1, 2, 3, 4], { intervalMs: 30, concurrency: 2, sendOne: async (value, index) => { starts.push(Date.now()); if (index === 2) throw new Error('boom'); return { status: 200, value }; } });
    assert.deepEqual(results.map(item => item.status), [200, 200, 0, 200]);
    assert.ok(starts.at(-1) - starts[0] >= 85);
  });
});

it('the role must be known', () => assert.throws(() => createStub({ role: 'other' }), /Unknown STUB_ROLE/));
