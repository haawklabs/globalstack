import assert from 'node:assert/strict';

// Removes only the worker's own PostgreSQL firewall rule, leaving every identity grant in place.
// Scope: public endpoint with per-source firewall rules. This is not private-endpoint or DNS evidence.
export async function verifyDocumentNetworkDenial({ readRule, deleteRule, restoreRule, readWorkerDatabase, readRoleExists,
  readOtherSource, healthyControl, expectedRole, deadline, restorationDeadline, now = Date.now,
  sleep = ms => new Promise(done => setTimeout(done, ms)), observe = () => {} }) {
  assert.ok(Number.isFinite(deadline) && Number.isFinite(restorationDeadline) && restorationDeadline > deadline);
  assert.match(expectedRole ?? '', /^[a-z0-9_]{3,63}$/);
  const remaining = limit => { const left = limit - now(); assert.ok(left > 0, 'Network denial probe deadline exhausted'); return left; };
  const before = await healthyControl({ phase: 'before', deadline }); remaining(deadline);
  assert.equal(before?.cleanDocumentLifecycleCompleted ?? before?.succeeded ?? true, true);
  const original = await readRule({ deadline }); remaining(deadline);
  assert.equal(original.status, 200);
  const range = { startIpAddress: original.body?.properties?.startIpAddress, endIpAddress: original.body?.properties?.endIpAddress };
  assert.ok(range.startIpAddress && range.startIpAddress === range.endIpAddress, 'Worker rule must be a single address');
  const baseline = await readWorkerDatabase({ deadline }); remaining(deadline);
  assert.equal(baseline.status, 200); assert.equal(baseline.body?.role, expectedRole);
  let changed = false, restored = false, failure, result;
  const restore = async limit => {
    const response = await restoreRule({ range, deadline: limit });
    assert.ok([200, 201, 202].includes(response.status), 'Worker firewall rule could not be restored');
    for (;;) {
      const rule = await readRule({ deadline: limit });
      if (rule.status === 200 && rule.body?.properties?.startIpAddress === range.startIpAddress) break;
      await sleep(Math.min(2000, remaining(limit)));
    }
    let recovered;
    for (;;) {
      recovered = await readWorkerDatabase({ deadline: limit });
      if (recovered.status === 200) break;
      assert.equal(recovered.status, 502);
      await sleep(Math.min(3000, remaining(limit)));
    }
    assert.equal(recovered.body?.role, expectedRole);
    restored = true; return recovered;
  };
  try {
    changed = true;
    const removal = await deleteRule({ deadline }); remaining(deadline);
    assert.ok([200, 202, 204].includes(removal.status));
    for (;;) {
      const rule = await readRule({ deadline });
      if (rule.status === 404) break;
      assert.equal(rule.status, 200);
      await sleep(Math.min(2000, remaining(deadline)));
    }
    observe({ phase: 'worker-rule-removed' });
    let denied, attempts = 0;
    for (;;) {
      denied = await readWorkerDatabase({ deadline }); attempts++; remaining(deadline);
      if (denied.status === 502) break;
      assert.equal(denied.status, 200, 'Unexpected worker database diagnostic status');
      await sleep(Math.min(3000, remaining(deadline)));
    }
    assert.equal(denied.body?.database, 'unavailable');
    observe({ phase: 'worker-database-denied', attempts });
    // Identity is unchanged: the worker's SQL role still exists while its network path is denied.
    const role = await readRoleExists({ role: expectedRole, deadline }); remaining(deadline);
    assert.equal(role.exists, true, 'Worker SQL role must remain while the network path is denied');
    // A different deployed source keeps its own rule and still reaches the same server.
    const other = await readOtherSource({ deadline }); remaining(deadline);
    assert.equal(other.reachable, true, 'Another allowed source lost access; denial is not source-specific');
    const stillDenied = await readWorkerDatabase({ deadline }); remaining(deadline);
    assert.equal(stillDenied.status, 502);
    const recovered = await restore(restorationDeadline);
    observe({ phase: 'worker-database-recovered' });
    const after = await healthyControl({ phase: 'after', deadline: restorationDeadline }); remaining(restorationDeadline);
    assert.equal(after?.cleanDocumentLifecycleCompleted ?? after?.succeeded ?? true, true);
    result = { succeeded: true, directlyObserved: true, rule: range, baseline: { status: baseline.status, role: baseline.body.role },
      denied: { status: denied.status, database: denied.body.database, attemptsUntilDenied: attempts },
      roleRemainedDuringDenial: true, otherSourceReachableDuringDenial: true,
      recovered: { status: recovered.status, role: recovered.body.role }, before, after, ruleRestored: true,
      scope: 'Per-source PostgreSQL firewall denial and recovery on the public endpoint with identity unchanged; not private-endpoint, DNS or subnet isolation evidence' };
  } catch (error) { failure = error; }
  finally {
    if (changed && !restored) {
      try { await restore(restorationDeadline); }
      catch (error) {
        const fatal = new Error('Worker firewall rule restoration failed', { cause: failure ?? error });
        fatal.code = 'GLOBALSTACK_NETWORK_RESTORATION_FAILED'; throw fatal;
      }
    }
  }
  if (failure) throw failure;
  return result;
}

// Rule controls over ARM, shared by the paired and local runners. `request(limit)` returns (method, path, body) => response.
// The ingress keeps its own rule; every other workload rule belongs to the worker.
export function documentWorkerFirewallControls({ scope, request }) {
  assert.ok(scope.egress, 'Network denial requires the controlled egress deployment');
  let rules;
  const version = '?api-version=2024-08-01';
  const load = async limit => {
    const call = request(limit), ingress = await call('GET', `${scope.egress.ip}?api-version=2023-09-01`);
    assert.equal(ingress.status, 200); const ingressAddress = ingress.body?.properties?.ipAddress;
    assert.ok(ingressAddress, 'Ingress egress address is unavailable');
    const found = [];
    for (let index = 0; index < 32; index++) {
      const rule = await call('GET', `${scope.p.workerFirewall(index)}${version}`);
      if (rule.status === 404) break;
      assert.equal(rule.status, 200);
      const { startIpAddress, endIpAddress } = rule.body.properties;
      if (startIpAddress !== ingressAddress) found.push({ index, properties: { startIpAddress, endIpAddress } });
    }
    assert.ok(found.length > 0, 'No worker firewall rule was found');
    return found;
  };
  return {
    readRule: async ({ deadline }) => {
      rules ??= await load(deadline);
      const call = request(deadline), states = [];
      for (const rule of rules) states.push((await call('GET', `${scope.p.workerFirewall(rule.index)}${version}`)).status);
      if (states.every(status => status === 404)) return { status: 404 };
      assert.ok(states.every(status => [200, 404].includes(status)));
      return { status: 200, body: { properties: states.every(status => status === 200) ? rules[0].properties : {} } };
    },
    deleteRule: async ({ deadline }) => {
      const call = request(deadline); let status = 204;
      for (const rule of rules) {
        const response = await call('DELETE', `${scope.p.workerFirewall(rule.index)}${version}`);
        assert.ok([200, 202, 204].includes(response.status)); status = response.status;
      }
      return { status };
    },
    restoreRule: async ({ deadline }) => {
      const call = request(deadline); let status = 200;
      for (const rule of rules) {
        const response = await call('PUT', `${scope.p.workerFirewall(rule.index)}${version}`, { properties: rule.properties });
        assert.ok([200, 201, 202].includes(response.status)); status = response.status;
      }
      return { status };
    },
  };
}
