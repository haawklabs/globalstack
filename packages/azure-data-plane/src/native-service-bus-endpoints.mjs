import assert from 'node:assert/strict';

// Namespace settings select only deployed resources in the workload subscription.
// They cannot select an arbitrary AMQP host or expose backend credentials.
export function resolveNativeServiceBusEndpoints({ resource, store, settings, names = [] }) {
  assert.ok(Array.isArray(names) && names.length <= 8 && new Set(names).size === names.length);
  const subscription = id => /^\/subscriptions\/([^/]+)\//i.exec(id ?? '')?.[1]?.toLowerCase();
  const workloadSubscription = subscription(resource.id);
  assert.ok(workloadSubscription);
  const endpoints = names.flatMap(setting => {
    assert.match(setting, /^[A-Z][A-Za-z0-9_]{0,79}$/);
    if (settings[setting] === undefined) return [];
    assert.equal(typeof settings[setting], 'string');
    const hostname = settings[setting].toLowerCase();
    const match = /^([a-z][a-z0-9-]{4,48}[a-z0-9])\.servicebus\.windows\.net$/.exec(hostname);
    assert.ok(match, 'The setting must be a credential-free Azure Service Bus namespace hostname');
    const matches = [...store.resources.values()].filter(item => item.type?.toLowerCase() === 'microsoft.servicebus/namespaces'
      && subscription(item.id) === workloadSubscription && item.name?.toLowerCase() === match[1]);
    assert.equal(matches.length, 1, 'The namespace must be deployed in the workload subscription');
    return [{ setting, hostname, resourceId: matches[0].id }];
  });
  assert.ok(new Set(endpoints.map(item => item.resourceId.toLowerCase())).size <= 1,
    'One native Service Bus namespace per worker network is currently supported');
  return endpoints;
}
