import assert from 'node:assert/strict';
import { sendArmInMemory } from '../../azure-control-plane/src/arm-memory-transport.mjs';
import { createArmRequestHandler } from '../../azure-control-plane/src/server.mjs';
import { withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { ResourceStore } from '../../core/src/resource-store.mjs';
import { stateDifference } from './support/state-difference.mjs';

export { operationPath } from '../../azure-control-plane/src/arm-memory-transport.mjs';

/** Sends requests to an ARM handler of its own. A request that changes a record the grader is not told about fails. */
export function createReplayTransport({ store = new ResourceStore(), trackStorage, ...options } = {}) {
  const handle = withHostAllowlist(createArmRequestHandler({ ...options, store, persist: false })), difference = stateDifference(store, trackStorage);
  return async function checked(method, path, body, headers, observe) {
    const { result, missing, named } = await difference(() => sendArmInMemory(handle, method, path, body, {
      authorization: `Bearer ${process.env.GLOBALSTACK_AZURE_ACCESS_TOKEN ?? 'globalstack-local-token'}`, ...headers, host: '127.0.0.1:4566',
    }));
    assert.deepEqual(missing, [], `${method} ${path} changed records without naming them`);
    observe?.(named);
    return result;
  };
}
