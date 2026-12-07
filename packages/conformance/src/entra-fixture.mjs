import assert from 'node:assert/strict';
import { createHash, createSign, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto';
import { createServer } from 'node:http';
import { SignJWT } from 'jose';
import { createEntraAuthority } from '../../azure-data-plane/src/entra-authority.mjs';
import { graphApplicationPermissions } from '../../azure-data-plane/src/entra-directory.mjs';
import { createGraphHandler } from '../../azure-data-plane/src/entra-graph.mjs';

export const tenant = '72f988bf-86f1-41af-91ab-2d7cd011db47';
export const subscription = '00000000-0000-0000-0000-000000000000';
export const domain = 'contoso.onmicrosoft.com';
export const adminAppId = '11111111-1111-1111-1111-111111111111';
export const adminSecret = 'local-admin-secret';
export const entraIssuer = `https://login.microsoftonline.com/${tenant}/v2.0`;

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

export async function entraFixture(t, options = {}) {
  const authority = await createEntraAuthority({ tenantId: tenant, subscriptionIds: [subscription], tenantDomain: domain,
    localUser: { userPrincipalName: `localdev@${domain}`, displayName: 'Local Developer', password: 'Local-Dev-Passw0rd' },
    clients: [{ appId: adminAppId, clientSecret: adminSecret, displayName: 'admin', graphRoles: options.adminRoles ?? graphApplicationPermissions }],
    ...options.authority });
  t.after(() => authority.dispose());
  const login = await listen(t, createServer(authority.handler()));
  const graph = await listen(t, createServer(createGraphHandler({ authority })));

  async function form(path, fields, headers = {}) {
    const response = await fetch(`${login}${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields) });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }
  const token = (fields, headers) => form(`/${tenant}/oauth2/v2.0/token`, fields, headers);
  async function appToken(clientId, clientSecret, scope = 'https://graph.microsoft.com/.default') {
    const issued = await token({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope });
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    return issued.body.access_token;
  }
  const adminToken = () => appToken(adminAppId, adminSecret);
  async function call(accessToken, method, path, body, headers = {}) {
    const response = await fetch(path.startsWith('http') ? path : `${graph}/v1.0${path}`, { method,
      headers: { ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }
  async function admin(method, path, body) {
    const result = await call(await adminToken(), method, path, body);
    assert.ok(result.status < 300, `${method} ${path}: ${result.status} ${JSON.stringify(result.body)}`);
    return result.body;
  }
  // An application with a service principal and a client secret.
  async function confidentialApp(displayName, extra = {}) {
    const app = await admin('POST', '/applications', { displayName, ...extra });
    const sp = await admin('POST', '/servicePrincipals', { appId: app.appId });
    const { secretText } = await admin('POST', `/applications/${app.id}/addPassword`, { passwordCredential: { displayName: 'test' } });
    return { app, sp, secret: secretText };
  }
  async function graphPrincipal() {
    return (await admin('GET', "/servicePrincipals?$filter=appId eq '00000003-0000-0000-c000-000000000000'")).value[0];
  }
  async function grantGraphRole(spId, value) {
    const graphSp = await graphPrincipal();
    const role = graphSp.appRoles.find(item => item.value === value);
    return admin('POST', `/servicePrincipals/${spId}/appRoleAssignments`, { principalId: spId, resourceId: graphSp.id, appRoleId: role.id });
  }
  return { authority, login, graph, form, token, appToken, adminToken, call, admin, confidentialApp, graphPrincipal, grantGraphRole };
}

export const decode = token => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

// Minimal DER writer for a self-signed RSA X.509 certificate, so tests need no external tooling.
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const length = body.length < 128 ? Buffer.from([body.length]) : (() => {
    const bytes = [];
    for (let value = body.length; value > 0; value >>= 8) bytes.unshift(value & 255);
    return Buffer.from([128 | bytes.length, ...bytes]);
  })();
  return Buffer.concat([Buffer.from([tag]), length, body]);
};
const oid = text => {
  const [a, b, ...rest] = text.split('.').map(Number);
  const bytes = [40 * a + b];
  for (const value of rest) {
    const chunk = [];
    for (let v = value; ; v = Math.floor(v / 128)) { chunk.unshift((v % 128) | (chunk.length ? 128 : 0)); if (v < 128) break; }
    bytes.push(...chunk);
  }
  return der(6, Buffer.from(bytes));
};
const thumbprint = fingerprint => Buffer.from(fingerprint.replaceAll(':', ''), 'hex').toString('base64url');
const utc = date => der(23, Buffer.from(`${date.toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`));
const name = cn => der(48, der(49, der(48, oid('2.5.4.3'), der(12, Buffer.from(cn)))));

export function selfSignedCertificate(commonName = 'entra-test', { notBefore = new Date(Date.now() - 60000), notAfter = new Date(Date.now() + 86400000) } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const algorithm = der(48, oid('1.2.840.113549.1.1.11'), Buffer.from([5, 0]));
  const tbs = der(48, der(160, der(2, Buffer.from([2]))), der(2, Buffer.concat([Buffer.from([1]), randomBytes(8)])), algorithm, name(commonName),
    der(48, utc(notBefore), utc(notAfter)), name(commonName), publicKey.export({ type: 'spki', format: 'der' }));
  const signature = createSign('sha256').update(tbs).sign(privateKey);
  const certificate = der(48, tbs, algorithm, der(3, Buffer.concat([Buffer.from([0]), signature]))), parsed = new X509Certificate(certificate);
  return { der: certificate, base64: certificate.toString('base64'), privateKey,
    x5t: thumbprint(parsed.fingerprint), x5tS256: thumbprint(parsed.fingerprint256) };
}

export function certificateAssertion(certificate, clientId, audience, { header = { x5t: certificate.x5t }, expiresIn = '10m' } = {}) {
  return new SignJWT({ jti: randomBytes(12).toString('hex') }).setProtectedHeader({ alg: 'RS256', typ: 'JWT', ...header })
    .setIssuer(clientId).setSubject(clientId).setAudience(audience).setIssuedAt().setNotBefore('0s').setExpirationTime(expiresIn).sign(certificate.privateKey);
}
