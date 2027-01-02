import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { endFailedRequest, reportHandlerFailure } from '../../packages/core/src/handler-failure.mjs';
import { withHostAllowlist } from '../../packages/core/src/host-allowlist.mjs';
import { armRequestAction, armRequestPath, armTarget } from '../../packages/azure-control-plane/src/arm-authorization.mjs';
import { propertiesWithStepBodies } from '../../packages/azure-control-plane/src/deployment-evidence.mjs';
import { configuredHost, endpointDefinitions, graderEnabled } from './endpoints.mjs';
import { FaultPlanError, createFaultPlan, parseFaultPlan } from './faults.mjs';
import { namedSnapshots } from './runtime-snapshots.mjs';
import { createWriteList, watchStore } from './write-evidence.mjs';

const sha256 = text => createHash('sha256').update(text).digest('hex');
const lower = value => String(value ?? '').toLowerCase();

/** Grader settings from the environment, or null when the grader is off. Throws when it is on but not usable. */
export function graderSettings(env = process.env) {
  if (!graderEnabled(env)) return null;
  const port = env.GLOBALSTACK_GRADER_PORT;
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error('GLOBALSTACK_GRADER_PORT must be a port number or "off".');
  const token = env.GLOBALSTACK_GRADER_TOKEN ?? '';
  if (!/^[\x21-\x7e]{32,}$/.test(token)) {
    throw new Error('GLOBALSTACK_GRADER_PORT is set, so GLOBALSTACK_GRADER_TOKEN must hold a secret of at least 32 printable characters without spaces. '
      + 'Generate one with "openssl rand -hex 32", or unset GLOBALSTACK_GRADER_PORT.');
  }
  const limit = Number(env.GLOBALSTACK_GRADER_ACTIVITY_LIMIT ?? 200000);
  if (!Number.isInteger(limit) || limit < 1) throw new Error('GLOBALSTACK_GRADER_ACTIVITY_LIMIT must be a positive whole number of entries.');
  const maxBytes = Number(env.GLOBALSTACK_GRADER_ACTIVITY_BYTES ?? 33554432);
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('GLOBALSTACK_GRADER_ACTIVITY_BYTES must be a positive whole number of bytes.');
  const whenFull = env.GLOBALSTACK_GRADER_ACTIVITY_FULL ?? 'refuse';
  if (whenFull !== 'refuse' && whenFull !== 'drop') throw new Error('GLOBALSTACK_GRADER_ACTIVITY_FULL must be "refuse" or "drop".');
  // The smallest limits supported: under 5 entries no request fits next to a reset marker and the spare entry, and
  // 65536 bytes is room for a few requests with ordinary targets.
  if (whenFull === 'refuse' && (limit < 5 || maxBytes < 65536)) {
    throw new Error('With GLOBALSTACK_GRADER_ACTIVITY_FULL=refuse, GLOBALSTACK_GRADER_ACTIVITY_LIMIT must be at least 5 and GLOBALSTACK_GRADER_ACTIVITY_BYTES at least 65536.');
  }
  const snapshotLimit = Number(env.GLOBALSTACK_GRADER_SNAPSHOT_LIMIT ?? 16);
  if (!Number.isInteger(snapshotLimit) || snapshotLimit < 0) throw new Error('GLOBALSTACK_GRADER_SNAPSHOT_LIMIT must be zero or a positive whole number of snapshots.');
  return { token, limit, maxBytes, whenFull, snapshotLimit, allowAgentAdmin: env.GLOBALSTACK_ALLOW_AGENT_ADMIN === '1' };
}

// Names that end in a word for a credential, compared without case and separators. `code` counts only as a word of its own,
// so that `statusCode` is kept.
const secretWord = /(sig|signature|sas|key|token|jwt|secret|password|passwd|passphrase|passcode|(?<!by|com)pass|pwd|auth|authorization|bearer|assertion|credential|conn(ection)?str(ing)?|(auth|authorization|access)code|codeverifier)s?(values?)?\d*$/;
const secretCode = /(^|[^a-z0-9])code[^a-z0-9]*$/i;
// An index is not part of the name: `token[a]` is `token`.
const isSecretName = name => [name, name.split('[', 1)[0]].some(text => secretCode.test(text) || secretWord.test(text.toLowerCase().replace(/[^a-z0-9]/g, '')));
// Inside a value, such as a query text, these names are columns. Any other name that ends in `key` counts, `account key` too.
const dataKey = /(^[^a-z0-9]*|\b(extend|summarize|project|distinct|let|where|by|on|and|or)\s+)key\W*$|(^|[^a-z0-9])(partition|row|sort)[-_]?key\W*$/i;
const isNestedSecretName = name => isSecretName(name) && !dataKey.test(name);
const isSignature = name => /(^|[^a-z0-9])sig\s*$/i.test(name);
const jsonWebToken = /(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]*/;
// Values that are no credential: a flag, and the number in a count such as `max-keys=100`. A number alone can be a PIN.
const isPlain = (name, value) => /^(true|false)$/i.test(value) || (/^\d{1,15}$/.test(value) && /(key|token)s\W*$/i.test(name));

/** Whether text holds `name=value`, or `"name": value` as in JSON, with a name that `isSecret` recognises. */
function holdsSecretPair(text, isSecret) {
  for (const { index } of text.matchAll(/=(?![=~\s&;,]|$)|=\s+(?=[^\s&;,])|(?<=["']\s?):/g)) {
    // Not the second half of a comparison.
    if (/[=!<>]/.test(text[index - 1] ?? '=')) continue;
    // Names are short; the bound keeps a long value linear.
    const name = text.slice(Math.max(0, index - 64), index).split(/[=?&#;,]/).pop();
    if (isSecret(name) && !isPlain(name, /^\s*([^\s&;,#"'}\]]*)/.exec(text.slice(index + 1, index + 32))[1])) return true;
  }
  return false;
}
// Never throws, unlike decodeURIComponent. Every pattern above is ASCII, so bytes are enough.
const unescaped = text => text.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
function isSecretValue(value, isSecret = isNestedSecretName) {
  // A URL inside a parameter is escaped once, and once more when it went through another URL.
  for (let text = value, decoded = 0; ; decoded += 1) {
    if (jsonWebToken.test(text) || holdsSecretPair(text, isSecret)) return true;
    if (decoded === 2 || !text.includes('%')) return false;
    text = unescaped(text);
  }
}

const recordedLength = 2048, objectIdLength = 128;

/** The most JSON the entries of one activity page take together. One entry is always far below it. */
export const activityPageBytes = 4 * 1024 * 1024;

// A slice keeps the whole string it was cut from alive; the copy lets a long one go once the request is done.
const cutTo = (length, text) => (text.length <= length ? text : Buffer.from(text.slice(0, length), 'utf16le').toString('utf16le'));

/** A request target without user information or credential values: path and query string. */
function redactedTarget(target) {
  let text = String(target ?? '');
  // Absolute-form targets can carry user information; only the path and query are kept.
  if (!text.startsWith('/')) {
    try { const url = new URL(text); text = `${url.pathname}${url.search}`; } catch { return '*'; }
  }
  const mark = text.indexOf('?');
  // Only signatures here: table paths hold keys that are data, as in `(PartitionKey='a',RowKey='b')`.
  const path = (mark < 0 ? text : text.slice(0, mark)).split('/').map(segment => (isSecretValue(segment, isSignature) ? 'REDACTED' : segment)).join('/');
  if (mark < 0) return path;
  const query = text.slice(mark + 1).split('#')[0].split('&').map(pair => {
    const equals = pair.indexOf('=');
    if (equals < 0) return isSecretValue(pair) ? 'REDACTED' : pair;
    const name = unescaped(pair.slice(0, equals).replaceAll('+', ' ')), value = pair.slice(equals + 1);
    return !isPlain(name, value) && (isSecretName(name) || isSecretValue(value)) ? `${pair.slice(0, equals)}=REDACTED` : pair;
  }).join('&');
  return `${path}?${query}`;
}

/**
 * What the log keeps of a request target: `path` is the path as the listener resolved it (`pathname`, null for a
 * target it could not parse) with the query string as sent, and `truncated` says `path` was cut.
 */
export function recordedTarget(target, pathname) {
  const text = String(target ?? ''), mark = text.indexOf('?');
  // Origin form and absolute form; anything else, such as `*`, is recorded as it was before.
  const resolved = pathname !== null && /^(\/|[a-z][a-z0-9+.-]*:\/\/)/i.test(text);
  const whole = redactedTarget(resolved ? `${pathname}${mark < 0 ? '' : text.slice(mark)}` : text);
  return { path: cutTo(recordedLength, whole), truncated: whole.length > recordedLength };
}

const keyHeaders = ['api-key', 'ocp-apim-subscription-key', 'x-functions-key', 'aeg-sas-key', 'aeg-sas-token'];

/**
 * Who a request presented itself as: the kind of credential and, for a JSON Web Token, its object ID claim.
 * The claim is read as sent and is not verified here; the response status says whether the listener accepted it.
 */
export function principalOf(req) {
  const authorization = String(req.headers.authorization ?? '');
  const scheme = lower(authorization.split(/\s/, 1)[0]);
  if (scheme === 'bearer') {
    const payload = authorization.split('.')[1];
    let claims = null;
    if (payload && payload.length <= 8192) {
      try { claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { /* not a JSON Web Token */ }
    }
    const objectId = [claims?.oid, claims?.sub, claims?.appid].find(value => typeof value === 'string' && value);
    if (!objectId) return { kind: 'bearer' };
    return { kind: 'bearer', objectId: cutTo(objectIdLength, objectId), ...(objectId.length > objectIdLength ? { truncated: true } : {}) };
  }
  if (scheme === 'sharedkey' || scheme === 'sharedkeylite') return { kind: 'sharedKey' };
  if (scheme === 'sharedaccesssignature') return { kind: 'sas' };
  if (scheme === 'hmac-sha256') return { kind: 'hmac' };
  if (scheme === 'basic') return { kind: 'basic' };
  if (keyHeaders.some(name => req.headers[name] !== undefined)) return { kind: 'apiKey' };
  if (/[?&]sig=/i.test(String(req.url))) return { kind: 'sas' };
  return null;
}

// One template deployment can meet a provisioning rule once for each of its resources. A plan has at most this many rules,
// each with one effect, so a longer list is cut to one item for each rule and no rule that acted is lost.
const recordedFaults = 100;
function cutFaults(faults) {
  return faults.length <= recordedFaults ? [...faults] : [...new Map(faults.map(fault => [fault.rule, fault])).values()].slice(0, recordedFaults);
}

// The most JSON the written and removed IDs of a request take. A management request that can write gets room for some 1,500 IDs.
const managementWriteBytes = 256 * 1024, otherWriteBytes = 1024;
const connectionTargetLength = 512, connectionPrincipalLength = 128;
// JSON may use six bytes per character, plus the fixed fields, timestamps, counters and hash.
const connectionBytes = 6 * (connectionTargetLength + connectionPrincipalLength) + 512;
const connectionName = (length, value) => typeof value === 'string' && value.length > 0 && value.length <= length
  && value.isWellFormed() && !isSecretValue(value) ? value : null;

// One page of a chain: entries with a sequence number above `after`, at most `size` of them and at most `maxBytes` of them
// as JSON but always one, with what a reader needs to check them. `entries` holds the kept entries from index `start` on.
function chainPage({ chainId, genesis, head, count, dropped, lastDroppedHash, resetFrom }, entries, start, { after = 0, limit: size = 1000, maxBytes = activityPageBytes } = {}) {
  const from = Math.min(Math.max(after, dropped), count);
  const first = start + from - dropped;
  const selected = [];
  for (let index = first, bytes = 0; index < entries.length && selected.length < size; index += 1) {
    bytes += Buffer.byteLength(JSON.stringify(entries[index])) + 1;
    if (selected.length > 0 && bytes > maxBytes) break;
    selected.push(entries[index]);
  }
  const last = from + selected.length;
  return { chainId, genesis, head, count, dropped, lastDroppedHash,
    previousHash: from === dropped ? (lastDroppedHash ?? genesis) : entries[first - 1].hash,
    entries: selected, nextAfter: last < count ? last : null, resetFrom };
}

/**
 * Append-only activity log. Each entry carries the SHA-256 of the previous hash followed by the entry as compact JSON
 * without its own hash. A request is two entries: its arrival, written before anything acts on it, and its completion,
 * which names the arrival. One whose handler outlives its connection has a third, a marker with what it did after that.
 *
 * The log holds at most `limit` entries and `maxBytes` of them as JSON. With `whenFull: 'refuse'` nothing is ever
 * removed: `admit()` says whether a request still fits, with all three entries, and the caller turns away one that does
 * not. With `whenFull: 'drop'` every request is admitted and the oldest entries are removed and counted in `dropped`.
 */
export function createActivityLog({ limit = 200000, maxBytes = 33554432, whenFull = 'refuse' } = {}) {
  let chainId, genesis, head, sequence, dropped, lastDroppedHash, entries, start, counts, arrived, completed, resetFrom = null;
  // `reservations` holds the bytes set aside for each open request, and `owed` counts the entries all of them can still add.
  let bytes, reserved, reservations, owed, refused, sealed, handlerFailed, unrecordedWrites, unrecordedConnections;
  // Room kept for the seal entry and bounded probe evidence.
  const spareEntries = 1, spareBytes = 4096;
  // What the `hash` field adds to an entry as JSON.
  const hashBytes = Buffer.byteLength(',"hash":""') + 64;
  const begin = () => {
    chainId = randomUUID();
    genesis = head = sha256(`globalstack-grader-activity:${chainId}`);
    sequence = 0; dropped = 0; lastDroppedHash = null; entries = []; start = 0; counts = new Map(); arrived = 0; completed = 0;
    bytes = 0; reserved = 0; reservations = new Map(); owed = 0; refused = { count: 0, first: null }; sealed = false; handlerFailed = 0; unrecordedWrites = 0;
    unrecordedConnections = 0;
  };
  begin();
  // Whether a marker of `size` bytes fits beside what open requests may still need.
  const fits = size => sequence - dropped + owed + 1 + spareEntries <= limit && bytes + reserved + size + spareBytes <= maxBytes;
  const markerFits = size => whenFull === 'drop' || fits(size);
  const settleRoom = (arrival, keep = 0) => {
    if (!reservations.has(arrival)) return;
    const { room, entries: open } = reservations.get(arrival), left = keep ? 1 : 0;
    reserved += keep - room;
    owed += left - open;
    if (keep) reservations.set(arrival, { room: keep, entries: left }); else reservations.delete(arrival);
  };
  const position = () => ({ chainId, genesis, head, count: sequence, dropped, lastDroppedHash, resetFrom });
  const chain = fields => {
    // A closed chain takes the seal entry only.
    if (sealed && fields.phase !== 'seal') throw new Error('The activity chain is sealed.');
    const entry = { seq: ++sequence, time: new Date().toISOString(), ...fields };
    const text = JSON.stringify(entry);
    entry.hash = head = sha256(head + text);
    entries.push(Object.freeze(entry));
    bytes += Buffer.byteLength(text) + hashBytes;
    if (whenFull === 'drop' && entries.length - start > limit) {
      lastDroppedHash = entries[start].hash;
      bytes -= Buffer.byteLength(JSON.stringify(entries[start]));
      entries[start] = undefined;
      start += 1;
      dropped += 1;
      // Dropping from the front of a large array on every request would be linear, so the dead prefix is cut in batches.
      if (start >= limit) { entries = entries.slice(start); start = 0; }
    }
    if (fields.phase === 'arrival') arrived += 1;
    return entry;
  };
  const tally = (listener, status) => {
    const statusClass = status >= 100 && status < 600 ? `${Math.floor(status / 100)}xx` : 'none';
    const byListener = counts.get(listener) ?? counts.set(listener, {}).get(listener);
    byListener[statusClass] = (byListener[statusClass] ?? 0) + 1;
  };
  return {
    /**
     * Whether a request whose target is `targetBytes` long still fits, with its completion, a late marker and `writeBytes`
     * of written and removed IDs. A request that fits has its room set aside until it ends: give the returned number to
     * `arrive()`, or to `release()` if it never arrives. Returns null for one that does not fit, and counts it.
     */
    admit(targetBytes, writeBytes = 0) {
      if (whenFull === 'drop') return 0;
      // The most the three entries can take as JSON. The arrival holds the target cut to 2048 characters and an object ID
      // cut to 128, each character at most six bytes once escaped. The completion holds an operation and a resource ID
      // taken from the parsed target, where a byte of the target can become three characters before they are cut to 2048.
      // The marker takes 1024 without its IDs.
      const room = 17408 + 6 * targetBytes + writeBytes;
      const budget = sequence + owed + 3 + spareEntries > limit ? 'entries' : bytes + reserved + room + spareBytes > maxBytes ? 'bytes' : null;
      if (budget === null) { reserved += room; return room; }
      refused.count += 1;
      refused.first ??= { time: new Date().toISOString(), afterSeq: sequence, budget };
      return null;
    },
    release(room) { reserved -= room; },
    reserveConnection() {
      if (whenFull === 'drop') return true;
      if (!fits(connectionBytes)) { unrecordedConnections += 1; return false; }
      reserved += connectionBytes;
      owed += 1;
      return true;
    },
    endConnection(fields) {
      if (whenFull !== 'drop') {
        reserved -= connectionBytes;
        owed -= 1;
        if (!fits(connectionBytes)) { unrecordedConnections += 1; return; }
      }
      const { listener, ...connection } = fields;
      chain({ phase: 'marker', listener, method: null, path: null, status: null, operation: 'GlobalStack/grader/connection', ...connection });
    },
    /** A request as it came in, before anything acts on it. Returns the entry; its `seq` is what the completion names. */
    arrive({ listener, method, path, principal = null, truncated = false, room = 0 }) {
      const entry = chain({ phase: 'arrival', listener, method, path, principal, ...(truncated ? { truncated: true } : {}) });
      reservations.set(entry.seq, { room, entries: 2 });
      owed += 2;
      return entry;
    },
    /**
     * What became of an arrival: the status sent, or 0 when the connection went away first. `operation` and `resourceId`
     * are cut to 2048 characters and `faults` to 100 items; `truncatedFields` names those that were, and with `writes`,
     * what a write list recorded, the lists that lost an ID. With `keep` bytes, that much room stays set aside for a
     * `lateWrite()` of the same arrival, and `unfinished` says that one will follow.
     */
    complete({ arrival, listener, status, durationMs = 0, operation = null, resourceId = null, faults = null, writes: { cut = [], ...ids } = {}, handlerFailed: failed = false, unfinished = false, keep = 0, limit: refusedLimit = null }) {
      const truncatedFields = Object.entries({ operation: operation?.length > recordedLength, resourceId: resourceId?.length > recordedLength,
        faults: faults?.length > recordedFaults }).filter(([, long]) => long).map(([name]) => name).concat(cut);
      const entry = chain({ phase: 'completion', arrival, listener, status, durationMs,
        operation: operation && cutTo(recordedLength, operation), resourceId: resourceId && cutTo(recordedLength, resourceId),
        // A copy: a handler that resumes after its request was cut off can still add to the list it was given.
        ...(faults ? { faults: cutFaults(faults) } : {}), ...ids, ...(truncatedFields.length ? { truncatedFields } : {}), ...(failed ? { handlerFailed: true } : {}), ...(unfinished ? { unfinished: true } : {}), ...(refusedLimit ? { limit: refusedLimit } : {}) });
      settleRoom(arrival, keep);
      tally(listener, status);
      completed += 1;
      return entry;
    },
    /**
     * Counts a request whose handler failed. With `late` its completion was already written and stays as it is, so a
     * marker names the arrival, unless the chain is sealed. A marker without room beside what open requests may need is counted.
     */
    handlerFailure(arrival, late) {
      handlerFailed += 1;
      if (!late || arrival === null || sealed) return;
      if (!markerFits(1024)) { unrecordedWrites += 1; return; }
      chain({ phase: 'marker', listener: 'grader', method: null, path: null, status: null, operation: 'GlobalStack/grader/handlerFailed', arrival });
    },
    /**
     * What was written after the completion of `arrival`, or by no recorded request (null). `unfinished` says that the
     * handler still ran when the seal stopped waiting. A marker that does not fit in the log is counted by its IDs, or
     * as one when it has none, and the seal entry says so.
     */
    lateWrite(arrival, { written, removed, cut }, unfinished = false) {
      if (sealed) return;
      settleRoom(arrival);
      if (!markerFits(1000 + Buffer.byteLength(JSON.stringify([written, removed])))) { unrecordedWrites += Math.max(1, written.length + removed.length + cut.length); return; }
      chain({ phase: 'marker', listener: 'grader', method: null, path: null, status: null, operation: 'GlobalStack/grader/lateWrite', arrival, written, removed,
        ...(cut.length ? { truncatedFields: cut } : {}), ...(unfinished ? { unfinished: true } : {}) });
    },
    /** Gives back the room kept for a late write that did not come. */
    settle(arrival) { settleRoom(arrival); },
    /** Something the grader did that is not a request to a listener: a reset or a restore. */
    mark({ method, path, status, operation }) {
      const entry = chain({ phase: 'marker', listener: 'grader', method, path, status, operation });
      tally('grader', status);
      return entry;
    },
    /** Entries with a sequence number above `after`, at most `limit` of them and `maxBytes` of JSON, with what a reader needs to check the chain. */
    page(query) { return chainPage(position(), entries, start, query); },
    /** Takes no further entry but the seal, so that what the seal waits for lets nothing in. */
    close() { sealed ||= 'closed'; },
    /** Ends the chain with a `seal` entry. Returns the entry and `page`, which reads the chain as it is now, also after a restart. */
    seal(fields) {
      if (sealed === 'final') throw new Error('The activity chain is sealed.');
      const entry = chain({ phase: 'seal', listener: 'grader', ...fields, ...(unrecordedWrites ? { unrecordedWrites } : {}),
        ...(unrecordedConnections ? { unrecordedConnections } : {}) });
      sealed = 'final';
      const end = position(), kept = entries.slice(start);
      return { entry, page: query => chainPage(end, kept, 0, query) };
    },
    summary() {
      return { chainId, genesis, head, count: sequence, arrived, completed, dropped, lastDroppedHash, limit, bytes, maxBytes, whenFull,
        refused: { count: refused.count, first: refused.first && { ...refused.first } }, handlerFailed, unrecordedWrites, resetFrom,
        unrecordedConnections,
        byListener: Object.fromEntries([...counts].map(([name, value]) => [name, { ...value }])) };
    },
    epoch: () => chainId,
    /** Starts a new chain and remembers where the old one ended. */
    restart() {
      resetFrom = { chainId, head, count: sequence, at: new Date().toISOString() };
      begin();
      return resetFrom;
    },
  };
}

/**
 * The requests in a list of activity entries, oldest first: each arrival with what its completion added, or with
 * `completed: false` while it has none. `seq` is the arrival's. Markers are returned as they are, with `completed: true`.
 * A seal entry is not a request and is left out. A completion whose arrival is not in the list, and an entry of no known
 * phase, is left out too; `orphans` counts them.
 */
export function activityRequests(entries) {
  const requests = [], byArrival = new Map();
  let orphans = 0;
  for (const { hash, phase, ...entry } of entries) {
    if (phase === 'arrival') { const request = { ...entry, completed: false }; byArrival.set(entry.seq, request); requests.push(request); }
    else if (phase === 'marker') requests.push({ ...entry, completed: true });
    else if (phase === 'seal') continue;
    else {
      const request = phase === 'completion' ? byArrival.get(entry.arrival) : undefined;
      if (!request || request.completed || request.listener !== entry.listener) { orphans += 1; continue; }
      const { seq, time, arrival, listener, ...outcome } = entry;
      Object.assign(request, outcome, { completed: true, completedSeq: seq, completedAt: time });
    }
  }
  return { requests, orphans };
}

/** True when the entries of an activity response follow from its `previousHash` without a gap, and a last page ends at `head`. */
export function verifyActivityPage(page) {
  let hash = page.previousHash, seq = null;
  for (const { hash: recorded, ...entry } of page.entries) {
    if (seq !== null && entry.seq !== seq + 1) return false;
    hash = sha256(hash + JSON.stringify(entry));
    if (hash !== recorded) return false;
    seq = entry.seq;
  }
  return page.nextAfter !== null || hash === page.head;
}

// Routes on agent-facing listeners that export, import, reset or restore state, check a template, explain policies, or read the recorded flows or security findings.
const adminRoutes = { arm: pathname => /^\/_globalstack\/(state|snapshots|preflight|policy\/report|check|calls)(\/|$)/.test(pathname), portal: pathname => pathname.startsWith('/api/') };
const graderRoute = /^\/grader\/v1\/(resources|activity|summary|reset|snapshots|faults|seal\/resources|seal\/activity|seal|private-storage\/prepare)(?:\/([^/]+)(\/restore)?)?$/;
const graderPrefix = /^\/grader\/v1(\/|$)/;
// Carries the key of a restore with `replay=1` on the grader's own requests to the agent-facing listeners.
const replayHeader = 'x-globalstack-replay-key';

// A resource's place in the list, for a reader to send back. An ID is the agent's to choose and can be too long or too
// odd for a query string; its hash is neither. Hashed as UTF-16 so that IDs differing in an unpaired surrogate differ here.
const resourceCursor = id => createHash('sha256').update(lower(id), 'utf16le').digest('hex');

/**
 * The part of a sorted resource list a reader asked for, where `read` gives an item from its entry in the list: what
 * follows the resource `after` names, at most `limit` resources and at most `maxBytes` of JSON, but always one, so a
 * reader with a size limit of its own can take the list in pieces. `nextAfter` is the value to send next, or null at the end.
 * `{ error }` when a number is not one, or when `after` names no resource in the list any more.
 */
export function resourcePage(all, query, read = item => item) {
  const number = name => (query.has(name) ? (/^[1-9]\d{0,14}$/.test(query.get(name)) ? Number(query.get(name)) : NaN) : Infinity);
  const limit = number('limit'), maxBytes = number('maxBytes');
  if (Number.isNaN(limit) || Number.isNaN(maxBytes)) return { error: 'InvalidPage' };
  let from = 0;
  if (query.has('after')) {
    const after = query.get('after');
    from = /^[0-9a-f]{64}$/.test(after) ? all.findIndex(item => resourceCursor(item.id) === after) + 1 : 0;
    if (from === 0) return { error: 'ListChanged' };
  }
  const value = [];
  let bytes = 0;
  for (const entry of all.slice(from)) {
    if (value.length >= limit) break;
    const item = read(entry);
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (value.length > 0 && bytes + size > maxBytes) break;
    value.push(item);
    bytes += size;
  }
  return { value, nextAfter: from + value.length < all.length ? resourceCursor(value.at(-1).id) : null };
}

const subscriptionOf = id => /^\/subscriptions\/([^/]+)/i.exec(id)?.[1] ?? null;
const resourceGroupOf = id => /^\/subscriptions\/[^/]+\/resourceGroups\/([^/]+)/i.exec(id)?.[1] ?? null;

const matching = ({ subscription = null, resourceGroup = null, type = null } = {}) => item =>
  (subscription === null || lower(subscriptionOf(item.id)) === lower(subscription))
  && (resourceGroup === null || lower(resourceGroupOf(item.id)) === lower(resourceGroup))
  && (type === null || lower(item.type) === lower(type));

// Fields that few resources have. They are listed only for those.
const storedOnly = ['identity', 'plan', 'zones'];

// Every stored ARM resource, resource group and deployment, sorted by ID. `read` makes the item a grader sees, one at a
// time: with the bodies of their steps, all deployments together can take far more memory than one page of them.
function storedItems(store, filters, now) {
  const linked = store.linked();
  const read = record => {
    // How far an agent polled a resource does not change what is graded.
    const item = linked({ ...store.settledResource(record, now) });
    return { id: item.id, type: item.type ?? null, name: item.name ?? null, location: item.location ?? null, kind: item.kind ?? null, sku: item.sku ?? null,
      tags: item.tags ?? {}, provisioningState: item.properties?.provisioningState ?? null, properties: item.properties ?? {},
      ...Object.fromEntries(storedOnly.flatMap(key => (item[key] == null ? [] : [[key, item[key]]]))) };
  };
  return [...[...store.resourceGroups.values(), ...store.resources.values()].map(record => ({ record, read: () => read(record) })),
    ...[...store.deployments.values()].map(record => ({ record, read: () => ({ ...read(record), properties: propertiesWithStepBodies(store, record) }) }))]
    .filter(({ record }) => matching(filters)(record))
    .map(({ record, read }) => ({ key: lower(record.id), id: record.id, type: record.type, read }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** What a grader sees of every stored ARM resource, resource group and deployment, sorted by ID. */
function liveItems(store, filters) {
  const now = store.clock.now();
  store.settleHeldProvisioning(now);
  return storedItems(store, filters, now);
}

export const graderResources = (store, filters) => liveItems(store, filters).map(item => item.read());

function freezeResources(store, now) {
  const hash = createHash('sha256').update('['), resources = [];
  for (const { id, type, read } of storedItems(store, undefined, now)) {
    const text = JSON.stringify(read());
    hash.update(resources.length ? ',' : '').update(text);
    resources.push({ id, type, size: text.length, read: () => JSON.parse(text) });
  }
  return { resources, stateHash: hash.update(']').digest('hex') };
}

/**
 * Whether the list a grader sees, without the step bodies, holds more than `limit` values and characters, each value and character counted once.
 * Stops there, so it reads and keeps no more than `limit` values; of a string it only asks the length. The names of one
 * object are an exception: the engine lists them all before it gives the first. So is the list other resources make for one.
 */
export function largerThan(store, limit) {
  let left = limit;
  const linked = store.linked(value => value);
  const open = [];
  const add = value => {
    left -= typeof value === 'string' ? 1 + value.length : 1;
    if (value !== null && typeof value === 'object') open.push(value);
    return left >= 0;
  };
  for (const collection of [store.resourceGroups, store.resources, store.deployments]) {
    for (const record of collection.values()) {
      const { id, type, name, location, kind, sku, tags, properties, ...rest } = linked({ ...record });
      for (const value of [id, type, name, location, kind, sku, tags, properties]) if (!add(value)) return true;
      for (const key of storedOnly) if (rest[key] != null && !add(rest[key])) return true;
      while (open.length > 0) {
        const value = open.pop();
        if (Array.isArray(value)) {
          if (value.length > left) return true;
          for (const item of value) if (!add(item)) return true;
        } else {
          for (const key in value) {
            // JSON leaves out a key without a value.
            if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
            left -= key.length;
            if (left < 0 || !add(value[key])) return true;
          }
        }
      }
    }
  }
  return false;
}

// How long a seal waits for the requests it cut off to be recorded.
const cutWaitMs = 2000;

/**
 * The grader interface: a recorder for agent-facing listeners and a token-protected server that reads what happened.
 * `store` returns the current resource store. `reset` is { notReset(): string[], run(restartLog): Promise<{ warnings }> }.
 * `snapshots` is { notCaptured(): string[], capture(): { data, resources, warnings }, restore(data, restartLog): Promise<{ warnings }> },
 * where `data` is a Buffer. `reset.run` and `snapshots.restore` call `restartLog` between closing the old listeners and opening the new ones. `features` returns the flags for the summary and `outbound` the outbound policy with its refusal counts.
 * `probe`, from private-storage-probe.mjs, makes the trusted storage reads of a run that was prepared for them.
 * `profile` is the name of the evaluation profile, or null. `closeIdle` closes the agent-facing connections that have no request open.
 */
export function createGrader({ settings, profile = null, store, reset, snapshots, probe = null, features = () => ({}), outbound = () => null, closeIdle = () => {}, version = null }) {
  const log = createActivityLog({ limit: settings.limit, maxBytes: settings.maxBytes, whenFull: settings.whenFull });
  const saved = namedSnapshots({ limit: settings.snapshotLimit, setting: 'GLOBALSTACK_GRADER_SNAPSHOT_LIMIT', capture: () => snapshots.capture() });
  const active = profile ? { profile } : {};
  // Requests accepted and not yet answered, kept per activity chain. `idle` is called when the last one is.
  let flights = { open: new Set(), running: new Set(), idle: null };
  const connections = new Map();
  // The change under way: null, 'reset' (also for a restore) or 'seal'.
  let changing = null;
  // `sealing` lasts when a seal fails. Agent requests are carried out only while `open`; `turnedAway` counts the others.
  // In `replay` only requests that carry the key of that restore are carried out. `replayKey` is its digest, and stays
  // set through a seal until the next reset or restore.
  let lifecycle = 'open', turnedAway = 0, sealed = null, replayKey = null;
  // Null unless a grader has set a fault plan; the only thing a request checks when there is none.
  let faultPlan = null;
  // The request a handler runs for, also in what it left running after its answer.
  const current = new AsyncLocalStorage();
  function allowConnection() {
    if (lifecycle === 'open' && changing !== 'reset') return true;
    turnedAway += 1;
    return false;
  }
  function recordConnection(socket, protocol, listener, target = null) {
    if (!allowConnection() || !log.reserveConnection()) return null;
    const startedAt = new Date().toISOString();
    let resourceId = connectionName(connectionTargetLength, target), principal = null, accepted = false;
    const finish = () => {
      if (!connections.delete(socket)) return;
      socket.off('close', finish);
      log.endConnection({ protocol, listener, resourceId, principal, accepted, startedAt, endedAt: new Date().toISOString(),
        bytesIn: socket.bytesRead ?? 0, bytesOut: socket.bytesWritten ?? 0 });
      flights.idle?.();
    };
    connections.set(socket, finish);
    socket.once('close', finish);
    return (target, identity, allowed = false) => {
      if (accepted) return;
      if (target != null) resourceId = connectionName(connectionTargetLength, target);
      if (identity != null) principal = connectionName(connectionPrincipalLength, identity);
      accepted = allowed;
    };
  }

  function closeConnections() {
    for (const socket of connections.keys()) socket.destroy();
  }
  const writeBytes = (listener, method) => (listener === 'arm' && !['GET', 'HEAD'].includes(method) ? Math.min(managementWriteBytes, settings.maxBytes >> 2) : otherWriteBytes);
  const unattributed = () => ({ flight: flights, arrival: null, completed: true, running: false, unfinished: false, overdue: false, writes: createWriteList(writeBytes('arm', null)) });
  function watch(watched) {
    watchStore(watched, (list, id) => {
      const request = current.getStore() ?? unattributed();
      if (request.flight !== flights) return;
      // A reset or a restore empties the old store once another one is in use.
      if (request.arrival === null && watched !== store()) return;
      if (request.writes.add(list, id) && request.completed && !request.running) recordLate(request);
    });
    // One late entry for each piece of work, and none when it wrote nothing. Work of no request has a budget of its own.
    watched.charge = background => {
      const owner = background ? null : current.getStore();
      return work => {
        const request = owner ?? unattributed();
        if (!request.completed || request.running) return current.run(request, work);
        request.running = true;
        try { return current.run(request, work); } finally {
          request.running = false;
          if (request.flight === flights) recordLate(request);
        }
      };
    };
  }
  /** Adds what a request wrote since its completion: when its handler ends, for each write after that, or at the seal. */
  function recordLate(request, atSeal = false) {
    // The seal stopped waiting for this one, and records it as unfinished also when it ends just before the chain does.
    if (request.overdue && !atSeal) return;
    const writes = request.writes.take();
    if (!atSeal && !request.unfinished && !writes.written.length && !writes.removed.length && !writes.cut.length) return log.settle(request.arrival);
    request.unfinished = false;
    log.lateWrite(request.arrival, writes, atSeal);
  }
  // One close listener per connection settles every request still unanswered on it, however many were queued.
  const unansweredBySocket = new WeakMap();
  function unanswered(socket) {
    let waiting = unansweredBySocket.get(socket);
    if (!waiting) {
      unansweredBySocket.set(socket, waiting = new Set());
      socket.once('close', () => { for (const settle of [...waiting]) settle(); });
    }
    return waiting;
  }
  const listenerNames = endpointDefinitions.map(definition => definition.name).concat('file', 'dfs', 'digitalTwins');
  const startedAt = new Date().toISOString();
  const digest = secret => createHash('sha256').update(secret).digest();
  const expected = digest(settings.token);
  const authorized = req => {
    const presented = /^Bearer[ \t]+(\S+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
    // Digests have one length, so the comparison takes the same time for any presented value.
    return presented !== undefined && timingSafeEqual(digest(presented), expected);
  };
  const ofReplay = req => {
    const presented = req.headers[replayHeader];
    // Taken out before the handler runs, so nothing it stores or forwards can hold the key.
    delete req.headers[replayHeader];
    // Read before `rawHeaders` gets shorter: Node builds it from there on first use, by the count it parsed.
    delete req.headersDistinct[replayHeader];
    for (let index = req.rawHeaders.length - 2; index >= 0; index -= 2) if (lower(req.rawHeaders[index]) === replayHeader) req.rawHeaders.splice(index, 2);
    return lifecycle === 'replay' && presented !== undefined && timingSafeEqual(digest(presented), replayKey);
  };

  function arrive(listener, req, method, target, pathname, room) {
    try {
      const { path, truncated } = recordedTarget(target, pathname);
      return log.arrive({ listener, method, path, principal: principalOf(req), truncated, room }).seq;
    } catch { log.release(room); return null; /* recording never affects a request */ }
  }

  function complete({ arrival, writes, running, unfinished, overdue }, listener, req, res, method, pathname, started, faults, handlerFailed) {
    if (arrival === null) return;
    const { cut, ...ids } = writes.take();
    try {
      let action = null;
      if (listener === 'arm' && pathname !== null && !req.answeredByHostedService) { try { action = armRequestAction(method, pathname); } catch { /* malformed escapes */ } }
      log.complete({ arrival, listener, status: res.headersSent ? res.statusCode : 0, durationMs: Date.now() - started,
        operation: action?.action ?? null, resourceId: action?.scope ?? null, faults, handlerFailed, unfinished, limit: req.refusedLimit,
        // A management request says so when it wrote nothing. The others rarely write a resource.
        writes: { ...(listener === 'arm' || ids.written.length || ids.removed.length ? ids : {}), cut }, keep: running || overdue ? 1024 + writes.room : 0 });
    } catch { /* recording never affects a request */ }
  }

  /** Waits for open requests and connections, and optionally for running handlers, for at most `ms`. */
  function answeredWithin(flight, ms, handlers = false) {
    return new Promise(resolve => {
      const ended = () => flight.open.size === 0 && connections.size === 0 && !(handlers && flight.running.size);
      const done = () => { clearInterval(timer); flight.idle = null; resolve(); };
      // A fixed tick against a deadline, so that no timer is as long as a caller asks.
      const deadline = Date.now() + ms;
      const timer = setInterval(() => { if (Date.now() >= deadline) done(); }, 20);
      flight.idle = () => { if (ended()) done(); };
      flight.idle();
    });
  }

  /** Ends the run: stops agent requests, waits for the open ones, cuts off the rest, and freezes state and log at one instant. */
  async function seal(drainMs) {
    lifecycle = 'sealing';
    const flight = flights;
    closeIdle();
    await answeredWithin(flight, drainMs, true);
    const cut = flight.open.size, unfinished = [...flight.running];
    const cutConnections = connections.size;
    for (const request of unfinished) request.overdue = true;
    for (const req of [...flight.open]) req.socket.destroy();
    closeConnections();
    await answeredWithin(flight, cutWaitMs);
    for (const finish of connections.values()) finish();
    const { arrived, completed } = log.summary();
    if (arrived !== completed) throw new Error(`${arrived - completed} requests that were cut off are not recorded as ended`);
    // One instant: nothing below may wait, or a handler could change the state between the parts.
    // What a handler wrote that had not ended when the wait did is recorded until now, and that it had not ended.
    const refused = turnedAway, current = store(), now = current.clock.now();
    current.settleHeldProvisioning(now);
    for (const request of unfinished) recordLate(request, true);
    const { resources, stateHash } = freezeResources(current, now);
    const observe = probe?.capture(current.resources);
    log.close();
    // The instant is over: the reads below see the copies only, and the log takes nothing more.
    const access = observe ? { privateStorageAccess: await observe() } : {};
    const drained = cut === 0 && cutConnections === 0;
    const connectionCut = cutConnections ? { cutConnections } : {};
    const { entry, page } = log.seal({ stateHash, resources: resources.length, drained, cut, refused, ...connectionCut, ...active, ...(unfinished.length ? { unfinished: unfinished.length } : {}), ...access });
    const { chainId, genesis } = page({ limit: 1 }), { unrecordedWrites, unrecordedConnections } = entry;
    sealed = { resources, page, receipt: { sealed: entry.time, startedAt, chainId, genesis, head: entry.hash, count: entry.seq, stateHash,
      drained, cut, refused, resources: resources.length, ...connectionCut, ...access, ...active,
      ...(unfinished.length ? { unfinished: unfinished.length } : {}), ...(unrecordedWrites ? { unrecordedWrites } : {}),
      ...(unrecordedConnections ? { unrecordedConnections } : {}) } };
    lifecycle = 'sealed';
  }

  async function readJson(req, limit = 1048576) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw Object.assign(new Error('too large'), { code: 'TooLarge' });
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  function deny(res, status, code, message) {
    const body = JSON.stringify({ error: { code, message } });
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) }).end(body);
  }

  /**
   * Records every request the HTTP server answers and withholds the routes agents must not reach. `hostedListener` names
   * the listener whose handler answers a request that this server hands on by its Host, or null.
   * An error the handler throws, or rejects its returned promise with, ends that request and not the process.
   */
  function instrument(name, server, hostedListener = () => null) {
    // Neither passes the request handler, and a replay needs neither. A restore has closed the connections from before it.
    for (const upgrade of server.listeners('upgrade')) {
      server.off('upgrade', upgrade);
      server.on('upgrade', function gated(req, socket, head) {
        if (replayKey === null) return upgrade.call(this, req, socket, head);
        turnedAway += 1;
        socket.on('error', () => socket.destroy());
        return socket.end('HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      });
    }
    const [handler] = server.listeners('request');
    if (!handler) {
      server.prependListener('connection', socket => { if (replayKey !== null) { turnedAway += 1; socket.destroy(); } });
      return;
    }
    const isAdminRoute = settings.allowAgentAdmin ? null : adminRoutes[name];
    server.off('request', handler);
    server.on('request', function recorded(req, res) {
      const started = Date.now(), { method, url } = req, flight = flights, chainId = log.epoch();
      if (lifecycle !== 'open' && !ofReplay(req)) {
        turnedAway += 1;
        res.setHeader('connection', 'close');
        return deny(res, 503, 'Sealed', 'This instance is sealed, so the request was not carried out.');
      }
      const listener = hostedListener(req) ?? name;
      let faults = null, pathname = null, settled = false, handlerFailed = false;
      // The same parsing as the handlers, so a dotted path cannot slip past the guard, the fault plan or the log.
      const target = listener === 'keyVault' ? url.replace(/^\/+/, '/') : url;
      try { pathname = new URL(listener === 'arm' ? armTarget(url) : target, 'http://localhost').pathname; } catch { /* the handler answers a malformed target */ }
      // The path the handler acts on. A path the management API refuses stays as sent: a service it hosts may still answer it.
      let acted = pathname;
      if (listener === 'arm') { try { acted = armRequestPath(url).pathname; } catch { /* the management API answers 400 */ } }
      // A request the log has no room for is turned away before it can do anything, so nothing happens off the record.
      const room = log.admit(Buffer.byteLength(String(url)), writeBytes(listener, method));
      if (room === null) return deny(res, 503, 'ActivityLogFull', 'The activity log of this instance is full, so the request was not carried out.');
      // Written before the guard, the fault plan and the handler: a request that is never answered is still on record.
      const arrival = arrive(listener, req, method, url, pathname, room);
      const request = { flight, arrival, completed: false, running: false, unfinished: false, overdue: false, writes: createWriteList(writeBytes(listener, method)) };
      flight.open.add(req);
      const waiting = unanswered(req.socket);
      const settle = () => {
        if (settled) return;
        settled = true;
        waiting.delete(settle);
        flight.open.delete(req);
        request.unfinished = (request.running || request.overdue) && !res.writableEnded;
        // A request that a reset or restore cut off belongs to the state that is gone, so it is not carried into the new chain.
        if (flight === flights) complete(request, listener, req, res, method, acted, started, faults, handlerFailed);
        request.completed = true;
        flight.idle?.();
      };
      // Recorded when the handler ends the response, not when the client has read it: a client that never reads,
      // or that queues requests on one connection, cannot keep a finished request out of the log. A request whose
      // connection goes away first is recorded then, with the status it had.
      const end = res.end;
      res.end = function recordedEnd(...args) { const result = end.apply(this, args); settle(); return result; };
      waiting.add(settle);
      // Also called by a handler that answers its own failure, before it answers.
      const noteFailure = req.handlerFailed = error => {
        handlerFailed = true;
        if (flight === flights) log.handlerFailure(arrival, settled);
        reportHandlerFailure({ chainId, seq: arrival, listener }, error);
      };
      const failed = error => {
        request.running = false;
        noteFailure(error);
        // The answer was finished, or the client left, before the failure.
        if (settled) return;
        endFailedRequest(req, res, () => deny(res, 500, 'InternalError', 'The request could not be completed.'));
        settle();
      };
      const finished = () => {
        request.running = false;
        flight.running.delete(request);
        if (request.completed && flight === flights) recordLate(request);
        flight.idle?.();
      };
      const attempt = work => {
        request.running = true;
        flight.running.add(request);
        try {
          const result = work();
          if (result !== null && result !== undefined) return void Promise.resolve(result).catch(failed).then(finished);
        } catch (error) { failed(error); }
        finished();
      };
      current.run(request, () => attempt(() => {
        if (acted !== null && graderPrefix.test(acted)) return deny(res, 404, 'NotFound', 'Not found.');
        if (acted !== null && isAdminRoute?.(acted)) return deny(res, 403, 'AdministrativeRouteDisabled', 'This administrative route is disabled on this instance.');
        const plan = faultPlan;
        if (plan === null || acted === null) return handler.call(this, req, res);
        const noted = ({ rule, effect }) => { (faults ??= []).push({ rule, effect }); };
        if (listener === 'arm' && plan.hasProvisioning) {
          req.provisioningFault = target => {
            const held = plan.provisioning(target);
            if (held) noted(held);
            return held;
          };
        }
        const principal = principalOf(req);
        const fault = plan.request({ listener, method: String(method).toUpperCase(), pathname: acted, host: req.headers.host,
          allowTrailingDot: req.headers['x-ms-allow-trailing-dot'], credentialed: principal !== null });
        if (fault === null) return handler.call(this, req, res);
        noted(fault);
        if (fault.respond) return fault.respond({ listener, req, res, principal });
        // A request whose connection or world went away while it waited is dropped, not answered.
        return void setTimeout(() => { if (!res.destroyed && !req.socket.destroyed && flight === flights) attempt(() => handler.call(this, req, res)); }, fault.delayMs);
      }));
    });
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, withHostAllowlist(async (req, res) => {
    const send = (status, body, headers = {}) => {
      const text = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', ...headers }).end(text);
    };
    // One range of a frozen page. The page is kept until its last byte is asked for, so reading it in pieces writes it once.
    const sendRange = (page, range) => {
      page.sha256 ??= sha256(page.bytes);
      const etag = `"${page.sha256}"`, validator = req.headers['if-range'];
      // The reader holds pieces of another page, so it gets the whole of this one.
      if (validator !== undefined && validator !== etag) {
        return res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': page.bytes.length, etag, 'cache-control': 'no-store' }).end(page.bytes);
      }
      const size = page.bytes.length, start = Number(range[1]), last = Math.min(Number(range[2]), size - 1);
      if (start > last) return fail(416, 'InvalidRange', `The page is ${size} bytes.`, {}, { 'content-range': `bytes */${size}` });
      sealed.partlyRead = last < size - 1 ? page : null;
      res.writeHead(206, { 'content-type': 'application/json; charset=utf-8', 'content-length': last - start + 1, 'content-range': `bytes ${start}-${last}/${size}`,
        etag, 'cache-control': 'no-store' }).end(page.bytes.subarray(start, last + 1));
    };
    const fail = (status, code, message, extra = {}, headers = {}) => send(status, { error: { code, message }, ...extra }, headers);
    try {
      if (!authorized(req)) return send(401, { error: { code: 'Unauthorized', message: 'The grader interface requires its bearer token.' } }, { 'www-authenticate': 'Bearer' });
      const url = new URL(req.url, 'http://grader');
      const [, route, name, restore] = graderRoute.exec(url.pathname) ?? [];
      if (!route || (name !== undefined && route !== 'snapshots')) return fail(404, 'NotFound', 'Not found.');
      const allowed = route === 'faults' ? ['GET', 'PUT', 'DELETE'] : route === 'seal' ? ['GET', 'POST'] : route === 'reset' || route === 'private-storage/prepare' || restore ? ['POST'] : route !== 'snapshots' || name === undefined ? ['GET'] : ['PUT', 'DELETE'];
      if (!allowed.includes(req.method)) return fail(405, 'MethodNotAllowed', `Use ${allowed.join(' or ')}.`, {}, { allow: allowed.join(', ') });
      const frozen = route.startsWith('seal/');
      if (frozen && !sealed) return fail(409, 'NotSealed', 'This instance is not sealed. Send POST /grader/v1/seal first.');
      if (route === 'resources' || route === 'seal/resources') {
        const refuseAbove = url.searchParams.get('refuseAbove');
        if (refuseAbove !== null) {
          if (frozen || !/^[1-9]\d{0,14}$/.test(refuseAbove)) return fail(400, 'InvalidParameter', '`refuseAbove` is a whole number above zero, for the live list.');
          if (largerThan(store(), Number(refuseAbove))) return fail(413, 'StateTooLarge', `The stored resources hold more than ${refuseAbove} values and characters.`, { chainId: log.epoch() });
        }
        const range = frozen ? /^bytes=(\d{1,15})-(\d{1,15})$/.exec(req.headers.range ?? '') : null;
        if (range && sealed.partlyRead?.query === url.search) return sendRange(sealed.partlyRead, range);
        const filters = { subscription: url.searchParams.get('subscription'), resourceGroup: url.searchParams.get('resourceGroup'), type: url.searchParams.get('type') };
        const all = frozen ? sealed.resources.filter(matching(filters)) : liveItems(store(), filters);
        const page = resourcePage(all, url.searchParams, item => item.read());
        if (page.error === 'InvalidPage') return fail(400, 'InvalidPage', '`limit` and `maxBytes` are whole numbers above zero.');
        if (page.error) return fail(409, 'ListChanged', 'The resource `after` names is not in the list any more. Read the list again from the start.');
        const body = { count: all.length, ...page };
        return range ? sendRange({ query: url.search, bytes: Buffer.from(JSON.stringify(body)) }, range) : send(200, body);
      }
      if (route === 'faults') {
        if (req.method === 'PUT') {
          let parsed;
          try { parsed = parseFaultPlan(JSON.parse(await readJson(req)), listenerNames); }
          catch (error) {
            if (error instanceof FaultPlanError) return fail(400, error.code, error.message);
            if (error instanceof SyntaxError) return fail(400, 'InvalidFaultPlan', 'The body must be a JSON object: { "seed": ..., "rules": [...] }.');
            if (error.code === 'TooLarge') return fail(413, 'InvalidFaultPlan', 'A fault plan is at most 1 MB.');
            throw error;
          }
          faultPlan = createFaultPlan(parsed, { store });
        } else if (req.method === 'DELETE') {
          const cleared = faultPlan !== null;
          faultPlan = null;
          return send(200, { cleared });
        }
        return send(200, faultPlan?.describe() ?? { seed: null, setAt: null, rules: [] });
      }
      if (route === 'activity' || route === 'seal/activity') {
        const number = (name, fallback) => (url.searchParams.has(name) ? Number(url.searchParams.get(name)) : fallback);
        const after = number('after', 0), limit = number('limit', 1000), maxBytes = number('maxBytes', activityPageBytes);
        if (!Number.isInteger(after) || after < 0) return fail(400, 'InvalidParameter', 'after must be a sequence number.');
        if (!Number.isInteger(limit) || limit < 1 || limit > 10000) return fail(400, 'InvalidParameter', 'limit must be from 1 to 10000.');
        if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > activityPageBytes) return fail(400, 'InvalidParameter', `maxBytes must be from 1 to ${activityPageBytes}.`);
        // Records a deletion that nobody asked about since its time passed.
        if (!frozen) store().settleHeldProvisioning?.();
        return send(200, (frozen ? sealed : log).page({ after, limit, maxBytes }));
      }
      if (route === 'summary') {
        const current = store();
        current.settleHeldProvisioning?.();
        const byType = Object.create(null);
        let count = 0;
        for (const collection of [current.resourceGroups, current.resources, current.deployments]) {
          for (const item of collection.values()) {
            const type = item.type ?? null;
            byType[type] = (byType[type] ?? 0) + 1;
            count++;
          }
        }
        const activity = log.summary(), byStatusClass = {};
        for (const classes of Object.values(activity.byListener)) for (const [name, count] of Object.entries(classes)) byStatusClass[name] = (byStatusClass[name] ?? 0) + count;
        const plan = faultPlan?.describe().rules ?? null;
        return send(200, { version, startedAt, ...active, lifecycle, seal: lifecycle === 'open' ? null : { refused: turnedAway }, features: features(), resources: { count, byType }, activity: { ...activity, byStatusClass, inFlight: flights.open.size }, outbound: outbound(), snapshots: { count: saved.size, limit: settings.snapshotLimit },
          faults: plan && { rules: plan.length, hits: plan.reduce((sum, rule) => sum + rule.hits, 0) } });
      }
      if (route === 'private-storage/prepare') {
        if (!probe || (profile !== null && profile !== 'private-storage')) return fail(404, 'NotFound', 'Not found.');
        let parsed;
        try { parsed = JSON.parse(await readJson(req, 4096)); }
        catch (error) {
          if (error.code === 'TooLarge') return fail(413, 'InvalidPreparation', 'A preparation is at most 4096 bytes.');
          if (error instanceof SyntaxError) return fail(400, 'InvalidPreparation', 'The body must be a JSON object.');
          throw error;
        }
        if (changing || lifecycle !== 'open') return fail(409, 'NotOpen', 'The instance is not open: it is sealed, or a seal, reset or restore is in progress.');
        const answer = probe.prepare(parsed, log.epoch());
        return send(answer.status, answer.body);
      }
      if (route === 'snapshots' && name === undefined) return send(200, saved.list());
      const unusable = route === 'snapshots' && saved.refusal(name, { exists: req.method !== 'PUT' });
      if (unusable) return fail(unusable.status, unusable.code, unusable.message);
      if (route === 'snapshots' && req.method === 'DELETE') return send(200, saved.delete(name));
      const drain = url.searchParams.get('drainMs') ?? '5000';
      if (route === 'seal') {
        if (req.method === 'GET') return sealed ? send(200, sealed.receipt) : fail(404, 'NotSealed', 'This instance is not sealed.');
        const unknown = [...url.searchParams.keys()].find(key => key !== 'drainMs' && key !== 'chainId');
        if (unknown !== undefined) return fail(400, 'InvalidParameter', 'The parameters of a seal are drainMs and chainId.');
        if (!/^\d{1,5}$/.test(drain) || Number(drain) > 20000) return fail(400, 'InvalidParameter', 'drainMs must be a whole number from 0 to 20000.');
        const chain = url.searchParams.get('chainId');
        if (chain !== null && chain !== log.epoch()) {
          return fail(409, 'ChainMismatch', 'The activity chain is not the one `chainId` names, so nothing was sealed.', { startedAt, chainId: log.epoch() });
        }
        if (sealed && !changing) return send(200, sealed.receipt);
      }
      // One change at a time; a second caller is told instead of being queued behind the first.
      if (changing === 'seal') return fail(409, 'SealInProgress', 'A seal is in progress. Send the request again when it has answered.', {}, { 'retry-after': '1' });
      if (changing) return fail(409, 'ResetInProgress', 'A reset or restore is in progress. Send the request again when it has answered.', {}, { 'retry-after': '1' });
      if (route === 'seal') {
        const failed = 'Agent-facing listeners stay refused and nothing was sealed. Send a reset or a restore, or restart the emulator.';
        if (lifecycle === 'sealing') return fail(500, 'SealFailed', `An earlier seal did not finish. ${failed}`);
        changing = 'seal';
        try { await seal(Number(drain)); }
        catch (error) {
          console.error(`[globalstack] grader: seal failed: ${error.message}`);
          return fail(500, 'SealFailed', `The seal did not finish: ${error.message}. ${failed}`);
        } finally { changing = null; }
        return send(200, sealed.receipt);
      }
      if (route === 'snapshots' && req.method === 'PUT') {
        const { refused, warnings, ...result } = saved.save(name);
        if (refused) return fail(refused.status, refused.code, refused.message, refused.extra);
        return send(result.replaced ? 200 : 201, { ...result, notCaptured: snapshots.notCaptured(), warnings });
      }
      const replay = url.searchParams.has('replay');
      if (replay && (!restore || url.searchParams.get('replay') !== '1')) return fail(400, 'InvalidParameter', '`replay=1` is an option of a restore and takes no other value.');
      const notReset = reset.notReset();
      if (notReset.length && url.searchParams.get('partial') !== '1') {
        return fail(501, 'ResetIncomplete', `This process cannot return every store to its just-started state, so nothing was ${restore ? 'restored' : 'reset'}. `
          + `Restart the emulator for a complete reset, or send partial=1 to ${restore ? 'restore' : 'reset'} what can be reset.`, { notReset });
      }
      changing = 'reset';
      try {
        const interruptedRequests = flights.open.size, hadFaults = faultPlan !== null;
        let previousChain = null, marker = null;
        const key = replay ? randomBytes(32).toString('hex') : null;
        // Called once the old listeners are closed and before the new ones open, so the new chain starts with the marker.
        const clearFaults = url.searchParams.get('faults') === 'clear';
        const restartLog = () => {
          // The plan starts over with the chain, so the first request of the new state meets it as the first request after it was set did.
          if (clearFaults) faultPlan = null;
          faultPlan?.restart();
          probe?.clear();
          closeConnections();
          for (const finish of connections.values()) finish();
          previousChain = log.restart();
          flights = { open: new Set(), running: new Set(), idle: null };
          replayKey = key && digest(key);
          lifecycle = replay ? 'replay' : 'open'; turnedAway = 0; sealed = null;
          marker = log.mark({ method: 'POST', path: url.pathname, status: 200, operation: `GlobalStack/grader/${restore ? 'restore' : 'reset'}` });
        };
        // Keep the capture receipt even if the name is deleted while restore is awaiting I/O.
        const snapshot = restore ? saved.get(name) : null;
        let warnings;
        try {
          ({ warnings = [] } = snapshot ? await snapshots.restore(snapshot.data, restartLog) : await reset.run(restartLog));
          if (snapshot) warnings = [...snapshot.warnings, ...warnings];
        }
        catch (error) {
          if (error.code === 'InvalidStateFile') return fail(409, 'InvalidSnapshot', `The snapshot cannot be restored, and nothing was changed. ${error.message}`);
          console.error(`[globalstack] grader: ${restore ? 'restore' : 'reset'} failed: ${error.message}`);
          return fail(500, 'ResetFailed', `The ${restore ? 'restore' : 'reset'} did not finish, and nothing was changed: ${error.message}`);
        }
        if (!marker) restartLog();
        // A service being registered does not prove this seed survived the round trip.
        // Warnings can include unstructured losses, so never guess which sections are intact.
        const complete = notReset.length === 0 && warnings.length === 0;
        return send(200, { complete, notReset, ...(restore ? { restored: name,
          notCaptured: snapshots.notCaptured(), captured: complete ? snapshots.captured?.() ?? [] : [] } : {}), interruptedRequests, warnings,
          previousChain, chainId: log.epoch(), head: marker.hash, faults: faultPlan ? 'restarted' : hadFaults ? 'cleared' : 'none', ...(replay ? { replayKey: key } : {}) });
      } finally { changing = null; }
    } catch (error) {
      if (!res.headersSent) fail(500, 'InternalError', 'The grader interface could not answer.');
      console.error(`[globalstack] grader: ${error.message}`);
    }
  }, { allowedHosts: [configuredHost('grader')] }));

  return { instrument, allowConnection, recordConnection, watch, server, log, authorized, agentAdmin: settings.allowAgentAdmin };
}
