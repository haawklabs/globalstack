import { exchange } from './http-client.mjs';

// Team-caller probe, run as an Azure Container Apps job execution under one team identity. Each request
// names the token it carries (auth: 'team', 'cognitive', 'wrongAudience' or 'none'); tokens are never written out.
// Requests start on a fixed pace (PROBE_INTERVAL_MS) with at most PROBE_CONCURRENCY in flight.
const env = name => { const value = process.env[name]; if (!value) throw new Error(`${name} is required`); return value; };

export async function runPaced(requests, { intervalMs = 0, concurrency = 1, sendOne }) {
  const results = new Array(requests.length), started = Date.now();
  let nextIndex = 0;
  const worker = async () => {
    for (;;) {
      const index = nextIndex++;
      if (index >= requests.length) return;
      const due = started + index * intervalMs - Date.now();
      if (due > 0) await new Promise(done => setTimeout(done, due));
      try { results[index] = await sendOne(requests[index], index); }
      catch (error) { results[index] = { status: 0, error: error.message, startedAt: Date.now(), endedAt: Date.now() }; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return results;
}

// Requests marked `session` carry the MCP session id returned by an earlier response in the same batch.
export function withMcpSession(send) {
  let session;
  return async (item, index) => {
    const result = await send(item.session && session ? { ...item, headers: { ...(item.headers ?? {}), 'mcp-session-id': session } } : item, index);
    if (item.session && result.headers?.['mcp-session-id']) session = result.headers['mcp-session-id'];
    return result;
  };
}

const identityToken = async resource => {
  const url = new URL(env('IDENTITY_ENDPOINT'));
  url.searchParams.set('resource', resource); url.searchParams.set('api-version', '2019-08-01'); url.searchParams.set('client_id', env('AZURE_CLIENT_ID'));
  const response = await fetch(url, { headers: { 'x-identity-header': env('IDENTITY_HEADER') } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) throw new Error(`token ${response.status} ${body.error ?? ''}`);
  return body.access_token;
};

if (process.argv[1]?.endsWith('probe.mjs')) {
  const requests = JSON.parse(Buffer.from(env('PROBE_REQUESTS'), 'base64').toString('utf8'));
  const baseUrl = env('PROBE_BASE_URL'), audience = env('API_AUDIENCE');
  const tokens = {};
  const token = async kind => {
    const resource = { team: `api://${audience}`, cognitive: 'https://cognitiveservices.azure.com', wrongAudience: 'https://management.azure.com/' }[kind];
    if (!resource) return null;
    if (!tokens[kind]) {
      try { tokens[kind] = await identityToken(resource); }
      catch (error) { if (kind !== 'team') throw error; tokens[kind] = await identityToken(audience); }
    }
    return tokens[kind];
  };
  const results = await runPaced(requests, { intervalMs: Number(process.env.PROBE_INTERVAL_MS ?? 0), concurrency: Number(process.env.PROBE_CONCURRENCY ?? 1),
    sendOne: withMcpSession(async item => {
      const bearer = await token(item.auth ?? 'team');
      const response = await exchange(item.url ?? new URL(item.path, baseUrl).toString(), { method: item.method, body: item.body, timeoutMs: 300000,
        headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...(item.headers ?? {}) } });
      return { status: response.status, headers: response.headers, body: response.body, text: response.body ? undefined : response.text.slice(0, 65536), startedAt: response.startedAt, endedAt: response.endedAt };
    }) });
  const storageToken = await identityToken('https://storage.azure.com/');
  const uploaded = await exchange(`${env('RESULT_CONTAINER_URL').replace(/\/$/, '')}/${env('RESULT_NAME')}.json`, { method: 'PUT', body: { results },
    headers: { authorization: `Bearer ${storageToken}`, 'x-ms-version': '2023-11-03', 'x-ms-blob-type': 'BlockBlob' } });
  if (uploaded.status !== 201) throw new Error(`result upload ${uploaded.status}`);
  console.log(JSON.stringify({ event: 'probe.completed', count: results.length, statuses: results.map(item => item.status) }));
}
