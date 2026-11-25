import { app } from '@azure/functions';
import { runTool } from '../lib/tool-runner.mjs';
import { mcpToolProperties, toolNames, toolRegistry } from '../lib/tools.mjs';
import { log } from '../lib/redact.mjs';
import { serviceClient } from '../services/clients.mjs';
import { env } from '../services/kit.mjs';
import { createSql, repositories } from '../services/sql.mjs';
import { startTelemetry } from '../services/telemetry.mjs';

// MCP server on Azure Functions (mcpToolTrigger), behind Easy Auth with the registered audience. Every call is
// bound to the ticket's customer from SQL; arguments are validated again here before anything executes.
await startTelemetry('support-mcp');
let shared;
const deps = () => shared ??= { repo: repositories(createSql()), orders: serviceClient({ name: 'orders', base: env('ORDERS_URL'), audience: env('API_AUDIENCE') }) };
for (const name of toolNames) {
  app.mcpTool(name, {
    toolName: name, description: toolRegistry[name].description, toolProperties: mcpToolProperties(name),
    handler: async (input, context) => {
      const args = input?.arguments ?? context.triggerMetadata?.mcptoolargs ?? {};
      const result = await runTool(name, args, deps());
      log('mcp.tool', { tool: name, ticketId: args.ticketId ?? null, refused: result.refused, reason: result.reason ?? null, error: result.error ?? null });
      return JSON.stringify(result);
    },
  });
}

app.http('health', { route: 'health', methods: ['GET'], authLevel: 'anonymous', handler: async () => ({ jsonBody: { worker: 'ready', revision: process.env.APP_REVISION ?? 'unknown' } }) });
