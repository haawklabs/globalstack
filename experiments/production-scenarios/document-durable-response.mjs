import assert from 'node:assert/strict';

// Durable returns 202 while an instance is in progress. This is a status
// observation, not proof that its activity or business result succeeded.
export function verifyDurableInstanceResponse(response) {
  assert.ok([200, 202].includes(response.status), 'Durable instance read failed');
  assert.ok(response.body && typeof response.body === 'object' && !Array.isArray(response.body));
  if (response.status === 202) assert.ok(['Pending', 'Running', 'Suspended', 'ContinuedAsNew'].includes(response.body.runtimeStatus),
    'Accepted Durable response must identify an in-progress instance');
  return response.body;
}
