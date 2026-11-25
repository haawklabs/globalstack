import assert from 'node:assert/strict';

export function transientWorkerObservation(error) {
  return ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.code ?? error.cause?.code)
    || error.name === 'AbortError' && error.cause?.name === 'TimeoutError';
}

// Retry transport observations during bounded worker replacement. Every returned
// response is actual. Authentication, TLS and semantic failures are preserved.
export async function readBoundedWorkerDiagnostic({ read, deadline, now = Date.now,
  sleep = ms => new Promise(done => setTimeout(done, ms)), observe = () => {} }) {
  for (;;) {
    assert.ok(now() < deadline, 'Worker diagnostic deadline exhausted');
    try {
      const response = await read();
      assert.ok(now() < deadline, 'Worker diagnostic response exceeded deadline');
      return response;
    } catch (error) {
      if (!transientWorkerObservation(error)) throw error;
      assert.ok(now() < deadline, 'Worker diagnostic deadline exhausted');
      observe({ phase: 'worker-diagnostic-transport-retry', at: now(), code: error.code ?? error.cause?.code ?? error.name });
      await sleep(Math.min(500, deadline - now()));
    }
  }
}
