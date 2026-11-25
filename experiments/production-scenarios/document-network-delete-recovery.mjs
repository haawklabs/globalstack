import assert from 'node:assert/strict';

// Microsoft documents VNet deletion followed by environment deletion for an
// environment stuck in ScheduledForDelete. Never remove its managed group.
export async function recoverScheduledDocumentNetwork({ manifest, scope, request, verifyAssociation,
  deadline, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  if (!scope.egress) return { attempted: false };
  const remaining = () => { assert.ok(Number.isFinite(deadline) && now() < deadline, 'Network recovery deadline exhausted'); };
  const call = async (method, id) => {
    remaining(); const response = await request(method, `${id}?api-version=${scope.versions[id] ?? '2021-04-01'}`);
    remaining(); return response;
  };
  try {
    const environment = await call('GET', scope.c.environment);
    if (environment.status === 404) return { attempted: false };
    assert.equal(environment.status, 200);
    if (environment.body?.properties?.provisioningState !== 'ScheduledForDelete'
      || !environment.body.properties.vnetConfiguration?.infrastructureSubnetId) return { attempted: false };
    const owned = (body, id) => {
      assert.equal(body?.id?.toLowerCase(), id.toLowerCase());
      assert.equal(body.tags?.project, 'globalstack-production-scenarios');
      assert.equal(body.tags?.run, manifest.runId);
    };
    owned(environment.body, scope.c.environment);
    assert.equal(environment.body.properties.vnetConfiguration.infrastructureSubnetId.toLowerCase(), scope.egress.subnet.toLowerCase());
    await verifyAssociation(manifest, environment.body);
    const inventory = await call('GET', `${scope.group}/resources`);
    assert.equal(inventory.status, 200); assert.ok(!inventory.body?.nextLink && Array.isArray(inventory.body?.value));
    const allowed = [scope.c.environment, scope.egress.network, scope.egress.nat, scope.egress.ip].map(id => id.toLowerCase());
    assert.ok(inventory.body.value.every(resource => allowed.includes(resource.id?.toLowerCase())), 'Unexpected remaining network consumer');
    const network = await call('GET', scope.egress.network);
    assert.ok([200, 404].includes(network.status));
    if (network.status === 200) {
      owned(network.body, scope.egress.network);
      const peerings = network.body.properties?.virtualNetworkPeerings ?? [];
      assert.ok(Array.isArray(peerings) && peerings.length === 0);
      const subnets = network.body.properties?.subnets;
      assert.ok(Array.isArray(subnets) && subnets.length === 1);
      assert.equal(subnets[0].id?.toLowerCase(), scope.egress.subnet.toLowerCase());
      const prefixes = [scope.group, scope.egress.managedGroup].map(id => `${id.toLowerCase()}/`);
      const inspect = value => {
        if (typeof value === 'string' && value.toLowerCase().startsWith('/subscriptions/')) {
          assert.ok(prefixes.some(prefix => value.toLowerCase().startsWith(prefix)), 'Foreign subnet attachment');
        } else if (Array.isArray(value)) value.forEach(inspect);
        else if (value && typeof value === 'object') Object.values(value).forEach(inspect);
      };
      inspect(subnets);
      const removed = await call('DELETE', scope.egress.network);
      if (removed.status === 400 && removed.body?.error?.code === 'InUseSubnetCannotBeDeleted') {
        // Azure can retain its service association after deletion is scheduled.
        // Revalidate ownership on the next bounded attempt, never delete the link.
        return { attempted: false, waitingForAzureAssociation: true, networkAbsent: false };
      }
      assert.ok([200, 202, 204, 404].includes(removed.status), 'Network recovery deletion rejected');
      for (;;) {
        const current = await call('GET', scope.egress.network);
        if (current.status === 404) break;
        assert.equal(current.status, 200);
        assert.notEqual(current.body?.properties?.provisioningState, 'Failed');
        await sleep(1000);
      }
    }
    const current = await call('GET', scope.c.environment);
    if (current.status !== 404) {
      assert.equal(current.status, 200); owned(current.body, scope.c.environment);
      assert.equal(current.body.properties?.provisioningState, 'ScheduledForDelete');
      assert.ok([200, 202, 204, 404].includes((await call('DELETE', scope.c.environment)).status));
    }
    return { attempted: true, networkAbsent: true, environmentDeleteRequested: current.status !== 404 };
  } catch (cause) {
    throw Object.assign(new Error('Scheduled network recovery requires verification', { cause }),
      { code: 'GLOBALSTACK_NETWORK_RECOVERY_BLOCKED' });
  }
}
