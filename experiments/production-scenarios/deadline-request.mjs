import assert from 'node:assert/strict';

// Token refresh can block. Recalculate the HTTP allowance after it completes so
// a late refresh cannot start workload requests inside the cleanup reserve.
export function createDeadlineRequest({ deadline, getToken, send, now = Date.now }) {
  assert.ok(Number.isFinite(deadline));
  return async (path, options = {}) => {
    assert.ok(now() < deadline, 'Workload request reached cleanup deadline');
    const token = await getToken();
    const remaining = deadline - now();
    assert.ok(remaining > 0, 'Token refresh reached cleanup deadline');
    const response = await send(path, { ...options,
      timeoutMs: Math.min(options.timeoutMs ?? 30000, remaining),
      headers: { ...options.headers, authorization: `Bearer ${token}` } }, token);
    assert.ok(now() < deadline, 'Workload response exceeded cleanup deadline');
    return response;
  };
}
