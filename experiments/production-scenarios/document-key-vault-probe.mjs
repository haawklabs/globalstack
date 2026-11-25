import assert from 'node:assert/strict';

// These are generated non-sensitive test markers, not deployment credentials.
export function documentKeyVaultProbeValues(runId) {
  assert.match(runId, /^[a-f0-9]{12}$/);
  return { allowedValue: `generated-document-allowed-${runId}`, deniedValue: `generated-document-denied-${runId}` };
}

// Wait for observed authorization convergence. A missing grant in ARM does not
// imply that a previously authorized data-plane read is already denied.
export async function verifyDocumentKeyVaultProbe({ runId, scope, expectedAssignment, requestResource, readWorker,
  deadline, restorationDeadline, observe = () => {}, now = Date.now,
  sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  assert.ok(scope && Number.isFinite(deadline) && restorationDeadline > deadline);
  assert.equal(expectedAssignment.id, scope.role); assert.equal(expectedAssignment.scope, scope.allowedSecret);
  const values = documentKeyVaultProbeValues(runId), rotatedValue = `${values.allowedValue}-rotated`;
  const remaining = limit => { assert.ok(now() < limit, 'Key Vault probe deadline exhausted'); return limit - now(); };
  const resource = async (method, id, body, limit) => {
    assert.ok(id === scope.role && ['GET', 'PUT', 'DELETE'].includes(method)
      || id === scope.allowedSecret && method === 'PUT', 'Secret probe escaped its owned resource scope');
    remaining(limit); const response = await requestResource({ method, id, body, deadline: limit }); remaining(limit);
    observe({ phase: 'resource-observation', method, id, status: response.status, observedAt: now() });
    return response;
  };
  const assignment = response => {
    assert.equal(response.status, 200);
    assert.equal(response.body?.id?.toLowerCase(), scope.role.toLowerCase());
    const p = response.body.properties;
    for (const key of ['principalId', 'roleDefinitionId', 'scope']) {
      assert.equal(p?.[key]?.toLowerCase(), expectedAssignment[key].toLowerCase(), `Secret assignment ${key} differs`);
    }
    assert.equal(p.description, expectedAssignment.description);
    assert.ok(!p.condition && !p.conditionVersion, 'Conditional secret grants are outside this probe');
    return p;
  };
  const original = assignment(await resource('GET', scope.role, undefined, deadline));
  const writable = { properties: Object.fromEntries(['principalId', 'roleDefinitionId', 'principalType', 'description']
    .filter(key => original[key] !== undefined).map(key => [key, original[key]])) };
  const probe = async (name, value, limit) => {
    remaining(limit);
    const response = await readWorker({ probe: name, expectedValue: value, deadline: limit }); remaining(limit);
    assert.equal(response.body?.probe, name); assert.equal(response.body.upstreamStatus, response.status);
    assert.ok(!Object.hasOwn(response.body, 'value'), 'Diagnostic disclosed a secret value');
    observe({ phase: 'worker-secret-observation', probe: name, status: response.status,
      matchesExpected: response.body.matchesExpected, observedAt: now() });
    return response;
  };
  const allow = async (value, limit) => {
    for (;;) {
      const r = await probe('authorized', value, limit);
      if (r.status === 200 && r.body.matchesExpected === true) return;
      assert.ok(r.status === 403 || r.status === 200 && r.body.matchesExpected === false,
        'Secret read failed outside the expected propagation window');
      await sleep(Math.min(1000, remaining(limit)));
    }
  };
  let secretChanged = false, grantChanged = false, failure;
  const result = { succeeded: false, scope: 'Worker managed-identity read, sibling denial, latest-value rotation and grant revocation on one owned vault' };
  try {
    await allow(values.allowedValue, deadline); result.allowedReadVerified = true;
    assert.equal((await probe('denied', values.deniedValue, deadline)).status, 403);
    result.siblingDenied = true;
    secretChanged = true;
    assert.ok([200, 201].includes((await resource('PUT', scope.allowedSecret, { properties: { value: rotatedValue } }, deadline)).status));
    await allow(rotatedValue, deadline); result.rotationVerified = true;
    grantChanged = true;
    assert.ok([200, 202, 204].includes((await resource('DELETE', scope.role, undefined, deadline)).status));
    for (;;) {
      const r = await resource('GET', scope.role, undefined, deadline);
      if (r.status === 404) break;
      assignment(r); await sleep(Math.min(1000, remaining(deadline)));
    }
    result.assignmentAbsenceObserved = true;
    for (;;) {
      const r = await probe('authorized', rotatedValue, deadline);
      if (r.status === 403) break;
      assert.equal(r.status, 200); assert.equal(r.body.matchesExpected, true);
      await sleep(Math.min(1000, remaining(deadline)));
    }
    result.revocationDenied = true;
  } catch (error) { failure = error; }
  finally {
    try {
      if (grantChanged) {
        const found = await resource('GET', scope.role, undefined, restorationDeadline);
        if (found.status === 404) {
          assert.ok([200, 201, 202].includes((await resource('PUT', scope.role, writable, restorationDeadline)).status));
        } else assignment(found);
        assignment(await resource('GET', scope.role, undefined, restorationDeadline));
        await allow(rotatedValue, restorationDeadline); result.roleRestored = true;
      }
      if (secretChanged) {
        assert.ok([200, 201].includes((await resource('PUT', scope.allowedSecret, { properties: { value: values.allowedValue } }, restorationDeadline)).status));
        await allow(values.allowedValue, restorationDeadline); result.secretRestored = true;
      }
    } catch (error) {
      failure = Object.assign(new AggregateError([failure, error].filter(Boolean), 'Key Vault probe restoration failed'),
        { code: 'GLOBALSTACK_KEY_VAULT_RESTORATION_FAILED' });
    }
  }
  if (failure) throw failure;
  assert.ok(result.roleRestored && result.secretRestored);
  return { ...result, succeeded: true };
}
