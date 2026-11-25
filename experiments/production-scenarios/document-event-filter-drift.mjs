import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyDocumentBrokenFilter } from './document-broken-filter.mjs';

// Inject drift through a direct resource PUT, then repair it through the
// unchanged IaC deployment. The application never receives an environment flag.
export async function verifyDocumentEventFilterDrift({ readFilter, putSubscription, applyOriginal,
  observe = () => {}, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)), ...options }) {
  assert.equal(typeof applyOriginal, 'function', 'An unchanged original IaC application is required');
  const originalPrefix = '/blobServices/default/containers/landing/blobs/';
  let driftRequestSha256, driftObserved = false, repairApplied = false;
  const result = await verifyDocumentBrokenFilter({ ...options, now, sleep, readFilter, observe,
    applyFilter: async ({ subjectBeginsWith, deadline }) => {
      assert.ok(now() < deadline);
      if (subjectBeginsWith === originalPrefix) {
        const result = await applyOriginal({ deadline });
        repairApplied = result.succeeded === true;
        observe({ phase: 'unchanged-iac-repair', succeeded: repairApplied }); return result;
      }
      assert.equal(subjectBeginsWith, options.wrongPrefix);
      const before = await readFilter({ deadline }); assert.ok(now() < deadline); assert.equal(before.status, 200);
      assert.equal(before.body?.properties?.filter?.subjectBeginsWith, originalPrefix);
      const properties = structuredClone(before.body.properties);
      const writable = ['destination', 'filter', 'eventDeliverySchema', 'retryPolicy', 'deadLetterWithResourceIdentity',
        'deadLetterDestination', 'deliveryWithResourceIdentity', 'expirationTimeUtc', 'labels'];
      const body = { properties: Object.fromEntries(writable.filter(key => properties[key] !== undefined).map(key => [key, properties[key]])) };
      body.properties.filter.subjectBeginsWith = subjectBeginsWith;
      driftRequestSha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex');
      const response = await putSubscription({ body, deadline }); assert.ok(now() < deadline);
      observe({ phase: 'external-filter-put', requestSha256: driftRequestSha256, body, response });
      assert.ok([200, 201, 202].includes(response.status), 'External filter drift was not accepted');
      for (;;) {
        assert.ok(now() < deadline, 'External filter drift did not settle');
        const effective = await readFilter({ deadline }); assert.ok(now() < deadline);
        observe({ phase: 'external-filter-readback', response: effective });
        assert.equal(effective.status, 200);
        const state = effective.body?.properties?.provisioningState;
        assert.ok(!['Failed', 'Canceled', 'Cancelled'].includes(state), 'External filter drift failed');
        if ((!state || state === 'Succeeded') && effective.body?.properties?.filter?.subjectBeginsWith === subjectBeginsWith) {
          driftObserved = true; return { succeeded: true, status: response.status, state, requestSha256: driftRequestSha256, method: 'direct-resource-PUT' };
        }
        await sleep(Math.min(1000, deadline - now()));
      }
    },
  });
  assert.equal(driftObserved, true); assert.equal(repairApplied, true);
  return { ...result, driftObserved, repairApplied, driftRequestSha256,
    scope: 'external event-subscription filter drift, repaired with the original frozen event template and parameters' };
}
