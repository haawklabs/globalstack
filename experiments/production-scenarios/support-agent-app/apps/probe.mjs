import { request } from 'node:https';

// Test-caller probe, run as an Azure Container Apps job execution under a workload or caller identity.
// Request paths are absolute URLs, because the support services live on several hosts. It sends the
// requested API calls with that identity's token and writes status and body (never the token) to Blob.
const env = name => { const value = process.env[name]; if (!value) throw new Error(`${name} is required`); return value; };
const requests = JSON.parse(Buffer.from(env('PROBE_REQUESTS'), 'base64').toString('utf8'));
const send = (method, path, { body, headers = {}, token }) => new Promise((resolve, reject) => {
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const url = new URL(path);
  const req = request(url, { method, timeout: 300000, headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...headers } }, res => {
    const chunks = []; res.on('data', chunk => chunks.push(chunk));
    res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let parsed; try { parsed = JSON.parse(text); } catch { parsed = { raw: text.slice(0, 500) }; }
      resolve({ status: res.statusCode, headers: { 'x-correlation-id': res.headers['x-correlation-id'], 'retry-after': res.headers['retry-after'] }, body: parsed }); });
  });
  req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', reject); req.end(payload);
});
// Managed identity endpoints take a resource rather than a scope. The endpoint is called directly so its
// error body is visible when a resource is refused.
const identityToken = async resource => {
  const url = new URL(env('IDENTITY_ENDPOINT'));
  url.searchParams.set('resource', resource); url.searchParams.set('api-version', '2019-08-01'); url.searchParams.set('client_id', env('AZURE_CLIENT_ID'));
  const response = await fetch(url, { headers: { 'x-identity-header': env('IDENTITY_HEADER') } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.access_token) throw new Error(`${response.status} ${JSON.stringify(body).slice(0, 400)}`);
  return body.access_token;
};
let token;
// PROBE_TOKEN_RESOURCE requests a token for another resource (the wrong-audience case).
for (const resource of process.env.PROBE_TOKEN_RESOURCE ? [process.env.PROBE_TOKEN_RESOURCE] : [env('API_AUDIENCE'), `api://${env('API_AUDIENCE')}`]) {
  try { token = await identityToken(resource); break; } catch (error) { console.error(JSON.stringify({ event: 'probe.token-failed', resource, message: error.message })); }
}
if (!token) throw new Error('No caller token could be obtained for the API');
const results = [];
for (const item of requests) {
  try { results.push(await send(item.method, item.path, { body: item.body, headers: item.headers, token })); }
  catch (error) { results.push({ status: 0, error: error.message }); }
}
const storageToken = await identityToken('https://storage.azure.com/');
const blob = new URL(`${env('RESULT_CONTAINER_URL').replace(/\/$/, '')}/${env('RESULT_NAME')}.json`);
const payload = Buffer.from(JSON.stringify({ results }));
await new Promise((resolve, reject) => {
  const req = request(blob, { method: 'PUT', headers: { authorization: `Bearer ${storageToken}`, 'x-ms-version': '2023-11-03', 'x-ms-blob-type': 'BlockBlob',
    'content-type': 'application/json', 'content-length': payload.length } }, res => { res.resume(); res.on('end', () => res.statusCode === 201 ? resolve() : reject(new Error(`result upload ${res.statusCode}`))); });
  req.on('error', reject); req.end(payload);
});
console.log(JSON.stringify({ event: 'probe.completed', count: results.length, statuses: results.map(item => item.status) }));
