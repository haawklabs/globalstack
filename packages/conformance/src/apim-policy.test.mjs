import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { compilePolicy, createPolicyRuntime, PolicyError } from '../../azure-data-plane/src/apim-policy.mjs';

const tenant = 'https://login.microsoftonline.com/tenant/v2.0';
const policy = `<policies><inbound><base />
  <validate-jwt header-name="Authorization" failed-validation-httpcode="401" failed-validation-error-message="Unauthorized. Access token is missing or invalid." require-scheme="Bearer">
    <openid-config url="https://login.microsoftonline.com/tenant/v2.0/.well-known/openid-configuration" />
    <audiences><audience>api-app</audience></audiences><issuers><issuer>${tenant}</issuer></issuers>
    <required-claims><claim name="roles" match="any"><value>Documents.Read</value></claim></required-claims>
  </validate-jwt>
  <rate-limit-by-key calls="2" renewal-period="60" counter-key="@(context.Request.Headers.GetValueOrDefault(&quot;Authorization&quot;,&quot;anonymous&quot;))" />
  <validate-content max-size="100" size-exceeded-action="prevent" />
  <set-header name="x-forwarded-by" exists-action="override"><value>apim</value></set-header>
</inbound><backend><base /></backend><outbound><base /></outbound><on-error><base /></on-error></policies>`;

async function runtime(clock) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const sign = (claims, audience = 'api-app') => new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(tenant).setAudience(audience).setIssuedAt().setExpirationTime('10m').sign(privateKey);
  return { run: createPolicyRuntime({ now: () => clock.value, resolveKeys: async () => ({ keys }) }), sign };
}
const request = (authorization, contentLength = 0) => ({ headers: authorization ? { authorization } : {}, ip: '10.0.0.1', contentLength });

test('validate-jwt checks scheme, signature, audience, issuer and required claims', async () => {
  const clock = { value: 0 }, { run, sign } = await runtime(clock);
  const inbound = compilePolicy(policy).inbound;
  const denied = { status: 401, body: { statusCode: 401, message: 'Unauthorized. Access token is missing or invalid.' }, headers: {} };
  assert.deepEqual((await run(inbound, request())).response, denied);
  assert.deepEqual((await run(inbound, request(`Basic ${await sign({ roles: ['Documents.Read'] })}`))).response, denied);
  assert.deepEqual((await run(inbound, request(`Bearer ${await sign({ roles: ['Documents.Read'] }, 'other-app')}`))).response, denied);
  assert.deepEqual((await run(inbound, request(`Bearer ${await sign({ roles: ['Documents.Upload'] })}`))).response, denied);
  const ok = await run(inbound, request(`Bearer ${await sign({ roles: ['Documents.Read'], sub: 's1' })}`));
  assert.equal(ok.response, undefined); assert.equal(ok.headers['x-forwarded-by'], 'apim');
});

test('rate-limit-by-key counts per key and reports Retry-After', async () => {
  const clock = { value: 0 }, { run, sign } = await runtime(clock);
  const inbound = compilePolicy(policy).inbound;
  const alice = `Bearer ${await sign({ roles: ['Documents.Read'], sub: 'a' })}`, bob = `Bearer ${await sign({ roles: ['Documents.Read'], sub: 'b' })}`;
  assert.equal((await run(inbound, request(alice))).response, undefined);
  assert.equal((await run(inbound, request(alice))).response, undefined);
  clock.value = 15000;
  const limited = (await run(inbound, request(alice))).response;
  assert.equal(limited.status, 429); assert.equal(limited.headers['retry-after'], '45');
  assert.equal(limited.body.message, 'Rate limit is exceeded. Try again in 45 seconds.');
  assert.equal((await run(inbound, request(bob))).response, undefined);
  clock.value = 61000;
  assert.equal((await run(inbound, request(alice))).response, undefined);
});

test('validate-content rejects oversized bodies', async () => {
  const clock = { value: 0 }, { run, sign } = await runtime(clock);
  const result = await run(compilePolicy(policy).inbound, request(`Bearer ${await sign({ roles: ['Documents.Read'] })}`, 101));
  assert.equal(result.response.status, 413);
});

test('unsupported policies and expressions are rejected when saved', () => {
  for (const xml of ['<policies><inbound><cache-lookup /></inbound></policies>', 'not xml <', '<root />',
    '<policies><inbound><rate-limit-by-key calls="1" renewal-period="1" counter-key="@(context.Request.Body.As&lt;string&gt;())" /></inbound></policies>',
    '<policies><outbound><set-header name="x" /></outbound></policies>']) {
    assert.throws(() => compilePolicy(xml), PolicyError, xml);
  }
});
