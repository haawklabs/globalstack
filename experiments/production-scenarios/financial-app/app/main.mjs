import { ManagedIdentityCredential } from '@azure/identity';
import { createRemoteJWKSet } from 'jose';
import { createTokenVerifier } from './auth.mjs';
import { createFilingStore } from './blob-store.mjs';
import { createApp } from './server.mjs';
import { createOpenAIClient, createSafetyClient, createSearchClient } from '../rag/clients.mjs';
import { indexDefinition } from '../rag/chunking.mjs';
import { createCosmosAuditClient } from '../cosmos-audit-client.mjs';

// Every dependency is reached with the app's managed identity; no keys are configured.
const env = name => { const value = process.env[name]; if (!value) throw new Error(`${name} is required`); return value; };
const credential = new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID });
const bearer = scope => async () => ({ authorization: `Bearer ${(await credential.getToken(scope)).token}` });
// `*_HOST` is set only when the endpoint is a local address that routes by Azure host name.
const endpoint = (prefix, scope, extra = {}) => ({ url: env(`${prefix}_ENDPOINT`), host: process.env[`${prefix}_HOST`], headers: bearer(scope), timeoutMs: Number(process.env.DEPENDENCY_TIMEOUT_MS ?? 60000), ...extra });
const cognitive = 'https://cognitiveservices.azure.com/.default';
const retry = { attempts: Number(process.env.MODEL_RETRY_ATTEMPTS ?? 3), baseDelayMs: 500, maxDelayMs: 4000 };

const services = {
  openai: createOpenAIClient({ endpoint: endpoint('OPENAI', cognitive, { timeoutMs: Number(process.env.MODEL_TIMEOUT_MS ?? 60000) }), embeddingDeployment: env('OPENAI_EMBEDDING_DEPLOYMENT'),
    chatDeployment: env('OPENAI_CHAT_DEPLOYMENT'), retry, caps: { maxTokens: Number(process.env.MODEL_MAX_TOKENS ?? 200), maxConcurrent: Number(process.env.MODEL_MAX_CONCURRENT ?? 4) } }),
  safety: createSafetyClient({ endpoint: endpoint('CONTENT_SAFETY', cognitive), retry,
    blocklist: process.env.CONTENT_SAFETY_BLOCKLIST ? { name: process.env.CONTENT_SAFETY_BLOCKLIST, items: JSON.parse(process.env.CONTENT_SAFETY_BLOCKLIST_ITEMS ?? '[]') } : null }),
  search: createSearchClient({ endpoint: endpoint('SEARCH', 'https://search.azure.com/.default'), indexName: env('SEARCH_INDEX') }),
  filings: createFilingStore({ endpoint: endpoint('BLOB', 'https://storage.azure.com/.default'), container: env('BLOB_CONTAINER') }),
  auditFor: tenant => createCosmosAuditClient({ account: env('COSMOS_ACCOUNT'), database: env('COSMOS_DATABASE'), container: env('COSMOS_CONTAINER'),
    origin: env('COSMOS_ENDPOINT'), authorizedTenant: tenant, credential }),
};
// ENTRA_JWKS_URI is set only by a platform that mirrors the tenant's public signing keys on a local port.
let keys;
if (process.env.ENTRA_JWKS_URI) {
  const url = new URL(process.env.ENTRA_JWKS_URI);
  if (url.protocol !== 'https:' || url.hostname !== 'login.microsoftonline.com' || url.pathname !== `/${env('ENTRA_TENANT_ID')}/discovery/v2.0/keys` || url.search || url.username) {
    throw new Error('ENTRA_JWKS_URI must keep the tenant-specific Microsoft origin');
  }
  keys = createRemoteJWKSet(url, { timeoutDuration: 5000, cooldownDuration: 30000, cacheMaxAge: 10 * 60000 });
}
const verify = createTokenVerifier({ tenant: env('ENTRA_TENANT_ID'), audience: env('API_AUDIENCE'), principals: JSON.parse(env('PRINCIPAL_MAP')), keys });
// Startup setup must not stop the app: if a dependency refuses it, requests still fail closed and the
// setup is retried until it succeeds.
const setup = async () => {
  try {
    if (process.env.SEARCH_CREATE_INDEX === 'true') await services.search.ensureIndex(indexDefinition(env('SEARCH_INDEX')));
    await services.safety.ensureBlocklist();
    console.log(JSON.stringify({ event: 'setup.completed' }));
  } catch (error) {
    console.log(JSON.stringify({ event: 'setup.failed', service: error.service ?? null, status: error.status ?? null }));
    setTimeout(setup, 30000).unref();
  }
};
await setup();
const server = createApp({ verify, services, revision: process.env.APP_REVISION ?? process.env.CONTAINER_APP_REVISION ?? 'unknown',
  maxSessionMs: Number(process.env.WS_MAX_SESSION_SECONDS ?? 120) * 1000 });
server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0', () => console.log(JSON.stringify({ event: 'started', port: server.address().port })));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
