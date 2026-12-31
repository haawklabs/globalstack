import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { armRequestAction } from './arm-authorization.mjs';
import { activeSubscriptionId, facadeOrigin, isPublicRoute, localIdentity, segments, sendError, sendJson } from './server-support.mjs';

const pageEvents = 200;
const startWindowMs = 90 * 24 * 3600 * 1000;
const claim = 'http://schemas.microsoft.com/identity/claims/';
const lower = value => String(value).toLowerCase();
const named = (value, localizedValue = value) => ({ value, localizedValue });

const selectable = new Set(['authorization', 'claims', 'correlationId', 'description', 'eventDataId', 'eventName', 'eventTimestamp', 'httpRequest', 'id', 'level',
  'operationId', 'operationName', 'properties', 'resourceGroupName', 'resourceProviderName', 'resourceId', 'status', 'submissionTimestamp', 'subStatus', 'subscriptionId']);
const otherFields = ['caller', 'category', 'channels', 'resourceType', 'tenantId'];
// The Azure CLI sends resourceId, caller and status as well as the documented properties.
const filterable = ['eventTimestamp', 'resourceGroupName', 'resourceUri', 'resourceId', 'resourceProvider', 'correlationId', 'caller', 'status'];
const otherFilters = ['eventSource', 'eventChannels'];

const refused = message => ({ status: 400, code: 'BadRequest', message });
const gap = message => ({ status: 501, code: 'NotImplemented', message });

function parseFilter(text, earliest) {
  if (!text) return refused('The filter criteria is not specified.');
  const clause = /\s*([A-Za-z]\w*)\s+([A-Za-z]+)\s+('(?:[^']|'')*'|[^\s'()]+)(?:\s+(and)\s|\s*$)/y;
  const clauses = [];
  for (let more = true; more;) {
    const match = clause.exec(text);
    if (!match) return gap("Only clauses of the form <property> <operator> '<value>' joined by 'and' are implemented for the activity log $filter.");
    const quoted = match[3].startsWith("'");
    clauses.push({ name: match[1], operator: match[2], quoted, value: quoted ? match[3].slice(1, -1).replaceAll("''", "'") : match[3] });
    more = Boolean(match[4]);
  }
  const wanted = {};
  for (const { name, operator, quoted, value } of clauses) {
    if (!filterable.includes(name)) {
      return [...filterable, ...otherFilters].some(known => lower(known) === lower(name))
        ? gap(`The activity log $filter property ${name} is not implemented.`) : refused(`The filter property: ${name} is not supported.`);
    }
    const time = name === 'eventTimestamp';
    if (!(time ? ['ge', 'le'] : ['eq']).includes(operator)) return gap(`The operator ${operator} is not implemented for ${name}.`);
    if (!time && !quoted) return gap(`The value of ${name} must be a quoted string.`);
    const key = time ? operator : name === 'resourceId' ? 'resourceUri' : name;
    if (Object.hasOwn(wanted, key)) return gap(`More than one ${name} clause is not implemented.`);
    wanted[key] = lower(value);
    if (!time) continue;
    // The Azure CLI sends UTC times without a zone.
    const parts = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3}(\d*))?)?(Z|[+-]\d\d:\d\d)?$/.exec(value);
    wanted[key] = parts ? Date.parse(parts[2] ? value : `${value}Z`) : NaN;
    // A finer time lies between two of the whole milliseconds that events have.
    if (/[1-9]/.test(parts?.[1] ?? '')) wanted[key] += 0.5;
    const day = Date.parse(value.slice(0, 10));
    // Date.parse reads 30 February as 2 March.
    if (Number.isNaN(wanted[key]) || Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) return gap('An eventTimestamp must be an ISO 8601 time.');
  }
  if (!(wanted.ge >= earliest)) return refused('The start time cannot be more than 90 days in the past.');
  if (wanted.le < wanted.ge) return gap('A time range that ends before it starts is not implemented.');
  const scopes = ['resourceProvider', 'resourceGroupName', 'resourceUri'].filter(name => Object.hasOwn(wanted, name)).length;
  if (scopes > 1) return refused('Only one of these parameters can be specified: EventSource, ResourceProvider, ResourceGroup, ResourceUri.');
  if (scopes && wanted.correlationId !== undefined) return gap('correlationId together with a resource, group or provider is not implemented.');
  return { wanted };
}

function parseSelect(text) {
  if (text === null) return {};
  const fields = text.split(',').map(item => item.trim());
  for (const field of fields) {
    if (selectable.has(field)) continue;
    return !field || [...selectable, ...otherFields].some(known => lower(known) === lower(field))
      ? gap(`The activity log $select item '${field}' is not implemented.`) : refused(`'${field}' is not a valid item for $select`);
  }
  return { fields: new Set(fields) };
}

const groupOf = scope => { const parts = scope.split('/'); return lower(parts[3]) === 'resourcegroups' ? parts[4] ?? '' : ''; };

/** The two events of one request, newest first, each with the key that orders it. */
function eventsOf(entry) {
  const status = entry.status >= 400 || entry.error ? 'Failed' : entry.status === 202 ? 'Accepted' : 'Succeeded';
  const key = (at, kind) => `${new Date(at).toISOString()}.${String(entry.sequence).padStart(12, '0')}.${kind}`;
  return [{ entry, status, at: entry.end, id: entry.endId, ended: true, key: key(entry.end, 1) },
    { entry, status: 'Started', at: entry.start, id: entry.beginId, ended: false, key: key(entry.start, 0) }];
}

function eventBody({ entry, status, at, id, ended }) {
  const { action, scope, caller, tenant, correlation } = entry;
  const words = action.split('/'), provider = words[0], subscription = scope.split('/')[2];
  // An action on a provider itself, such as register, has no resource type.
  const type = words.slice(0, words.at(-1) === 'action' || lower(words.at(-2)) === 'deletequerykey' ? -2 : -1);
  const reason = STATUS_CODES[entry.status] ?? String(entry.status), statusCode = reason.replaceAll(' ', '');
  const time = new Date(at).toISOString();
  return {
    authorization: { action, scope },
    caller,
    channels: 'Operation',
    claims: { [`${claim}objectidentifier`]: entry.objectId, [`${claim}tenantid`]: tenant },
    correlationId: correlation,
    description: '',
    eventDataId: id,
    eventName: ended ? named('EndRequest', 'End request') : named('BeginRequest', 'Begin request'),
    category: named('Administrative'),
    httpRequest: { clientRequestId: entry.clientRequestId, clientIpAddress: entry.address, method: entry.method, uri: entry.uri },
    id: `${scope}/events/${id}/ticks/${BigInt(at) * 10000n + 621355968000000000n}`,
    level: status === 'Failed' ? 'Error' : 'Informational',
    resourceGroupName: groupOf(scope),
    resourceProviderName: named(provider),
    resourceId: scope,
    resourceType: named(type.length > 1 ? type.join('/') : ''),
    operationId: correlation,
    operationName: named(action),
    properties: {
      ...(ended ? { statusCode, serviceRequestId: null } : {}),
      ...(ended && entry.error ? { statusMessage: JSON.stringify({ error: { code: entry.error } }) } : {}),
      eventCategory: 'Administrative', entity: scope, message: action, hierarchy: `${localIdentity.tenantId}/${subscription}`,
    },
    status: named(status),
    subStatus: ended ? named(statusCode, `${reason} (HTTP Status Code: ${entry.status})`) : named(''),
    eventTimestamp: time,
    submissionTimestamp: time,
    subscriptionId: subscription,
    tenantId: localIdentity.tenantId,
  };
}

function selected(body, fields) {
  if (!fields) return body;
  const kept = Object.entries(body).filter(([name]) => fields.has(name) || ['category', 'id'].includes(name) || name.endsWith('Timestamp'));
  return Object.fromEntries(kept.map(([name, value]) => [name, name.endsWith('Timestamp') && !fields.has(name) ? '0001-01-01T00:00:00' : value]));
}

/** The management operations of a subscription, as Azure's activity log lists them. The newest requests are kept, as JSON text. */
export function createActivityLog({ maxRequests = 5000, maxCharacters = 8 * 1024 * 1024 } = {}) {
  let entries = [], characters = 0, sequence = 0;

  function record(req, res, { method, pathname, startedAt }) {
    if (!['PUT', 'PATCH', 'POST', 'DELETE'].includes(method) || !res.headersSent || [401, 501].includes(res.statusCode) || req.armErrorCode === 'InvalidResourceNamespace' || isPublicRoute(method, pathname)) return;
    let target = null, path = pathname;
    try {
      // The segment after this operation is the query key itself.
      const parts = segments(pathname);
      // No resource is this deep, and the time to read a path grows with the square of its length.
      if (parts.length > 64) return;
      const at = parts.findIndex((part, index) => lower(part) === 'microsoft.search' && lower(parts[index + 3]) === 'deletequerykey');
      if (at >= 0 && parts.length > at + 4) {
        // A key can hold a slash, so it ends only where an extension resource such as a lock begins.
        const extension = parts.findIndex((part, index) => index > at + 4 && lower(part) === 'providers' && parts[index + 1]?.includes('.'));
        parts.splice(at + 4, extension < 0 ? Infinity : extension - at - 4, '******');
      }
      path = `/${parts.map(encodeURIComponent).join('/')}`;
      target = armRequestAction(method, path);
    } catch { /* a malformed path names no resource */ }
    if (!target || target.action.endsWith('/read') || lower(target.scope.split('/')[2]) !== lower(activeSubscriptionId())) return;
    const who = req.armCaller?.owner ? null : req.armCaller;
    const version = new URL(req.url, 'http://localhost').searchParams.get('api-version') ?? '';
    const clientRequestId = String(req.headers['x-ms-client-request-id'] ?? '');
    const text = JSON.stringify({
      ...target, method, sequence: sequence += 1, start: startedAt, end: Date.now(), status: res.statusCode, beginId: randomUUID(), endId: randomUUID(),
      uri: `https://management.azure.com${path}${/^[\w.-]{1,40}$/.test(version) ? `?api-version=${version}` : ''}`,
      caller: who?.userPrincipalName?.trim() || (who?.principal ?? localIdentity.objectId), objectId: who?.principal ?? localIdentity.objectId,
      tenant: who?.deployer?.tenantId ?? localIdentity.tenantId,
      correlation: res.getHeader('x-ms-correlation-request-id'), clientRequestId: /^[\w-]{1,64}$/.test(clientRequestId) ? clientRequestId : '',
      address: String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, ''),
      // Only the code: a message can repeat values of the request.
      error: typeof req.armErrorCode === 'string' ? req.armErrorCode.slice(0, 128)
        : res.statusCode >= 400 ? (STATUS_CODES[res.statusCode] ?? String(res.statusCode)).replaceAll(' ', '') : undefined,
    });
    entries.push(text);
    characters += text.length;
    while (entries.length > maxRequests || characters > maxCharacters) characters -= entries.shift().length;
  }

  function list(req, res, { url, pathname, subscriptionId }) {
    const query = url.searchParams;
    const answer = ({ status, code, message }) => (status === 501 ? sendError(res, status, code, message) : sendJson(res, status, { code, message }));
    const version = query.get('api-version');
    if (!version) return sendError(res, 400, 'MissingApiVersionParameter', 'The api-version query parameter is required.');
    if (version !== '2015-04-01') return answer(gap('The activity log is implemented for api-version 2015-04-01.'));
    const names = [...query.keys()];
    if (new Set(names).size !== names.length || names.some(name => !['api-version', '$filter', '$select', '$skiptoken'].includes(name))) {
      return answer(gap('Only one $filter, $select and $skiptoken query option each are implemented for the activity log.'));
    }
    const after = query.get('$skiptoken');
    // An hour more for the next pages, so that a start near the limit does not pass it between two of them.
    const filter = parseFilter(query.get('$filter')?.trim(), Date.now() - startWindowMs - (after === null ? 0 : 3600 * 1000));
    if (filter.status) return answer(filter);
    const select = parseSelect(query.get('$select'));
    if (select.status) return answer(select);
    if (after !== null && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\.\d{12}\.[01]$/.test(after)) return answer(gap('This $skiptoken was not issued by the activity log.'));
    const { ge, le = Infinity, resourceGroupName, resourceUri, resourceProvider, correlationId, caller, status } = filter.wanted;
    const is = (value, wanted) => wanted === undefined || lower(value) === wanted;
    const found = entries.map(text => JSON.parse(text)).filter(({ scope, action, correlation, caller: by }) => is(scope.split('/')[2], lower(subscriptionId))
      && is(groupOf(scope), resourceGroupName) && is(scope, resourceUri) && is(action.split('/')[0], resourceProvider) && is(correlation, correlationId) && is(by, caller))
      .flatMap(eventsOf).filter(event => event.at >= ge && event.at <= le && is(event.status, status) && (after === null || event.key < after))
      .sort((a, b) => (a.key < b.key ? 1 : -1));
    const page = found.slice(0, pageEvents);
    if (found.length > page.length) query.set('$skiptoken', page.at(-1).key);
    // Not through sendJson, which takes resourceGroupName off whatever has a resource ID.
    const body = JSON.stringify({ value: page.map(event => selected(eventBody(event), select.fields)),
      ...(found.length > page.length ? { nextLink: `${facadeOrigin(req)}${pathname}?${query.toString().replaceAll('+', '%20')}` } : {}) });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  }

  return {
    record,
    list,
    captureSnapshot: () => ({ entries: [...entries], sequence }),
    restoreSnapshot(saved) {
      entries = [...saved.entries];
      characters = entries.reduce((total, text) => total + text.length, 0);
      sequence = saved.sequence;
    },
  };
}
