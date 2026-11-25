import { startTelemetry } from '../services/telemetry.mjs';
import { createTokenVerifier } from '../services/auth.mjs';
import { env, serve } from '../services/kit.mjs';

// One image, several Container Apps: ROLE selects the agent, Orders service, approval app or operator API.
const role = env('ROLE');
await startTelemetry(`support-${role}`);
const revision = process.env.APP_REVISION ?? process.env.CONTAINER_APP_REVISION ?? 'unknown';
const apiVerify = () => createTokenVerifier({ tenant: env('ENTRA_TENANT_ID'), audience: env('API_AUDIENCE') });
if (role === 'agent') {
  const { agentRoutes } = await import('./agent.mjs');
  serve({ name: 'agent', routes: agentRoutes(), verify: apiVerify(), revision });
} else if (role === 'orders') {
  const { ordersRoutes } = await import('./orders.mjs');
  serve({ name: 'orders', routes: ordersRoutes(), verify: apiVerify(), revision });
} else if (role === 'approval') {
  const { approvalSetup } = await import('./approval.mjs');
  const { verify, routes } = approvalSetup();
  serve({ name: 'approval', routes, verify, revision, health: async () => ({ oboConfigured: Boolean(process.env.APPROVAL_APP_CLIENT_ID) }) });
} else if (role === 'ops') {
  const { opsRoutes } = await import('./ops.mjs');
  const { routes, health } = opsRoutes();
  serve({ name: 'ops', routes, verify: apiVerify(), revision, health });
} else {
  throw new Error(`Unknown ROLE ${role}`);
}
