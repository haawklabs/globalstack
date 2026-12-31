import assert from 'node:assert/strict';
import { combinedDocumentScope } from './document-combined-cleanup.mjs';

// A successful submission is not a successful deployment. Capture every poll
// and require a terminal ARM state before exposing outputs to the next stage.
export function createDocumentDeploymentAdapter({ manifest, requests, observe = async () => {},
  timeoutMs = 480000, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  const scope = combinedDocumentScope(manifest);
  assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0);
  return async ({ target, step, body, templateSha256 }) => {
    assert.ok(['azure', 'globalstack'].includes(target));
    assert.ok(scope.deployments.includes(step.id), 'Deployment is outside the owned run');
    assert.equal(body?.properties?.parameters?.runId?.value, manifest.runId);
    assert.equal(body?.properties?.mode, 'Incremental');
    assert.equal(typeof requests[target], 'function');
    const path = `${step.id}?api-version=2025-04-01`;
    const started = now(), deadline = Math.min(started + timeoutMs, manifest.deadline ?? Infinity);
    assert.ok(deadline > started, 'Deployment deadline has already expired');
    const exchanges = [];
    const send = async (method, payload) => {
      const response = await requests[target](method, path, payload);
      const event = { target, stage: step.stage, templateSha256, method, path,
        elapsedMs: now() - started, ...response };
      exchanges.push(event);
      await observe(event);
      return response;
    };
    // Never retry PUT after a transport failure: Azure may have accepted it.
    let response = await send('PUT', body);
    for (;;) {
      const state = response.body?.properties?.provisioningState;
      const succeeded = response.status >= 200 && response.status < 300
        && !response.body?.error && state === 'Succeeded';
      const terminalFailure = ['Failed', 'Canceled', 'Cancelled'].includes(state);
      const transientRead = [408, 429, 500, 502, 503, 504].includes(response.status)
        && exchanges.length > 1;
      if (succeeded || terminalFailure || response.body?.error && !transientRead
        || response.status >= 400 && !transientRead) {
        return { succeeded, status: response.status, state, body: response.body,
          outputs: succeeded ? response.body.properties.outputs ?? {} : {}, exchanges };
      }
      const remaining = deadline - now();
      if (remaining <= 0) return { succeeded: false, timedOut: true,
        status: response.status, state, exchanges };
      const retry = Number(response.headers?.['retry-after']);
      const delay = Number.isFinite(retry) && retry > 0 ? Math.min(retry * 1000, 30000) : 3000;
      await sleep(Math.min(delay, remaining));
      if (now() >= deadline) return { succeeded: false, timedOut: true,
        status: response.status, state, exchanges };
      // Poll the owned deployment, not an arbitrary URL supplied in a header.
      response = await send('GET');
    }
  };
}
