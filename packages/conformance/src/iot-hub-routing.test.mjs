import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { createEventHubsRouter } from '../../azure-data-plane/src/event-hubs-router.mjs';
import { IotHubRouter, createIotHubRouterServer } from '../../azure-data-plane/src/iot-hub-router.mjs';
import { RouteConditionError, compileRouteCondition, routeContext } from '../../azure-data-plane/src/iot-hub-routing.mjs';
import { createStorageDataPlaneRouter } from '../../azure-data-plane/src/storage-router.mjs';

function message({ properties = {}, body = '', contentType, contentEncoding, deviceId = 'sensor-01' } = {}) {
  return {
    deviceId,
    properties,
    body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    systemProperties: { contentType, contentEncoding, connectionDeviceId: deviceId, messageId: 'm-1' },
  };
}

function matches(condition, msg, twin) {
  return compileRouteCondition(condition)(routeContext(msg, twin, 'route-hub'));
}

test('route conditions cover properties, system properties, body, twin, functions and undefined semantics', () => {
  const json = message({ properties: { level: 'critical', count: '3' }, body: { temperature: 42, site: { name: 'east' }, tags: ['a'] },
    contentType: 'application/json', contentEncoding: 'utf-8' });
  assert.equal(matches("level = 'critical'", json), true);
  assert.equal(matches("level <> 'critical'", json), false);
  assert.equal(matches("level = 'critical' AND $body.temperature > 30", json), true);
  assert.equal(matches('$body.temperature >= 42 and $body.temperature < 43', json), true);
  assert.equal(matches("$body.site.name = 'east' OR missing = 'x'", json), true);
  assert.equal(matches("$body.tags[0] = 'a'", json), true);
  assert.equal(matches("$contentType = 'application/json'", json), true);
  assert.equal(matches("$connectionDeviceId = 'sensor-01'", json), true);
  assert.equal(matches('$body.temperature * 2 - 4 = 80', json), true);
  assert.equal(matches("IS_DEFINED($body.site) AND NOT IS_DEFINED(missing)", json), true);
  assert.equal(matches("STARTS_WITH(LOWER(level), 'crit') AND LENGTH(level) = 8", json), true);
  assert.equal(matches("CONTAINS(CONCAT(level, '-x'), 'al-x')", json), true);
  assert.equal(matches('missing = 1', json), false);
  assert.equal(matches('NOT (missing = 1)', json), false, 'NOT undefined stays undefined');
  // Application properties are strings, so numeric comparison does not coerce them.
  assert.equal(matches('count = 3', json), false);
  assert.equal(matches("count = '3'", json), true);
  assert.equal(matches('true', json), true);
  assert.equal(matches('', json), true);
  const twin = { tags: { site: 'east' }, properties: { desired: { mode: 'eco' }, reported: {} } };
  assert.equal(matches("$twin.tags.site = 'east' AND $twin.properties.desired.mode = 'eco'", json, twin), true);
  for (const invalid of ["level = 'open", 'FOO(level)', 'level =', 'level = 1)']) {
    assert.throws(() => compileRouteCondition(invalid), RouteConditionError, invalid);
  }
});

function setupHub(routing, extra = {}) {
  const eventHubsRouter = createEventHubsRouter();
  eventHubsRouter.registerNamespace({ namespaceName: 'telemetry-ns' });
  eventHubsRouter.registerEventHub({ namespaceName: 'telemetry-ns', eventHubName: 'alerts', partitionCount: 2 });
  const storageRouter = createStorageDataPlaneRouter({});
  storageRouter.registerStorageAccount({ accountName: 'iotarchive', accountKey: Buffer.from('local-key').toString('base64') });
  storageRouter.registerContainer({ accountName: 'iotarchive', containerName: 'telemetry' });
  const router = new IotHubRouter({ eventHubsRouter, storageRouter, ...extra });
  router.registerHub({ hubName: 'route-hub', properties: { routing } });
  const hub = router.hub('route-hub');
  hub.devices.set('sensor-01', { deviceId: 'sensor-01', generationId: 'gen-1', status: 'enabled' });
  hub.twins.set('sensor-01', { deviceId: 'sensor-01', tags: { site: 'east' }, properties: { desired: { $version: 1 }, reported: { $version: 1 } } });
  return { router, hub, eventHubsRouter, storageRouter };
}

const endpoints = {
  eventHubs: [{ name: 'alerts-eh', connectionString: 'Endpoint=sb://telemetry-ns.servicebus.windows.net/;SharedAccessKeyName=send;SharedAccessKey=a2V5;EntityPath=alerts' },
    { name: 'missing-eh', endpointUri: 'sb://absent-ns.servicebus.windows.net', entityPath: 'nothing' }],
  storageContainers: [{ name: 'archive', connectionString: 'DefaultEndpointsProtocol=https;AccountName=iotarchive;AccountKey=a2V5', containerName: 'telemetry',
    fileNameFormat: '{iothub}/{partition}/{YYYY}/{MM}/{DD}/{HH}/{mm}', encoding: 'JSON' }],
  serviceBusQueues: [{ name: 'orders-q', connectionString: 'Endpoint=sb://orders-ns.servicebus.windows.net/;SharedAccessKeyName=s;SharedAccessKey=a2V5;EntityPath=orders' }],
};

test('routing delivers to Event Hubs, Storage, records Service Bus as a gap, and falls back to the built-in endpoint', () => {
  const { router, hub, eventHubsRouter, storageRouter } = setupHub({
    endpoints,
    routes: [
      { name: 'critical', source: 'DeviceMessages', condition: "level = 'critical'", endpointNames: ['alerts-eh', 'orders-q'], isEnabled: true },
      { name: 'hot', source: 'DeviceMessages', condition: '$body.temperature > 30', endpointNames: ['archive'], isEnabled: true },
      { name: 'east', source: 'DeviceMessages', condition: "$twin.tags.site = 'west'", endpointNames: ['archive'], isEnabled: true },
      { name: 'disabled', source: 'DeviceMessages', condition: 'true', endpointNames: ['alerts-eh'], isEnabled: false },
      { name: 'broken', source: 'DeviceMessages', condition: "level = 'open", endpointNames: ['alerts-eh'], isEnabled: true },
      { name: 'nowhere', source: 'DeviceMessages', condition: "level = 'lost'", endpointNames: ['missing-eh', 'undefined-endpoint'], isEnabled: true },
    ],
    fallbackRoute: { name: '$fallback', source: 'DeviceMessages', condition: 'true', endpointNames: ['events'], isEnabled: true },
    enrichments: [{ key: 'site', value: '$twin.tags.site', endpointNames: ['alerts-eh'] }, { key: 'hub', value: '$iothubname', endpointNames: ['alerts-eh'] }],
  });
  assert.deepEqual(router.routingErrors('route-hub').map(error => error.route), ['broken']);

  router.ingestDeviceMessage(hub, 'sensor-01', { body: Buffer.from('{"temperature":12}'), properties: { level: 'critical' },
    systemProperties: { messageId: 'crit-1', contentType: 'application/json', contentEncoding: 'utf-8' } });
  router.ingestDeviceMessage(hub, 'sensor-01', { body: Buffer.from('{"temperature":45}'), properties: {},
    systemProperties: { messageId: 'hot-1', contentType: 'application/json', contentEncoding: 'utf-8' } });
  router.ingestDeviceMessage(hub, 'sensor-01', { body: Buffer.from('{"temperature":46}'), properties: {},
    systemProperties: { messageId: 'hot-2', contentType: 'application/json', contentEncoding: 'utf-8' } });
  // Without contentEncoding IoT Hub cannot evaluate $body, so this message falls back to the built-in endpoint.
  router.ingestDeviceMessage(hub, 'sensor-01', { body: Buffer.from('{"temperature":99}'), properties: {},
    systemProperties: { messageId: 'plain-1', contentType: 'application/json' } });
  router.ingestDeviceMessage(hub, 'sensor-01', { body: Buffer.from('x'), properties: { level: 'lost' }, systemProperties: { messageId: 'lost-1' } });

  const alerts = eventHubsRouter.getEventHub('telemetry-ns', 'alerts').eventHub;
  const alertEvents = [...alerts.partitions.values()].flat();
  assert.equal(alertEvents.length, 1);
  assert.deepEqual(alertEvents[0].body, { temperature: 12 });
  assert.equal(alertEvents[0].properties.level, 'critical');
  assert.equal(alertEvents[0].properties.site, 'east');
  assert.equal(alertEvents[0].properties.hub, 'route-hub');
  assert.equal(alertEvents[0].systemProperties['iothub-connection-device-id'], 'sensor-01');
  assert.equal(alertEvents[0].messageId, 'crit-1');

  const blobs = storageRouter.searchBlobs({ accountName: 'iotarchive', resourceId: undefined, containerName: 'telemetry' });
  assert.equal(blobs.length, 1, 'messages in the same window share one blob');
  assert.match(blobs[0].name, /^route-hub\/\d\/\d{4}\/\d{2}\/\d{2}\/\d{2}\/\d{2}$/);
  const lines = blobs[0].body.toString().trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.map(line => line.Body.temperature), [45, 46]);
  assert.equal(lines[0].SystemProperties.connectionDeviceId, 'sensor-01');

  const builtIn = router.listBuiltInEvents('route-hub');
  assert.deepEqual(builtIn.map(event => event.messageId), ['plain-1']);
  assert.equal(builtIn[0].systemProperties['iothub-message-source'], 'Telemetry');

  const deliveries = router.listRoutingDeliveries('route-hub');
  const byMessage = id => deliveries.filter(item => item.messageId === id).map(item => `${item.route}:${item.endpointName}:${item.status}`).sort();
  assert.deepEqual(byMessage('crit-1'), ['critical:alerts-eh:delivered', 'critical:orders-q:gap']);
  assert.deepEqual(byMessage('hot-1'), ['hot:archive:delivered']);
  assert.deepEqual(byMessage('plain-1'), ['$fallback:events:delivered']);
  assert.deepEqual(byMessage('lost-1'), ['nowhere:missing-eh:gap', 'nowhere:undefined-endpoint:failed']);
  assert.match(deliveries.find(item => item.endpointName === 'orders-q').reason, /Service Bus/);
});

test('custom routes suppress the built-in endpoint unless the fallback applies, and a disabled fallback drops unmatched messages', () => {
  const { router, hub } = setupHub({
    endpoints,
    routes: [{ name: 'all-critical', source: 'DeviceMessages', condition: "level = 'critical'", endpointNames: ['alerts-eh'], isEnabled: true }],
    fallbackRoute: { name: '$fallback', source: 'DeviceMessages', condition: 'true', endpointNames: ['events'], isEnabled: false },
  });
  router.ingestDeviceMessage(hub, 'sensor-01', { body: Buffer.from('a'), properties: { level: 'critical' }, systemProperties: { messageId: 'a' } });
  router.ingestDeviceMessage(hub, 'sensor-01', { body: Buffer.from('b'), properties: { level: 'info' }, systemProperties: { messageId: 'b' } });
  assert.equal(router.listBuiltInEvents('route-hub').length, 0);
  assert.deepEqual(router.listRoutingDeliveries('route-hub').map(item => item.messageId), ['a']);

  const plain = setupHub(undefined);
  plain.router.ingestDeviceMessage(plain.hub, 'sensor-01', { body: Buffer.from('c'), systemProperties: { messageId: 'c' } });
  assert.deepEqual(plain.router.listBuiltInEvents('route-hub').map(event => event.messageId), ['c'], 'no routing configuration sends everything to events');
});

test('built-in events endpoint is readable through the Event Hubs-compatible REST surface', async t => {
  const router = new IotHubRouter();
  router.registerHub({ hubName: 'compat-hub', properties: { eventHubEndpoints: { events: { endpoint: 'sb://compat-hub.servicebus.windows.net/', partitionCount: 2 } } } });
  const hub = router.hub('compat-hub');
  hub.devices.set('dev', { deviceId: 'dev', generationId: 'g', status: 'enabled' });
  router.ingestDeviceMessage(hub, 'dev', { body: Buffer.from('{"v":1}'), properties: { kind: 'x' },
    systemProperties: { contentType: 'application/json', contentEncoding: 'utf-8' } });
  const endpoint = router.builtInEndpoint('compat-hub');
  assert.deepEqual(endpoint, { namespaceName: 'compat-hub', eventHubName: 'compat-hub', partitionIds: ['0', '1'] });

  const server = createIotHubRouterServer(router);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = path => new Promise((resolve, reject) => {
    request({ hostname: '127.0.0.1', port: server.address().port, path, headers: { host: 'compat-hub.azure-devices.net', authorization: 'Bearer local' } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    }).on('error', reject).end();
  });
  const events = [];
  for (const partitionId of endpoint.partitionIds) {
    const response = await get(`/_globalstack/event-hubs/namespaces/compat-hub/eventhubs/compat-hub/events?partitionId=${partitionId}`);
    assert.equal(response.status, 200);
    events.push(...response.body.value);
  }
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].body, { v: 1 });
  assert.equal(events[0].properties.kind, 'x');
  const deliveries = await get('/_globalstack/routing?api-version=2021-04-12');
  assert.equal(deliveries.body.value[0].endpointType, 'builtInEvents');

  router.unregisterHub('compat-hub');
  assert.ok(router.eventHubs.getEventHub('compat-hub', 'compat-hub').error);
});
