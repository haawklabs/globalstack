import { createRemoteJWKSet } from 'jose';
import { createTokenVerifier } from './auth.mjs';
import { createApp } from './server.mjs';
import { createModelClient } from '../lib/clients.mjs';
import { credential, databasePool, endpoint, env, numberSetting } from '../lib/runtime.mjs';
import { startTelemetry } from '../lib/telemetry.mjs';

const tracer = await startTelemetry({ serviceName: 'insights-copilot', clientId: process.env.AZURE_CLIENT_ID });
const identity = credential();
const config = { revision: process.env.APP_REVISION ?? 'unknown', rowCap: numberSetting('COPILOT_ROW_CAP', 200), statementTimeoutMs: numberSetting('COPILOT_STATEMENT_TIMEOUT_MS', 3000),
  poolMax: numberSetting('COPILOT_POOL_MAX', 3), chatDeployment: env('OPENAI_CHAT_DEPLOYMENT') };
const pool = await databasePool(identity, { max: config.poolMax, statementTimeoutMs: 30000 });
const model = createModelClient({ endpoint: endpoint(identity, 'OPENAI', 'https://cognitiveservices.azure.com/.default', numberSetting('MODEL_TIMEOUT_MS', 60000)),
  chatDeployment: config.chatDeployment, embeddingDeployment: env('OPENAI_EMBEDDING_DEPLOYMENT'), retry: { attempts: 3, baseDelayMs: 2000, maxDelayMs: 20000 } });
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
const server = createApp({ verify, pool, model, tracer, config });
server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0', () => console.log(JSON.stringify({ event: 'started', port: server.address().port, revision: config.revision })));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => pool.end().finally(() => process.exit(0))));
