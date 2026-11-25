import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeJwt, generateKeyPair, jwtVerify } from 'jose';
import { createPilotTokenProvider } from './pilot-token-provider.mjs';

test('long pilot runs renew the same signed identity without broadening roles or token lifetime', async () => {
  const keys = await generateKeyPair('RS256'); let clock = 1000000;
  const claims = { iss: 'https://synthetic.example/', aud: 'pilot', oid: 'same-principal', roles: ['Documents.Read'] };
  const get = createPilotTokenProvider({ claims, privateKey: keys.privateKey, kid: 'pilot', now: () => clock });
  const first = await get(); assert.equal(await get(), first);
  clock += 575000;
  const [next, same] = await Promise.all([get(), get()]);
  assert.notEqual(next, first); assert.equal(same, next);
  for (const token of [first, next]) {
    const value = decodeJwt(token);
    assert.equal(value.exp - value.iat, 600);
    for (const key of Object.keys(claims)) assert.deepEqual(value[key], claims[key]);
    await jwtVerify(token, keys.publicKey, { issuer: claims.iss, audience: claims.aud,
      currentDate: new Date(value.iat * 1000), algorithms: ['RS256'] });
  }
});
