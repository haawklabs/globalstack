import { readFileSync } from 'node:fs';
import { cachedJwks, createTokenCheck } from './jwt.mjs';
import { createStub } from './stub.mjs';

const env = (name, fallback) => { const value = process.env[name] ?? fallback; if (value === undefined || value === '') throw new Error(`${name} is required`); return value; };
const tenantId = env('TENANT_ID');
// ENTRA_JWKS_URI is set only by a platform that mirrors the tenant's signing keys locally.
const jwksUri = process.env.ENTRA_JWKS_URI || `https://login.microsoftonline.com/${tenantId}/discovery/keys`;
// GLOBALSTACK_IDENTITY_ISSUER is injected only by GlobalStack, whose managed-identity tokens use a local issuer.
const checkToken = createTokenCheck({ tenantId, keys: cachedJwks(jwksUri), extraIssuers: process.env.GLOBALSTACK_IDENTITY_ISSUER ? [process.env.GLOBALSTACK_IDENTITY_ISSUER] : [],
  audiences: env('TOKEN_AUDIENCES', 'https://cognitiveservices.azure.com,https://cognitiveservices.azure.com/').split(','),
  allowedOids: (process.env.GATEWAY_PRINCIPAL_IDS ?? '').split(',').filter(Boolean) });
const stub = createStub({
  role: env('STUB_ROLE'), name: process.env.STUB_NAME, checkToken, controlKey: env('STUB_CONTROL_KEY'),
  evalSet: JSON.parse(readFileSync(new URL('../data/eval-set.json', import.meta.url), 'utf8')),
  initial: { mode: process.env.FAULT_MODE, quality: process.env.CANDIDATE_QUALITY, retryAfter: process.env.FAULT_RETRY_AFTER },
  broken: process.env.STUB_BROKEN === 'true',
  log: entry => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry })),
});
stub.server().listen(Number(process.env.PORT ?? 8080), () => console.log(JSON.stringify({ event: 'stub.listening', role: process.env.STUB_ROLE })));
