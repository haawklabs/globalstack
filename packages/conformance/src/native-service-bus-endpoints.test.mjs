import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveNativeServiceBusEndpoints } from '../../azure-data-plane/src/native-service-bus-endpoints.mjs';
const sub = '00000000-0000-0000-0000-000000000000';
const base = `/subscriptions/${sub}/resourceGroups/native-bus`;
const resource = { id: `${base}/providers/Microsoft.Web/sites/worker` };
const namespace = { id: `${base}/providers/Microsoft.ServiceBus/namespaces/workload-bus`, name: 'workload-bus', type: 'Microsoft.ServiceBus/namespaces' };
function fixture(value = 'workload-bus.servicebus.windows.net') {
  return { resource, store: { resources: new Map([[namespace.id.toLowerCase(), namespace]]) },
    settings: { FAILURES_NAMESPACE: value }, names: ['FAILURES_NAMESPACE'] };
}
test('native Service Bus transport resolves a deployed namespace without changing its application setting', () => {
  assert.deepEqual(resolveNativeServiceBusEndpoints(fixture()), [{ setting: 'FAILURES_NAMESPACE', hostname: 'workload-bus.servicebus.windows.net', resourceId: namespace.id }]);
  const f = fixture(); delete f.settings.FAILURES_NAMESPACE;
  assert.deepEqual(resolveNativeServiceBusEndpoints(f), []);
});
test('native Service Bus transport rejects arbitrary hosts, credentials and foreign subscriptions', () => {
  for (const value of ['evil.example.com', 'workload-bus.servicebus.windows.net.evil.com', 'sb://workload-bus.servicebus.windows.net',
    'workload-bus.servicebus.windows.net:5671', 'user@workload-bus.servicebus.windows.net', 'missing-bus.servicebus.windows.net']) {
    assert.throws(() => resolveNativeServiceBusEndpoints(fixture(value)));
  }
  const f = fixture(); f.store.resources.clear();
  f.store.resources.set(namespace.id.toLowerCase(), { ...namespace, id: namespace.id.replace(sub, '11111111-1111-4111-8111-111111111111') });
  assert.throws(() => resolveNativeServiceBusEndpoints(f));
});

test('a gateway cleanup failure does not skip server closure or network removal', async () => {
  const { createServer } = await import('node:http');
  const { disposeNativeFunctionsPlatform } = await import('../../azure-data-plane/src/native-functions-platform.mjs');
  const server = createServer(); await new Promise(done => server.listen(0, '127.0.0.1', done));
  let revoked = false, removed = false;
  await assert.rejects(disposeNativeFunctionsPlatform({ binding: { revoke() { revoked = true; } },
    gateways: [{ async dispose() { throw Error('synthetic gateway cleanup failure'); } }], servers: [server],
    removeNetwork: async () => { removed = true; },
  }), AggregateError);
  assert.equal(revoked, true); assert.equal(removed, true); assert.equal(server.listening, false);
});
