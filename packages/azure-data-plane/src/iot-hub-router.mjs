import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { forwardedHost, withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { URL } from 'node:url';
import { invalidRequest } from './service-errors.mjs';
import { createEventHubsRouter } from './event-hubs-router.mjs';
import {
  compileRouting, enrichProperties, messageBodyIsJson, messagingTarget, partitionFor, selectEndpoints, storageBlobName, storageTarget,
} from './iot-hub-routing.mjs';
import { withoutTrailing } from '../../core/src/trim-run.mjs';
import { checkJsonShape, parseBoundedJson } from '../../core/src/json-limits.mjs';

const maxDeviceMessageBytes = 256 * 1024;
const maxC2DQueueDepth = 50;
const httpLockMs = 60_000;
const maxRecords = 10_000;

async function readRaw(req, limit = maxDeviceMessageBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(invalidRequest('MessageTooLarge', 'The message exceeds the IoT Hub size limit.'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readBody(req) {
  const text = (await readRaw(req, 4 * 1024 * 1024)).toString('utf8');
  if (!text) return null;
  checkJsonShape(text);
  try {
    return JSON.parse(text);
  } catch {
    return { __invalidJson: true };
  }
}

function sendJson(res, status, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    ...(payload ? { 'content-type': 'application/json' } : {}),
    'content-length': Buffer.byteLength(payload),
    'x-ms-request-id': randomBytes(8).toString('hex'),
    ...headers,
  });
  res.end(payload);
}

function sendError(res, status, code, message) {
  sendJson(res, status, {
    Message: message,
    ExceptionMessage: message,
    ExceptionType: code,
    TrackingId: randomBytes(8).toString('hex'),
  });
}

function hubKey(hubName) {
  return String(hubName ?? '').toLowerCase();
}

function hubFromHost(host) {
  const hostname = String(host ?? '').split(':')[0].toLowerCase();
  if (!hostname.endsWith('.azure-devices.net')) return null;
  return hostname.split('.')[0] ?? null;
}

function requestHost(req) {
  return forwardedHost(req.headers) ?? req.headers.host;
}

function requireApiVersion(url) {
  const apiVersion = url.searchParams.get('api-version');
  if (!apiVersion) return { status: 400, code: 'MissingApiVersion', message: 'The api-version query parameter is required.' };
  if (!['2021-04-12', '2021-11-30'].includes(apiVersion)) {
    return { status: 400, code: 'InvalidApiVersion', message: `The api-version '${apiVersion}' is not supported by this local IoT Hub surface.` };
  }
  return null;
}

function requireAuth(req) {
  const auth = String(req.headers.authorization ?? '');
  if (!auth.match(/^(Bearer|SharedAccessSignature)\s+.+/i)) {
    return { status: 401, code: 'Unauthorized', message: 'Missing or invalid IoT Hub authorization token.' };
  }
  return null;
}

function ensureObject(value, code, message) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.__invalidJson) {
    throw invalidRequest(code, message);
  }
  return value;
}

function etagFor(value) {
  return `"${createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)}"`;
}

function now() {
  return new Date().toISOString();
}

function deleteNullsMerge(target, patch) {
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw invalidRequest('InvalidArgument', 'Prototype keys are not supported in twin patches.');
    }
    if (value === null) {
      delete target[key];
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) target[key] = {};
      deleteNullsMerge(target[key], value);
    } else {
      target[key] = value;
    }
  }
  return target;
}

function defaultAuthentication() {
  return {
    type: 'sas',
    symmetricKey: {
      primaryKey: randomBytes(32).toString('base64'),
      secondaryKey: randomBytes(32).toString('base64'),
    },
  };
}

function identityFromBody(deviceId, body = {}, existing = null) {
  const timestamp = now();
  const identity = {
    deviceId,
    generationId: existing?.generationId ?? randomBytes(8).toString('hex'),
    etag: '',
    connectionState: existing?.connectionState ?? 'Disconnected',
    status: body.status ?? existing?.status ?? 'enabled',
    statusReason: body.statusReason ?? existing?.statusReason ?? null,
    connectionStateUpdatedTime: existing?.connectionStateUpdatedTime ?? timestamp,
    statusUpdatedTime: timestamp,
    lastActivityTime: existing?.lastActivityTime ?? '0001-01-01T00:00:00Z',
    cloudToDeviceMessageCount: existing?.cloudToDeviceMessageCount ?? 0,
    authentication: body.authentication ?? existing?.authentication ?? defaultAuthentication(),
    capabilities: body.capabilities ?? existing?.capabilities ?? { iotEdge: false },
    ...(body.deviceScope ?? existing?.deviceScope ? { deviceScope: body.deviceScope ?? existing.deviceScope } : {}),
    ...(body.parentScopes ?? existing?.parentScopes ? { parentScopes: body.parentScopes ?? existing.parentScopes } : {}),
  };
  identity.etag = etagFor(identity);
  return identity;
}

function twinFromIdentity(identity, existingTwin = null) {
  const twin = {
    deviceId: identity.deviceId,
    etag: existingTwin?.etag ?? '',
    deviceEtag: identity.etag,
    status: identity.status,
    statusReason: identity.statusReason,
    statusUpdateTime: identity.statusUpdatedTime,
    connectionState: identity.connectionState,
    lastActivityTime: identity.lastActivityTime,
    cloudToDeviceMessageCount: identity.cloudToDeviceMessageCount,
    authenticationType: identity.authentication?.type ?? 'sas',
    x509Thumbprint: identity.authentication?.x509Thumbprint ?? { primaryThumbprint: null, secondaryThumbprint: null },
    capabilities: identity.capabilities,
    version: existingTwin?.version ?? 1,
    tags: existingTwin?.tags ?? {},
    properties: existingTwin?.properties ?? {
      desired: { $metadata: {}, $version: 1 },
      reported: { $metadata: {}, $version: 1 },
    },
  };
  twin.etag = etagFor(twin);
  return twin;
}

function queryDevices(hub, query) {
  const normalized = String(query ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (normalized === 'select * from devices') return [...hub.twins.values()];
  if (normalized === 'select * from devices.modules') return [];
  throw invalidRequest('IotHubQueryNotSupported', 'Only SELECT * FROM devices queries are supported locally.');
}

function withoutMetadata(section) {
  const { $metadata, ...rest } = section ?? {};
  return structuredClone(rest);
}

function isoDurationMs(value, fallbackMs) {
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(String(value ?? ''));
  if (!match || !match.slice(1).some(Boolean)) return fallbackMs;
  const [, d, h, m, s] = match.map(part => Number(part ?? 0));
  return (((d * 24 + h) * 60 + m) * 60 + s) * 1000;
}

function decodeBody(buffer, contentType) {
  const text = buffer.toString('utf8');
  if (String(contentType ?? '').toLowerCase().startsWith('application/json')) {
    try {
      return parseBoundedJson(text);
    } catch {
      return text;
    }
  }
  return text;
}

function methodTimeoutLabel(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function methodError(status, errorCode, message, info = {}) {
  return {
    status,
    body: {
      Message: JSON.stringify({ errorCode, trackingId: randomBytes(16).toString('hex'), message, info, timestampUtc: now() }),
      ExceptionMessage: '',
    },
  };
}

function parseSasToken(token) {
  const text = String(token ?? '');
  if (!/^SharedAccessSignature\s+/i.test(text)) return null;
  const fields = {};
  for (const pair of text.replace(/^SharedAccessSignature\s+/i, '').split('&')) {
    const index = pair.indexOf('=');
    if (index > 0) fields[pair.slice(0, index)] = pair.slice(index + 1);
  }
  if (!fields.sr || !fields.sig || !fields.se) return null;
  return fields;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function signatureMatches(fields, keys) {
  const resource = safeDecode(fields.sr);
  const signature = safeDecode(fields.sig);
  if (resource === null || signature === null) return false;
  const provided = Buffer.from(signature, 'base64');
  // SDKs differ in how they encode the signed resource URI, so the raw and canonical encodings are both accepted.
  const candidates = new Set([fields.sr, encodeURIComponent(resource), encodeURIComponent(resource).toLowerCase()]);
  for (const key of keys) {
    if (!key) continue;
    for (const candidate of candidates) {
      const expected = createHmac('sha256', Buffer.from(key, 'base64')).update(`${candidate}\n${fields.se}`).digest();
      if (expected.length === provided.length && timingSafeEqual(expected, provided)) return true;
    }
  }
  return false;
}

export function createSasToken({ resourceUri, key, expiresOn = Math.floor(Date.now() / 1000) + 3600, keyName }) {
  const sr = encodeURIComponent(resourceUri);
  const sig = createHmac('sha256', Buffer.from(key, 'base64')).update(`${sr}\n${expiresOn}`).digest('base64');
  return `SharedAccessSignature sr=${sr}&sig=${encodeURIComponent(sig)}&se=${expiresOn}${keyName ? `&skn=${encodeURIComponent(keyName)}` : ''}`;
}

const authMethodSas = JSON.stringify({ scope: 'device', type: 'sas', issuer: 'iothub', acceptingIpFilterRule: null });

export class IotHubRouter {
  constructor({ eventHubsRouter = null, storageRouter = null, serviceBusSend = null } = {}) {
    this.hubs = new Map();
    this.eventHubs = eventHubsRouter ?? createEventHubsRouter();
    this.storageRouter = storageRouter;
    this.serviceBusSend = serviceBusSend;
  }

  registerHub({ hubName, hostName, resourceId, properties = {}, policies }) {
    const name = String(hubName);
    const existing = this.hubs.get(hubKey(name));
    const hub = existing ?? {
      hubName: name,
      devices: new Map(),
      twins: new Map(),
      telemetry: [],
      deliveries: [],
      c2d: new Map(),
      feedback: [],
      feedbackHistory: [],
      feedbackLocks: new Map(),
      sessions: new Map(),
      methodWaiters: new Map(),
      subscriptionWaiters: new Set(),
      storageBatches: new Map(),
      sequence: 0,
    };
    hub.policies = policies;
    hub.hubName = name;
    hub.resourceId = resourceId;
    hub.hostName = hostName ?? `${name}.azure-devices.net`;
    hub.properties = structuredClone(properties ?? {});
    hub.routing = compileRouting(hub.properties.routing);
    hub.builtIn = this.registerBuiltInEndpoint(hub, existing?.builtIn);
    this.hubs.set(hubKey(name), hub);
  }

  registerBuiltInEndpoint(hub, previous) {
    const events = hub.properties.eventHubEndpoints?.events ?? {};
    let namespaceName = `iothub-ns-${hub.hubName}`;
    try {
      if (events.endpoint) namespaceName = new URL(events.endpoint).hostname.split('.')[0] || namespaceName;
    } catch { /* A malformed endpoint keeps the default namespace name. */ }
    const partitionCount = Number.isInteger(events.partitionCount) && events.partitionCount > 0 ? events.partitionCount : 4;
    const builtIn = { namespaceName, eventHubName: hub.hubName, partitionCount, createdNamespace: previous?.createdNamespace ?? false };
    if (previous && (previous.namespaceName !== namespaceName || previous.partitionCount !== partitionCount)) this.unregisterBuiltInEndpoint(previous);
    if (!this.eventHubs.namespaces.has(namespaceName.toLowerCase())) {
      this.eventHubs.registerNamespace({ namespaceName });
      builtIn.createdNamespace = true;
    }
    if (this.eventHubs.getEventHub(namespaceName, hub.hubName).error) {
      this.eventHubs.registerEventHub({ namespaceName, eventHubName: hub.hubName, partitionCount, messageRetentionInDays: events.retentionTimeInDays ?? 1 });
    }
    return builtIn;
  }

  unregisterBuiltInEndpoint(builtIn) {
    this.eventHubs.unregisterEventHub({ namespaceName: builtIn.namespaceName, eventHubName: builtIn.eventHubName });
    const namespace = this.eventHubs.namespaces.get(builtIn.namespaceName.toLowerCase());
    if (builtIn.createdNamespace && namespace && namespace.eventHubs.size === 0) this.eventHubs.unregisterNamespace(builtIn.namespaceName);
  }

  unregisterHub(hubName) {
    const hub = this.hubs.get(hubKey(hubName));
    if (!hub) return;
    for (const session of hub.sessions.values()) session.close();
    for (const waiter of hub.methodWaiters.values()) waiter.cancel();
    this.unregisterBuiltInEndpoint(hub.builtIn);
    this.hubs.delete(hubKey(hubName));
  }

  hubForHost(host) {
    const hostname = String(host ?? '').split(':')[0].toLowerCase();
    const byHost = [...this.hubs.values()].find(hub => String(hub.hostName).toLowerCase() === hostname);
    if (byHost) return byHost;
    return this.hubs.get(hubKey(hubFromHost(host)));
  }

  hub(hubName) {
    return this.hubs.get(hubKey(hubName)) ?? null;
  }

  listTelemetry(hubName) {
    return [...(this.hub(hubName)?.telemetry ?? [])];
  }

  listRoutingDeliveries(hubName) {
    return [...(this.hub(hubName)?.deliveries ?? [])];
  }

  listFeedback(hubName) {
    return [...(this.hub(hubName)?.feedbackHistory ?? [])];
  }

  routingErrors(hubName) {
    return [...(this.hub(hubName)?.routing.errors ?? [])];
  }

  builtInEndpoint(hubName) {
    const hub = this.hub(hubName);
    if (!hub) return null;
    const { eventHub } = this.eventHubs.getEventHub(hub.builtIn.namespaceName, hub.builtIn.eventHubName);
    return { namespaceName: hub.builtIn.namespaceName, eventHubName: hub.builtIn.eventHubName, partitionIds: eventHub?.partitionIds ?? [] };
  }

  listBuiltInEvents(hubName) {
    const hub = this.hub(hubName);
    const { eventHub } = hub ? this.eventHubs.getEventHub(hub.builtIn.namespaceName, hub.builtIn.eventHubName) : {};
    if (!eventHub) return [];
    return [...eventHub.partitions.values()].flat().sort((a, b) => a.enqueuedTimeUtc.localeCompare(b.enqueuedTimeUtc));
  }

  // MQTT CONNECT: returns the hub and identity, or an MQTT 3.1.1 CONNACK return code.
  authenticateDevice({ clientId, username, sasToken }, record) {
    const match = /^([^/]+)\/([^/]+)\/(.*)$/.exec(String(username ?? ''));
    if (!match || sasToken === undefined || sasToken === null) return { returnCode: 4 };
    const [, host, deviceId, rest] = match;
    if (rest && !rest.startsWith('?') && rest.split('/')[0] !== '') return { returnCode: 2, reason: 'Module identities are not supported locally.' };
    if (deviceId !== clientId) return { returnCode: 2 };
    const hub = this.hubForHost(host);
    if (!hub) return { returnCode: 5 };
    const identity = hub.devices.get(deviceId);
    // Copy the slice so the recorder does not retain the CONNECT username.
    record?.(hub.resourceId ?? hub.hubName, identity && deviceId.length <= 128
      ? Buffer.from(deviceId, 'utf16le').toString('utf16le') : null);
    if (!identity || identity.status === 'disabled') return { returnCode: 5 };
    const fields = parseSasToken(sasToken);
    if (!fields || !/^\d+$/.test(fields.se) || Number(fields.se) * 1000 <= Date.now()) return { returnCode: 5 };
    const resource = withoutTrailing(String(safeDecode(fields.sr) ?? '').toLowerCase(), '/');
    const deviceResource = `${hub.hostName}/devices/${deviceId}`.toLowerCase();
    let keys = [];
    if (fields.skn) {
      const policy = (hub.policies?.() ?? hub.properties.authorizationPolicies ?? []).find(item => item.keyName === safeDecode(fields.skn));
      if (policy && /DeviceConnect/i.test(String(policy.rights ?? '')) && [hub.hostName.toLowerCase(), deviceResource].includes(resource)) {
        keys = [policy.primaryKey, policy.secondaryKey];
      }
    } else if (identity.authentication?.type === 'sas' && resource === deviceResource) {
      keys = [identity.authentication.symmetricKey?.primaryKey, identity.authentication.symmetricKey?.secondaryKey];
    }
    if (!signatureMatches(fields, keys)) return { returnCode: 5 };
    return { hub, deviceId, identity };
  }

  setConnectionState(hub, deviceId, connected) {
    const identity = hub.devices.get(deviceId);
    if (!identity) return;
    identity.connectionState = connected ? 'Connected' : 'Disconnected';
    identity.connectionStateUpdatedTime = now();
    if (connected) identity.lastActivityTime = identity.connectionStateUpdatedTime;
    identity.etag = etagFor(identity);
    const twin = hub.twins.get(deviceId);
    if (twin) {
      twin.connectionState = identity.connectionState;
      twin.lastActivityTime = identity.lastActivityTime;
      twin.deviceEtag = identity.etag;
      twin.etag = etagFor(twin);
    }
  }

  attachSession(hub, deviceId, session) {
    const previous = hub.sessions.get(deviceId);
    hub.sessions.set(deviceId, session);
    if (previous && previous !== session) previous.close();
    this.setConnectionState(hub, deviceId, true);
  }

  detachSession(hub, deviceId, session) {
    if (hub.sessions.get(deviceId) !== session) return;
    hub.sessions.delete(deviceId);
    for (const message of this.queue(hub, deviceId)) {
      if (message.session === session) this.releaseC2D(hub, deviceId, message);
    }
    this.setConnectionState(hub, deviceId, false);
  }

  sessionSubscribed(hub, deviceId) {
    for (const waiter of [...hub.subscriptionWaiters]) {
      if (waiter.deviceId === deviceId) waiter.check();
    }
    this.dispatchC2D(hub, deviceId);
  }

  ingestDeviceMessage(hub, deviceId, { body, properties = {}, systemProperties = {} }) {
    this.setConnectionState(hub, deviceId, true);
    const identity = hub.devices.get(deviceId);
    const enqueuedTime = now();
    const message = {
      deviceId,
      body: Buffer.isBuffer(body) ? body : Buffer.from(body ?? ''),
      properties: { ...properties },
      systemProperties: {
        ...Object.fromEntries(Object.entries(systemProperties).filter(([, value]) => value !== undefined && value !== null)),
        connectionDeviceId: deviceId,
        connectionDeviceGenerationId: identity?.generationId,
        connectionAuthMethod: authMethodSas,
        enqueuedTime,
      },
    };
    hub.telemetry.push({
      deviceId,
      enqueuedTime,
      contentType: message.systemProperties.contentType ?? null,
      contentEncoding: message.systemProperties.contentEncoding ?? null,
      messageId: message.systemProperties.messageId ?? null,
      correlationId: message.systemProperties.correlationId ?? null,
      properties: message.properties,
      systemProperties: message.systemProperties,
      body: decodeBody(message.body, message.systemProperties.contentType),
    });
    if (hub.telemetry.length > maxRecords) hub.telemetry.splice(0, hub.telemetry.length - maxRecords);
    const twin = hub.twins.get(deviceId);
    for (const target of selectEndpoints(hub.routing, message, twin, hub.hubName)) this.deliver(hub, message, twin, target);
    return message;
  }

  recordDelivery(hub, record) {
    hub.deliveries.push({ time: now(), ...record });
    if (hub.deliveries.length > maxRecords) hub.deliveries.splice(0, hub.deliveries.length - maxRecords);
  }

  eventFor(message, properties, partitionId) {
    const sp = message.systemProperties;
    return {
      body: decodeBody(message.body, messageBodyIsJson(message) ? 'application/json' : sp.contentType),
      properties,
      ...(partitionId === undefined ? { partitionKey: message.deviceId } : { partitionId }),
      ...(sp.messageId ? { messageId: sp.messageId } : {}),
      systemProperties: Object.fromEntries(Object.entries({
        'iothub-connection-device-id': message.deviceId,
        'iothub-connection-auth-method': sp.connectionAuthMethod,
        'iothub-connection-auth-generation-id': sp.connectionDeviceGenerationId,
        'iothub-enqueuedtime': sp.enqueuedTime,
        'iothub-message-source': 'Telemetry',
        'message-id': sp.messageId,
        'correlation-id': sp.correlationId,
        'user-id': sp.userId,
        'content-type': sp.contentType,
        'content-encoding': sp.contentEncoding,
      }).filter(([, value]) => value !== undefined && value !== null)),
    };
  }

  deliver(hub, message, twin, { endpointName, route }) {
    const properties = enrichProperties(hub.routing, endpointName, message, twin, hub.hubName);
    const base = { route, endpointName, deviceId: message.deviceId, messageId: message.systemProperties.messageId ?? null };
    if (String(endpointName).toLowerCase() === 'events') {
      const partitionId = String(partitionFor(message.deviceId, hub.builtIn.partitionCount));
      const result = this.eventHubs.publish({ namespaceName: hub.builtIn.namespaceName, eventHubName: hub.builtIn.eventHubName,
        event: this.eventFor(message, properties, partitionId) });
      return this.recordDelivery(hub, { ...base, endpointType: 'builtInEvents', status: result.error ? 'failed' : 'delivered',
        ...(result.error ? { reason: result.error.message } : { partitionId, sequenceNumber: result.event.sequenceNumber }) });
    }
    const entry = hub.routing.endpoints.get(String(endpointName).toLowerCase());
    if (!entry) return this.recordDelivery(hub, { ...base, endpointType: null, status: 'failed', reason: `Routing endpoint '${endpointName}' is not defined.` });
    const { type, endpoint } = entry;
    const record = { ...base, endpointType: type };
    if (type === 'eventHubs') {
      const target = messagingTarget(endpoint);
      if (!target) return this.recordDelivery(hub, { ...record, status: 'failed', reason: 'The Event Hubs endpoint has no resolvable namespace and entity path.' });
      const result = this.eventHubs.publish({ namespaceName: target.namespaceName, eventHubName: target.entityPath, event: this.eventFor(message, properties) });
      if (result.error) {
        return this.recordDelivery(hub, { ...record, target, status: 'gap',
          reason: `The event hub ${target.namespaceName}/${target.entityPath} is not registered in the local Event Hubs emulation (${result.error.code}).` });
      }
      return this.recordDelivery(hub, { ...record, target, status: 'delivered', partitionId: result.event.partitionId, sequenceNumber: result.event.sequenceNumber });
    }
    if (type === 'serviceBusQueues' || type === 'serviceBusTopics') {
      const target = messagingTarget(endpoint);
      if (!this.serviceBusSend) {
        return this.recordDelivery(hub, { ...record, target, status: 'gap',
          reason: 'Service Bus routing endpoints are recorded only; the local Service Bus broker is the official emulator container and is not reachable in-process.' });
      }
      try {
        this.serviceBusSend({ ...target, entityType: type === 'serviceBusQueues' ? 'queue' : 'topic', message: { body: message.body, properties, systemProperties: message.systemProperties } });
        return this.recordDelivery(hub, { ...record, target, status: 'delivered' });
      } catch (cause) {
        return this.recordDelivery(hub, { ...record, target, status: 'failed', reason: cause.message });
      }
    }
    if (type === 'storageContainers') return this.deliverToStorage(hub, message, properties, endpoint, record);
    return this.recordDelivery(hub, { ...record, status: 'gap', reason: `Routing endpoint type '${type}' is not emulated locally.` });
  }

  deliverToStorage(hub, message, properties, endpoint, record) {
    const target = storageTarget(endpoint);
    if (!target) return this.recordDelivery(hub, { ...record, status: 'failed', reason: 'The storage endpoint has no resolvable account and container.' });
    if (!this.storageRouter?.account(target.accountName)) {
      return this.recordDelivery(hub, { ...record, target, status: 'gap', reason: `Storage account ${target.accountName} is not registered in the local Storage emulation.` });
    }
    const partition = partitionFor(message.deviceId, hub.builtIn.partitionCount);
    const blobName = storageBlobName(endpoint.fileNameFormat, { hubName: hub.hubName, partition, time: message.systemProperties.enqueuedTime });
    const sp = message.systemProperties;
    const line = JSON.stringify({
      EnqueuedTimeUtc: sp.enqueuedTime,
      Properties: properties,
      SystemProperties: Object.fromEntries(Object.entries({
        connectionDeviceId: message.deviceId,
        connectionAuthMethod: sp.connectionAuthMethod,
        connectionDeviceGenerationId: sp.connectionDeviceGenerationId,
        contentType: sp.contentType,
        contentEncoding: sp.contentEncoding,
        enqueuedTime: sp.enqueuedTime,
        messageId: sp.messageId,
        correlationId: sp.correlationId,
      }).filter(([, value]) => value !== undefined && value !== null)),
      Body: messageBodyIsJson(message) ? decodeBody(message.body, 'application/json') : message.body.toString('base64'),
    });
    // IoT Hub batches messages per time window into one blob, so the current window's blob is rewritten with every message.
    const batchKey = `${String(endpoint.name).toLowerCase()}\0${partition}`;
    const batch = hub.storageBatches.get(batchKey);
    const lines = batch?.blobName === blobName ? [...batch.lines, line] : [line];
    try {
      this.storageRouter.writeSystemBlob({ ...target, blobName, body: Buffer.from(`${lines.join('\n')}\n`) });
      hub.storageBatches.set(batchKey, { blobName, lines });
      const encoding = String(endpoint.encoding ?? 'avro').toLowerCase();
      return this.recordDelivery(hub, { ...record, target, status: 'delivered', blobName,
        ...(encoding === 'json' ? {} : { gap: `Encoding '${endpoint.encoding ?? 'avro'}' is written as JSON lines locally.` }) });
    } catch (cause) {
      return this.recordDelivery(hub, { ...record, target, status: 'failed', reason: cause.code ?? cause.message });
    }
  }

  twinDocument(hub, deviceId) {
    const twin = hub.twins.get(deviceId);
    return twin ? { desired: withoutMetadata(twin.properties.desired), reported: withoutMetadata(twin.properties.reported) } : null;
  }

  patchReported(hub, deviceId, patch) {
    const twin = hub.twins.get(deviceId);
    if (!twin) throw invalidRequest('DeviceNotFound', 'Device twin was not found.');
    ensureObject(patch, 'InvalidArgument', 'Reported properties patch must be a JSON object.');
    const { $version, $metadata, ...changes } = patch;
    deleteNullsMerge(twin.properties.reported, changes);
    twin.properties.reported.$version = (twin.properties.reported.$version ?? 0) + 1;
    twin.version += 1;
    twin.etag = etagFor(twin);
    return twin.properties.reported.$version;
  }

  notifyDesired(hub, deviceId, patch) {
    hub.sessions.get(deviceId)?.deliverDesired(patch);
  }

  queue(hub, deviceId) {
    if (!hub.c2d.has(deviceId)) hub.c2d.set(deviceId, []);
    return hub.c2d.get(deviceId);
  }

  maxDeliveryCount(hub) {
    const value = hub.properties.cloudToDevice?.maxDeliveryCount;
    return Number.isInteger(value) && value > 0 ? value : 10;
  }

  addFeedback(hub, message, statusCode, description) {
    if (!(statusCode === 'Success' ? ['positive', 'full'] : ['negative', 'full']).includes(message.ack)) return;
    const record = {
      originalMessageId: message.messageId,
      description,
      deviceGenerationId: hub.devices.get(message.deviceId)?.generationId ?? null,
      deviceId: message.deviceId,
      enqueuedTimeUtc: now(),
      statusCode,
    };
    hub.feedback.push(record);
    hub.feedbackHistory.push(record);
    if (hub.feedbackHistory.length > maxRecords) hub.feedbackHistory.splice(0, hub.feedbackHistory.length - maxRecords);
  }

  removeC2D(hub, deviceId, message) {
    const queue = this.queue(hub, deviceId);
    const index = queue.indexOf(message);
    if (index >= 0) queue.splice(index, 1);
  }

  releaseC2D(hub, deviceId, message) {
    message.state = 'enqueued';
    message.lockToken = null;
    message.session = null;
    if (message.deliveryCount >= this.maxDeliveryCount(hub)) {
      this.removeC2D(hub, deviceId, message);
      this.addFeedback(hub, message, 'DeliveryCountExceeded', 'Message delivery count exceeded');
    }
  }

  housekeepC2D(hub, deviceId) {
    const time = Date.now();
    for (const message of [...this.queue(hub, deviceId)]) {
      if (message.expiresAt <= time && message.state !== 'locked-mqtt') {
        this.removeC2D(hub, deviceId, message);
        this.addFeedback(hub, message, 'Expired', 'Message expired');
      } else if (message.state === 'locked-http' && message.lockedUntil <= time) {
        this.releaseC2D(hub, deviceId, message);
      }
    }
  }

  sendCloudToDevice(hub, deviceId, { body, properties = {}, messageId, correlationId, userId, ack = 'none', expiryTimeUtc, contentType, contentEncoding }) {
    const identity = hub.devices.get(deviceId);
    if (!identity) return { status: 404, code: 'DeviceNotFound', message: `Device '${deviceId}' was not found.` };
    const ackValue = String(ack ?? 'none').toLowerCase();
    if (!['none', 'positive', 'negative', 'full'].includes(ackValue)) return { status: 400, code: 'ArgumentInvalid', message: 'iothub-ack must be none, positive, negative or full.' };
    this.housekeepC2D(hub, deviceId);
    const queue = this.queue(hub, deviceId);
    if (queue.length >= maxC2DQueueDepth) {
      return { status: 403, code: 'DeviceMaximumQueueDepthExceeded', message: `The device queue for '${deviceId}' already holds ${maxC2DQueueDepth} messages.` };
    }
    const ttl = isoDurationMs(hub.properties.cloudToDevice?.defaultTtlAsIso8601, 3600_000);
    const explicitExpiry = expiryTimeUtc ? Date.parse(expiryTimeUtc) : NaN;
    const message = {
      deviceId,
      messageId: messageId ?? randomUUID(),
      correlationId: correlationId ?? null,
      userId: userId ?? null,
      contentType: contentType ?? null,
      contentEncoding: contentEncoding ?? null,
      ack: ackValue,
      to: `/devices/${deviceId}/messages/deviceBound`,
      body: Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body ?? null)),
      properties: { ...properties },
      enqueuedTime: now(),
      expiresAt: Number.isFinite(explicitExpiry) ? explicitExpiry : Date.now() + ttl,
      sequenceNumber: ++hub.sequence,
      deliveryCount: 0,
      state: 'enqueued',
      lockToken: null,
      session: null,
    };
    queue.push(message);
    identity.cloudToDeviceMessageCount = queue.length;
    this.dispatchC2D(hub, deviceId);
    return { messageId: message.messageId };
  }

  dispatchC2D(hub, deviceId) {
    const session = hub.sessions.get(deviceId);
    if (!session?.canReceiveC2D()) return;
    this.housekeepC2D(hub, deviceId);
    for (const message of [...this.queue(hub, deviceId)]) {
      if (message.state !== 'enqueued') continue;
      message.state = 'locked-mqtt';
      message.session = session;
      message.deliveryCount += 1;
      message.lockToken = randomUUID();
      Promise.resolve(session.deliverC2D(message)).then(delivered => {
        if (message.session !== session) return;
        if (delivered) this.completeC2D(hub, deviceId, message.lockToken);
        else this.releaseC2D(hub, deviceId, message);
      });
    }
  }

  receiveC2D(hub, deviceId) {
    this.housekeepC2D(hub, deviceId);
    const message = this.queue(hub, deviceId).find(item => item.state === 'enqueued');
    if (!message) return null;
    message.state = 'locked-http';
    message.deliveryCount += 1;
    message.lockToken = randomUUID();
    message.lockedUntil = Date.now() + httpLockMs;
    return message;
  }

  settleC2D(hub, deviceId, lockToken, outcome) {
    this.housekeepC2D(hub, deviceId);
    const message = this.queue(hub, deviceId).find(item => item.lockToken && item.lockToken === lockToken);
    if (!message) return false;
    if (outcome === 'abandon') {
      this.releaseC2D(hub, deviceId, message);
    } else {
      this.removeC2D(hub, deviceId, message);
      if (outcome === 'complete') this.addFeedback(hub, message, 'Success', 'Success');
      else this.addFeedback(hub, message, 'Rejected', 'Message rejected');
    }
    const identity = hub.devices.get(deviceId);
    if (identity) identity.cloudToDeviceMessageCount = this.queue(hub, deviceId).length;
    if (outcome === 'abandon') this.dispatchC2D(hub, deviceId);
    return true;
  }

  completeC2D(hub, deviceId, lockToken) {
    return this.settleC2D(hub, deviceId, lockToken, 'complete');
  }

  purgeC2D(hub, deviceId) {
    const queue = this.queue(hub, deviceId);
    const purged = queue.splice(0, queue.length);
    for (const message of purged) {
      message.session = null;
      this.addFeedback(hub, message, 'Purged', 'Message purged');
    }
    const identity = hub.devices.get(deviceId);
    if (identity) identity.cloudToDeviceMessageCount = 0;
    return purged.length;
  }

  receiveFeedback(hub) {
    const time = Date.now();
    for (const [token, lock] of hub.feedbackLocks) {
      if (lock.lockedUntil <= time) {
        hub.feedback.unshift(...lock.records);
        hub.feedbackLocks.delete(token);
      }
    }
    if (hub.feedback.length === 0) return null;
    const records = hub.feedback.splice(0, hub.feedback.length);
    const lockToken = randomUUID();
    hub.feedbackLocks.set(lockToken, { records, lockedUntil: time + httpLockMs });
    return { lockToken, records };
  }

  async invokeMethod(hub, deviceId, { methodName, payload = null, responseTimeoutInSeconds = 30, connectTimeoutInSeconds = 0 }) {
    if (!hub.devices.has(deviceId)) return { status: 404, body: { Message: `Device '${deviceId}' was not found.`, ExceptionMessage: '', ExceptionType: 'DeviceNotFound' } };
    if (typeof methodName !== 'string' || !methodName || methodName.length > 100) {
      return methodError(400, 400004, 'The method name is required and must be at most 100 characters.');
    }
    if (!Number.isInteger(responseTimeoutInSeconds) || responseTimeoutInSeconds < 5 || responseTimeoutInSeconds > 300
      || !Number.isInteger(connectTimeoutInSeconds) || connectTimeoutInSeconds < 0 || connectTimeoutInSeconds > 300) {
      return methodError(400, 400004, 'responseTimeoutInSeconds must be 5 to 300 and connectTimeoutInSeconds 0 to 300.');
    }
    const ready = () => hub.sessions.get(deviceId)?.canReceiveMethods() ? hub.sessions.get(deviceId) : null;
    let session = ready();
    if (!session && connectTimeoutInSeconds > 0) {
      session = await new Promise(resolve => {
        const waiter = { deviceId, check: () => { const found = ready(); if (found) finish(found); } };
        const timer = setTimeout(() => finish(null), connectTimeoutInSeconds * 1000);
        function finish(value) { clearTimeout(timer); hub.subscriptionWaiters.delete(waiter); resolve(value); }
        hub.subscriptionWaiters.add(waiter);
      });
    }
    if (!session) {
      return methodError(404, 404103, 'Timed out waiting for device to connect.', { timeout: methodTimeoutLabel(connectTimeoutInSeconds) });
    }
    const rid = (++hub.sequence).toString(16);
    const key = `${deviceId}\0${rid}`;
    const response = new Promise(resolve => {
      const timer = setTimeout(() => {
        hub.methodWaiters.delete(key);
        resolve(methodError(504, 504101, 'Timed out waiting for the response from device.', { timeout: methodTimeoutLabel(responseTimeoutInSeconds) }));
      }, responseTimeoutInSeconds * 1000);
      hub.methodWaiters.set(key, {
        resolve: value => { clearTimeout(timer); hub.methodWaiters.delete(key); resolve(value); },
        cancel: () => { clearTimeout(timer); hub.methodWaiters.delete(key); resolve(methodError(404, 404001, 'The IoT Hub was removed.')); },
      });
    });
    session.deliverMethod(methodName, rid, Buffer.from(JSON.stringify(payload)));
    return response;
  }

  resolveMethodResponse(hub, deviceId, rid, status, body) {
    const waiter = hub.methodWaiters.get(`${deviceId}\0${rid}`);
    if (!waiter) return false;
    let payload = null;
    const text = body.toString('utf8');
    if (text) {
      try {
        payload = parseBoundedJson(text);
      } catch {
        payload = text;
      }
    }
    waiter.resolve({ status: 200, body: { status, payload } });
    return true;
  }

  handler() {
    return async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const method = req.method.toUpperCase();
      const eventHubsPath = url.pathname.startsWith('/_globalstack/event-hubs/');
      if (!eventHubsPath) {
        const versionError = requireApiVersion(url);
        if (versionError) return sendError(res, versionError.status, versionError.code, versionError.message);
      }
      const authError = requireAuth(req);
      if (authError) return sendError(res, authError.status, authError.code, authError.message);
      // The built-in events endpoint and custom Event Hubs endpoints are readable through the local Event Hubs REST surface.
      if (eventHubsPath) return this.eventHubs.handler()(req, res);

      const hub = this.hubForHost(requestHost(req));
      if (!hub) return sendError(res, 404, 'IotHubNotFound', 'The IoT Hub host was not found.');
      let parts;
      try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
      catch { return sendError(res, 400, 'InvalidRequest', 'Malformed percent-encoding in request path.'); }
      const lowerParts = parts.map(part => part.toLowerCase());

      try {
        if (parts[0] === '_globalstack' && parts[1] === 'routing' && method === 'GET') {
          return sendJson(res, 200, { value: hub.deliveries, errors: hub.routing.errors, builtInEndpoint: this.builtInEndpoint(hub.hubName) });
        }

        if (lowerParts[0] === 'messages' && lowerParts[1] === 'servicebound' && lowerParts[2] === 'feedback') {
          if (method === 'GET' && parts.length === 3) {
            const batch = this.receiveFeedback(hub);
            if (!batch) return sendJson(res, 204);
            return sendJson(res, 200, batch.records, { etag: `"${batch.lockToken}"`, 'iothub-enqueuedtime': now() });
          }
          const lockToken = String(parts[3] ?? '').replace(/^"|"$/g, '');
          const lock = hub.feedbackLocks.get(lockToken);
          if (!lock) return sendError(res, 412, 'PreconditionFailed', 'The feedback lock token is not valid or has expired.');
          if (method === 'DELETE' && parts.length === 4) {
            hub.feedbackLocks.delete(lockToken);
            return sendJson(res, 204);
          }
          if (method === 'POST' && lowerParts[4] === 'abandon') {
            hub.feedbackLocks.delete(lockToken);
            hub.feedback.unshift(...lock.records);
            return sendJson(res, 204);
          }
        }

        if (parts[0] === 'devices') {
          const deviceId = parts[1];
          if (method === 'GET' && parts.length === 1) return sendJson(res, 200, { value: [...hub.devices.values()] });
          if (method === 'POST' && parts[1] === 'query') {
            const body = ensureObject(await readBody(req), 'InvalidRequestBody', 'Query payload must be an object.');
            return sendJson(res, 200, { value: queryDevices(hub, body.query) });
          }
          if (!deviceId) return sendError(res, 400, 'InvalidDeviceId', 'Device id is required.');

          if (method === 'PUT' && parts.length === 2) {
            const body = ensureObject(await readBody(req), 'InvalidRequestBody', 'Device identity payload must be an object.');
            const identity = identityFromBody(deviceId, body, hub.devices.get(deviceId));
            hub.devices.set(deviceId, identity);
            hub.twins.set(deviceId, twinFromIdentity(identity, hub.twins.get(deviceId)));
            if (identity.status === 'disabled') hub.sessions.get(deviceId)?.close();
            return sendJson(res, 200, identity, { etag: identity.etag });
          }
          if (method === 'GET' && parts.length === 2) {
            const identity = hub.devices.get(deviceId);
            if (!identity) return sendError(res, 404, 'DeviceNotFound', `Device '${deviceId}' was not found.`);
            return sendJson(res, 200, identity, { etag: identity.etag });
          }
          if (method === 'DELETE' && parts.length === 2) {
            if (!hub.devices.has(deviceId)) return sendError(res, 404, 'DeviceNotFound', `Device '${deviceId}' was not found.`);
            const session = hub.sessions.get(deviceId);
            hub.devices.delete(deviceId);
            hub.twins.delete(deviceId);
            hub.c2d.delete(deviceId);
            session?.close();
            return sendJson(res, 204);
          }
          if (method === 'DELETE' && lowerParts[2] === 'commands' && parts.length === 3) {
            if (!hub.devices.has(deviceId)) return sendError(res, 404, 'DeviceNotFound', `Device '${deviceId}' was not found.`);
            return sendJson(res, 200, { totalMessagesPurged: this.purgeC2D(hub, deviceId), deviceId, moduleId: null });
          }
          if (method === 'POST' && parts[2] === 'messages' && parts[3] === 'events') {
            const identity = hub.devices.get(deviceId);
            if (!identity) return sendError(res, 404, 'DeviceNotFound', `Device '${deviceId}' was not found.`);
            if (identity.status === 'disabled') return sendError(res, 403, 'DeviceDisabled', `Device '${deviceId}' is disabled.`);
            const body = await readRaw(req);
            const header = name => req.headers[name] === undefined ? undefined : String(req.headers[name]);
            this.ingestDeviceMessage(hub, deviceId, {
              body,
              properties: Object.fromEntries(Object.entries(req.headers)
                .filter(([key]) => key.startsWith('iothub-app-'))
                .map(([key, value]) => [key.slice('iothub-app-'.length), String(value)])),
              systemProperties: {
                messageId: header('iothub-messageid'),
                correlationId: header('iothub-correlationid'),
                userId: header('iothub-userid'),
                contentType: header('iothub-contenttype') ?? header('content-type'),
                contentEncoding: header('iothub-contentencoding'),
              },
            });
            return sendJson(res, 204);
          }
          if (parts[2] === 'messages' && lowerParts[3] === 'devicebound') {
            const identity = hub.devices.get(deviceId);
            if (!identity) return sendError(res, 404, 'DeviceNotFound', `Device '${deviceId}' was not found.`);
            if (method === 'POST' && parts.length === 4) {
              const body = await readRaw(req, 64 * 1024);
              const result = this.sendCloudToDevice(hub, deviceId, {
                body,
                properties: Object.fromEntries(Object.entries(req.headers)
                  .filter(([key]) => key.startsWith('iothub-app-'))
                  .map(([key, value]) => [key.slice('iothub-app-'.length), String(value)])),
                messageId: req.headers['iothub-messageid'],
                correlationId: req.headers['iothub-correlationid'],
                userId: req.headers['iothub-userid'],
                ack: req.headers['iothub-ack'],
                expiryTimeUtc: req.headers['iothub-expiry'],
                contentType: req.headers['iothub-contenttype'] ?? req.headers['content-type'],
                contentEncoding: req.headers['iothub-contentencoding'],
              });
              if (result.status) return sendError(res, result.status, result.code, result.message);
              return sendJson(res, 204, undefined, { 'iothub-messageid': result.messageId });
            }
            if (method === 'GET' && parts.length === 4) {
              const message = this.receiveC2D(hub, deviceId);
              if (!message) return sendJson(res, 204);
              res.writeHead(200, {
                etag: `"${message.lockToken}"`,
                'iothub-messageid': message.messageId,
                'iothub-to': message.to,
                'iothub-deliverycount': String(message.deliveryCount),
                'iothub-enqueuedtime': message.enqueuedTime,
                'iothub-expiry': new Date(message.expiresAt).toISOString(),
                'iothub-sequencenumber': String(message.sequenceNumber),
                ...(message.correlationId ? { 'iothub-correlationid': message.correlationId } : {}),
                ...(message.userId ? { 'iothub-userid': message.userId } : {}),
                ...(message.contentType ? { 'content-type': message.contentType } : {}),
                ...Object.fromEntries(Object.entries(message.properties).map(([key, value]) => [`iothub-app-${key}`, value])),
                'content-length': message.body.length,
              });
              return res.end(message.body);
            }
            const lockToken = String(parts[4] ?? '').replace(/^"|"$/g, '');
            const reject = ['', 'true'].includes(url.searchParams.get('reject') ?? 'absent');
            let outcome = null;
            if (method === 'DELETE' && parts.length === 5) outcome = reject ? 'reject' : 'complete';
            if (method === 'POST' && lowerParts[5] === 'abandon') outcome = 'abandon';
            if (outcome) {
              if (!this.settleC2D(hub, deviceId, lockToken, outcome)) return sendError(res, 412, 'DeviceMessageLockLost', 'The message lock token is not valid or has expired.');
              return sendJson(res, 204);
            }
          }
        }

        if (parts[0] === 'twins') {
          const deviceId = parts[1];
          if (!deviceId) return sendError(res, 400, 'InvalidDeviceId', 'Device id is required.');
          const twin = hub.twins.get(deviceId);
          if (!twin) return sendError(res, 404, 'DeviceNotFound', `Device '${deviceId}' was not found.`);
          if (method === 'POST' && parts[2] === 'methods' && parts.length === 3) {
            const body = ensureObject(await readBody(req), 'InvalidRequestBody', 'Method invocation payload must be an object.');
            const result = await this.invokeMethod(hub, deviceId, body);
            return sendJson(res, result.status, result.body);
          }
          if (method === 'GET' && parts.length === 2) return sendJson(res, 200, twin, { etag: twin.etag });
          if ((method === 'PATCH' || method === 'PUT') && parts.length === 2) {
            const body = ensureObject(await readBody(req), 'InvalidRequestBody', 'Twin payload must be an object.');
            const desiredVersion = twin.properties.desired.$version ?? 1;
            const desiredPatch = body.properties?.desired;
            if (method === 'PUT') {
              twin.tags = structuredClone(body.tags ?? {});
              twin.properties.desired = { $metadata: {}, ...withoutMetadata(body.properties?.desired ?? {}) };
            } else {
              deleteNullsMerge(twin.tags, body.tags ?? {});
              deleteNullsMerge(twin.properties.desired, desiredPatch ?? {});
              deleteNullsMerge(twin.properties.reported, body.properties?.reported ?? {});
            }
            twin.version += 1;
            twin.properties.desired.$version = desiredVersion + 1;
            twin.etag = etagFor(twin);
            if (desiredPatch && typeof desiredPatch === 'object') {
              const { $version, $metadata, ...changes } = method === 'PUT' ? withoutMetadata(twin.properties.desired) : desiredPatch;
              this.notifyDesired(hub, deviceId, { ...structuredClone(changes), $version: twin.properties.desired.$version });
            }
            return sendJson(res, 200, twin, { etag: twin.etag });
          }
        }
      } catch (cause) {
        const status = cause.status >= 400 && cause.status < 500 ? cause.status : 500;
        return sendError(res, status, status === 500 ? 'InternalServerError' : cause.code ?? 'InvalidArgument', status === 500 ? 'The local service could not complete the request.' : cause.publicMessage ?? 'The request is invalid.');
      }

      return sendError(res, 404, 'RouteNotFound', `No IoT Hub data-plane route handled ${url.pathname}.`);
    };
  }
}

export function createIotHubRouter(options) {
  return new IotHubRouter(options);
}

export function createIotHubRouterServer(router = createIotHubRouter()) {
  return createServer(withHostAllowlist(router.handler()));
}
