import { isSecret } from '../../core/src/local-keys.mjs';
import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { withHostAllowlist } from '../../core/src/host-allowlist.mjs';
import { loopbackStorageSuffix, storageAccountFromHost, storageEndpointSuffix, storageServiceFromHost } from '../../core/src/storage-endpoints.mjs';
import { URL } from 'node:url';
import { leaseHeaders, leaseGuard, operateLease, blobConditions, leaseState } from './storage-lease.mjs';
import { tableResponseHeaders, tableFilter, tableCursor, readTableCursor } from './storage-table-filter.mjs';
import { parseTableBatch, executeTableBatch, tableBatchResponse } from './storage-table-batch.mjs';
import { QueueDeleteStaleReadTracker } from './queue-delete-window.mjs';
import { publishBlob, versionHeaders, validVersionId, listBlobs, listContainers, publicAccessLevel } from './storage-versions.mjs';
import { assignmentsAt } from '../../core/src/group-inventory.mjs';
import { storageTokenAuthorizer, tableRequestOperation } from './storage-token-auth.mjs';
import { authorizeAnonymous, authorizeSas } from './storage-sas-auth.mjs';
import { callerSubnetId, ipv4InRange, networkOriginOf, privateLinkPath } from './private-link-access.mjs';
import { blobRange, blobContentMd5 } from './storage-range.mjs';
import { parseBoundedJson } from '../../core/src/json-limits.mjs';
import { createFileHandler, fileShare } from './file-storage-router.mjs';
import { answerFailures } from '../../core/src/handler-failure.mjs';


function nowUtc() {
  return new Date().toUTCString();
}

function isoNow() {
  return new Date().toISOString();
}

function xmlEscape(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function canonicalizedHeaders(headers) {
  return Object.entries(headers)
    .map(([key, value]) => [key.toLowerCase(), String(value).trim().replace(/\s+/g, ' ')])
    .filter(([key]) => key.startsWith('x-ms-'))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}:${value}\n`)
    .join('');
}

function canonicalizedResource(url, accountName) {
  const parts = [`/${accountName}${url.pathname}`];
  const grouped = new Map();
  for (const [key, value] of url.searchParams.entries()) {
    const lower = key.toLowerCase();
    if (!grouped.has(lower)) grouped.set(lower, []);
    grouped.get(lower).push(value);
  }
  for (const [key, values] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    parts.push(`${key}:${values.sort().join(',')}`);
  }
  return parts.join('\n');
}

function headerValue(headers, name) {
  return headers[name.toLowerCase()] ?? headers[name] ?? '';
}

function signSharedKey({ method, url, headers, bodyLength = 0, accountKey, accountName }) {
  const contentLengthHeader = headerValue(headers, 'content-length');
  const contentLength = String(contentLengthHeader || bodyLength || '') === '0'
    ? ''
    : String(contentLengthHeader || bodyLength || '');
  const stringToSign = [
    method.toUpperCase(),
    headerValue(headers, 'content-encoding'),
    headerValue(headers, 'content-language'),
    contentLength,
    headerValue(headers, 'content-md5'),
    headerValue(headers, 'content-type'),
    headerValue(headers, 'date'),
    headerValue(headers, 'if-modified-since'),
    headerValue(headers, 'if-match'),
    headerValue(headers, 'if-none-match'),
    headerValue(headers, 'if-unmodified-since'),
    headerValue(headers, 'range'),
    `${canonicalizedHeaders(headers)}${canonicalizedResource(url, accountName)}`,
  ].join('\n');
  return {
    signature: createHmac('sha256', Buffer.from(accountKey, 'base64'))
      .update(stringToSign, 'utf8')
      .digest('base64'),
    stringToSign,
  };
}

function signSharedKeyLite({ url, headers, accountKey, accountName }) {
  const date = headers['x-ms-date'] ?? headers.date ?? headers.Date ?? '';
  const stringToSign = [
    date,
    canonicalizedResource(url, accountName),
  ].join('\n');
  return {
    signature: createHmac('sha256', Buffer.from(accountKey, 'base64'))
      .update(stringToSign, 'utf8')
      .digest('base64'),
    stringToSign,
  };
}

function parseTableAcl(body) {
  if (!body.length) return [];
  const parser = new XMLParser({ parseTagValue: false, trimValues: false, htmlEntities: true,
    tagValueProcessor: (name, text) => ['Id', 'Start', 'Expiry', 'Permission'].includes(name) ? text : text.trim() });
  try {
    const xml = new TextDecoder('utf-8', { fatal: true }).decode(body);
    if (xml.includes('<!DOCTYPE')) return null;
    const doc = parser.parse(xml, true);
    if (Object.keys(doc).some(key => key !== '?xml' && key !== 'SignedIdentifiers')) return null;
    const list = doc.SignedIdentifiers;
    if (list === '') return [];
    if (!list?.SignedIdentifier || Object.keys(list).length !== 1) return null;
    const entries = [].concat(list.SignedIdentifier);
    for (const entry of entries) {
      if (typeof entry.Id !== 'string' || !entry.Id ||
          Object.keys(entry).some(key => key !== 'Id' && key !== 'AccessPolicy')) return null;
      const policy = entry.AccessPolicy;
      if (policy === undefined || policy === '') continue;
      if (Object.entries(policy).some(([key, value]) =>
        !['Start', 'Expiry', 'Permission'].includes(key) || typeof value !== 'string')) return null;
    }
    return entries;
  } catch { return null; }
}

function validateTableKey(req, url, account) {
  const auth = parseAuthorization(req);
  if (!auth || auth.accountName !== account.accountName) return false;
  const resource = `/${account.accountName}${url.pathname}${url.searchParams.has('comp') ? `?comp=${url.searchParams.get('comp')}` : ''}`;
  const date = req.headers['x-ms-date'] ?? req.headers.date ?? '';
  const fields = auth.scheme === 'SharedKeyLite' ? [date, resource]
    : [req.method, req.headers['content-md5'] ?? '', req.headers['content-type'] ?? '', date, resource];
  const expected = createHmac('sha256', Buffer.from(account.accountKey, 'base64')).update(fields.join('\n')).digest();
  const received = Buffer.from(auth.signature, 'base64');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function send(res, status, body = '', headers = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, {
    'content-length': String(payload.length),
    ...headers,
  });
  res.end(payload);
}

export function sendXmlError(res, status, code, message, requestId = 'globalstack-storage-router', authDetail) {
  res.explainError?.({ code });
  const safeDetail = authDetail?.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD');
  const detail = safeDetail ? `<AuthenticationErrorDetail>${xmlEscape(safeDetail)}</AuthenticationErrorDetail>` : '';
  const body = `<?xml version="1.0" encoding="utf-8"?><Error><Code>${xmlEscape(code)}</Code><Message>${xmlEscape(message)}\nRequestId:${requestId}\nTime:${new Date().toISOString()}</Message>${detail}</Error>`;
  // HEAD errors have no entity body. Advertising XML bytes that are not sent
  // makes native SDKs parse an empty stream instead of handling the error code.
  send(res, status, res.req?.method === 'HEAD' ? '' : body, {
    ...(res.req?.method === 'HEAD' ? {} : { 'content-type': 'application/xml' }),
    'x-ms-error-code': code,
    'x-ms-request-id': requestId,
    'x-ms-version': '2023-11-03',
    date: nowUtc(),
  });
}

function sendTableError(res, status, body, headers = { 'content-type': 'application/json' }) {
  res.explainError?.(body.error ?? body['odata.error']);
  send(res, status, JSON.stringify(body), headers);
}

// Emulator limits, not Azure limits: block blob contents live in process memory.
export const storageLimits = {
  servicePropertiesBytes: 64 * 1024,
  messageBodyBytes: 512 * 1024,
  entityBodyBytes: 4 * 1024 ** 2,
  blockListBytes: 8 * 1024 ** 2,
  blockListEntries: 50000,
  blockBytes: 32 * 1024 ** 2,
  blobBytes: 256 * 1024 ** 2,
  committedBytes: 1024 ** 3,
  fileCommittedBytes: 256 * 1024 ** 2,
  uncommittedBlocksPerBlob: 100000,
  uncommittedBytesPerAccount: 256 * 1024 ** 2,
  uncommittedBlockAgeMs: 7 * 24 * 60 * 60 * 1000,
};
const bodyTooLarge = 'The request body is too large and exceeds the maximum permissible limit.';
// Each uncommitted block counts as at least this much, so tiny blocks cannot grow the block index without bound.
const minimumBlockCharge = 1024;

// The request body, or null when it is larger than `limit`. An oversized body is discarded, not buffered.
async function readLimitedBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) { req.resume(); return null; }
  const chunks = []; let bytes = 0;
  for await (const chunk of req) { bytes += chunk.length; if (bytes <= limit) chunks.push(chunk); else chunks.length = 0; }
  return bytes > limit ? null : Buffer.concat(chunks);
}

// The document without surrounding white space and XML declaration, or null when the declaration is not closed.
function xmlDocument(text) {
  const body = text.trim();
  if (!body.startsWith('<?xml')) return body;
  const end = body.indexOf('?>');
  return end === -1 ? null : body.slice(end + 2).trimStart();
}

// The content of the first `name` element, found with plain scans so the cost stays linear in the input.
function xmlElement(source, name) {
  let from = 0;
  for (;;) {
    const open = source.indexOf(`<${name}`, from);
    if (open === -1) return undefined;
    from = open + name.length + 1;
    const next = source[from];
    if (next !== '>' && !/\s/.test(next ?? '')) continue;
    const end = source.indexOf('>', from);
    const close = end === -1 ? -1 : source.indexOf(`</${name}>`, end + 1);
    return close === -1 ? undefined : source.slice(end + 1, close);
  }
}

// Reads the logging settings of a Set Blob Service Properties document. Elements left out keep their value, as on Azure.
// Returns { unsupported } for a setting this service does not apply, so nothing is accepted and then ignored.
export function parseBlobServiceProperties(text) {
  const element = xmlElement, document = xmlDocument(text);
  if (document === null) return null;
  const root = element(document, 'StorageServiceProperties');
  if (root === undefined && !/^<StorageServiceProperties\s*\/>$/.test(document)) return null;
  const body = root ?? '';
  for (const name of ['HourMetrics', 'MinuteMetrics', 'DeleteRetentionPolicy', 'StaticWebsite']) {
    if (/<Enabled>\s*true\s*<\/Enabled>/i.test(element(body, name) ?? '')) return { unsupported: name };
  }
  if ((element(body, 'Cors') ?? '').trim()) return { unsupported: 'Cors' };
  if (element(body, 'DefaultServiceVersion') !== undefined) return { unsupported: 'DefaultServiceVersion' };
  const section = element(body, 'Logging');
  if (section === undefined) return {};
  const logging = { version: element(section, 'Version')?.trim() };
  if (!/^[12]\.0$/.test(logging.version ?? '')) return null;
  for (const name of ['Read', 'Write', 'Delete']) {
    const value = element(section, name)?.trim().toLowerCase();
    if (!['true', 'false'].includes(value)) return null;
    logging[name.toLowerCase()] = value === 'true';
  }
  const retention = element(section, 'RetentionPolicy');
  if (retention === undefined) return null;
  if (/<Enabled>\s*true\s*<\/Enabled>/i.test(retention)) {
    const days = Number(element(retention, 'Days'));
    if (!Number.isInteger(days) || days < 1 || days > 365) return null;
    logging.retentionDays = days;
  }
  return { logging };
}

function validBlockId(value) {
  if (value.length > 88 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length >= 1 && bytes.length <= 64 && bytes.toString('base64') === value;
}

// The entries of a Put Block List document, in order: [{ source: 'Committed' | 'Uncommitted' | 'Latest', id }].
// Returns null for a malformed document and { tooLong: true } past the entry limit.
export function parseBlockList(text, maxEntries = storageLimits.blockListEntries) {
  const document = xmlDocument(text);
  if (document === null) return null;
  if (/^<BlockList\s*\/>$/.test(document)) return [];
  if (!document.startsWith('<BlockList>') || !document.endsWith('</BlockList>') || document.length < 23) return null;
  const end = document.length - 12, entry = /\s*<(Committed|Uncommitted|Latest)>([^<]*)<\/\1>/y, entries = [];
  entry.lastIndex = 11;
  while (entry.lastIndex < end) {
    const at = entry.lastIndex, match = entry.exec(document);
    if (!match || at + match[0].length > end) {
      // Only white space may follow the last entry.
      return document.slice(at, end).trim() ? null : entries;
    }
    const id = match[2].trim();
    if (!validBlockId(id)) return null;
    if (entries.length >= maxEntries) return { tooLong: true };
    entries.push({ source: match[1], id });
  }
  return entries;
}

// Blob HTTP properties a writer sets with x-ms-blob-* headers, keyed by the response header that returns them.
function blobHttpHeaders(headers) {
  const stored = {};
  for (const name of ['content-md5', 'content-encoding', 'content-language', 'cache-control', 'content-disposition']) {
    const value = headers[`x-ms-blob-${name}`];
    if (value !== undefined && value !== '') stored[name] = String(value);
  }
  return stored;
}

function lower(value) {
  return String(value ?? '').toLowerCase();
}

// Get Service Properties for a service nobody has configured: logging, metrics, CORS, soft delete and static website all off.
// Only the Blob service accepts Set Service Properties, and only its logging settings change.
function serviceProperties(service, logging = {}) {
  const off = '<RetentionPolicy><Enabled>false</Enabled></RetentionPolicy>';
  const flag = name => `<${name}>${logging[name.toLowerCase()] === true}</${name}>`;
  const retention = Number.isInteger(logging.retentionDays) ? `<RetentionPolicy><Enabled>true</Enabled><Days>${logging.retentionDays}</Days></RetentionPolicy>` : off;
  const metrics = name => `<${name}><Version>1.0</Version><Enabled>false</Enabled>${off}</${name}>`;
  return '<?xml version="1.0" encoding="utf-8"?><StorageServiceProperties>'
    + `<Logging><Version>${logging.version ?? '1.0'}</Version>${flag('Read')}${flag('Write')}${flag('Delete')}${retention}</Logging>`
    + `${metrics('HourMetrics')}${metrics('MinuteMetrics')}<Cors />`
    + (service === 'blob' ? '<DeleteRetentionPolicy><Enabled>false</Enabled><AllowPermanentDelete>false</AllowPermanentDelete></DeleteRetentionPolicy><StaticWebsite><Enabled>false</Enabled></StaticWebsite>' : '')
    + '</StorageServiceProperties>';
}

function parseAuthorization(req) {
  const auth = String(req.headers.authorization ?? '');
  const match = auth.match(/^(SharedKeyLite|SharedKey)[ \t]+([^:\s]+):(\S+)$/);
  if (!match) return null;
  return {
    scheme: match[1],
    accountName: match[2],
    signature: match[3],
  };
}

// Null without an Authorization header, so that the next check can decide.
function validateBlobKey(req, url, account) {
  if (String(req.headers.authorization ?? '').trim() === '') return null;
  return validateSharedKey(req, url, account, Number(req.headers['content-length'] ?? 0), ['SharedKey', 'SharedKeyLite']);
}

function validateSharedKey(req, url, account, bodyLength = 0, preferredScheme = 'SharedKey') {
  const auth = parseAuthorization(req);
  if (!auth) return { ok: false, status: 401, code: 'NoAuthenticationInformation', message: 'Server failed to authenticate the request. Please refer to the information in the Authorization header.' };
  if (auth.accountName !== account.accountName) return { ok: false, status: 403, code: 'AuthenticationFailed', message: 'The Authorization header is malformed.' };
  const acceptedSchemes = Array.isArray(preferredScheme) ? preferredScheme : [preferredScheme];
  const expected = auth.scheme === 'SharedKeyLite'
    ? signSharedKeyLite({ url, headers: req.headers, accountKey: account.accountKey, accountName: account.accountName })
    : signSharedKey({ method: req.method, url, headers: req.headers, bodyLength, accountKey: account.accountKey, accountName: account.accountName });
  if (!isSecret(auth.signature, expected.signature) || !acceptedSchemes.includes(auth.scheme)) {
    if (process.env.DEBUG) {
      console.error('[globalstack-storage-auth]', JSON.stringify({
        ok: false,
        method: req.method,
        authScheme: auth.scheme,
        acceptedSchemes,
      }));
    }
    return { ok: false, status: 403, code: 'AuthenticationFailed', message: 'Server failed to authenticate the request. Make sure the value of Authorization header is formed correctly including the signature.' };
  }
  return { ok: true };
}

const networkForbidden = { status: 403, code: 'AuthorizationFailure', message: 'This request is not authorized to perform this operation.' };
const storageSetting = value => typeof value === 'string' ? value.toLowerCase() : '';

export function blobKey(containerName, blobName) {
  return `${lower(containerName)}\0${blobName}`;
}

function normalizeStoragePathSegments(segments, accountName) {
  if (segments.length >= 3
    && lower(segments[0]) === lower(accountName)
    && lower(segments[1]) === 'default') {
    return segments.slice(2);
  }
  return segments;
}

function entityKey(partitionKey, rowKey) {
  return `${partitionKey}\0${rowKey}`;
}

function parseQueueMessageXml(text) {
  const match = String(text).match(/^\s*(?:<\?xml[^?]*\?>\s*)?<QueueMessage>\s*<MessageText>([\s\S]*?)<\/MessageText>\s*<\/QueueMessage>\s*$/);
  if (!match || /[<>]/.test(match[1]) || /&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-f]+;)/i.test(match[1])) return null;
  try {
    return match[1].replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_, entity) => {
      if (entity.startsWith('#')) {
        const code = entity.toLowerCase().startsWith('#x') ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
        if (!(code === 9 || code === 10 || code === 13 || code >= 32 && code <= 0xd7ff || code >= 0xe000 && code <= 0xfffd || code >= 0x10000 && code <= 0x10ffff)) throw new Error('Invalid XML character');
        return String.fromCodePoint(code);
      }
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[entity];
    });
  } catch { return null; }
}

function queueMessagesXml(messages, receive = false, includeText = true) {
  return `<?xml version="1.0" encoding="utf-8"?><QueueMessagesList>${messages.map(message => `<QueueMessage><MessageId>${message.messageId}</MessageId><InsertionTime>${xmlEscape(message.insertionTime)}</InsertionTime><ExpirationTime>${xmlEscape(message.expirationTime)}</ExpirationTime>${receive ? `<PopReceipt>${xmlEscape(message.popReceipt)}</PopReceipt><TimeNextVisible>${xmlEscape(new Date(message.visibleAt).toUTCString())}</TimeNextVisible>` : ''}${includeText ? `<DequeueCount>${message.dequeueCount}</DequeueCount><MessageText>${xmlEscape(message.text)}</MessageText>` : ''}</QueueMessage>`).join('')}</QueueMessagesList>`;
}

const internalErrorMessage = 'The server encountered an internal error. Please retry the request.';

function xmlFailure(_req, res) {
  sendXmlError(res, 500, 'InternalError', internalErrorMessage, randomUUID());
}

function tableFailure(req, res) {
  if (new URL(req.url, 'http://localhost').searchParams.get('comp') === 'acl') return xmlFailure(req, res);
  const requestId = randomUUID();
  sendTableError(res, 500, { 'odata.error': { code: 'InternalError',
    message: { lang: 'en-US', value: `${internalErrorMessage}\nRequestId:${requestId}\nTime:${isoNow()}` } } },
  { ...tableResponseHeaders(), 'x-ms-request-id': requestId, 'x-ms-version': '2023-11-03', date: nowUtc() });
}

export class InvalidStoredNetworkRules extends Error {}

export class StorageDataPlaneRouter {
  constructor({ store, tokenTrusts = [], observeQueueTiming, endpointSuffix = storageEndpointSuffix() ?? loopbackStorageSuffix } = {}) {
    this.endpointSuffix = endpointSuffix;
    this.observeQueueTiming = observeQueueTiming;
    this.queueTimingSequence = 0;
    this.accounts = new Map();
    this.fileBytes = 0;
    this.fileEntries = 0;
    // Uncommitted blocks by account record: { blobs: Map(blob key, { blocks: Map(block ID, body), touched }), bytes, swept }.
    // They are not saved with the account contents.
    this.stagedBlocks = new WeakMap();
    this.limits = { ...storageLimits };
    this.now = Date.now;
    this.queueDeleteTracker = new QueueDeleteStaleReadTracker();
    this.authorizeToken = storageTokenAuthorizer({ store, trusts: tokenTrusts });
    this.store = store;
  }

  // An account with public network access disabled serves only callers that reach this service over Private Link.
  networkRefusal(req, accountName, service) {
    const name = String(accountName).toLowerCase();
    const resource = [...(this.store?.resources.values() ?? [])].find(item => String(item.type).toLowerCase() === 'microsoft.storage/storageaccounts'
      && String(item.name).toLowerCase() === name);
    if (!resource) return null;
    const properties = resource.properties ?? {}, caller = networkOriginOf(req);
    const disabled = storageSetting(properties.publicNetworkAccess) === 'disabled';
    const firewalled = storageSetting(properties.networkAcls?.defaultAction) === 'deny';
    if (!disabled && !firewalled) return null;
    if (privateLinkPath(this.store, { callerResourceId: caller, targetResourceId: resource.id, groupId: service,
      hostname: `${name}.${service}.core.windows.net` }).private) return null;
    if (disabled) return networkForbidden;
    // A closed firewall still admits subnets listed as virtual network rules (service endpoints) and public clients
    // whose source address matches an IP rule.
    const rules = properties.networkAcls ?? {}, allows = rule => storageSetting(rule?.action ?? 'Allow') === 'allow';
    const subnet = callerSubnetId(this.store, caller);
    const list = (subnet ? rules.virtualNetworkRules : rules.ipRules) ?? [];
    if (!Array.isArray(list)) throw new InvalidStoredNetworkRules('The stored storage firewall rules must be arrays.');
    if (subnet) return list.some(rule => allows(rule) && storageSetting(rule?.id) === subnet) ? null : networkForbidden;
    const source = String(req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '');
    return list.some(rule => allows(rule) && typeof rule?.value === 'string' && ipv4InRange(source, rule.value)) ? null : networkForbidden;
  }

  recordQueueTiming(operation, accountName, queueName, message, observedAt, visibilitySeconds) {
    if (typeof this.observeQueueTiming !== 'function') return;
    // Observation must not change delivery, expose payloads, or prevent service work.
    try {
      const hash = value => createHash('sha256').update(value).digest('hex');
      this.observeQueueTiming({ surface: 'queue-timing', sequence: ++this.queueTimingSequence, operation, accountName, queueName,
        observedAt, visibleAt: message.visibleAt, visibilitySeconds,
        messageIdHash: hash(message.messageId), bodyHash: hash(message.text), dequeueCount: message.dequeueCount });
    } catch { /* A diagnostic consumer cannot interrupt a queue operation. */ }
  }

  /** Bytes of committed blob content held in memory across all accounts. A version that shares its buffer with the current blob counts once. */
  committedBytes() {
    const seen = new Set(); let total = 0;
    const add = blob => { if (blob?.body && !seen.has(blob.body)) { seen.add(blob.body); total += blob.body.length; } };
    for (const account of this.accounts.values()) {
      for (const blob of account.blobs.values()) add(blob);
      for (const versions of account.blobVersions?.values() ?? []) for (const blob of versions.values()) add(blob);
    }
    return total;
  }

  // The bytes the emulator would hold after `incoming` replaces `existing`, when that passes the limit.
  committedBytesOver(account, existing, incoming) {
    const freed = existing?.body && !account.versioningEnabled ? existing.body.length : 0;
    return this.committedBytes() - freed + incoming > this.limits.committedBytes;
  }

  account(accountName) {
    return this.accounts.get(lower(accountName)) ?? null;
  }

  discardStagedBlocks(account, key) {
    const state = this.stagedBlocks.get(account), staged = state?.blobs.get(key);
    if (!staged) return;
    for (const body of staged.blocks.values()) state.bytes -= Math.max(body.length, minimumBlockCharge);
    state.blobs.delete(key);
  }

  // Azure discards uncommitted blocks a week after the last block was staged; here that happens on the next block request.
  expireStagedBlocks(account, key) {
    const state = this.stagedBlocks.get(account);
    if (!state) return;
    const now = this.now(), expired = staged => staged && now - staged.touched > this.limits.uncommittedBlockAgeMs;
    if (expired(state.blobs.get(key))) this.discardStagedBlocks(account, key);
    if (now - state.swept < 60000) return;
    state.swept = now;
    for (const [other, staged] of state.blobs) if (expired(staged)) this.discardStagedBlocks(account, other);
  }

  searchBlobs({ accountName, resourceId, containerName }) {
    const account = this.account(accountName);
    if (lower(account?.resourceId) !== lower(resourceId) || !account?.containers.has(lower(containerName))) return null;
    const prefix = `${lower(containerName)}\0`;
    const blobs = [];
    for (const [key, blob] of account.blobs) {
      if (!key.startsWith(prefix)) continue;
      if (blobs.length >= 1000 || blob.body.length > 4 * 1024 * 1024) throw new RangeError('Blob projection exceeds the local indexer limit.');
      blobs.push({ name: blob.blobName, body: Buffer.from(blob.body), metadata: { ...blob.metadata }, etag: blob.etag });
    }
    return blobs;
  }

  registerStorageAccount({ accountName, accountKey, resourceId, allowSharedKeyAccess, allowBlobPublicAccess }) {
    const key = lower(accountName);
    const existing = this.accounts.get(key), staged = this.stagedBlocks.get(existing ?? {});
    const record = {
      accountName,
      accountKey,
      resourceId: resourceId ?? existing?.resourceId,
      allowSharedKeyAccess: allowSharedKeyAccess ?? existing?.allowSharedKeyAccess ?? true,
      allowBlobPublicAccess: allowBlobPublicAccess ?? existing?.allowBlobPublicAccess ?? false,
      containers: existing?.containers ?? new Map(),
      blobs: existing?.blobs ?? new Map(),
      blobVersions: existing?.blobVersions ?? new Map(),
      versioningEnabled: existing?.versioningEnabled ?? false,
      blobLogging: existing?.blobLogging ?? {},
      versionClock: existing?.versionClock ?? 0n,
      shares: existing?.shares ?? new Map(),
      queues: existing?.queues ?? new Map(),
      tables: existing?.tables ?? new Map(),
    };
    this.accounts.set(key, record);
    if (staged) this.stagedBlocks.set(record, staged);
  }

  unregisterStorageAccount(accountName) {
    for (const share of this.account(accountName)?.shares.values() ?? []) {
      this.fileBytes -= share.bytes;
      this.fileEntries -= share.entries;
    }
    this.accounts.delete(lower(accountName));
  }

  enqueueMessage({ accountName, queueName, text, ttl = 604800, visibility = 0 }) {
    const queue = this.account(accountName)?.queues.get(lower(queueName));
    if (!queue) throw Object.assign(new Error('The destination queue does not exist.'), { code: 'QueueNotFound' });
    if (typeof text !== 'string' || Buffer.byteLength(text) > 65536) throw Object.assign(new Error('Invalid queue message size.'), { code: 'MessageTooLarge' });
    if (!Number.isInteger(ttl) || ttl < -1 || ttl === 0 || ttl > 2147483647
      || !Number.isInteger(visibility) || visibility < 0 || visibility > 604800 || ttl !== -1 && visibility >= ttl) throw Object.assign(new Error('Invalid message lifetime.'), { code: 'OutOfRangeQueryParameterValue' });
    const now = Date.now();
    const message = { messageId: randomUUID(), text, insertionTime: new Date(now).toUTCString(),
      expirationTime: ttl === -1 ? 'Fri, 31 Dec 9999 23:59:59 GMT' : new Date(now + ttl * 1000).toUTCString(),
      visibleAt: now + visibility * 1000, popReceipt: randomUUID(), dequeueCount: 0 };
    queue.messages.push(message);
    this.recordQueueTiming('enqueue', accountName, queueName, message, now, visibility);
    return message;
  }

  writeSystemBlob({ accountName, containerName, blobName, body }) {
    const account = this.account(accountName);
    if (!account?.containers.has(lower(containerName))) throw Object.assign(new Error('The dead-letter container does not exist.'), { code: 'ContainerNotFound' });
    if (typeof blobName !== 'string' || !blobName || !Buffer.isBuffer(body) || body.length > 4 * 1024 * 1024) {
      throw Object.assign(new Error('Invalid dead-letter blob.'), { code: 'InvalidBlob' });
    }
    const key = blobKey(containerName, blobName);
    const blob = publishBlob(account, key, { blobName, containerName, metadata: {}, contentType: 'application/json', body,
      etag: `"0x${randomUUID().replaceAll('-', '')}"`, lastModified: nowUtc() });
    this.onBlobEvent?.({ account, blob, api: 'PutBlob', requestId: randomUUID() });
    return blob;
  }

  createSetupBlob({ accountName, containerName, blobName, body }) {
    const account = this.account(accountName);
    const key = blobKey(containerName, blobName);
    if (!account?.containers.has(lower(containerName)) || account.blobs.has(key)) return null;
    return publishBlob(account, key, { blobName, containerName, metadata: {}, contentType: 'text/plain', body: Buffer.from(body),
      etag: `"0x${randomUUID().replaceAll('-', '')}"`, lastModified: nowUtc() });
  }

  // In-process blob access for platform services such as Data Factory. The
  // caller authorizes the request; these methods keep router semantics.
  serviceContainerExists({ accountName, containerName }) {
    return Boolean(this.account(accountName)?.containers.has(lower(containerName)));
  }

  serviceBlobExists({ accountName, containerName, blobName }) {
    return Boolean(this.account(accountName)?.blobs.has(blobKey(containerName, blobName)));
  }

  serviceReadBlob({ accountName, containerName, blobName }) {
    const blob = this.account(accountName)?.blobs.get(blobKey(containerName, blobName));
    if (!blob) return null;
    return { name: blob.blobName, body: Buffer.from(blob.body), contentType: blob.contentType, etag: blob.etag,
      lastModified: blob.lastModified, size: blob.body.length, contentMd5: blobContentMd5(blob.body) };
  }

  serviceListBlobs({ accountName, containerName, prefix = '' }) {
    const account = this.account(accountName);
    if (!account?.containers.has(lower(containerName))) return null;
    const keyPrefix = `${lower(containerName)}\0`;
    const blobs = [];
    for (const [key, blob] of account.blobs) {
      if (key.startsWith(keyPrefix) && blob.blobName.startsWith(prefix)) {
        blobs.push({ name: blob.blobName, size: blob.body.length, lastModified: blob.lastModified, contentType: blob.contentType });
      }
    }
    return blobs.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  }

  serviceWriteBlob({ accountName, containerName, blobName, body, contentType = 'application/octet-stream' }) {
    const account = this.account(accountName);
    if (!account?.containers.has(lower(containerName))) throw Object.assign(new Error('The specified container does not exist.'), { code: 'ContainerNotFound' });
    if (typeof blobName !== 'string' || !blobName || !Buffer.isBuffer(body)) throw Object.assign(new Error('Invalid blob.'), { code: 'InvalidBlob' });
    const key = blobKey(containerName, blobName);
    const leaseError = leaseGuard(account.blobs.get(key), {}, 'Blob', true);
    if (leaseError) throw Object.assign(new Error(leaseError.message), { code: leaseError.code });
    publishBlob(account, key, { blobName, containerName, metadata: {}, contentType, body: Buffer.from(body),
      etag: `"0x${randomUUID().replaceAll('-', '')}"`, lastModified: nowUtc() });
    this.onBlobEvent?.({ account, blob: account.blobs.get(key), api: 'PutBlob', requestId: randomUUID() });
    return this.serviceReadBlob({ accountName, containerName, blobName });
  }

  configureBlobService({ accountName, isVersioningEnabled }) {
    const account = this.account(accountName);
    if (!account) throw new Error(`Storage account ${accountName} is not registered.`);
    if (typeof isVersioningEnabled === 'boolean') account.versioningEnabled = isVersioningEnabled;
  }

  registerContainer({ accountName, containerName, publicAccess }) {
    const account = this.account(accountName);
    if (!account) throw new Error(`Storage account ${accountName} is not registered.`);
    if (!account.containers.has(lower(containerName))) {
      account.containers.set(lower(containerName), { containerName, etag: `"${randomUUID()}"`, lastModified: nowUtc(), metadata: {} });
    }
    if (publicAccess !== undefined) account.containers.get(lower(containerName)).publicAccess = publicAccess;
  }

  invalidateAssignments(scope) {
    const store = this.store;
    if (!store?.resources.ofType || !scope) return;
    const assignments = assignmentsAt(store.resources, scope);
    // Cleanup must still work when existing records leave no room for the removal marker.
    store.unrefused(() => {
      for (const assignment of assignments) {
        if (lower(assignment.properties?.scope) === lower(scope) && !assignment.globalstack?.removedAssignmentScope) {
          store.change(assignment, { globalstack: { ...assignment.globalstack, removedAssignmentScope: true } });
        }
      }
    });
  }

  unregisterContainer({ accountName, containerName }) {
    const account = this.account(accountName);
    if (!account) return;
    account.containers.delete(lower(containerName));
    for (const key of [...account.blobs.keys()]) {
      if (key.startsWith(`${lower(containerName)}\0`)) account.blobs.delete(key);
    }
    for (const key of account.blobVersions.keys()) {
      if (key.startsWith(`${lower(containerName)}\0`)) account.blobVersions.delete(key);
    }
    // A container created again under this name must not commit blocks staged before it was deleted.
    for (const key of [...(this.stagedBlocks.get(account)?.blobs.keys() ?? [])]) {
      if (key.startsWith(`${lower(containerName)}\0`)) this.discardStagedBlocks(account, key);
    }
  }

  registerQueue({ accountName, queueName }) {
    const account = this.account(accountName);
    if (!account) throw new Error(`Storage account ${accountName} is not registered.`);
    this.queueDeleteTracker.clear({ accountName, queueName });
    if (!account.queues.has(lower(queueName))) {
      account.queues.set(lower(queueName), { queueName, messages: [], metadata: {} });
    }
  }

  unregisterQueue({ accountName, queueName }) {
    const account = this.account(accountName);
    this.queueDeleteTracker.clear({ accountName, queueName });
    account?.queues.delete(lower(queueName));
  }

  registerTable({ accountName, tableName }) {
    const account = this.account(accountName);
    if (!account) throw new Error(`Storage account ${accountName} is not registered.`);
    if (!account.tables.has(lower(tableName))) {
      account.tables.set(lower(tableName), { tableName, entities: new Map() });
    }
  }

  unregisterTable({ accountName, tableName }) {
    const account = this.account(accountName);
    account?.tables.delete(lower(tableName));
  }

  registerShare({ accountName, shareName, resourceId, properties }) {
    const account = this.account(accountName), key = lower(shareName);
    if (!account) throw new Error(`Storage account ${accountName} is not registered.`);
    const previous = account.shares.get(key);
    if (previous && lower(previous.resourceId) !== lower(resourceId)) this.unregisterShare({ accountName, shareName });
    account.shares.set(key, fileShare(account.shares.get(key), resourceId, properties));
  }

  unregisterShare({ accountName, shareName }) {
    const shares = this.account(accountName)?.shares, key = lower(shareName), share = shares?.get(key);
    if (!share) return;
    this.fileBytes -= share.bytes;
    this.fileEntries -= share.entries;
    shares.delete(key);
  }

  fileHandler() {
    const authorize = (req, url, level, permission) => {
      const accountName = storageAccountFromHost(req.headers.host, 'file', this.endpointSuffix);
      const account = this.account(accountName);
      if (!account) return { status: 404, code: 'ResourceNotFound', message: 'The storage account was not found.' };
      const refusal = this.networkRefusal(req, accountName, 'file');
      if (refusal) return refusal;
      if (/^Bearer(?:\s|$)/i.test(String(req.headers.authorization ?? ''))) {
        return { status: 401, code: 'AuthenticationSchemeNotSupported', message: 'Bearer authentication is not implemented for Azure Files.' };
      }
      if (account.allowSharedKeyAccess === false && (parseAuthorization(req) || url.searchParams.has('sig'))) {
        return { status: 403, code: 'KeyBasedAuthenticationNotPermitted', message: 'Key based authentication is not permitted on this storage account.' };
      }
      const auth = String(req.headers.authorization ?? '').trim() ? validateSharedKey(req, url, account)
        : authorizeSas({ req, url, account, level, now: this.now(), filePermission: permission ?? '' }) ?? validateSharedKey(req, url, account);
      return { ...auth, account };
    };
    return answerFailures(createFileHandler(this, { authorize, send, sendXmlError, xmlEscape, readLimitedBody }), xmlFailure);
  }

  /** Handler for a request whose Host is `<account>.<service>.<configured suffix>`, or null for any other host. */
  suffixHostHandler(req) {
    const service = storageServiceFromHost(req.headers.host, this.endpointSuffix);
    if (!service) return null;
    this.suffixHandlers ??= { blob: this.blobHandler(), queue: this.queueHandler(), table: this.tableHandler(), file: this.fileHandler() };
    return this.suffixHandlers[service]
      ?? ((_req, res) => sendXmlError(res, 404, 'ResourceNotFound', 'The storage account host was not found.', randomUUID()));
  }

  blobHandler() {
    return answerFailures(async (req, res) => {
      const requestId = randomUUID();
      let url;
      try { url = new URL(req.url ?? '/', 'http://localhost'); }
      catch { return sendXmlError(res, 400, 'InvalidUri', 'The requested URI is invalid.', requestId); }
      const accountName = storageAccountFromHost(req.headers.host, 'blob', this.endpointSuffix);
      if (!accountName) return sendXmlError(res, 404, 'ResourceNotFound', 'The storage account host was not found.', requestId);
      const account = this.account(accountName);
      if (!account) return sendXmlError(res, 404, 'ResourceNotFound', `The storage account '${accountName}' was not found.`, requestId);
      const refusal = this.networkRefusal(req, accountName, 'blob');
      if (refusal) return sendXmlError(res, refusal.status, refusal.code, refusal.message, requestId);

      let decoded;
      try { decoded = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
      catch { return sendXmlError(res, 400, 'InvalidUri', 'The requested URI contains invalid percent-encoding.', requestId); }
      const segments = normalizeStoragePathSegments(decoded, accountName);
      const [containerName, ...blobParts] = segments;
      const containerRequest = segments.length === 1 && url.searchParams.get('restype') === 'container';
      const bearer = /^Bearer(?:\s|$)/i.test(String(req.headers.authorization ?? ''));
      if (!bearer && account.allowSharedKeyAccess === false && (parseAuthorization(req) || url.searchParams.has('sig'))) return sendXmlError(res, 403, 'KeyBasedAuthenticationNotPermitted', 'Key based authentication is not permitted on this storage account.', requestId);
      const level = containerRequest ? 'c' : segments.length > 1 ? 'o' : segments.length === 0 ? 's' : null;
      // The first credential that the request carries decides, and a wrong one is refused. Without any, only public access is left.
      const byToken = bearer ? await this.authorizeToken({ req, url, account, containerName, containerRequest }) : null;
      const auth = byToken ?? validateBlobKey(req, url, account)
        ?? authorizeSas({ req, url, account, level, containerName, blobName: blobParts.join('/'), now: this.now() })
        ?? authorizeAnonymous({ req, url, account, level, container: account.containers.get(lower(containerName)) });
      if (auth.challenge) res.setHeader('www-authenticate', `Bearer authorization_uri=https://login.microsoftonline.com/${process.env.GLOBALSTACK_AZURE_TENANT_ID ?? '00000000-0000-0000-0000-000000000000'}/oauth2/authorize resource_id=https://storage.azure.com`);
      if (!auth.ok) return sendXmlError(res, auth.status ?? 401, auth.code ?? 'NoAuthenticationInformation', auth.message ?? 'Server failed to authenticate the request.', requestId, auth.detail);
      if (Object.keys(req.headers).some(name => name.startsWith('x-ms-meta-') && !/^[a-z_][a-z0-9_]*$/.test(name.slice(10)))) {
        return sendXmlError(res, 400, 'InvalidMetadata', 'Metadata names must be valid identifiers.', requestId);
      }
      if (url.searchParams.has('snapshot')) {
        return sendXmlError(res, 501, 'NotImplemented', 'Blob snapshots are not implemented.', requestId);
      }
      const selectedVersion = url.searchParams.get('versionid');
      if (selectedVersion !== null && (!validVersionId(selectedVersion) || !['GET', 'HEAD', 'DELETE'].includes(req.method) || containerRequest)) {
        return sendXmlError(res, 400, 'InvalidQueryParameterValue', 'The versionid parameter is invalid for this operation.', requestId);
      }
      if (containerRequest) {
        const comp = url.searchParams.get('comp');
        if (comp && !['metadata', 'lease', 'list'].includes(comp)) return sendXmlError(res, 501, 'NotImplemented', `Container operation '${comp}' is not implemented.`, requestId);
        if (!['$root', '$logs', '$web'].includes(containerName)) {
          if (containerName.length < 3 || containerName.length > 63) return sendXmlError(res, 400, 'OutOfRangeInput', 'The specified resource name length is not within the permissible limits.', requestId);
          if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(containerName)) return sendXmlError(res, 400, 'InvalidResourceName', 'The specifed resource name contains invalid characters.', requestId);
        }
        const existing = account.containers.get(containerName);
        const headers = { 'x-ms-request-id': requestId, 'x-ms-version': '2023-11-03', date: nowUtc() };
        const metadata = Object.fromEntries(Object.entries(req.headers).filter(([key]) => key.startsWith('x-ms-meta-')));
        if (req.method === 'PUT' && !comp) {
          if (existing) return sendXmlError(res, 409, 'ContainerAlreadyExists', 'The specified container already exists.', requestId);
          // Public access and encryption overrides require account policy evaluation.
          if (req.headers['x-ms-blob-public-access'] || req.headers['x-ms-default-encryption-scope']) return sendXmlError(res, 501, 'NotImplemented', 'Public access and encryption-scope overrides are not implemented.', requestId);
          this.registerContainer({ accountName, containerName });
          const created = account.containers.get(containerName);
          created.metadata = metadata;
          return send(res, 201, '', { ...headers, etag: created.etag, 'last-modified': created.lastModified });
        }
        if (!existing) return sendXmlError(res, 404, 'ContainerNotFound', 'The specified container does not exist.', requestId);
        if (comp === 'list') {
          if (req.method !== 'GET') return sendXmlError(res, 405, 'MethodNotAllowed', 'Blob listing requires GET.', requestId);
          const listing = listBlobs(account, containerName, auth.params ?? url.searchParams);
          if (listing.code) return sendXmlError(res, listing.status, listing.code, listing.message, requestId);
          return send(res, 200, listing.body, { ...headers, 'content-type': 'application/xml' });
        }
        if (req.method === 'PUT' && comp === 'lease') {
          const result = operateLease(existing, req.headers, 'Container');
          if (result.code) return sendXmlError(res, result.status, result.code, result.message, requestId);
          return send(res, result.status, '', { ...headers, ...result.headers, etag: existing.etag, 'last-modified': existing.lastModified });
        }
        const leaseError = leaseGuard(existing, req.headers, 'Container', req.method === 'DELETE');
        if (leaseError) return sendXmlError(res, leaseError.status, leaseError.code, leaseError.message, requestId);
        if (req.method === 'PUT' && comp === 'metadata') {
          existing.metadata = metadata;
          existing.etag = `"${randomUUID()}"`;
          existing.lastModified = nowUtc();
          return send(res, 200, '', { ...headers, etag: existing.etag, 'last-modified': existing.lastModified });
        }
        if (req.method === 'GET' || req.method === 'HEAD') return send(res, 200, '', {
          ...headers, ...existing.metadata, etag: existing.etag, 'last-modified': existing.lastModified,
          ...leaseHeaders(existing),
          // Documented for Get Container Properties and not for Get Container Metadata.
          ...(!comp && publicAccessLevel(existing) && { 'x-ms-blob-public-access': publicAccessLevel(existing) }),
          'x-ms-has-immutability-policy': 'false', 'x-ms-has-legal-hold': 'false',
        });
        if (req.method === 'DELETE' && !comp) {
          if (account.resourceId) this.invalidateAssignments(`${account.resourceId}/blobServices/default/containers/${containerName}`);
          this.unregisterContainer({ accountName, containerName });
          return send(res, 202, '', headers);
        }
        return sendXmlError(res, 405, 'MethodNotAllowed', `Method ${req.method} is not allowed for containers.`, requestId);
      }
      if (segments.length === 0 && req.method === 'GET' && url.searchParams.get('comp') === 'list') {
        const listed = listContainers(account, url.searchParams);
        if (listed.status !== 200) return sendXmlError(res, listed.status, listed.code, listed.message, requestId);
        return send(res, 200, listed.body, { 'content-type': 'application/xml', 'x-ms-request-id': requestId, 'x-ms-version': req.headers['x-ms-version'] ?? '2023-11-03' });
      }
      if (segments.length === 0 && req.method === 'GET' && url.searchParams.get('comp') === 'properties' && url.searchParams.get('restype') === 'service') {
        return send(res, 200, serviceProperties('blob', account.blobLogging), { 'content-type': 'application/xml', 'x-ms-request-id': requestId, 'x-ms-version': req.headers['x-ms-version'] ?? '2023-11-03', date: nowUtc() });
      }
      if (segments.length === 0 && req.method === 'PUT' && url.searchParams.get('comp') === 'properties' && url.searchParams.get('restype') === 'service') {
        const document = await readLimitedBody(req, this.limits.servicePropertiesBytes);
        if (!document) return sendXmlError(res, 413, 'RequestBodyTooLarge', 'The request body is too large and exceeds the maximum permissible limit.', requestId);
        const parsed = parseBlobServiceProperties(document.toString('utf8'));
        if (!parsed) return sendXmlError(res, 400, 'InvalidXmlDocument', 'XML specified is not syntactically valid.', requestId);
        if (parsed.unsupported) return sendXmlError(res, 501, 'NotImplemented', `Setting ${parsed.unsupported} in the Blob service properties is not implemented.`, requestId);
        if (parsed.logging) {
          account.blobLogging = parsed.logging;
          // Azure creates the log container with the first logging setting. No log blobs are written here.
          if ((parsed.logging.read || parsed.logging.write || parsed.logging.delete) && !account.containers.has('$logs')) this.registerContainer({ accountName, containerName: '$logs' });
        }
        return send(res, 202, '', { 'x-ms-request-id': requestId, 'x-ms-version': req.headers['x-ms-version'] ?? '2023-11-03', date: nowUtc() });
      }
      if (segments.length < 2) return sendXmlError(res, 501, 'NotImplemented', 'This Blob service operation is not implemented.', requestId);
      const container = account.containers.get(lower(containerName));
      if (!container) return sendXmlError(res, 404, 'ContainerNotFound', `The specified container does not exist.`, requestId);
      const blobName = blobParts.join('/');
      const key = blobKey(containerName, blobName);
      let existingBlob = selectedVersion === null ? account.blobs.get(key) : account.blobVersions.get(key)?.get(selectedVersion);
      const comp = url.searchParams.get('comp');
      const conditionError = blobConditions(existingBlob, req.headers, req.method);
      if (conditionError) {
        if (conditionError.status === 304) return send(res, 304, '', { etag: existingBlob.etag });
        return sendXmlError(res, conditionError.status, conditionError.code, conditionError.message, requestId);
      }
      if (req.method === 'PUT' && comp === 'lease') {
        if (!existingBlob) return sendXmlError(res, 404, 'BlobNotFound', 'The specified blob does not exist.', requestId);
        const result = operateLease(existingBlob, req.headers, 'Blob');
        if (result.code) return sendXmlError(res, result.status, result.code, result.message, requestId);
        return send(res, result.status, '', { ...result.headers, etag: existingBlob.etag, 'last-modified': existingBlob.lastModified, 'x-ms-request-id': requestId, 'x-ms-version': '2023-11-03', date: nowUtc() });
      }
      if (req.method === 'PUT' && comp === 'metadata') {
        if (!existingBlob) return sendXmlError(res, 404, 'BlobNotFound', 'The specified blob does not exist.', requestId);
        const metadataLeaseError = leaseGuard(existingBlob, req.headers, 'Blob', true);
        if (metadataLeaseError) return sendXmlError(res, metadataLeaseError.status, metadataLeaseError.code, metadataLeaseError.message, requestId);
        if (['x-ms-encryption-scope', 'x-ms-encryption-key', 'x-ms-encryption-key-sha256'].some(name => req.headers[name])) return sendXmlError(res, 501, 'NotImplemented', 'Customer-provided blob encryption is not implemented.', requestId);
        existingBlob = { ...existingBlob,
          metadata: Object.fromEntries(Object.entries(req.headers).filter(([name]) => name.startsWith('x-ms-meta-'))),
          etag: `"0x${randomUUID().replaceAll('-', '')}"`, lastModified: nowUtc() };
        if (!['leased', 'breaking'].includes(leaseState(existingBlob))) delete existingBlob.lease;
        publishBlob(account, key, existingBlob);
        return send(res, 200, '', { etag: existingBlob.etag, 'last-modified': existingBlob.lastModified,
          ...versionHeaders(existingBlob, true),
          'x-ms-request-id': requestId, 'x-ms-version': '2023-11-03', date: nowUtc() });
      }
      if (req.method === 'PUT' && req.headers['x-ms-copy-source']) {
        const copyError = leaseGuard(existingBlob, req.headers, 'Blob', true)
          ?? { status: 501, code: 'NotImplemented', message: 'Copying from a URL is not implemented. Download the blob and upload its content.' };
        return sendXmlError(res, copyError.status, copyError.code, copyError.message, requestId);
      }
      if (req.method === 'PUT' && (comp === 'block' || comp === 'blocklist')) {
        if (['x-ms-encryption-scope', 'x-ms-encryption-key', 'x-ms-encryption-key-sha256'].some(name => req.headers[name])) return sendXmlError(res, 501, 'NotImplemented', 'Customer-provided blob encryption is not implemented.', requestId);
        const blockId = url.searchParams.get('blockid') ?? '';
        if (comp === 'block' && !validBlockId(blockId)) return sendXmlError(res, 400, 'InvalidQueryParameterValue', 'The blockid parameter is not a valid Base64 block ID of at most 64 bytes.', requestId);
        const tooLarge = message => sendXmlError(res, 413, 'RequestBodyTooLarge', message, requestId);
        const body = await readLimitedBody(req, comp === 'block' ? this.limits.blockBytes : this.limits.blockListBytes);
        if (!body) return tooLarge('The request body is too large and exceeds the maximum permissible limit.');
        // The body may arrive slowly while another writer or lease holder acts.
        if (account.containers.get(lower(containerName)) !== container) return sendXmlError(res, 404, 'ContainerNotFound', 'The specified container does not exist.', requestId);
        existingBlob = account.blobs.get(key);
        const currentError = (comp === 'blocklist' && blobConditions(existingBlob, req.headers, req.method)) || leaseGuard(existingBlob, req.headers, 'Blob', true);
        if (currentError) return sendXmlError(res, currentError.status, currentError.code, currentError.message, requestId);
        if (auth.createOnly && existingBlob) return sendXmlError(res, 501, 'NotImplemented', 'Replacing a blob with the create permission alone is not implemented. Add the write permission.', requestId);
        this.expireStagedBlocks(account, key);
        const common = { 'x-ms-request-id': requestId, 'x-ms-version': '2023-11-03', 'x-ms-request-server-encrypted': 'true', date: nowUtc() };
        if (comp === 'block') {
          if (!this.stagedBlocks.has(account)) this.stagedBlocks.set(account, { blobs: new Map(), bytes: 0, swept: this.now() });
          const state = this.stagedBlocks.get(account), staged = state.blobs.get(key), replaced = staged?.blocks.get(blockId);
          if (!replaced && (staged?.blocks.size ?? 0) >= this.limits.uncommittedBlocksPerBlob) {
            return sendXmlError(res, 409, 'BlockCountExceedsLimit', `The uncommitted block count cannot exceed the maximum limit of ${this.limits.uncommittedBlocksPerBlob} blocks.`, requestId);
          }
          const charge = block => Math.max(block.length, minimumBlockCharge);
          const bytes = state.bytes - (replaced ? charge(replaced) : 0) + charge(body);
          if (bytes > this.limits.uncommittedBytesPerAccount) return tooLarge(`The uncommitted blocks of this account would exceed the emulator limit of ${this.limits.uncommittedBytesPerAccount} bytes.`);
          state.bytes = bytes;
          if (staged) { staged.blocks.set(blockId, body); staged.touched = this.now(); }
          else state.blobs.set(key, { blocks: new Map([[blockId, body]]), touched: this.now() });
          return send(res, 201, '', { ...common, 'content-md5': blobContentMd5(body) });
        }
        const entries = parseBlockList(body.toString('utf8'), this.limits.blockListEntries);
        if (!entries) return sendXmlError(res, 400, 'InvalidXmlDocument', 'XML specified is not syntactically valid.', requestId);
        if (entries.tooLong) return sendXmlError(res, 400, 'BlockListTooLong', `The block list may not contain more than ${this.limits.blockListEntries} blocks.`, requestId);
        const staged = this.stagedBlocks.get(account)?.blobs.get(key)?.blocks;
        const committed = new Map();
        let offset = 0, size = 0;
        for (const block of existingBlob?.blocks ?? []) { if (!committed.has(block.id)) committed.set(block.id, existingBlob.body.subarray(offset, offset + block.size)); offset += block.size; }
        const parts = [];
        for (const entry of entries) {
          const part = entry.source === 'Committed' ? committed.get(entry.id) : entry.source === 'Uncommitted' ? staged?.get(entry.id) : staged?.get(entry.id) ?? committed.get(entry.id);
          if (!part) return sendXmlError(res, 400, 'InvalidBlockList', 'The specified block list is invalid.', requestId);
          // A block may be listed many times, so the size is checked before anything is copied.
          size += part.length;
          if (size > this.limits.blobBytes) return tooLarge(`The committed blob would exceed the emulator limit of ${this.limits.blobBytes} bytes.`);
          parts.push({ id: entry.id, part });
        }
        if (this.committedBytesOver(account, existingBlob, size)) return tooLarge(`The committed blobs would exceed the emulator limit of ${this.limits.committedBytes} bytes.`);
        this.discardStagedBlocks(account, key);
        publishBlob(account, key, {
          ...(existingBlob && ['leased', 'breaking'].includes(leaseState(existingBlob)) ? { lease: existingBlob.lease } : {}),
          blobName,
          containerName,
          metadata: Object.fromEntries(Object.entries(req.headers).filter(([name]) => name.startsWith('x-ms-meta-'))),
          contentType: String(req.headers['x-ms-blob-content-type'] ?? 'application/octet-stream'),
          httpHeaders: blobHttpHeaders(req.headers),
          body: Buffer.concat(parts.map(item => item.part), size),
          blocks: parts.map(item => ({ id: item.id, size: item.part.length })),
          etag: `"0x${randomUUID().replaceAll('-', '')}"`,
          lastModified: nowUtc(),
        });
        const stored = account.blobs.get(key);
        this.onBlobEvent?.({ account, blob: stored, api: 'PutBlockList', requestId, clientRequestId: req.headers['x-ms-client-request-id'] });
        return send(res, 201, '', { ...common, etag: stored.etag, 'last-modified': stored.lastModified, ...versionHeaders(stored, true) });
      }
      if (comp) return sendXmlError(res, 501, 'NotImplemented', `Blob operation '${comp}' is not implemented.`, requestId);
      const leaseError = leaseGuard(existingBlob, req.headers, 'Blob', ['PUT', 'DELETE'].includes(req.method));
      if (leaseError) return sendXmlError(res, leaseError.status, leaseError.code, leaseError.message, requestId);

      if (req.method === 'PUT') {
        if (!req.headers['x-ms-blob-type']) {
          return sendXmlError(res, 400, 'MissingRequiredHeader', "An HTTP header that's mandatory for this request is not specified.", requestId);
        }
        if (/^(?:page|append)blob$/i.test(req.headers['x-ms-blob-type'])) return sendXmlError(res, 501, 'NotImplemented', 'Only block blobs are implemented.', requestId);
        const body = await readLimitedBody(req, this.limits.blobBytes);
        if (!body) return sendXmlError(res, 413, 'RequestBodyTooLarge', `The blob would exceed the emulator limit of ${this.limits.blobBytes} bytes.`, requestId);
        // The body may arrive slowly while another writer or lease holder acts.
        // Recheck against current state immediately before the atomic Map update.
        if (account.containers.get(lower(containerName)) !== container) return sendXmlError(res, 404, 'ContainerNotFound', 'The specified container does not exist.', requestId);
        existingBlob = account.blobs.get(key);
        const currentError = blobConditions(existingBlob, req.headers, req.method) || leaseGuard(existingBlob, req.headers, 'Blob', true);
        if (currentError) return sendXmlError(res, currentError.status, currentError.code, currentError.message, requestId);
        if (auth.createOnly && existingBlob) return sendXmlError(res, 501, 'NotImplemented', 'Replacing a blob with the create permission alone is not implemented. Add the write permission.', requestId);
        const refused = auth.write?.(Boolean(existingBlob));
        if (refused && !refused.ok) return sendXmlError(res, refused.status, refused.code, refused.message, requestId);
        if (this.committedBytesOver(account, existingBlob, body.length)) return sendXmlError(res, 413, 'RequestBodyTooLarge', `The committed blobs would exceed the emulator limit of ${this.limits.committedBytes} bytes.`, requestId);
        publishBlob(account, key, {
          ...(existingBlob && ['leased', 'breaking'].includes(leaseState(existingBlob)) ? { lease: existingBlob.lease } : {}),
          blobName,
          containerName,
          metadata: Object.fromEntries(Object.entries(req.headers).filter(([name]) => name.startsWith('x-ms-meta-'))),
          contentType: String(req.headers['x-ms-blob-content-type'] ?? req.headers['content-type'] ?? 'application/octet-stream'),
          httpHeaders: blobHttpHeaders(req.headers),
          body,
          etag: `"0x${randomUUID().replaceAll('-', '')}"`,
          lastModified: nowUtc(),
        });
        this.discardStagedBlocks(account, key);
        this.onBlobEvent?.({ account, blob: account.blobs.get(key), api: 'PutBlob', requestId, clientRequestId: req.headers['x-ms-client-request-id'] });
        return send(res, 201, '', {
          etag: account.blobs.get(key).etag,
          'content-md5': blobContentMd5(body),
          'last-modified': account.blobs.get(key).lastModified,
          ...versionHeaders(account.blobs.get(key), true),
          'x-ms-request-id': requestId,
          'x-ms-version': '2023-11-03',
          date: nowUtc(),
        });
      }

      const blob = existingBlob;
      if (!blob) return sendXmlError(res, 404, 'BlobNotFound', 'The specified blob does not exist.', requestId);

      if (req.method === 'GET') {
        const range = blobRange(blob.body, req.headers);
        if (range.code) {
          for (const name of ['content-range']) if (range.headers[name]) res.setHeader(name, range.headers[name]);
          return sendXmlError(res, range.status, range.code, range.message, requestId);
        }
        const { 'content-md5': storedMd5, ...httpHeaders } = blob.httpHeaders ?? {};
        return send(res, range.status, range.body, {
          ...range.headers,
          ...httpHeaders,
          ...(storedMd5 && range.status === 200 ? { 'content-md5': storedMd5 } : {}),
          'content-type': blob.contentType,
          ...auth.overrides,
          etag: blob.etag,
          'last-modified': blob.lastModified,
          'x-ms-blob-type': 'BlockBlob',
          ...(selectedVersion === null ? leaseHeaders(blob) : {}), ...blob.metadata, ...versionHeaders(blob, selectedVersion !== null),
          'x-ms-request-id': requestId,
          'x-ms-version': '2023-11-03',
          date: nowUtc(),
        });
      }

      if (req.method === 'HEAD') {
        return send(res, 200, '', {
          'content-type': blob.contentType,
          etag: blob.etag,
          'last-modified': blob.lastModified,
          'content-length': String(blob.body.length),
          'content-md5': blobContentMd5(blob.body),
          ...blob.httpHeaders,
          ...auth.overrides,
          'x-ms-blob-type': 'BlockBlob',
          ...(selectedVersion === null ? leaseHeaders(blob) : {}), ...blob.metadata, ...versionHeaders(blob, selectedVersion !== null),
          'x-ms-request-id': requestId,
          'x-ms-version': '2023-11-03',
          date: nowUtc(),
        });
      }

      if (req.method === 'DELETE') {
        if (selectedVersion !== null) {
          if (account.blobs.get(key)?.versionId === selectedVersion) return sendXmlError(res, 403, 'OperationNotAllowedOnRootBlob', 'The specified operation is not allowed on root blob.', requestId);
          const history = account.blobVersions.get(key);
          history.delete(selectedVersion);
          if (!history.size) account.blobVersions.delete(key);
        } else {
          account.blobs.delete(key);
          this.discardStagedBlocks(account, key);
          this.onBlobEvent?.({ account, blob, api: 'DeleteBlob', requestId, clientRequestId: req.headers['x-ms-client-request-id'] });
        }
        return send(res, 202, '', {
          'x-ms-request-id': requestId,
          'x-ms-version': '2023-11-03',
          date: nowUtc(),
        });
      }

      return sendXmlError(res, 405, 'MethodNotAllowed', `Method ${req.method} is not allowed for blobs.`, requestId);
    }, xmlFailure);
  }

  queueHandler() {
    return answerFailures(async (req, res) => {
      const requestId = randomUUID();
      let url;
      try { url = new URL(req.url ?? '/', 'http://localhost'); }
      catch { return sendXmlError(res, 400, 'InvalidUri', 'The requested URI is invalid.', requestId); }
      const accountName = storageAccountFromHost(req.headers.host, 'queue', this.endpointSuffix);
      if (!accountName) return sendXmlError(res, 404, 'ResourceNotFound', 'The storage account host was not found.', requestId);
      const account = this.account(accountName);
      if (!account) return sendXmlError(res, 404, 'ResourceNotFound', `The storage account '${accountName}' was not found.`, requestId);
      const refusal = this.networkRefusal(req, accountName, 'queue');
      if (refusal) return sendXmlError(res, refusal.status, refusal.code, refusal.message, requestId);
      if (account.allowSharedKeyAccess === false && parseAuthorization(req)) return sendXmlError(res, 403, 'KeyBasedAuthenticationNotPermitted', 'Key based authentication is not permitted on this storage account.', requestId);
      const auth = /^Bearer /i.test(req.headers.authorization ?? '')
        ? await this.authorizeToken({ req, url, account, service: 'queue' })
        : validateSharedKey(req, url, account, Number(req.headers['content-length'] ?? 0), 'SharedKey');
      if (!auth.ok) return sendXmlError(res, auth.status, auth.code, auth.message, requestId);

      let segments;
      try { segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
      catch { return sendXmlError(res, 400, 'InvalidUri', 'The requested URI contains invalid percent-encoding.', requestId); }
      const queueName = segments[0];
      let queue = account.queues.get(lower(queueName));
      const comp = url.searchParams.get('comp');
      const common = { 'x-ms-request-id': requestId, 'x-ms-version': '2023-11-03', date: nowUtc() };
      const fail = (status, code, message) => sendXmlError(res, status, code, message, requestId);
      const metadata = Object.fromEntries(Object.entries(req.headers).filter(([key]) => key.startsWith('x-ms-meta-')));
      if (segments.length === 0 && comp === 'properties' && url.searchParams.get('restype') === 'service') {
        if (req.method !== 'GET') return fail(501, 'NotImplemented', 'This Queue service operation is not implemented.');
        return send(res, 200, serviceProperties('queue'), { ...common, 'content-type': 'application/xml' });
      }
      if (req.method === 'PUT' && segments.length === 1 && !comp) {
        if (queueName.length < 3 || queueName.length > 63) return fail(400, 'OutOfRangeInput', 'The specified resource name length is not within the permissible limits.');
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(queueName)) return fail(400, 'InvalidResourceName', 'The specifed resource name contains invalid characters.');
        if (queue) {
          if (JSON.stringify(Object.entries(queue.metadata ?? {}).sort()) !== JSON.stringify(Object.entries(metadata).sort())) return fail(409, 'QueueAlreadyExists', 'The specified queue already exists.');
          return send(res, 204, '', common);
        }
        this.registerQueue({ accountName, queueName });
        account.queues.get(queueName).metadata = metadata;
        return send(res, 201, '', common);
      }
      if (!queue) {
        if (req.method === 'GET' && segments[1]?.toLowerCase() === 'messages' && url.searchParams.get('peekonly') === 'true') {
          const staleBody = this.queueDeleteTracker.readAfterDelete({ accountName, queueName });
          if (staleBody !== null) {
            return send(res, 200, staleBody, {
              'content-type': 'application/xml',
              'x-ms-request-id': requestId,
              'x-ms-version': '2023-11-03',
              date: nowUtc(),
            });
          }
        }
        return sendXmlError(res, 404, 'QueueNotFound', 'The specified queue does not exist.', requestId);
      }

      queue.messages = queue.messages.filter(message => Date.parse(message.expirationTime) > Date.now());
      if (segments.length === 1 && comp === 'metadata') {
        if (req.method === 'PUT') { queue.metadata = metadata; return send(res, 204, '', common); }
        if (req.method === 'GET' || req.method === 'HEAD') return send(res, 200, '', { ...common, ...queue.metadata, 'x-ms-approximate-messages-count': String(queue.messages.length) });
      }
      if (comp) return fail(501, 'NotImplemented', 'This Queue service operation is not implemented.');
      const integer = (name, fallback, min, max) => {
        const raw = url.searchParams.get(name);
        if (raw === null) return fallback;
        if (!/^-?\d+$/.test(raw)) return NaN;
        const value = Number(raw);
        return Number.isSafeInteger(value) && value >= min && value <= max ? value : NaN;
      };
      if (req.method === 'POST' && segments.length === 2 && segments[1] === 'messages') {
        const body = await readLimitedBody(req, storageLimits.messageBodyBytes);
        if (!body) return fail(413, 'RequestBodyTooLarge', bodyTooLarge);
        const text = parseQueueMessageXml(body.toString('utf8'));
        if (text === null) return fail(400, 'InvalidXmlDocument', 'XML specified is not syntactically valid.');
        if (Buffer.byteLength(text) > 65536) return fail(400, 'MessageTooLarge', 'The message exceeds the maximum allowed size.');
        const ttl = integer('messagettl', 604800, -1, 2147483647), visibility = integer('visibilitytimeout', 0, 0, 604800);
        if (!Number.isFinite(ttl) || ttl === 0 || !Number.isFinite(visibility) || ttl !== -1 && visibility >= ttl) return fail(400, 'OutOfRangeQueryParameterValue', 'One of the query parameters specified in the request URI is outside the permissible range.');
        if (account.queues.get(lower(queueName)) !== queue) return fail(404, 'QueueNotFound', 'The specified queue does not exist.');
        const message = this.enqueueMessage({ accountName, queueName, text, ttl, visibility });
        return send(res, 201, queueMessagesXml([message], true, false), { ...common, 'content-type': 'application/xml' });
      }
      if (req.method === 'GET' && segments.length === 2 && segments[1] === 'messages') {
        const peek = url.searchParams.get('peekonly') === 'true';
        const count = integer('numofmessages', 1, 1, 32), visibility = integer('visibilitytimeout', 30, 1, 604800);
        if (!Number.isFinite(count) || !Number.isFinite(visibility)) return fail(400, 'OutOfRangeQueryParameterValue', 'One of the query parameters specified in the request URI is outside the permissible range.');
        const now = Date.now(), visible = queue.messages.filter(message => message.visibleAt <= now).slice(0, count);
        if (!peek) for (const message of visible) {
          this.recordQueueTiming('receive', accountName, queueName, message, now, visibility);
          message.visibleAt = now + visibility * 1000; message.popReceipt = randomUUID(); message.dequeueCount++;
        }
        const responseBody = queueMessagesXml(visible, !peek);
        if (peek) this.queueDeleteTracker.recordPeek({ accountName, queueName, body: responseBody });
        return send(res, 200, responseBody, { ...common, 'content-type': 'application/xml' });
      }
      if (segments.length === 3 && segments[1] === 'messages' && ['DELETE', 'PUT'].includes(req.method)) {
        const message = queue.messages.find(item => item.messageId === segments[2]);
        if (!message) return fail(404, 'MessageNotFound', 'The specified message does not exist.');
        if (!url.searchParams.has('popreceipt')) return fail(400, 'MissingRequiredQueryParameter', 'A query parameter required for this request was not specified.');
        if (url.searchParams.get('popreceipt') !== message.popReceipt) return fail(400, 'PopReceiptMismatch', 'The specified pop receipt did not match the pop receipt for a dequeued message.');
        if (req.method === 'DELETE') {
          queue.messages.splice(queue.messages.indexOf(message), 1);
          return send(res, 204, '', common);
        }
        const visibility = integer('visibilitytimeout', NaN, 0, 604800);
        if (!Number.isFinite(visibility) || Date.now() + visibility * 1000 > Date.parse(message.expirationTime)) return fail(400, 'OutOfRangeQueryParameterValue', 'One of the query parameters specified in the request URI is outside the permissible range.');
        const body = await readLimitedBody(req, storageLimits.messageBodyBytes);
        if (!body) return fail(413, 'RequestBodyTooLarge', bodyTooLarge);
        const text = body.length ? parseQueueMessageXml(body.toString('utf8')) : message.text;
        if (text === null) return fail(400, 'InvalidXmlDocument', 'XML specified is not syntactically valid.');
        if (Buffer.byteLength(text) > 65536) return fail(400, 'MessageTooLarge', 'The message exceeds the maximum allowed size.');
        // A concurrent receive/update can replace the receipt while this body arrives.
        if (!queue.messages.includes(message) || url.searchParams.get('popreceipt') !== message.popReceipt) return fail(400, 'PopReceiptMismatch', 'The specified pop receipt did not match the pop receipt for a dequeued message.');
        const updatedAt = Date.now();
        message.text = text; message.visibleAt = updatedAt + visibility * 1000; message.popReceipt = randomUUID();
        this.recordQueueTiming('update', accountName, queueName, message, updatedAt, visibility);
        return send(res, 204, '', { ...common, 'x-ms-popreceipt': message.popReceipt, 'x-ms-time-next-visible': new Date(message.visibleAt).toUTCString() });
      }
      if (req.method === 'DELETE' && segments.length === 2 && segments[1] === 'messages') {
        queue.messages = []; return send(res, 204, '', common);
      }

      if (req.method === 'DELETE' && segments.length === 1) {
        if (account.resourceId) this.invalidateAssignments(`${account.resourceId}/queueServices/default/queues/${queueName}`);
        this.queueDeleteTracker.armDelete({
          accountName,
          queueName,
          body: queue.messages.length > 0 ? queueMessagesXml(queue.messages.slice(0, 1)) : null,
        });
        account.queues.delete(lower(queueName));
        return send(res, 204, '', {
          'x-ms-request-id': requestId,
          'x-ms-version': '2023-11-03',
          date: nowUtc(),
        });
      }

      return sendXmlError(res, 405, 'MethodNotAllowed', `Method ${req.method} is not allowed for queues.`, requestId);
    }, xmlFailure);
  }

  tableHandler() {
    return answerFailures(async (req, res) => {
      const requestId = randomUUID();
      let url;
      try { url = new URL(req.url ?? '/', 'http://localhost'); }
      catch {
        return sendTableError(res, 400, { 'odata.error': { code: 'InvalidUri',
          message: { lang: 'en-US', value: `The requested URI is invalid.\nRequestId:${requestId}\nTime:${isoNow()}` } } },
          { ...tableResponseHeaders(), 'x-ms-request-id': requestId, 'x-ms-version': '2023-11-03', date: nowUtc() });
      }
      const tableRequest = tableRequestOperation(req, url), { acl, decodedPath, operation, path, table: tablePath, entity: entityMatch, collection: queryPath } = tableRequest;
      const accountName = storageAccountFromHost(req.headers.host, 'table', this.endpointSuffix);
      const account = accountName && this.account(accountName);
      if (acl && !account) return sendXmlError(res, 404, 'ResourceNotFound', 'The storage account was not found.', requestId);
      if (!account) {
        return sendTableError(res, 404, { error: { code: 'ResourceNotFound', message: accountName ? `The storage account '${accountName}' was not found.` : 'The storage account host was not found.' } });
      }
      const format = url.searchParams.get('$format') ?? req.headers.accept ?? 'application/atom+xml';
      const common = { ...tableResponseHeaders(format), 'x-ms-request-id': requestId, 'x-ms-version': '2023-11-03', date: nowUtc() };
      const failure = (status, code, message) => acl ? sendXmlError(res, status, code, message, requestId)
        : sendTableError(res, status, { 'odata.error': { code,
        message: { lang: 'en-US', value: `${message}\nRequestId:${requestId}\nTime:${isoNow()}` } } }, common);
      const refusal = this.networkRefusal(req, accountName, 'table');
      if (refusal) return failure(refusal.status, refusal.code, refusal.message);
      if (account.allowSharedKeyAccess === false && parseAuthorization(req)) return failure(403, 'KeyBasedAuthenticationNotPermitted', 'Key based authentication is not permitted on this storage account.');
      if (tableRequest.invalid) return failure(400, 'InvalidUri', 'The requested URI contains invalid percent-encoding.');
      let auth;
      if (/^Bearer(?:\s|$)/i.test(req.headers.authorization ?? '')) {
        if (acl) return failure(403, 'AuthorizationPermissionMismatch', 'Table access lists require shared key authentication.');
        auth = await this.authorizeToken({ req, url, account, service: 'table', tableRequest });
        if (!auth.ok) return failure(auth.status, auth.code, auth.message);
      } else if (!validateTableKey(req, url, account)) return failure(403, 'AuthenticationFailed', 'Server failed to authenticate the request. Make sure the value of Authorization header is formed correctly including the signature.');
      const entityBody = entity => Object.fromEntries(Object.entries(entity).filter(([key]) => !format.includes('odata=nometadata') || !key.startsWith('odata.')));
      if (acl) {
        const name = lower(decodedPath);
        const table = account.tables.get(name);
        if (!table) return failure(404, 'TableNotFound', 'The table specified does not exist.');
        const headers = { ...common, 'content-type': 'application/xml' };
        if (req.method === 'GET') {
          const xml = table.acl?.length ? new XMLBuilder().build({ SignedIdentifiers: { SignedIdentifier: table.acl } }) : '<SignedIdentifiers/>';
          return send(res, 200, xml, headers);
        }
        if (req.method !== 'PUT') return failure(405, 'MethodNotAllowed', 'Table access lists support GET and PUT.');
        const body = await readLimitedBody(req, this.limits.servicePropertiesBytes);
        if (!body) return failure(413, 'RequestBodyTooLarge', 'The request body is too large.');
        const entries = parseTableAcl(body);
        if (!entries) return failure(400, 'InvalidXmlDocument', 'Invalid table access list.');
        if (this.account(accountName)?.tables.get(name) !== table) return failure(404, 'TableNotFound', 'The table specified does not exist.');
        table.acl = entries;
        return send(res, 204, '', headers);
      }
      if (operation === 'table.batch') {
        const chunks = []; let bytes = 0;
        for await (const chunk of req) { bytes += chunk.length; if (bytes <= 4 * 1024 ** 2) chunks.push(chunk); }
        if (bytes > 4 * 1024 ** 2) return failure(413, 'RequestBodyTooLarge', 'The request body is too large.');
        let operations;
        try { operations = parseTableBatch(Buffer.concat(chunks).toString('utf8'), req.headers['content-type'], account.accountName); }
        catch (error) {
          if (error.code === 'RequestBodyTooLarge') return failure(413, 'RequestBodyTooLarge', 'The request body is too large.');
          if (error.code === 'NotImplemented') return failure(501, 'NotImplemented', 'This batch operation is not implemented.');
          if (error.code === 'EntityTooLarge') return failure(400, 'EntityTooLarge', 'The entity is larger than allowed.');
          return failure(400, 'InvalidInput', 'The batch request is invalid.');
        }
        const refused = auth?.batch?.(operations);
        if (refused && !refused.ok) return failure(refused.status, refused.code, refused.message);
        const response = tableBatchResponse(executeTableBatch(account, operations), requestId);
        return send(res, 202, response.body, { ...common, 'content-type': response.contentType });
      }
      if (operation === 'table.service.read') {
        return send(res, 200, serviceProperties('table'), { ...common, 'content-type': 'application/xml' });
      }
      if (!/^application\/json(?:;|$)/.test(format)) return send(res, 415,
        `<?xml version="1.0" encoding="utf-8"?><error xmlns="http://schemas.microsoft.com/ado/2007/08/dataservices/metadata"><code>AtomFormatNotSupported</code><message xml:lang="en-US">Atom format is not supported.\nRequestId:${requestId}\nTime:${isoNow()}</message></error>`,
        { ...common, 'content-type': 'application/xml;charset=utf-8' });

      if (operation === 'table.write') {
        const sent = await readLimitedBody(req, storageLimits.entityBodyBytes);
        if (!sent) return failure(413, 'RequestBodyTooLarge', bodyTooLarge);
        let body;
        try { body = parseBoundedJson(sent.toString('utf8')); } catch { return failure(400, 'InvalidInput', 'The request body is invalid.'); }
        if (!body || typeof body.TableName !== 'string' || !/^[a-zA-Z][a-zA-Z0-9]{2,62}$/.test(body.TableName)) return failure(400, 'InvalidResourceName', 'The specified resource name contains invalid characters.');
        const name = lower(body.TableName);
        if (account.tables.has(name)) return failure(409, 'TableAlreadyExists', 'The table specified already exists.');
        this.registerTable({ accountName, tableName: body.TableName });
        const noContent = req.headers.prefer === 'return-no-content';
        return send(res, noContent ? 204 : 201, noContent ? '' : JSON.stringify({ TableName: body.TableName }), common);
      }
      if (operation === 'table.read' && path === 'Tables') {
        if ([...url.searchParams.keys()].some(key => !['timeout', '$format'].includes(key))) return failure(501, 'NotImplemented', 'Table enumeration query options are not implemented.');
        if (account.tables.size > 1000) return failure(501, 'NotImplemented', 'Table enumeration continuation is not implemented.');
        return send(res, 200, JSON.stringify({ value: [...account.tables.values()].map(table => ({ TableName: table.tableName })) }), common);
      }
      if (operation === 'table.read' && tablePath) {
        const table = account.tables.get(lower(tablePath[1]));
        if (!table) return failure(404, 'ResourceNotFound', 'The specified resource does not exist.');
        return send(res, 200, JSON.stringify({ TableName: table.tableName }), common);
      }
      if (operation === 'table.delete') {
        if (!account.tables.has(lower(tablePath[1]))) return failure(404, 'TableNotFound', 'The table specified does not exist.');
        this.unregisterTable({ accountName, tableName: tablePath[1] });
        return send(res, 204, '', common);
      }
      if (operation === 'table.entity.read' && queryPath) {
        const table = account.tables.get(lower(queryPath[1]));
        if (!table) return failure(404, 'TableNotFound', 'The table specified does not exist.');
        if ([...url.searchParams.keys()].some(key => !['$filter', '$select', '$top', 'timeout', '$format', 'NextPartitionKey', 'NextRowKey'].includes(key))) return failure(501, 'NotImplemented', 'This Table query option is not implemented.');
        const filter = url.searchParams.get('$filter');
        let predicate;
        try { predicate = tableFilter(filter); } catch { return failure(501, 'NotImplemented', 'Only string equality, and, or and parentheses are implemented for Table filters.'); }
        let values = [...table.entities.values()].filter(predicate);
        const top = url.searchParams.get('$top');
        if (top !== null && (!/^\d+$/.test(top) || Number(top) < 0 || Number(top) > 1000)) return failure(400, 'InvalidInput', 'The query parameter value is invalid.');
        const limit = top === null ? 1000 : Number(top);
        if (url.searchParams.has('NextPartitionKey') || url.searchParams.has('NextRowKey')) {
          let partition, row;
          try {
            partition = readTableCursor(url.searchParams.get('NextPartitionKey'), table.tableName, 'partition');
            row = url.searchParams.has('NextRowKey') ? readTableCursor(url.searchParams.get('NextRowKey'), table.tableName, 'row') : '';
          } catch { return failure(400, 'InvalidInput', 'The continuation token is invalid.'); }
          values = values.filter(entity => entity.PartitionKey > partition || entity.PartitionKey === partition && entity.RowKey >= row);
        }
        const select = url.searchParams.get('$select');
        const selected = select === null ? null : select.split(',');
        if (selected && (selected.length > 255 || selected.some(name => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)))) return failure(400, 'InvalidInput', 'The projection is invalid.');
        values.sort((a, b) => a.PartitionKey < b.PartitionKey ? -1 : a.PartitionKey > b.PartitionKey ? 1 : a.RowKey < b.RowKey ? -1 : a.RowKey > b.RowKey ? 1 : 0);
        const next = limit > 0 ? values[limit] : undefined;
        const continuation = next ? {
          'x-ms-continuation-NextPartitionKey': tableCursor(table.tableName, 'partition', next.PartitionKey),
          'x-ms-continuation-NextRowKey': tableCursor(table.tableName, 'row', next.RowKey),
        } : {};
        const projected = values.slice(0, limit).map(entity => selected ? {
          ...(!format.includes('odata=nometadata') ? { 'odata.etag': entity['odata.etag'] } : {}),
          ...Object.fromEntries(selected.map(name => [name, entity[name] ?? null])),
        } : entityBody(entity));
        const metadata = format.includes('odata=nometadata') ? {} : {
          'odata.metadata': `https://${account.accountName}.table.core.windows.net/$metadata#${table.tableName}${select ? `&$select=${select}` : ''}`,
        };
        return send(res, 200, JSON.stringify({ ...metadata, value: projected }), { ...common, ...continuation });
      }
      if (operation === 'table.entity.insert') {
        const table = account.tables.get(lower(decodedPath));
        if (!table) return sendTableError(res, 404, { error: { code: 'TableNotFound', message: 'The specified table does not exist.' } });
        const sent = await readLimitedBody(req, storageLimits.entityBodyBytes);
        if (!sent) return sendTableError(res, 413, { error: { code: 'RequestBodyTooLarge', message: bodyTooLarge } });
        let body;
        try {
          body = parseBoundedJson(sent.toString('utf8') || '{}');
        } catch {
          return sendTableError(res, 400, { error: { code: 'BadRequest', message: 'Entity body must be valid JSON.' } });
        }
        if (!body || typeof body.PartitionKey !== 'string' || typeof body.RowKey !== 'string') {
          return sendTableError(res, 400, { error: { code: 'BadRequest', message: 'PartitionKey and RowKey are required.' } });
        }
        const key = entityKey(body.PartitionKey, body.RowKey);
        // Insert must not silently replace an existing entity, including its metadata.
        if (table.entities.has(key)) {
          return failure(409, 'EntityAlreadyExists', 'The specified entity already exists.');
        }
        table.lastTimestamp = Math.max(Date.now(), (table.lastTimestamp ?? 0) + 1);
        const timestamp = new Date(table.lastTimestamp).toISOString();
        const entity = {
          ...body,
          Timestamp: timestamp,
          'odata.etag': `W/"datetime'${timestamp}'"`,
        };
        table.entities.set(key, entity);
        const noContent = req.headers.prefer === 'return-no-content';
        return send(res, noContent ? 204 : 201, noContent ? '' : JSON.stringify(entityBody(entity)), {
          etag: entity['odata.etag'],
          'content-type': 'application/json;odata=nometadata',
          'x-ms-request-id': requestId,
          'x-ms-version': '2023-11-03',
          date: nowUtc(),
        });
      }

      if (entityMatch && ['table.entity.update', 'table.entity.upsert', 'table.entity.delete'].includes(operation)) {
        const [tableName, partitionKey, rowKey] = entityMatch;
        const table = account.tables.get(lower(tableName));
        if (!table) return failure(404, 'TableNotFound', 'The table specified does not exist.');
        let body = {};
        if (req.method !== 'DELETE') {
          const sent = await readLimitedBody(req, storageLimits.entityBodyBytes);
          if (!sent) return failure(413, 'RequestBodyTooLarge', bodyTooLarge);
          try { body = parseBoundedJson(sent.toString('utf8')); } catch { return failure(400, 'InvalidInput', 'The request body is invalid.'); }
          if (!body || typeof body !== 'object' || Array.isArray(body)
            || body.PartitionKey !== undefined && body.PartitionKey !== partitionKey
            || body.RowKey !== undefined && body.RowKey !== rowKey) return failure(400, 'InvalidInput', 'The entity keys do not match the request URI.');
        }
        if (account.tables.get(lower(tableName)) !== table) return failure(404, 'TableNotFound', 'The table specified does not exist.');
        const key = entityKey(partitionKey, rowKey), existing = table.entities.get(key), condition = req.headers['if-match'];
        if (!existing && (condition || req.method === 'DELETE')) return failure(404, 'ResourceNotFound', 'The specified resource does not exist.');
        if (condition && condition !== '*' && condition !== existing?.['odata.etag']) return failure(412, 'UpdateConditionNotSatisfied', 'The update condition specified in the request was not satisfied.');
        if (req.method === 'DELETE') {
          if (!condition) return failure(400, 'MissingRequiredHeader', 'A required header was not specified.');
          table.entities.delete(key); return send(res, 204, '', common);
        }
        // No If-Match selects insert-or-replace/merge on supported modern versions.
        const properties = Object.fromEntries(Object.entries(body).filter(([name, value]) => value !== null && name !== 'Timestamp' && !name.startsWith('odata.')));
        table.lastTimestamp = Math.max(Date.now(), (table.lastTimestamp ?? 0) + 1);
        const timestamp = new Date(table.lastTimestamp).toISOString();
        const entity = { ...(['MERGE', 'PATCH'].includes(req.method) ? existing : {}), ...properties, PartitionKey: partitionKey, RowKey: rowKey,
          Timestamp: timestamp, 'odata.etag': `W/"datetime'${timestamp}'"` };
        table.entities.set(key, entity);
        return send(res, 204, '', { ...common, etag: entity['odata.etag'] });
      }
      if (operation === 'table.entity.read' && entityMatch) {
        const [tableName, partitionKey, rowKey] = entityMatch;
        const table = account.tables.get(lower(tableName));
        const entity = table?.entities.get(entityKey(partitionKey, rowKey));
        if (!entity) return sendTableError(res, 404, { error: { code: 'EntityNotFound', message: 'The specified entity does not exist.' } });
        return send(res, 200, JSON.stringify(entityBody(entity)), {
          etag: entity['odata.etag'],
          'content-type': 'application/json;odata=nometadata',
          'x-ms-request-id': requestId,
          'x-ms-version': '2023-11-03',
          date: nowUtc(),
        });
      }

      return sendTableError(res, 405, { error: { code: 'MethodNotAllowed', message: `Method ${req.method} is not allowed for table storage.` } });
    }, tableFailure);
  }
}

export function createStorageDataPlaneRouter(options) {
  return new StorageDataPlaneRouter(options);
}

export function createBlobStorageServer(router = createStorageDataPlaneRouter()) {
  return createServer(withHostAllowlist(router.blobHandler()));
}

export function createQueueStorageServer(router = createStorageDataPlaneRouter()) {
  return createServer(withHostAllowlist(router.queueHandler()));
}

export function createTableStorageServer(router = createStorageDataPlaneRouter()) {
  return createServer(withHostAllowlist(router.tableHandler()));
}
