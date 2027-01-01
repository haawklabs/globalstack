import { secretMatcher } from '../../core/src/local-keys.mjs';
import { createServer } from 'node:http';
import { outboundFetch } from './outbound-policy.mjs';
import { functionDestinationProblem, maxFunctionDeliveries } from './storage-event-delivery.mjs';
import { withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { URL } from 'node:url';
import { checkJsonShape, readRequestBody, refuseComplexJson } from '../../core/src/json-limits.mjs';

async function readBody(req) {
  const text = (await readRequestBody(req)).toString('utf8');
  if (!text) return null;
  checkJsonShape(text);
  try {
    return JSON.parse(text);
  } catch {
    return { __invalidJson: true, raw: text.slice(0, 500) };
  }
}

function sendJson(res, status, body, headers = {}) {
  if (status >= 400) res.explainError?.(body?.error ?? body);
  const payload = body === undefined ? '' : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    ...(payload ? { 'content-type': 'application/json' } : {}),
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function sendError(res, status, code, message) {
  sendJson(res, status, {
    error: {
      code,
      message,
    },
  });
}

function topicFromHost(host) {
  const hostname = String(host ?? '').split(':')[0];
  if (!hostname.endsWith('.eventgrid.azure.net')) return null;
  return hostname.split('.')[0] ?? null;
}

function validEventGridEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  for (const required of ['id', 'subject', 'eventType', 'eventTime', 'dataVersion']) {
    if (typeof event[required] !== 'string' || event[required].trim() === '') return false;
  }
  if (!Number.isFinite(Date.parse(event.eventTime))) return false;
  return Object.hasOwn(event, 'data');
}

function validCustomEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  for (const required of ['sub', 'type', 'ver']) {
    if (typeof event[required] !== 'string' || event[required].trim() === '') return false;
  }
  return Object.hasOwn(event, 'data');
}

// Events waiting for a function delivery slot. A publish beyond this is acknowledged and its function deliveries are dropped.
const maxQueuedFunctionEvents = 1000;

export class EventGridRouter {
  constructor({ store = null, report = message => console.error(String(message).replace(/\n|\r/g, '')) } = {}) {
    this.topics = new Map();
    this.events = new Map();
    this.subscriptions = new Map();
    this.report = report;
    this.store = store;
    // Set by the runtime; delivers to a native Functions worker's Event Grid trigger.
    this.functionsRouter = null;
    this.functionQueue = [];
    this.functionDeliveries = new Set();
    this.diagnostics = [];
  }

  recordFunctionDelivery({ topicName, subscriptionName, functionId, event }, state, reason) {
    this.diagnostics.push({ topicName, subscriptionName, eventId: event?.id ?? null, state, ...(reason ? { reason } : {}), at: new Date().toISOString() });
    if (this.diagnostics.length > 1000) this.diagnostics.shift();
    if (reason) this.report(`[globalstack] Event Grid subscription ${subscriptionName} on topic ${topicName} did not deliver to ${functionId}: ${reason}`);
  }

  // Event Grid acknowledges the publish and delivers to the function afterwards, one event per request.
  deliverToFunction(topicName, subscriptionName, functionId, events, overload) {
    for (const event of events) {
      const item = { topicName, subscriptionName, functionId, event };
      if (overload !== 'EventGridEvent') this.recordFunctionDelivery(item, 'dropped', 'only the EventGridEvent schema is delivered to functions');
      else if (!this.functionsRouter) this.recordFunctionDelivery(item, 'dropped', 'no Functions runtime is attached');
      else if (this.functionQueue.length >= maxQueuedFunctionEvents) this.recordFunctionDelivery(item, 'dropped', 'the function delivery queue is full');
      else this.functionQueue.push(item);
    }
    this.pumpFunctionDeliveries();
  }

  pumpFunctionDeliveries() {
    while (!this.disposed && this.functionDeliveries.size < maxFunctionDeliveries && this.functionQueue.length) {
      const item = this.functionQueue.shift();
      const delivery = this.deliverFunctionEvent(item).finally(() => { this.functionDeliveries.delete(delivery); this.pumpFunctionDeliveries(); });
      this.functionDeliveries.add(delivery);
    }
  }

  async deliverFunctionEvent(item) {
    const { topicName, functionId, event } = item;
    const owner = this.topics.get(topicName.toLowerCase());
    let result = { reason: functionDestinationProblem(this.store, functionId) };
    if (!result.reason) {
      // Event Grid stamps the topic's resource ID and the metadata version on each delivered event.
      const delivered = { ...event, topic: this.topics.get(topicName.toLowerCase())?.resourceId ?? event.topic, metadataVersion: '1' };
      try { result = await this.functionsRouter.deliverEventGrid(functionId, delivered); }
      catch { result = { reason: 'NativeEventGridUnavailable' }; }
    }
    if (!this.disposed && this.topics.get(topicName.toLowerCase()) === owner) this.recordFunctionDelivery(item, result?.reason ? 'failed' : 'delivered', result?.reason);
  }

  async settled() {
    while (this.functionDeliveries.size) await Promise.allSettled([...this.functionDeliveries]);
  }

  registerTopic({ topicName, host, key1, key2, resourceId }) {
    const name = String(topicName);
    const keys = new Set([key1, key2].filter(Boolean));
    this.topics.set(name.toLowerCase(), {
      topicName: name,
      host: host ?? `${name}.eastus-1.eventgrid.azure.net`,
      keys,
      resourceId: resourceId ?? null,
    });
    if (!this.events.has(name.toLowerCase())) this.events.set(name.toLowerCase(), []);
  }

  captureSnapshot() {
    return new Map(Array.from(this.topics, ([id, topic]) =>
      [id, { owner: topic.resourceId, entries: this.events.get(id) }]));
  }

  restoreSnapshot(saved) {
    const history = new Map();
    for (const [id, { owner, entries }] of saved) {
      if (!this.topics.has(id) || this.topics.get(id).resourceId !== owner || !Array.isArray(entries)) {
        throw new Error('Invalid topic history');
      }
      history.set(id, structuredClone(entries));
    }
    // Never enqueue published events again or restore delivery credentials.
    this.events = history;
  }

  publishedEvents(topicName) {
    return [...(this.events.get(String(topicName).toLowerCase()) ?? [])];
  }

  registerSubscription({ topicName, subscriptionName, destination }) {
    const key = String(topicName).toLowerCase();
    const existing = this.subscriptions.get(key) ?? [];
    const next = existing.filter(item => item.subscriptionName.toLowerCase() !== String(subscriptionName).toLowerCase());
    next.push({
      subscriptionName: String(subscriptionName),
      destination: destination ?? {},
    });
    this.subscriptions.set(key, next);
  }

  unregisterSubscription({ topicName, subscriptionName }) {
    const key = String(topicName).toLowerCase();
    const existing = this.subscriptions.get(key) ?? [];
    this.subscriptions.set(
      key,
      existing.filter(item => item.subscriptionName.toLowerCase() !== String(subscriptionName).toLowerCase()),
    );
  }

  unregisterTopic(topicName) {
    const id = String(topicName).toLowerCase();
    this.events.delete(id);
    this.functionQueue = this.functionQueue.filter(item => item.topicName.toLowerCase() !== id);
    this.diagnostics = this.diagnostics.filter(item => item.topicName.toLowerCase() !== id);
    this.topics.delete(id);
    this.subscriptions.delete(String(topicName).toLowerCase());
  }

  handler() {
    return refuseComplexJson(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const method = req.method.toUpperCase();
      const topicName = topicFromHost(req.headers.host);

      if (method === 'GET' && url.pathname.startsWith('/_globalstack/event-grid/topics/')) {
        const [, , , , topic, collection] = url.pathname.split('/');
        if (collection !== 'events') return sendError(res, 404, 'GlobalStackRouteNotImplemented', `No Event Grid inspection route handles ${url.pathname}.`);
        let decodedTopic;
        try { decodedTopic = decodeURIComponent(topic); }
        catch { return sendError(res, 400, 'InvalidRequest', 'Malformed percent-encoding in request path.'); }
        return sendJson(res, 200, {
          value: this.publishedEvents(decodedTopic),
        });
      }

      if (url.pathname !== '/api/events') {
        return sendError(res, 404, 'ResourceNotFound', `No Event Grid topic endpoint was found for ${url.pathname}.`);
      }

      if (method !== 'POST') {
        return sendError(res, 405, 'MethodNotAllowed', 'Event Grid topic publish supports POST.');
      }

      if (url.searchParams.get('api-version') !== '2018-01-01') {
        return sendError(res, 400, 'MissingApiVersionParameter', 'The api-version query parameter is required and must be 2018-01-01 for this Event Grid publish surface.');
      }

      if (!topicName) {
        return sendError(res, 404, 'ResourceNotFound', 'The Event Grid topic host was not found.');
      }

      const topic = this.topics.get(topicName.toLowerCase());
      if (!topic) {
        return sendError(res, 404, 'ResourceNotFound', `The Event Grid topic '${topicName}' was not found.`);
      }

      const key = req.headers['aeg-sas-key'];
      if (![...topic.keys].some(secretMatcher(key))) {
        return sendError(res, 401, 'Unauthorized', 'The aeg-sas-key header is missing or invalid for this Event Grid topic.');
      }

      const body = await readBody(req);
      if (this.topics.get(topicName.toLowerCase()) !== topic) {
        return sendError(res, 404, 'ResourceNotFound', 'The publishing topic changed during the request.');
      }
      if (body?.__invalidJson || !Array.isArray(body) || body.length === 0) {
        return sendError(res, 400, 'InvalidRequest', 'Event Grid publish requests must contain a non-empty JSON array of events.');
      }

      const overload = url.searchParams.get('overload') ?? 'EventGridEvent';
      if (!['EventGridEvent', 'customEvent'].includes(overload)) {
        return sendError(res, 400, 'InvalidRequest', `The event batch does not match the ${overload} schema.`);
      }
      const validator = overload === 'customEvent' ? validCustomEvent : validEventGridEvent;
      if (!body.every(validator)) {
        return sendError(res, 400, 'InvalidRequest', `The event batch does not match the ${overload} schema.`);
      }

      const existing = this.events.get(topicName.toLowerCase()) ?? [];
      for (const event of body) {
        existing.push({
          ...event,
          globalstackReceivedAt: new Date().toISOString(),
        });
      }
      this.events.set(topicName.toLowerCase(), existing);
      for (const subscription of this.subscriptions.get(topicName.toLowerCase()) ?? []) {
        const endpointType = String(subscription.destination?.endpointType ?? '');
        const endpointUrl = String(
          subscription.destination?.endpointUrl
          ?? subscription.destination?.properties?.endpointUrl
          ?? subscription.destination?.properties?.endpointBaseUrl
          ?? '',
        );
        if (this.disposed || this.topics.get(topicName.toLowerCase()) !== topic) break;
        if (endpointType === 'AzureFunction') {
          this.deliverToFunction(topicName, subscription.subscriptionName, String(subscription.destination?.properties?.resourceId ?? ''), body, overload);
          continue;
        }
        if (endpointType !== 'WebHook' || !endpointUrl) continue;
        try {
          await outboundFetch(endpointUrl, {
            outbound: { feature: 'eventGrid', resourceId: `topics/${topicName}/eventSubscriptions/${subscription.subscriptionName}` },
            method: 'POST',
            headers: {
              'content-type': 'application/json',
            },
            body: JSON.stringify(body),
          });
        } catch {
          // Delivery failures remain inspectable through Event Grid diagnostics, but should not break publish acknowledgements.
        }
      }
      return sendJson(res, 200);
    }, sendError);
  }
}

export function createEventGridRouter(options) {
  return new EventGridRouter(options);
}

export function createEventGridRouterServer(router = createEventGridRouter()) {
  return createServer(withHostAllowlist(router.handler()));
}
