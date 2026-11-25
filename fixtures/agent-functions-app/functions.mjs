import { app } from '@azure/functions';
import * as df from 'durable-functions';

df.app.orchestration('approvalOrchestrator', function* (context) {
  const input = context.df.getInput();
  const proposal = yield context.df.callActivity('recordStep', { ticket: input.ticket, step: 'propose' });
  const decision = yield context.df.waitForExternalEvent('Approval');
  const result = yield context.df.callActivity('recordStep', { ticket: input.ticket, step: decision.approved ? 'act' : 'deny' });
  return { proposal, decision, result };
});

df.app.activity('recordStep', { handler: input => `${input.ticket}:${input.step}` });

app.http('startApproval', {
  route: 'tickets/{ticket}/approval', methods: ['POST'], authLevel: 'function', extraInputs: [df.input.durableClient()],
  handler: async (request, context) => {
    const client = df.getClient(context);
    const instanceId = await client.startNew('approvalOrchestrator', { input: { ticket: request.params.ticket } });
    return { status: 202, jsonBody: { instanceId } };
  },
});

app.http('approvalDecision', {
  route: 'approvals/{instanceId}', methods: ['GET', 'POST'], authLevel: 'function', extraInputs: [df.input.durableClient()],
  handler: async (request, context) => {
    const client = df.getClient(context);
    if (request.method === 'POST') {
      await client.raiseEvent(request.params.instanceId, 'Approval', await request.json());
      return { status: 202 };
    }
    const status = await client.getStatus(request.params.instanceId);
    return { jsonBody: { runtimeStatus: status?.runtimeStatus, output: status?.output } };
  },
});

app.generic('lookupCustomer', {
  trigger: { type: 'mcpToolTrigger', name: 'context', toolName: 'lookup_customer', description: 'Look up a customer by ID.',
    toolProperties: JSON.stringify([{ propertyName: 'customerId', propertyType: 'string', description: 'Customer ID.', isRequired: true }]) },
  handler: async (_, context) => JSON.stringify({ customerId: context.triggerMetadata?.mcptoolargs?.customerId ?? null, tier: 'gold' }),
});
