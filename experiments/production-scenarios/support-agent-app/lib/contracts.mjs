// Registered Responses API error contracts. Values follow the Azure OpenAI v1 API and are confirmed against
// the Azure capture at freeze; the GlobalStack emulator must return the same status and code.
export const responsesErrorContracts = Object.freeze({
  unknownPreviousResponse: { status: 400, code: 'previous_response_not_found' },
  invalidToolSchema: { status: 400, code: 'invalid_function_parameters' },
  missingDeployment: { status: 404, code: 'DeploymentNotFound' },
});

// Registered operating policy referenced by the checks.
export const policy = Object.freeze({
  safetyOutage: 'fail-closed',
  approvalExpiredState: { proposal: 'expired', refunds: 0, outcome: 'approval-expired' },
  parkedOutcomes: ['model-unavailable', 'safety-unavailable', 'audit-unavailable', 'orders-unavailable', 'tools-unavailable'],
  responsesRetention: 'store=true during the ticket; stored responses are deleted when the reply is released',
});
