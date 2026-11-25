import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { createCosmosItemHandler } from '../../../packages/azure-data-plane/src/cosmos-item-router.mjs';

const subscription = '00000000-0000-0000-0000-000000000000';
const tenant = '11111111-1111-4111-8111-111111111111', principal = '22222222-2222-4222-8222-222222222222';
const issuer = 'https://identity.globalstack.test/cosmos';
export const accountId = `/subscriptions/${subscription}/resourceGroups/pilot/providers/Microsoft.DocumentDB/databaseAccounts/auditpilot`;
export async function createAuditRouterFixture(t, itemStore, limits = {}) {
  const pair = await generateKeyPair('RS256');
  const key = { ...await exportJWK(pair.publicKey), kid: 'cosmos-test', alg: 'RS256', use: 'sig' };
  const trusts = [{ issuer, tenantId: tenant, subscriptionIds: [subscription], jwks: { keys: [key] } }];
  const resources = new Map();
  const add = (id, type, properties, name = id.split('/').at(-1)) => resources.set(id.toLowerCase(), { id, type, name, properties });
  add(accountId, 'Microsoft.DocumentDB/databaseAccounts', { disableLocalAuth: true, provisioningState: 'Succeeded' });
  add(`${accountId}/sqlDatabases/research`, 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases', {});
  add(`${accountId}/sqlDatabases/research/containers/audits`, 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers',
    { resource: { partitionKey: { paths: ['/tenantId'], kind: 'Hash' } } });
  const assignmentId = `${accountId}/sqlRoleAssignments/33333333-3333-4333-8333-333333333333`;
  add(assignmentId, 'Microsoft.DocumentDB/databaseAccounts/sqlRoleAssignments', { principalId: principal,
    roleDefinitionId: `${accountId}/sqlRoleDefinitions/00000000-0000-0000-0000-000000000002`,
    scope: `${accountId}/dbs/research/colls/audits` });
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ iss: issuer, tid: tenant, oid: principal, aud: 'https://cosmos.azure.com/',
    iat: now, nbf: now - 1, exp: now + 300 }).setProtectedHeader({ alg: 'RS256', kid: key.kid }).sign(pair.privateKey);
  const server = createServer(createCosmosItemHandler({ resourceStore: { resources }, itemStore, trusts, ...limits }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}/`;
  const request = (method, suffix = '', body, extraHeaders = {}) => new Promise((resolve, reject) => {
    const bytes = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = httpRequest(`${origin}dbs/research/colls/audits/docs${suffix}`, { method,
      headers: { host: 'auditpilot.documents.azure.com', authorization: encodeURIComponent(`type=aad&ver=1.0&sig=${token}`),
        'x-ms-date': new Date().toUTCString(), 'x-ms-version': '2018-12-31',
        'x-ms-documentdb-partitionkey': '["tenant-alpha"]',
        ...(bytes ? { 'content-length': bytes.length } : {}), ...extraHeaders } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
      res.on('end', () => { try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(Buffer.concat(chunks)) }); }
        catch (error) { reject(error); } });
    });
    req.on('error', reject); req.end(bytes);
  });
  return { request, resources, assignmentId, token, origin, accountId };
}
