import { tokenFor } from '../services/clients.mjs';
import { createTokenVerifier } from '../services/auth.mjs';
import { jsonExchange } from '../services/http.mjs';
import { env, HttpError } from '../services/kit.mjs';

// Approval app: accepts the signed-in approver's token (audience: this app's registration) and calls the
// Orders service on the approver's behalf. The OBO exchange authenticates the app with a federated credential
// (its managed identity token as client assertion), so no client secret exists. Without a configured app
// registration every call fails with obo-not-configured.
export function approvalSetup() {
  const clientId = (process.env.APPROVAL_APP_CLIENT_ID ?? '').trim();
  const tenant = env('ENTRA_TENANT_ID');
  if (!clientId) return { verify: async () => { throw new HttpError(503, { error: 'obo-not-configured', message: 'APPROVAL_APP_CLIENT_ID and its federated credential are not configured' }); },
    routes: [['POST', /^\/api\/approvals\/.+$/, async () => ({})]] };
  const verify = createTokenVerifier({ tenant, audience: clientId });
  const authority = process.env.ENTRA_AUTHORITY_HOST ?? 'https://login.microsoftonline.com';
  const ordersAudience = env('ORDERS_AUDIENCE');
  const onBehalfOf = async userToken => {
    const assertion = await tokenFor('api://AzureADTokenExchange/.default');
    const form = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', client_id: clientId, requested_token_use: 'on_behalf_of',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: assertion, assertion: userToken, scope: `${ordersAudience}/.default` });
    const response = await jsonExchange({ service: 'entra', url: `${authority}/${tenant}/oauth2/v2.0/token`, method: 'POST', body: form.toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, timeoutMs: 15000 });
    if (response.status !== 200 || !response.body?.access_token) throw new HttpError(502, { error: 'obo-failed', status: response.status, code: response.body?.error ?? null });
    return response.body.access_token;
  };
  const routes = [
    ['POST', /^\/api\/approvals\/(?<id>P-T[0-9]{3}-O[0-9]{4})$/, async ({ req, params, body, caller, correlationId }) => {
      const userToken = req.headers.authorization.slice(7);
      if (!caller.delegated) throw new HttpError(403, { error: 'user-token-required' });
      const token = await onBehalfOf(userToken);
      const response = await jsonExchange({ service: 'orders', url: new URL(`/api/approvals/${params.id}`, env('ORDERS_URL')).href, host: process.env.ORDERS_HOST, method: 'POST',
        body: { decision: body?.decision }, timeoutMs: 30000, headers: { authorization: `Bearer ${token}`, 'x-correlation-id': correlationId } });
      return { status: response.status, body: { ...response.body, obo: true, signedIn: caller.oid } };
    }],
  ];
  return { verify, routes };
}
