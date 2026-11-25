import { createWorkloadClaimsVerifier } from './workload-token-auth.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const lower = value => String(value ?? '').toLowerCase();
const optionalIds = values => values === undefined || Array.isArray(values) && values.length <= 100
  && values.every(value => typeof value === 'string' && uuid.test(value));

export function stripClientPrincipalHeaders(headers) {
  for (const name of Object.keys(headers)) {
    if (/^x-ms-(client-principal|token-)/i.test(name)) delete headers[name];
  }
}

// App Service Authentication (authsettingsV2) with the Entra provider in
// bearer-token mode. Login redirects and other providers are not emulated.
export function createFunctionAppAuthorizer({ store, trusts = [] }) {
  return async ({ resourceId, req }) => {
    const configuration = store.resources.get(`${lower(resourceId)}/config/authsettingsv2`);
    const p = configuration?.properties;
    stripClientPrincipalHeaders(req.headers);
    if (p?.platform?.enabled !== true) return null;
    const aad = p.identityProviders?.azureActiveDirectory;
    const validation = aad?.validation ?? {};
    const policy = validation.defaultAuthorizationPolicy ?? {};
    const action = p.globalValidation?.unauthenticatedClientAction ?? 'RedirectToLoginPage';
    const issuer = /^https:\/\/(?:login\.microsoftonline\.com\/([a-f0-9-]{36})\/v2\.0|sts\.windows\.net\/([a-f0-9-]{36}))\/?$/i
      .exec(aad?.registration?.openIdIssuer ?? '');
    const clientId = aad?.registration?.clientId;
    if (aad?.enabled === false || !aad || !uuid.test(clientId ?? '') || !issuer
      || !optionalIds(policy.allowedApplications) || !optionalIds(policy.allowedPrincipals?.identities)
      || (policy.allowedPrincipals?.groups?.length ?? 0) > 0
      || Object.entries(p.identityProviders ?? {}).some(([name, provider]) => name !== 'azureActiveDirectory' && provider?.enabled === true)
      || p.globalValidation?.requireAuthentication === true && !['Return401', 'Return403'].includes(action)) {
      return { status: 501, code: 'FunctionAppAuthenticationNotImplemented' };
    }
    const tenantId = issuer[1] ?? issuer[2];
    const path = new URL(req.url, 'http://localhost').pathname;
    if ((p.globalValidation?.excludedPaths ?? []).some(item => typeof item === 'string' && lower(item) === lower(path))) return null;
    const audiences = [...new Set([...(Array.isArray(validation.allowedAudiences) ? validation.allowedAudiences : []), clientId, `api://${clientId}`])];
    const host = String(req.headers.host ?? '').split(':')[0];
    const challenge = `Bearer realm="${host}" authorization_uri="https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/authorize" resource_id="${clientId}"`;
    if (!req.headers.authorization) {
      return p.globalValidation?.requireAuthentication === true
        ? { status: action === 'Return403' ? 403 : 401, code: 'Unauthorized', challenge } : null;
    }
    const subscription = /^\/subscriptions\/([^/]+)\//i.exec(resourceId ?? '')?.[1];
    const verify = createWorkloadClaimsVerifier({ trusts, audiences });
    const identity = await verify({ authorization: req.headers.authorization, subscription, tenantId });
    if (!identity || identity.configurationIssuer !== aad.registration.openIdIssuer) return { status: 401, code: 'Unauthorized', challenge };
    if (policy.allowedApplications && !policy.allowedApplications.map(lower).includes(lower(identity.client))
      || policy.allowedPrincipals?.identities && !policy.allowedPrincipals.identities.map(lower).includes(identity.principal)) {
      return { status: 403, code: 'Forbidden' };
    }
    const claims = [{ typ: 'http://schemas.microsoft.com/identity/claims/objectidentifier', val: identity.principal },
      { typ: 'http://schemas.microsoft.com/identity/claims/tenantid', val: identity.tenant },
      ...(identity.client ? [{ typ: 'azp', val: identity.client }] : [])];
    req.headers['x-ms-client-principal-id'] = identity.principal;
    req.headers['x-ms-client-principal-name'] = identity.principal;
    req.headers['x-ms-client-principal-idp'] = 'aad';
    req.headers['x-ms-client-principal'] = Buffer.from(JSON.stringify({ auth_typ: 'aad', claims,
      name_typ: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name', role_typ: 'http://schemas.microsoft.com/ws/2008/06/identity/claims/role' })).toString('base64');
    return null;
  };
}
